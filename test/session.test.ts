import { describe, expect, it } from "vitest";

import { VeraHubError } from "../src/errors.ts";
import { logName, ATTEMPTS } from "../src/internal/session.ts";
import { ConnectionError } from "../src/internal/transport.ts";
import type { RevealUnavailableReason } from "../src/models.ts";
import {
  answers,
  bodyOf,
  date,
  drive,
  eventually,
  FakeAPI,
  fixture,
  fixtureJson,
  Gate,
  header,
  lastPage,
  makeClient,
  ManualClock,
  settle,
  TokenCallback,
  tokenOf,
  veraHubError,
} from "./support/support.ts";

/**
 * The API as it treats tokens: each token belongs to one user, and `VeraHub-Expected-User` naming
 * someone else is refused. Each user's coupon codes are their own.
 */
function usersAPI(tokens: Record<string, string>, expired: readonly string[] = []): FakeAPI {
  const api = new FakeAPI();
  api.on("GET", "/v1/me/coupon-codes", (request) => {
    const token = tokenOf(request);
    const owner = token === undefined ? undefined : tokens[token];
    if (token === undefined || owner === undefined) {
      return answers.problem("user-token-invalid");
    }
    if (expired.includes(token)) {
      return answers.problem("user-token-expired");
    }
    const expected = header(request, "VeraHub-Expected-User");
    if (expected !== undefined && expected !== owner) {
      return answers.problem("user-mismatch");
    }
    return {
      status: 200,
      body: lastPage("responses/listCouponCodes.200").body.replace("ALPEN-7K4Q-92XD", `CODE-OF-${owner}`),
    };
  });
  return api;
}

const noConsent = { analytics: false, personalisation: false };

