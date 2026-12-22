import { describe, expect, it } from "vitest";

import {
  answers,
  bodyOf,
  eventually,
  FakeAPI,
  fixtureJson,
  Gate,
  makeClient,
  ManualClock,
  offerPage,
  settle,
  veraHubError,
} from "./support/support.ts";

describe("ids", () => {
  it.each(["", ".", "..", "x".repeat(65), "\ud800"])(
    "answers offerNotFound without a request for the id %j",
    async (id) => {
      const api = new FakeAPI();
      const client = makeClient(api);
      expect((await veraHubError(() => client.offerDetail(id))).kind).toBe("offerNotFound");
      expect(api.received.every((request) => request.path === "/v1/me/consent")).toBe(true);
    },
  );

  it("counts an id's length in code points", async () => {
    // One grapheme, and 65 UTF-16 units: the spec's `maxLength` counts code points.
    const longest = `😀${"\u0301".repeat(63)}`;
    const api = new FakeAPI();
    api.on("GET", `/v1/me/offers/${longest}`, answers.ok("responses/getOffer.200"));
    const client = makeClient(api);

    await client.offerDetail(longest);
    const error = await veraHubError(() => client.offerDetail(`${longest}\u0301`));

    expect(error.kind).toBe("offerNotFound");
    // The message quotes the id's first 64 code points only.
    expect(error.message.split("\u0301")).toHaveLength(64);
    const paths = api.received.map((request) => request.rawPath).filter((path) => path !== "/v1/me/consent");
    expect(paths).toEqual([`/v1/me/offers/%F0%9F%98%80${"%CC%81".repeat(63)}`]);
  });

  it("sends an id as one path segment", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/../coupon-codes?x", answers.ok("responses/getOffer.200"));
    const client = makeClient(api);
    await client.offerDetail("../coupon-codes?x").catch(() => undefined);
    await client.offerDetail("a/b%2F").catch(() => undefined);
    await client.couponCode("b/../c").catch(() => undefined);
    const paths = api.received.map((request) => request.rawPath).filter((path) => path !== "/v1/me/consent");
    expect(paths).toEqual([
      "/v1/me/offers/..%2Fcoupon-codes%3Fx",
      "/v1/me/offers/a%2Fb%252F",
      "/v1/me/coupon-codes/b%2F..%2Fc",
    ]);
  });
});

function offerList(change: (offer: Record<string, unknown>) => unknown[]): Record<string, unknown> {
  const { nextCursor: _, ...list } = fixtureJson("responses/listOffers.200");
  const items = list["items"] as Record<string, unknown>[];
  return { ...list, items: change({ ...items[0] }) };
}

describe("a category", () => {
  it("with half a surrogate pair is VeraHub's to refuse, not a URIError", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", answers.problem("request-invalid"));
    const error = await veraHubError(() => makeClient(api).offers({ category: "pets\ud800" }).loadNext());
    expect(error.kind).toBe("unexpected");
    expect(error.status).toBe(400);
    expect(api.receivedOf("GET", "/v1/me/offers")[0]?.query["category"]).toEqual(["pets\ufffd"]);
    // No category has such a key, so the request breaks the spec on purpose.
    expect(api.violations.splice(0)).toHaveLength(1);
  });

  it("that untyped JavaScript passes as a number is VeraHub's to refuse, not a TypeError", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", answers.problem("request-invalid"));
    const error = await veraHubError(() =>
      makeClient(api)
        .offers({ category: 5 as unknown as string })
        .loadNext(),
    );
    expect(error.status).toBe(400);
    expect(api.receivedOf("GET", "/v1/me/offers")[0]?.query["category"]).toEqual(["5"]);
  });
});

