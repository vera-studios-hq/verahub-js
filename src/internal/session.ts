import type { VeraHubEnvironment } from "../environment.ts";
import { BadTokenError, VeraHubError, type VeraHubErrorKind } from "../errors.ts";
import type { BenefitKind } from "../models.ts";
import { Aborted, type Clock } from "./clock.ts";
import type { Log } from "./log.ts";
import { type TokenCallback, TokenProvider } from "./token-provider.ts";
import { ConnectionError, type HttpResponse, NoFetchError, type Transport } from "./transport.ts";
import { problemFields, Unreadable } from "./wire.ts";

/** One request of the publisher API, below `/v1/me`. */
export interface Endpoint {
  readonly method: "GET" | "PUT" | "POST";
  /** The path's segments after `/v1/me`, each sent as one encoded segment. */
  readonly path: readonly string[];
  readonly query?: readonly (readonly [string, unknown])[];
  /** The JSON body, written anew for each attempt, so a time in it is the attempt's. */
  readonly body?: () => unknown;
  /** Asked before each attempt; when it says no, the request is abandoned with {@link Abandoned}. */
  readonly precondition?: () => boolean;
  /** Whether the request should outlive the page (the send when the app goes to the background). */
  readonly keepalive?: boolean;
}

/** The page sizes the API's lists take. */
const PAGE_SIZES = { min: 1, max: 100 } as const;

/** `limit` for a chosen page size, kept in the API's range; none without one. */
export function limit(pageSize: number | null | undefined): [string, string][] {
  if (pageSize === null || pageSize === undefined || Number.isNaN(pageSize)) {
    return [];
  }
  const size = Math.min(Math.max(Math.trunc(pageSize), PAGE_SIZES.min), PAGE_SIZES.max);
  return [["limit", String(size)]];
}

/** A successful answer of the API. */
export interface Received {
  readonly body: string;
  readonly status: number;
}

/**
 * Thrown when a request is not sent, or not sent again, because its precondition no longer holds
 * or the client was signed out. It is neither a failure nor a problem of the API.
 */
export class Abandoned extends Error {
  constructor() {
    super("Abandoned");
    this.name = "Abandoned";
  }
}

/** A problem the API answered with, after the session's retries. */
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly detail: string | null,
    readonly requestId: string | null,
    readonly retryAfter: number | null,
    /** The problem's JSON, for a call that reads a problem's extension. */
    readonly body: string,
  ) {
    // How a log names the problem: never by its body or `detail`.
    super(`HTTP ${String(status)} ${code ?? "-"} [request ${requestId ?? "-"}]`);
    this.name = "Problem";
  }
}

/** Attempts per request when the API or the connection fails in a way that can pass. */
export const ATTEMPTS = 3;
/** The longest `Retry-After` the session waits for itself, in seconds; a longer one fails the request. */
export const LONGEST_WAIT = 10;
/** The longest `Retry-After` an error names, in seconds; a longer one is taken as this. */
export const LONGEST_RETRY_AFTER = 86_400;

const TRANSIENT = new Set([429, 500, 502, 503, 504]);
const REFUSED_TOKEN = new Set(["user-token-expired", "user-token-invalid", "user-mismatch"]);
const KNOWN_KINDS: readonly BenefitKind[] = ["coupon"];

/** The wait before the next attempt, in seconds. */
export function backoff(attempt: number): number {
  return attempt === 1 ? 0.5 : 1.5;
}

type Outcome = { readonly ok: true; readonly received: Received } | { readonly ok: false; readonly error: unknown };

/**
 * Sends requests for one end user: the token, the three VeraHub headers, retries of transient
 * failures, one refresh after `user-token-expired`, and the problems the API answers with.
 */
export class Session {
  /** `VeraHub-Benefit-Kinds`: the kinds the app stated, sorted; `null` when it stated none. */
  private readonly benefitKinds: string | null;
  private readonly baseUrl: string;
  private readonly tokens: TokenProvider;
  private ended = false;