describe("the session", () => {
  it("names a request in the log by its method and encoded path, without its query", () => {
    // Each segment encoded byte by byte (RFC 3986): `/` %2F, `%` %25, `?` %3F, space %20, é %C3%A9.
    expect(logName({ method: "GET", path: ["offers", "a/b%?x é"], query: [["cursor", "c"]] })).toBe(
      "GET /v1/me/offers/a%2Fb%25%3Fx%20%C3%A9",
    );
    expect(logName({ method: "POST", path: ["coupon-codes"] })).toBe("POST /v1/me/coupon-codes");
  });

  it("never shows a second user the first user's coupon codes", async () => {
    const api = usersAPI({ "token-a": "user-a", "token-b": "user-b" });
    const first = makeClient(api, { userId: "user-a", token: new TokenCallback("token-a") });
    expect((await first.couponCodes().loadNext())[0]?.code).toBe("CODE-OF-user-a");
    first.signOut();

    // The second user's client gets a callback that still returns the first user's token.
    const second = makeClient(api, { userId: "user-b", token: new TokenCallback("token-a", "token-b") });
    expect((await veraHubError(() => second.couponCodes().loadNext())).kind).toBe("userMismatch");

    // Once the callback returns the right token, the second user sees their own.
    expect((await second.couponCodes().loadNext())[0]?.code).toBe("CODE-OF-user-b");
  });

  it("shows nothing once signed out and refuses calls", async () => {
    const api = usersAPI({ "token-a": "user-a" });
    const gate = new Gate();
    api.on("GET", "/v1/me/categories", async () => {
      await gate.wait();
      return answers.ok("responses/listCategories.200");
    });
    const client = makeClient(api, { userId: "user-a", token: new TokenCallback("token-a") });
    const pending = client.categories();
    pending.catch(() => undefined);
    await eventually("the request to be sent", () => api.receivedOf("GET", "/v1/me/categories").length > 0);

    client.signOut();
    gate.open();

    expect((await veraHubError(() => pending)).kind).toBe("signedOut");
    expect((await veraHubError(() => client.couponCodes().loadNext())).kind).toBe("signedOut");
  });

  it("fails a call as signed out when the client signs out while the token callback runs", async () => {
    const api = new FakeAPI();
    const gate = new Gate();
    const client = makeClient(api, {
      consent: noConsent,
      token: async () => {
        await gate.wait();
        return "t-1";
      },
    });
    const pending = client.categories();
    pending.catch(() => undefined);
    client.signOut();
    gate.open();
    expect((await veraHubError(() => pending)).kind).toBe("signedOut");
    await settle();
    expect(api.received).toEqual([]);
  });

  it("asks the callback for nothing when the client signs out before it would", async () => {
    let calls = 0;
    const client = makeClient(new FakeAPI(), {
      token: () => {
        calls += 1;
        return Promise.resolve("t-1");
      },
    });
    // The client asks for a token to send the consent at its start; signing out in the same turn,
    // as a React StrictMode cleanup does, comes first.
    client.signOut();
    await settle();
    expect(calls).toBe(0);
  });

  it("asks the callback once for concurrent first requests", async () => {
    const api = usersAPI({ "token-a": "user-a" });
    const token = new TokenCallback("token-a");
    const client = makeClient(api, { userId: "user-a", token });

    await Promise.all([
      client.couponCodes().loadNext(),
      client.couponCodes().loadNext(),
      client.couponCodes().loadNext(),
    ]);

    expect(token.calls).toBe(1);
  });

  it("refreshes an expired token once and retries the request", async () => {
    const api = usersAPI({ old: "user-a", new: "user-a" }, ["old"]);
    const token = new TokenCallback("old", "new");
    const client = makeClient(api, { userId: "user-a", token });

    expect(await client.couponCodes().loadNext()).toHaveLength(2);
    expect(token.calls).toBe(2);
    expect(api.receivedOf("GET", "/v1/me/coupon-codes").map(tokenOf)).toEqual(["old", "new"]);
  });

  it("shares one refresh between concurrent requests", async () => {
    const api = usersAPI({ old: "user-a", new: "user-a" }, ["old"]);
    const token = new TokenCallback("old", "new");
    const client = makeClient(api, { userId: "user-a", token });
    await client.couponCodes().loadNext();

    await Promise.all([client.couponCodes().loadNext(), client.couponCodes().loadNext()]);
    expect(token.calls).toBe(2);
  });

  it("fails after one refresh when the callback keeps returning expired tokens", async () => {
    const api = usersAPI({ old: "user-a" }, ["old"]);
    const error = await veraHubError(() =>
      makeClient(api, { userId: "user-a", token: new TokenCallback("old") })
        .couponCodes()
        .loadNext(),
    );
    expect(error.kind).toBe("misconfigured");
    expect(error.problemCode).toBe("user-token-expired");
    expect(api.receivedOf("GET", "/v1/me/coupon-codes")).toHaveLength(2);
  });

  it("rethrows a callback's error unchanged", async () => {
    class BackendDown extends Error {}
    const client = makeClient(new FakeAPI(), { consent: noConsent, token: () => Promise.reject(new BackendDown()) });
    await expect(client.categories()).rejects.toBeInstanceOf(BackendDown);
    // Also one the callback throws before it returns a promise.
    const throwing = makeClient(new FakeAPI(), {
      consent: noConsent,
      token: () => {
        throw new BackendDown();
      },
    });
    await expect(throwing.categories()).rejects.toBeInstanceOf(BackendDown);
  });

  it.each(["", "t-1\n", "t 1\r", "tök"])("never sends a callback value that cannot be a token: %j", async (value) => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.ok("responses/listCategories.200"));
    let usable = false;
    const client = makeClient(api, {
      consent: noConsent,
      token: () => Promise.resolve(usable ? "t-2" : value),
    });

    const error = await veraHubError(() => client.categories());

    expect(error.kind).toBe("misconfigured");
    expect(value === "" || !error.toString().includes(value)).toBe(true);
    expect(api.received).toEqual([]);
    // The value is dropped: the next call asks the callback again.
    usable = true;
    expect(await client.categories()).not.toHaveLength(0);
    expect(api.received.every((request) => tokenOf(request) === "t-2")).toBe(true);
  });

  it("never sends a token callback's value that is not a string", async () => {
    const api = new FakeAPI();
    const client = makeClient(api, {
      consent: noConsent,
      // A JavaScript app's callback can resolve with anything.
      token: () => Promise.resolve(JSON.parse("null") as unknown as string),
    });
    expect((await veraHubError(() => client.categories())).kind).toBe("misconfigured");
    expect(api.received).toEqual([]);
  });

  it("fails without a request for an invalid userId", async () => {
    const api = new FakeAPI();
    const error = await veraHubError(() => makeClient(api, { userId: "-starts-with-a-dash" }).categories());
    expect(error.kind).toBe("misconfigured");
    expect(api.receivedOf("GET", "/v1/me/categories")).toEqual([]);
  });

  it.each([
    ["user-token-invalid", "misconfigured"],
    ["user-not-found", "userDeleted"],
    ["sdk-unsupported", "sdkUnsupported"],
    ["offer-not-found", "offerNotFound"],
    ["request-invalid", "unexpected"],
    ["cursor-invalid", "unexpected"],
    ["internal-server-error", "serviceUnavailable"],
    ["rate-limited", "rateLimited"],
  ])("turns the problem fixture %s into the error %s", async (code, kind) => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/o-1", answers.problem(code, { "X-Request-Id": "req-x" }));
    const clock = new ManualClock();
    const client = makeClient(api, { clock });
    // Transient problems are retried; let the retries' waits pass.
    const error = await veraHubError(() => drive(clock, client.offerDetail("o-1")));
    expect(error.kind).toBe(kind);
    // A plain HTTP error, such as `internal-server-error`, carries no code.
    expect(error.problemCode).toBe(fixtureJson(`problems/${code}`)["code"] ?? null);
    expect(error.requestId).toBe("req-x");
  });

  it("retries a transient problem after its Retry-After", async () => {
    const api = new FakeAPI();
    const queued = [
      answers.problem("rate-limited", { "Retry-After": "2" }),
      answers.ok("responses/listCategories.200"),
    ];
    api.on("GET", "/v1/me/categories", () => queued.shift() ?? answers.noContent);
    const clock = new ManualClock();
    const call = makeClient(api, { clock }).categories();
    await eventually(
      "the first attempt",
      () => api.receivedOf("GET", "/v1/me/categories").length === 1 && clock.waiting >= 2,
    );

    await clock.advance(1900);
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(1);
    await clock.advance(100);

    expect((await call).length).toBeGreaterThan(0);
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(2);
  });

  it("fails at once for a long Retry-After", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("rate-limited", { "Retry-After": "120" }));
    const error = await veraHubError(() => makeClient(api).categories());
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfter).toBe(120);
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(1);
  });

  it("says when to try a rate-limited reveal again", async () => {
    // Reveals have a lower limit of their own; its `Retry-After` can be up to a minute.
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes", answers.problem("rate-limited", { "Retry-After": "45" }));
    const error = await veraHubError(() => makeClient(api).reveal("c-1"));
    expect(error.kind).toBe("rateLimited");
    expect(error.problemCode).toBe("rate-limited");
    // The API's detail reaches the developer: a refused credential is limited the same way.
    expect(error.message).toContain(String(fixtureJson("problems/rate-limited")["detail"]));
    expect(error.retryAfter).toBe(45);
    expect(api.receivedOf("POST", "/v1/me/coupon-codes")).toHaveLength(1);
  });

  it("caps an absurd Retry-After at a day", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("rate-limited", { "Retry-After": "18446744073709551615" }));
    const error = await veraHubError(() => makeClient(api).categories());
    expect(error.retryAfter).toBe(86_400);
    expect(error.toString()).toContain("86400");
  });

  // `Retry-After` is whole seconds in the spec; another form is ignored, and the client waits by its
  // own backoff instead.
  it.each(["5.5", "-1", "Wed, 21 Oct 2026 07:28:00 GMT"])("ignores a Retry-After of %j", async (value) => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("rate-limited", { "Retry-After": value }));
    const clock = new ManualClock();
    const error = await veraHubError(() => drive(clock, makeClient(api, { clock }).categories()));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfter).toBeNull();
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(ATTEMPTS);
  });

  it("names no wait in an error without Retry-After", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("request-invalid"));
    expect((await veraHubError(() => makeClient(api).categories())).retryAfter).toBeNull();
  });

  it("fails with noConnection after retrying without a connection", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", () => {
      throw new ConnectionError("failed", "Failed to fetch");
    });
    const clock = new ManualClock();
    const error = await veraHubError(() => drive(clock, makeClient(api, { clock }).categories()));
    expect(error.kind).toBe("noConnection");
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(ATTEMPTS);
  });

  it("fails as unexpected when the transport fails in another way", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", () => {
      throw new TypeError("something else");
    });
    const error = await veraHubError(() => makeClient(api).categories());
    expect(error.kind).toBe("unexpected");
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(1);
  });

  it("is a VeraHubError an app can tell by instanceof and name", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("request-invalid"));
    const error = await veraHubError(() => makeClient(api).categories());
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(VeraHubError);
    expect(error.name).toBe("VeraHubError");
  });
});