describe("lenient lists", () => {
  it("skips an unreadable offer and shows the others", async () => {
    const api = new FakeAPI();
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => {
          const { title: _, ...broken } = offer;
          return [{ ...broken, id: "broken" }, offer];
        }),
      ),
    );
    const offers = await makeClient(api).offers().loadNext();
    expect(offers.map((offer) => offer.id)).toEqual(["019a8f2e-3a02-7f18-a4b6-1d9c8e5f2a70"]);
  });

  it("skips an unreadable coupon and shows the offer", async () => {
    const api = new FakeAPI();
    let keptId: unknown;
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => {
          const coupons = offer["coupons"] as Record<string, unknown>[];
          const { clickOut: _, ...broken } = coupons[0] ?? {};
          keptId = coupons[1]?.["id"];
          return [{ ...offer, coupons: [broken, coupons[1]] }];
        }),
      ),
    );
    const [loaded] = await makeClient(api).offers().loadNext();
    expect(loaded?.coupons.map((coupon) => coupon.id)).toEqual([keptId]);
  });

  it.each([
    ["is waiting for one", undefined, "2027-01-01T00:00:00.000Z", [false]],
    ["is not", undefined, undefined, [true]],
    ["is not, and it is null", null, undefined, [true]],
    ["is not, but it is stated", false, undefined, [false]],
    ["is not, and it is unreadable", "yes", undefined, []],
  ])("takes a missing revealsNewCode from whether the user waits: %s", async (_, stated, nextRevealAt, expected) => {
    const api = new FakeAPI();
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => {
          const [first] = offer["coupons"] as Record<string, unknown>[];
          return [{ ...offer, coupons: [{ ...first, nextRevealAt, revealsNewCode: stated }] }];
        }),
      ),
    );
    const [loaded] = await makeClient(api).offers().loadNext();
    expect(loaded?.coupons.map((coupon) => coupon.revealsNewCode)).toEqual(expected);
  });

  it("leaves out an unreadable optional image", async () => {
    const api = new FakeAPI();
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => [
          { ...offer, brand: { ...(offer["brand"] as object), logoWide: { url: 5, width: 768, height: 256 } } },
        ]),
      ),
    );
    const [loaded] = await makeClient(api).offers().loadNext();
    expect(loaded?.brand.logoWide).toBeNull();
    expect(loaded?.brand.logo.width).toBe(512);
  });

  it.each([
    ["a data URL of an image", "data:image/png;base64,AA==", true],
    ["a data URL of something else", "data:text/html,x", false],
    ["another scheme", "javascript:alert(1)", false],
  ])("takes as an image's address: %s", async (_, url, isTaken) => {
    const api = new FakeAPI();
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => [
          { ...offer, brand: { ...(offer["brand"] as object), logoWide: { url, width: 768, height: 256 } } },
        ]),
      ),
    );
    const [loaded] = await makeClient(api).offers().loadNext();
    expect(loaded?.brand.logoWide?.url).toBe(isTaken ? url : undefined);
  });

  it("skips a coupon whose click-out is a data URL", async () => {
    const api = new FakeAPI();
    api.on(
      "GET",
      "/v1/me/offers",
      answers.json(
        offerList((offer) => {
          const [first] = offer["coupons"] as Record<string, unknown>[];
          return [{ ...offer, coupons: [{ ...first, clickOut: { url: "data:image/png;base64,AA==" } }] }];
        }),
      ),
    );
    const [loaded] = await makeClient(api).offers().loadNext();
    expect(loaded?.coupons).toEqual([]);
  });

  it("fails as unexpected for an answer that is not a list", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", { status: 200, body: "<html>" });
    expect((await veraHubError(() => makeClient(api).offers().loadNext())).kind).toBe("unexpected");
  });
});

describe("expired lists", () => {
  it("end with listExpired when VeraHub cannot continue the cursor", async () => {
    const api = new FakeAPI();
    const first = { ...fixtureJson("responses/listCouponCodes.200"), nextCursor: "c-2" };
    api.on("GET", "/v1/me/coupon-codes", (request) =>
      request.query["cursor"] === undefined ? answers.json(first) : answers.problem("cursor-invalid"),
    );
    const couponCodes = makeClient(api).couponCodes();
    expect(await couponCodes.loadNext()).toHaveLength(2);

    expect((await veraHubError(() => couponCodes.loadNext())).kind).toBe("listExpired");
    expect((await veraHubError(() => couponCodes.loadNext())).kind).toBe("listExpired");
    expect(couponCodes.isComplete).toBe(false);
    expect(api.receivedOf("GET", "/v1/me/coupon-codes")).toHaveLength(2);
  });

  it("are unexpected when a first page is cursor-invalid", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/coupon-codes", answers.problem("cursor-invalid"));
    expect((await veraHubError(() => makeClient(api).couponCodes().loadNext())).kind).toBe("unexpected");
  });
});

