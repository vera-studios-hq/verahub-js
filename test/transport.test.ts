import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { VeraHubClient } from "../src/client.ts";
import { withDependencies } from "../src/internal/dependencies.ts";
import { ConnectionError, fetchTransport, type HttpRequest } from "../src/internal/transport.ts";
import { SDK_VERSION } from "../src/version.ts";
import { veraHubError } from "./support/support.ts";

const request: HttpRequest = {
  method: "POST",
  url: "https://publisher-api.invalid/v1/me/events",
  headers: { Authorization: "Bearer t-1" },
  body: "{}",
  keepalive: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the fetch transport", () => {
  it("sends the request with nothing kept: no cookies, no referrer, and no cache option", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response('{"ok":true}', { status: 201, headers: { "X-Request-Id": "req-1" } })),
    );
    vi.stubGlobal("fetch", fetch);

    const response = await fetchTransport()(request);

    expect(response.status).toBe(201);
    expect(response.body).toBe('{"ok":true}');
    expect(response.header("x-request-id")).toBe("req-1");
    expect(response.header("Retry-After")).toBeNull();
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(request.url);
    expect(init).toMatchObject({
      method: "POST",
      headers: request.headers,
      body: "{}",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive: true,
    });
    expect(init).not.toHaveProperty("cache");
  });

  it("looks fetch up at each request, so one the app installs later is used", async () => {
    const transport = fetchTransport();
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 204 })));
    expect((await transport(request)).status).toBe(204);
  });

  it("fails a request that takes too long as a timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const sent = fetchTransport(1000)(request).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await sent).toMatchObject({ reason: "timeout" });
  });

  it("fails a request fetch rejects as a failed connection", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    const failed = await fetchTransport()(request).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ConnectionError);
    expect(failed).toMatchObject({ reason: "failed" });
  });

  it("fails every call as misconfigured where there is no fetch", async () => {
    vi.stubGlobal("fetch", undefined);
    const client = new VeraHubClient(
      withDependencies(
        {
          environment: { baseUrl: "https://publisher-api.invalid" },
          userId: "u-1",
          benefitKinds: ["coupon"],
          consent: { analytics: false, personalisation: false },
          token: () => Promise.resolve("t-1"),
        },
        { transport: fetchTransport() },
      ),
    );
    expect((await veraHubError(() => client.categories())).kind).toBe("misconfigured");
    client.signOut();
  });
});

describe("the version", () => {
  it("is package.json's", () => {
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string };
    expect(VeraHubClient.sdkVersion).toBe(manifest.version);
    expect(SDK_VERSION).toBe(manifest.version);
  });
});

describe("the log", () => {
  it("logs nothing at a level this SDK does not know", async () => {
    const { Log } = await import("../src/internal/log.ts");
    const lines: string[] = [];
    // @ts-expect-error -- a JavaScript app can pass any value
    const log = new Log("verbose", (_level, line) => lines.push(line));
    log.error("e");
    log.debug("d");
    expect(lines).toEqual([]);
  });
});