describe("a reveal", () => {
  it.each([
    [201, true],
    [200, false],
  ])("reads the coupon code of a %d and whether it is new", async (status, created) => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes", { status, body: fixture(`responses/revealCoupon.${String(status)}`) });
    const result = await makeClient(api).reveal("c-1");
    if (result.type !== "revealed") {
      throw new Error(`expected revealed, got ${result.type}`);
    }
    expect(result.created).toBe(created);
    expect(result.couponCode.code).toBe("KAFFEE-3M8T-51RW");
    expect(result.couponCode.expiresAt).toEqual(date("2027-03-31T21:59:59.000Z"));
    expect(new URL(result.couponCode.clickOut.url).host).toBe("go.verahub.de");
    expect(result.couponCode.coupon.nextRevealAt).toEqual(date("2026-12-23T09:30:00.000Z"));
  });

  it("names the feed load of a listed coupon", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    api.on("POST", "/v1/me/coupon-codes", { status: 201, body: fixture("responses/revealCoupon.201") });
    const client = makeClient(api);
    const coupon = (await client.offers().loadNext())[1]?.coupons[0];
    if (coupon === undefined) {
      throw new Error("no coupon");
    }

    await client.reveal(coupon);
    await client.reveal(coupon.id);

    const bodies = api.receivedOf("POST", "/v1/me/coupon-codes").map(bodyOf);
    expect(bodies[0]).toEqual(fixtureJson("requests/revealCoupon"));
    expect(bodies[1]).toEqual({ couponId: coupon.id });
  });

  it("names the feed load of a copied coupon, and leaves out a feedId VeraHub would refuse", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    api.on("POST", "/v1/me/coupon-codes", { status: 201, body: fixture("responses/revealCoupon.201") });
    const client = makeClient(api);
    const coupon = (await client.offers().loadNext())[1]?.coupons[0];
    if (coupon === undefined) {
      throw new Error("no coupon");
    }

    await client.reveal(structuredClone(coupon));
    await client.reveal({ ...coupon, feedId: "" });
    await client.reveal({ ...coupon, feedId: "f".repeat(65) });

    const bodies = api.receivedOf("POST", "/v1/me/coupon-codes").map(bodyOf);
    expect(bodies).toEqual([fixtureJson("requests/revealCoupon"), { couponId: coupon.id }, { couponId: coupon.id }]);
  });

  it.each<[string, RevealUnavailableReason]>([
    ["sold-out", "soldOut"],
    ["quota-reached", "quotaReached"],
    ["not-available", "notAvailable"],
  ])("answers the problem %s as unavailable, %s", async (code, reason) => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes", answers.problem(code));
    expect(await makeClient(api).reveal("c-1")).toEqual({ type: "unavailable", reason });
  });

  it("answers an unknown conflict as unavailable, other", async () => {
    const api = new FakeAPI();
    api.on(
      "POST",
      "/v1/me/coupon-codes",
      answers.json({ type: "/problems/later", code: "later", title: "Conflict", status: 409 }, 409),
    );
    expect(await makeClient(api).reveal("c-1")).toEqual({ type: "unavailable", reason: "other" });
  });

  it("throws for a refusal code on another status than conflict", async () => {
    const api = new FakeAPI();
    api.on(
      "POST",
      "/v1/me/coupon-codes",
      answers.json({ type: "/problems/sold-out", code: "sold-out", title: "Bad Request", status: 400 }, 400),
    );
    expect((await veraHubError(() => makeClient(api).reveal("c-1"))).kind).toBe("unexpected");
  });

  it("throws couponNotFound for an unknown coupon", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes", answers.problem("coupon-not-found"));
    const client = makeClient(api);
    const error = await veraHubError(() => client.reveal("c-1"));
    expect(error.kind).toBe("couponNotFound");
    expect(error.status).toBe(422);
    // An id no coupon can have is not sent.
    for (const id of ["", "a".repeat(65), "e\u0301".repeat(40)]) {
      expect((await veraHubError(() => client.reveal(id))).kind).toBe("couponNotFound");
    }
    expect(api.receivedOf("POST", "/v1/me/coupon-codes")).toHaveLength(1);
  });
});
