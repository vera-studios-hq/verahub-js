import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { expect } from "vitest";

import { VeraHubClient, type VeraHubClientOptions } from "../../src/client.ts";
import { VeraHubError } from "../../src/errors.ts";
import { Aborted, type Clock } from "../../src/internal/clock.ts";
import { withDependencies } from "../../src/internal/dependencies.ts";
import type { LogSink } from "../../src/internal/log.ts";
import type { HttpRequest, HttpResponse } from "../../src/internal/transport.ts";
import type { BenefitKind, Consent } from "../../src/models.ts";
import { Spec } from "./spec.ts";

/** The shared fixture at `fixtures/<name>.json`, as text; tests run from the repository root. */
export function fixture(name: string): string {
  return readFileSync(resolvePath(`fixtures/${name}.json`), "utf8");
}

/** The shared fixture at `fixtures/<name>.json`, parsed. */
export function fixtureJson(name: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fixture(name));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} is not an object`);
  }
  return { ...value };
}

/** A request as the fake API received it. */
export interface Received {
  readonly method: string;
  /** The path, decoded. */
  readonly path: string;
  /** The path as sent, percent-encoding included. */
  readonly rawPath: string;
  readonly query: Readonly<Record<string, readonly string[]>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly keepalive: boolean;
}

export function header(request: Received, name: string): string | undefined {
  return Object.entries(request.headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

export function tokenOf(request: Received): string | undefined {
  return header(request, "Authorization")?.slice("Bearer ".length);
}

export function bodyOf(request: Received): Record<string, unknown> {
  const value: unknown = JSON.parse(request.body ?? "{}");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The body is not an object");
  }
  return { ...value };
}

/** An answer of the fake API. */
export interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export const answers = {
  ok: (fixtureName: string): Answer => ({ status: 200, body: fixture(fixtureName) }),
  json: (json: unknown, status = 200): Answer => ({ status, body: JSON.stringify(json) }),
  noContent: { status: 204, body: "" } satisfies Answer,
  /** The problem fixture of `code`, at its status. */
  problem: (code: string, headers: Readonly<Record<string, string>> = {}): Answer => {
    const body = fixture(`problems/${code}`);
    const status = fixtureJson(`problems/${code}`)["status"];
    return { status: typeof status === "number" ? status : 500, body, headers };
  },
};

export type Handler = (request: Received) => Answer | Promise<Answer>;

/** A transport failure the handler throws: no answer arrived. */
export { ConnectionError } from "../../src/internal/transport.ts";

/**
 * The publisher API at its boundary: it checks every request against the spec, records it, and
 * answers through its handler, by default consent and events with success and everything else
 * with `501`.
 */
export class FakeAPI {
  /** Every fake API of the running test; test/support/setup.ts checks them after it. */
  static readonly instances: FakeAPI[] = [];
  readonly received: Received[] = [];
  /** Requests that break the spec; every test's `afterEach` expects none. */
  readonly violations: string[] = [];
  private handler: Handler;

  constructor(handler?: Handler) {
    this.handler = handler ?? FakeAPI.defaults;
    FakeAPI.instances.push(this);
  }

  static readonly defaults: Handler = (request) => {
    if (request.method === "PUT" && request.path === "/v1/me/consent") {
      return answers.ok("responses/replaceConsent.200");
    }
    if (request.method === "POST" && request.path === "/v1/me/events") {
      return answers.noContent;
    }
    return { status: 501, body: "" };
  };

  receivedOf(method: string, path: string): Received[] {
    return this.received.filter((request) => request.method === method && request.path === path);
  }

  /** Answers `method path` with `answer`, and everything else as before. */
  on(method: string, path: string, answer: Answer | Handler): void {
    const previous = this.handler;
    this.handler = (request) =>
      request.method === method && request.path === path
        ? typeof answer === "function"
          ? answer(request)
          : answer
        : previous(request);
  }

  readonly transport = async (request: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(request.url);
    const query: Record<string, string[]> = {};
    for (const [key, value] of url.searchParams) {
      (query[key] ??= []).push(value);
    }
    const received: Received = {
      method: request.method,
      path: decodeURIComponent(url.pathname),
      rawPath: url.pathname,
      query,
      headers: request.headers,
      body: request.body,
      keepalive: request.keepalive,
    };
    // The API refuses what its spec does not define, so a test that sends it fails.
    this.violations.push(
      ...Spec.publisher.violations({
        method: received.method,
        rawPath: received.rawPath,
        query,
        headers: request.headers,
        body: request.body,
      }),
    );
    this.received.push(received);
    const answer = await this.handler(received);
    const headers: Record<string, string> = {
      "X-Request-Id": `req-${String(this.received.length)}`,
      ...answer.headers,
    };
    const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    return { status: answer.status, body: answer.body, header: (name) => lower[name.toLowerCase()] ?? null };
  };
}

/** A clock whose time moves only when a test advances it. */
export class ManualClock implements Clock {
  private current = 1_795_000_000_000;
  private sleepers: { deadline: number; resolve: () => void }[] = [];

  now(): number {
    return this.current;
  }

  get waiting(): number {
    return this.sleepers.length;
  }

  sleep(ms: number, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = options;
      if (signal?.aborted === true) {
        reject(new Aborted());
        return;
      }
      if (ms <= 0) {
        resolve();
        return;
      }
      const sleeper = { deadline: this.current + ms, resolve };
      this.sleepers.push(sleeper);
      signal?.addEventListener(
        "abort",
        () => {
          this.sleepers = this.sleepers.filter((other) => other !== sleeper);
          reject(new Aborted());
        },
        { once: true },
      );
    });
  }

  /** Moves time on and wakes every sleeper whose time has come, then lets their work run. */
  async advance(ms: number): Promise<void> {
    this.current += ms;
    const due = this.sleepers.filter((sleeper) => sleeper.deadline <= this.current);
    this.sleepers = this.sleepers.filter((sleeper) => sleeper.deadline > this.current);
    due.toSorted((left, right) => left.deadline - right.deadline).forEach((sleeper) => sleeper.resolve());
    await settle();
  }
}

/** Lets the client's own promises run, to show that something does or does not happen. */
export async function settle(): Promise<void> {
  for (let index = 0; index < 5; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Waits until `condition` holds, for work the client does on its own. */
export async function eventually(description: string, condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/** Counts calls of a token callback and answers with the tokens it is given, in turn. */
export class TokenCallback {
  calls = 0;
  private readonly tokens: string[];

  constructor(...tokens: string[]) {
    this.tokens = tokens.length === 0 ? ["t-1"] : tokens;
  }

  readonly callback = (): Promise<string> => {
    this.calls += 1;
    const token = this.tokens.length > 1 ? this.tokens.shift() : this.tokens[0];
    return Promise.resolve(token ?? "");
  };
}

/** Log lines a client wrote. */
export class LogLines {
  readonly lines: string[] = [];
  readonly sink: LogSink = (level, line) => this.lines.push(`${level} ${line}`);
}

export interface ClientSetup {
  readonly userId?: string;
  readonly benefitKinds?: readonly BenefitKind[];
  readonly consent?: Consent;
  readonly clock?: ManualClock;
  readonly token?: TokenCallback | ((userId: string) => Promise<string>);
  readonly log?: LogLines;
  readonly clientHeader?: () => string;
  /** Receives the client's background callback, to call it as the platform would. */
  readonly background?: { goToBackground: () => void };
}

export function makeClient(api: FakeAPI, setup: ClientSetup = {}): VeraHubClient {
  const token = setup.token ?? new TokenCallback("t-1");
  const options: VeraHubClientOptions = {
    environment: { baseUrl: "https://publisher-api.invalid" },
    userId: setup.userId ?? "u-1",
    benefitKinds: setup.benefitKinds ?? ["coupon"],
    consent: setup.consent ?? { analytics: true, personalisation: true },
    token: typeof token === "function" ? token : token.callback,
    logLevel: setup.log === undefined ? "off" : "debug",
  };
  const background = setup.background;
  return new VeraHubClient(
    withDependencies(options, {
      transport: api.transport,
      clock: setup.clock ?? new ManualClock(),
      clientHeader: setup.clientHeader ?? (() => 'sdk="js/0.2.0", os="linux"'),
      observeBackground: (onBackground) => {
        if (background !== undefined) {
          background.goToBackground = onBackground;
        }
        return () => {
          if (background !== undefined) {
            background.goToBackground = () => undefined;
          }
        };
      },
      ...(setup.log === undefined ? {} : { logSink: setup.log.sink }),
    }),
  );
}

/** The {@link VeraHubError} `body` rejects with. */
export async function veraHubError(body: () => Promise<unknown>): Promise<VeraHubError> {
  try {
    await body();
  } catch (error) {
    expect(error).toBeInstanceOf(VeraHubError);
    if (error instanceof VeraHubError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected a VeraHubError");
}

/** A list fixture without its `nextCursor`, as the last page. */
export function lastPage(name: string): Answer {
  const { nextCursor: _, ...list } = fixtureJson(name);
  return answers.json(list);
}

/** An offer list page of copies of the fixture's offer. */
export function offerPage(offerIds: readonly string[], feedId: string, next: string | null): Answer {
  const items = fixtureJson("responses/listOffers.200")["items"];
  const offer: unknown = Array.isArray(items) ? items[0] : undefined;
  if (typeof offer !== "object" || offer === null) {
    throw new Error("The offer list fixture has no offer");
  }
  return answers.json({
    items: offerIds.map((id) => ({ ...offer, id })),
    feedId,
    ...(next === null ? {} : { nextCursor: next }),
  });
}

export function date(text: string): Date {
  return new Date(text);
}

/** Moves `clock` on until `promise` settles, so retries' waits pass; returns what it settled with. */
export async function drive<Value>(clock: ManualClock, promise: Promise<Value>): Promise<Value> {
  const state = { settled: false };
  const watched = promise.finally(() => {
    state.settled = true;
  });
  watched.catch(() => undefined);
  for (let round = 0; round < 1000 && !state.settled; round++) {
    await clock.advance(2000);
  }
  return watched;
}

/** Holds a fake answer back until a test opens it. */
export class Gate {
  private opened = false;
  private waiting: (() => void)[] = [];

  wait(): Promise<void> {
    return this.opened ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve));
  }

  open(): void {
    this.opened = true;
    this.waiting.forEach((resolve) => resolve());
    this.waiting = [];
  }
}
