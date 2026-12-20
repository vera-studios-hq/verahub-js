/** One HTTP request as the session sends it. */
export interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  /** Whether the request should outlive the page, for the send when the app goes to the background. */
  readonly keepalive: boolean;
}

/** An HTTP answer, whatever its status. */
export interface HttpResponse {
  readonly status: number;
  /** A header by its name, in any case; `null` when the answer has none. */
  header(name: string): string | null;
  readonly body: string;
}

/**
 * Sends one HTTP request. The client's only way to the network, so tests and the preview module
 * can answer requests themselves. It rejects with {@link ConnectionError} when no answer arrived.
 */
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

/** No answer arrived: the request timed out, or the connection or the browser failed it. */
export class ConnectionError extends Error {
  constructor(
    readonly reason: "timeout" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

/** Thrown when the environment has no `fetch`. */
export class NoFetchError extends Error {}

/** How long one attempt may take before it counts as a timeout. */
export const REQUEST_TIMEOUT_MS = 20_000;

/**
 * `fetch`, looked up at each request so a `fetch` the app installs later is used, with nothing
 * kept: no cookies or credentials, no cache, and no referrer. React Native's `fetch` ignores the
 * options it does not know.
 */
export function fetchTransport(timeoutMs: number = REQUEST_TIMEOUT_MS): Transport {
  return async (request) => {
    if (typeof fetch !== "function") {
      throw new NoFetchError("This environment has no fetch; the VeraHub SDK needs it.");
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timedOut = false;
    const timer =
      controller === null
        ? null
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
    try {
      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        keepalive: request.keepalive,
      };
      if (request.body !== null) {
        init.body = request.body;
      }
      if (controller !== null) {
        init.signal = controller.signal;
      }
      const response = await fetch(request.url, init);
      const body = await response.text();
      return { status: response.status, header: (name) => response.headers.get(name), body };
    } catch (error) {
      if (timedOut) {
        throw new ConnectionError("timeout", `The request took longer than ${String(timeoutMs / 1000)} seconds.`);
      }
      throw new ConnectionError(
        "failed",
        `The request failed: ${error instanceof Error ? error.message : String(error)}. The device may be offline, or the browser refused the answer.`,
      );
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  };
}