/** A client with one feed load of two offers, on a manual clock. */
async function feedClient(
  api: FakeAPI,
): Promise<
  { clock: ManualClock; offers: Awaited<ReturnType<typeof load>> } & { client: ReturnType<typeof makeClient> }
> {
  const clock = new ManualClock();
  api.on("GET", "/v1/me/offers", offerPage(["o-1", "o-2"], "feed-1", null));
  const client = makeClient(api, { clock, consent: { analytics: true, personalisation: false } });
  const offers = await load(client);
  return { clock, client, offers };
}

async function load(client: ReturnType<typeof makeClient>): Promise<import("../src/models.ts").Offer[]> {
  return client.offers().loadNext();
}

async function pass(clock: ManualClock, seconds: number): Promise<void> {
  for (let left = seconds * 1000; left > 0; left -= 500) {
    await clock.advance(Math.min(left, 500));
  }
}

function sentViews(api: FakeAPI): unknown[] {
  return api.receivedOf("POST", "/v1/me/events").flatMap((request) => bodyOf(request)["events"] as unknown[]);
}

describe("consent withdrawal", () => {
  it("never sends views queued before a withdrawal, also when consent returns", async () => {
    const api = new FakeAPI();
    const { clock, client, offers } = await feedClient(api);
    client.offerBecameVisible(offers[0]!);
    await eventually("the timers", () => clock.waiting >= 2);
    await pass(clock, 1.5);

    client.updateConsent({ analytics: false, personalisation: false });
    client.updateConsent({ analytics: true, personalisation: false });
    await pass(clock, 10);

    expect(sentViews(api)).toEqual([]);
  });

  it("stops a batch being retried at a withdrawal, also when consent returns", async () => {
    const api = new FakeAPI();
    const gate = new Gate();
    let calls = 0;
    api.on("POST", "/v1/me/events", async () => {
      calls += 1;
      if (calls === 1) {
        await gate.wait();
        return answers.problem("internal-server-error");
      }
      return answers.noContent;
    });
    const { clock, client, offers } = await feedClient(api);
    client.offerBecameVisible(offers[0]!);
    await eventually("the timers", () => clock.waiting >= 2);
    await pass(clock, 6);
    await eventually("the first send", () => calls === 1);

    client.updateConsent({ analytics: false, personalisation: false });
    client.updateConsent({ analytics: true, personalisation: false });
    gate.open();
    await pass(clock, 40);

    expect(calls).toBe(1);
  });
});

describe("feed age", () => {
  it("does not count an offer of a feed load over a day old", async () => {
    const api = new FakeAPI();
    const { clock, client, offers } = await feedClient(api);
    await eventually("the periodic send", () => clock.waiting >= 1);
    await clock.advance(23 * 3600 * 1000);
    await settle();

    client.offerBecameVisible(offers[0]!);
    await pass(clock, 10);
    expect(sentViews(api)).toEqual([]);
  });

  it("drops a queued view whose feed load ages out", async () => {
    const api = new FakeAPI();
    let failing = true;
    api.on("POST", "/v1/me/events", () => (failing ? answers.problem("internal-server-error") : answers.noContent));
    const { clock, client, offers } = await feedClient(api);
    client.offerBecameVisible(offers[0]!);
    await eventually("the timers", () => clock.waiting >= 2);
    await pass(clock, 8);
    await eventually("a failed send", () => api.receivedOf("POST", "/v1/me/events").length > 0);
    const failedSends = api.receivedOf("POST", "/v1/me/events").length;

    failing = false;
    await clock.advance(23 * 3600 * 1000);
    await pass(clock, 10);

    expect(api.receivedOf("POST", "/v1/me/events")).toHaveLength(failedSends);
  });
});