  constructor(
    environment: VeraHubEnvironment,
    readonly userId: string,
    benefitKinds: readonly BenefitKind[],
    token: TokenCallback,
    private readonly transport: Transport,
    readonly clock: Clock,
    private readonly clientHeader: () => string,
    readonly log: Log,
  ) {
    this.baseUrl = environment.baseUrl.replace(/\/+$/, "");
    // Only the kinds this SDK version names: a JavaScript app can pass any string.
    const kinds = KNOWN_KINDS.filter((kind) => Array.isArray(benefitKinds) && benefitKinds.includes(kind));
    this.benefitKinds = kinds.length === 0 ? null : [...kinds].sort().join(",");
    this.tokens = new TokenProvider(userId, token);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Refuses every request from now on, also those still waiting for their answer, and drops the token. */
  end(): void {
    this.ended = true;
    this.tokens.dropAll();
  }

  /** The parsed answer, or the {@link VeraHubError} for a problem. */
  async json<Answer>(endpoint: Endpoint, read: (json: unknown) => Answer): Promise<Answer> {
    let received: Received;
    try {
      received = await this.answerOrProblem(endpoint);
    } catch (error) {
      throw error instanceof Problem ? this.error(error) : error;
    }
    return this.read(endpoint, received.body, read);
  }

  /** A successful answer; throws a {@link Problem} the API answered with, a {@link VeraHubError}, or {@link Abandoned}. */
  async answerOrProblem(endpoint: Endpoint): Promise<Received> {
    if (!isValidUserId(this.userId)) {
      throw new VeraHubError(
        "misconfigured",
        "The userId must be 1 to 128 letters, digits, '.', '_', '~', or '-', starting with a letter or digit.",
      );
    }
    const benefitKinds = this.benefitKinds;
    if (benefitKinds === null) {
      throw new VeraHubError(
        "misconfigured",
        'State at least one benefit kind, such as "coupon", when creating the client.',
      );
    }
    this.checkNotEnded();
    let token = await this.token(() => this.tokens.current());
    let outcome = await this.send(endpoint, token, benefitKinds);
    if (!outcome.ok && outcome.error instanceof Problem && outcome.error.code === "user-token-expired") {
      this.log.info("The user token expired; asking the token callback for a new one.");
      this.checkNotEnded();
      const stale = token;
      token = await this.token(() => this.tokens.refresh(stale));
      outcome = await this.send(endpoint, token, benefitKinds);
    }
    // A signed-out client shows nothing, also when its answer arrives later.
    this.checkNotEnded();
    if (!outcome.ok) {
      if (outcome.error instanceof Problem && REFUSED_TOKEN.has(outcome.error.code ?? "")) {
        this.tokens.drop(token);
      }
      throw outcome.error;
    }
    return outcome.received;
  }

  /** `body` read as JSON by `read`, or `unexpected`. */
  read<Answer>(endpoint: Endpoint, body: string, read: (json: unknown) => Answer): Answer {
    try {
      return read(JSON.parse(body));
    } catch (error) {
      if (!(error instanceof Unreadable) && !(error instanceof SyntaxError)) {
        throw error;
      }
      // The engine's text of a JSON syntax error quotes the answer, which can hold a code or a
      // report's comment: only an unreadable field's path, which holds no value, is named.
      const reason = error instanceof Unreadable ? error.message : "it is not JSON";
      this.log.error(`${logName(endpoint)}: cannot read the answer: ${reason}`);
      throw new VeraHubError("unexpected", `VeraHub's answer does not match what this SDK version expects: ${reason}.`);
    }
  }

  /**
   * A token from `get`. A callback call that signing out overtook fails the request as signed out;
   * a value that cannot be a token fails it without a request, and is dropped, so the next request
   * asks the callback again.
   */
  private async token(get: () => Promise<string>): Promise<string> {
    let token: unknown;
    try {
      token = await get();
    } catch (error) {
      this.checkNotEnded();
      throw error;
    }
    // A header carries printable ASCII only; a value with a newline, say, is never sent.
    if (typeof token !== "string" || !/^[\x20-\x7e]+$/.test(token)) {
      if (typeof token === "string") {
        this.tokens.drop(token);
      }
      throw new BadTokenError(
        "misconfigured",
        "The token callback returned a value that cannot be a user token; return the token field of POST /v1/user-tokens unaltered.",
      );
    }
    return token;
  }

  private checkNotEnded(): void {
    if (this.ended) {
      throw new VeraHubError("signedOut", "This client was signed out; create a new one for the user.");
    }
  }

  private async send(endpoint: Endpoint, token: string, benefitKinds: string): Promise<Outcome> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "VeraHub-Expected-User": this.userId,
      "VeraHub-Client": this.clientHeader(),
      "VeraHub-Benefit-Kinds": benefitKinds,
    };
    if (endpoint.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const name = logName(endpoint);
    const url = this.url(endpoint);
    for (let attempt = 1; ; attempt++) {
      if (this.ended || (endpoint.precondition !== undefined && !endpoint.precondition())) {
        this.log.debug(`${name}: not sent; it no longer applies.`);
        return { ok: false, error: new Abandoned() };
      }
      let wait: number;
      try {
        const body = endpoint.body === undefined ? null : JSON.stringify(endpoint.body());
        const response = await this.transport({
          method: endpoint.method,
          url,
          headers,
          body,
          keepalive: endpoint.keepalive ?? false,
        });
        const requestId = response.header("X-Request-Id");
        if (response.status >= 200 && response.status < 300) {
          this.log.info(`${name}: ${String(response.status)} [request ${requestId ?? "-"}]`);
          return { ok: true, received: { body: response.body, status: response.status } };
        }
        const problem = problemOf(response);
        this.log.info(`${name}: ${String(problem.status)} ${problem.code ?? ""} [request ${problem.requestId ?? "-"}]`);
        if (!TRANSIENT.has(problem.status) || attempt >= ATTEMPTS) {
          return { ok: false, error: problem };
        }
        if (problem.retryAfter !== null && problem.retryAfter > LONGEST_WAIT) {
          return { ok: false, error: problem };
        }
        wait = problem.retryAfter ?? backoff(attempt);
      } catch (error) {
        this.log.info(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        if (!(error instanceof ConnectionError) || attempt >= ATTEMPTS) {
          return { ok: false, error: connectionFailure(error) };
        }
        wait = backoff(attempt);
      }
      try {
        await this.clock.sleep(wait * 1000);
      } catch (error) {
        return { ok: false, error: error instanceof Aborted ? new Abandoned() : error };
      }
    }
  }

  private url(endpoint: Endpoint): string {
    // Half of a surrogate pair cannot be encoded; as in `URLSearchParams`, U+FFFD takes its place, so
    // a value the app passed, such as a category, is VeraHub's to refuse.
    const query = (endpoint.query ?? [])
      .map(([key, value]) => `${key}=${encodeURIComponent(String(value).replace(/[\ud800-\udfff]/gu, "\ufffd"))}`)
      .join("&");
    return `${this.baseUrl}/v1/me${encodedSegments(endpoint)}${query === "" ? "" : `?${query}`}`;
  }

  /** The error a call throws for a problem it does not handle itself. */
  error(problem: Problem): VeraHubError {
    const make = (kind: VeraHubErrorKind, message: string): VeraHubError =>
      new VeraHubError(kind, message, {
        requestId: problem.requestId,
        status: problem.status,
        problemCode: problem.code,
        retryAfter: problem.retryAfter,
      });
    switch (problem.code ?? "") {
      case "user-token-expired":
        return make("misconfigured", "The token callback returned an expired token; it must return a fresh one.");
      case "user-token-invalid":
        return make(
          "misconfigured",
          "VeraHub refused the user token. Tokens must come from POST /v1/user-tokens of the client's environment.",
        );
      case "user-not-found":
        return make("userDeleted", "The user no longer exists at VeraHub: your backend deleted them.");
      case "user-mismatch":
        return make("userMismatch", "The token callback returned a token of another user; nothing was shown.");
      case "sdk-unsupported":
        return make("sdkUnsupported", "This SDK version is no longer served; update the VeraHub SDK.");
      case "offer-not-found":
        return make("offerNotFound", "The offer is no longer listed for the user.");
      case "coupon-not-found":
        return make("couponNotFound", "No coupon has this id.");
      case "coupon-code-not-found":
        return make("couponCodeNotFound", "The user holds no coupon code with this id.");
      default:
        if (problem.status === 429) {
          return make(
            "rateLimited",
            `VeraHub is limiting requests: ${problem.detail ?? "too many requests"}. Try again later.`,
          );
        }
        if (problem.status >= 500) {
          return make("serviceUnavailable", "VeraHub cannot answer right now; try again later.");
        }
        return make(
          "unexpected",
          `VeraHub answered ${String(problem.status)}${problem.code === null ? "" : ` ${problem.code}`}: ${problem.detail ?? "no detail"}.`,
        );
    }
  }
}

/** How the log names a request: its method and API path, `/v1/me/…`, never its query. */
export function logName(endpoint: Endpoint): string {
  return `${endpoint.method} /v1/me${encodedSegments(endpoint)}`;
}

/** The path after `/v1/me`: each segment one encoded segment, so a `/`, `?`, or `%` in an id is never a separator. */
function encodedSegments(endpoint: Endpoint): string {
  return endpoint.path.map((segment) => `/${encodeURIComponent(segment)}`).join("");
}

/** The number of code points, as VeraHub counts a string's length. */
export function codePoints(text: string): number {
  return Array.from(text).length;
}

/** Whether `text` holds half of a surrogate pair, which is no character and cannot be encoded in a URL. */
export function hasLoneSurrogate(text: string): boolean {
  return /[\ud800-\udfff]/u.test(text);
}

/**
 * An id as a request names it: 1 to 64 code points and, in a path, not `.` or `..`, so an id from a
 * deep link reaches no other route. Any other is one VeraHub does not have, thrown as `kind`.
 */
export function checkedId(
  id: unknown,
  kind: "offerNotFound" | "couponNotFound" | "couponCodeNotFound",
  inPath = true,
): string {
  const thing = kind === "couponNotFound" ? "coupon" : kind === "couponCodeNotFound" ? "coupon code" : "offer";
  if (
    typeof id !== "string" ||
    codePoints(id) < 1 ||
    codePoints(id) > 64 ||
    hasLoneSurrogate(id) ||
    (inPath && (id === "." || id === ".."))
  ) {
    const shown = typeof id === "string" ? Array.from(id).slice(0, 64).join("") : String(id);
    throw new VeraHubError(kind, `No ${thing} has the id "${shown}".`);
  }
  return id;
}

export function isValidUserId(userId: unknown): boolean {
  return typeof userId === "string" && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(userId);
}

function problemOf(response: HttpResponse): Problem {
  const fields = problemFields(response.body);
  return new Problem(
    response.status,
    fields.code,
    fields.detail,
    fields.requestId ?? response.header("X-Request-Id"),
    retryAfterOf(response.header("Retry-After")),
    response.body,
  );
}

/** `Retry-After` in whole seconds, as the spec declares it, at most a day; any other form is ignored. */
function retryAfterOf(value: string | null): number | null {
  const text = value?.trim() ?? "";
  if (!/^\d+$/.test(text)) {
    return null;
  }
  return Math.min(Number(text), LONGEST_RETRY_AFTER);
}

function connectionFailure(error: unknown): VeraHubError {
  if (error instanceof ConnectionError) {
    return new VeraHubError("noConnection", `VeraHub cannot be reached: ${error.message}`);
  }
  if (error instanceof NoFetchError) {
    return new VeraHubError("misconfigured", error.message);
  }
  return new VeraHubError(
    "unexpected",
    `The request failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}
