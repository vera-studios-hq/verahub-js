import { describe, expect, it } from "vitest";

import { VeraHubClient } from "../src/client.ts";
import { VeraHubError } from "../src/errors.ts";
import { clientHeader, osFromUserAgent, quoted } from "../src/internal/platform.ts";
import {
  answers,
  date,
  eventually,
  FakeAPI,
  fixture,
  fixtureJson,
  header,
  lastPage,
  makeClient,
  offerPage,
  settle,
  TokenCallback,
  veraHubError,
} from "./support/support.ts";

const OFFER = "019a8f2e-3a02-7f18-a4b6-1d9c8e5f2a70";
const FEED = "AQEBmo8wHkR8CbKoXW8-nBonaSLSpIw-H6BbfSnkwGqR89K45Fc";

describe("the catalogue", () => {
  it("reads the offer list fixture", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    const offers = await makeClient(api).offers().loadNext();

    expect(offers).toHaveLength(4);
    const offer = offers[0];
    expect(offer?.id).toBe(OFFER);
    expect(offer?.brand.name).toBe("Alpenwerk");
    expect(offer?.brand.logo.url).toBe("https://media.verahub.io/images/SGkF4cIZ14_S38VuidZ6QA.webp");
    expect(offer?.brand.logoWide?.width).toBe(768);
    expect(offer?.subline).toBe("Für die ganze Familie");
    expect(offer?.images.tall.height).toBe(1440);
    expect(offer?.categories.map((category) => category.key)).toEqual(["sports-outdoors", "fashion"]);
    expect(offer?.coupons.map((coupon) => coupon.valueText)).toEqual(["25 %", "10 %"]);
    expect(offer?.coupons[0]?.id).toBe("019a8f2e-5b10-7a42-8c1d-6e2f9b3a7c05");
    expect(offer?.coupons[0]?.endsAt).toEqual(date("2027-03-31T21:59:59.000Z"));
    expect(offer?.coupons[0]?.nextRevealAt).toEqual(date("2026-12-23T09:30:00.000Z"));
    expect(offer?.coupons[0]?.clickOut.url).toBe("https://go.verahub.de/c/Z_5x3itlMvapTalKrIRGLVRHZb_y2YHV");
    expect(offer?.coupons[1]?.conditions).toBeNull();
    expect(offer?.coupons[1]?.nextRevealAt).toBeNull();
    expect(offer?.coupons.map((coupon) => coupon.revealsNewCode)).toEqual([false, true]);
    expect(offer?.feedId).toBe(FEED);
    // An offer without a subline, of a brand without a wide logo.
    expect(offers[1]?.subline).toBeNull();
    expect(offers[1]?.brand.logoWide).toBeNull();
  });

  it("reads the detail fixture and keeps the feed load", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    api.on("GET", `/v1/me/offers/${OFFER}`, answers.ok("responses/getOffer.200"));
    const client = makeClient(api);
    const [offer] = await client.offers().loadNext();
    if (offer === undefined) {
      throw new Error("no offer");
    }

    const detail = await client.offerDetail(offer);

    expect(detail.offer.title).toBe("25 % auf Wanderschuhe");
    expect(detail.offer.feedId).toBe(offer.feedId);
    // The detail names the feed load it was opened from, so opens trace back to the list.
    expect(api.receivedOf("GET", `/v1/me/offers/${OFFER}`)[0]?.query["feedId"]).toEqual([FEED]);
    expect(detail.offer.coupons.map((coupon) => coupon.id)).toEqual(offer.coupons.map((coupon) => coupon.id));
    expect(detail.offer.coupons[0]?.nextRevealAt).toEqual(date("2026-12-23T09:30:00.000Z"));
    const held = detail.couponCodes[0];
    expect(held?.code).toBe("ALPEN-7K4Q-92XD");
    expect(held?.coupon.id).toBe(detail.offer.coupons[0]?.id);
    expect(held?.offer.isListed).toBe(true);
  });

  it("opens a detail by id without a feed load", async () => {
    const api = new FakeAPI();
    api.on("GET", `/v1/me/offers/${OFFER}`, answers.ok("responses/getOffer.200"));
    const detail = await makeClient(api).offerDetail(OFFER);
    expect(detail.offer.feedId).toBeNull();
    expect(api.receivedOf("GET", `/v1/me/offers/${OFFER}`)[0]?.query["feedId"]).toBeUndefined();
  });

  it("opens a detail by id and feedId as from that feed load", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    api.on("GET", `/v1/me/offers/${OFFER}`, answers.ok("responses/getOffer.200"));
    const client = makeClient(api);
    const [listed] = await client.offers().loadNext();
    if (listed === undefined) {
      throw new Error("no offer");
    }
    // The app keeps only plain values between its list and its detail screen.
    const { id, feedId } = listed;

    const detail = await client.offerDetail(id, feedId);

    expect(detail.offer.feedId).toBe(FEED);
    expect(api.receivedOf("GET", `/v1/me/offers/${OFFER}`)[0]?.query["feedId"]).toEqual([FEED]);
    // The same offer as opened from the list itself.
    expect((await client.offerDetail(listed)).offer).toEqual(detail.offer);
    // And from a copy of the listed offer, as a state library may hand it on.
    expect((await client.offerDetail({ ...listed })).offer).toEqual(detail.offer);
  });

  it("leaves out an empty or overlong feedId", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    const client = makeClient(api);
    // VeraHub takes up to 64 code points: 40 "é" written as e and a combining accent are 80.
    const leftOut = [null, undefined, "", "a".repeat(65), "ä".repeat(65), "e\u0301".repeat(40), "\ud800"];
    for (const feedId of leftOut) {
      expect((await client.offerDetail("o-1", feedId)).offer.feedId).toBeNull();
    }
    const sent = ["a".repeat(64), "😀".repeat(64)];
    for (const feedId of sent) {
      expect((await client.offerDetail("o-1", feedId)).offer.feedId).toBe(feedId);
    }
    expect(api.receivedOf("GET", "/v1/me/offers/o-1").map((request) => request.query["feedId"])).toEqual([
      ...leftOut.map(() => undefined),
      ...sent.map((feedId) => [feedId]),
    ]);
  });

  it("reads the category fixture", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.ok("responses/listCategories.200"));
    const categories = await makeClient(api).categories();
    expect(categories[0]).toEqual({ key: "fashion", name: "Mode & Accessoires", offerCount: 2 });
    const items = fixtureJson("responses/listCategories.200")["items"];
    expect(categories).toHaveLength(Array.isArray(items) ? items.length : -1);
  });

  it("reads the coupon code fixtures", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/coupon-codes", lastPage("responses/listCouponCodes.200"));
    api.on(
      "GET",
      "/v1/me/coupon-codes/019a8f2e-7c41-7d30-9b5e-3f0c2a6d8e14",
      answers.ok("responses/getCouponCode.200"),
    );
    const client = makeClient(api);

    const couponCodes = await client.couponCodes().loadNext();
    const one = await client.couponCode("019a8f2e-7c41-7d30-9b5e-3f0c2a6d8e14");

    expect(couponCodes[0]).toEqual(one);
    expect(couponCodes.map((couponCode) => couponCode.isExpired)).toEqual([false, true]);
    expect(one.code).toBe("ALPEN-7K4Q-92XD");
    expect(one.revealedAt).toEqual(date("2026-11-23T09:30:00.000Z"));
    expect(one.expiresAt).toEqual(date("2027-03-31T21:59:59.000Z"));
    expect(one.isExpired).toBe(false);
    expect(one.clickOut.url).toBe("https://go.verahub.de/c/Z_5x3itlMvapTalKrIRGLVRHZb_y2YHV");
    expect(one.coupon.title).toBe("25 % auf Wanderschuhe");
    expect(one.coupon.nextRevealAt).toEqual(date("2026-12-23T09:30:00.000Z"));
    expect(one.offer.id).toBe(OFFER);
    expect(one.offer.isListed).toBe(true);
    expect(one.offer.brand.name).toBe("Alpenwerk");
  });

  it("answers couponCodeNotFound for a coupon code the user does not hold", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/coupon-codes/cc-1", answers.problem("coupon-code-not-found"));
    const client = makeClient(api);
    expect((await veraHubError(() => client.couponCode("cc-1"))).kind).toBe("couponCodeNotFound");
    // An id no coupon code can have is not sent.
    for (const id of ["", ".", "..", "a".repeat(65)]) {
      expect((await veraHubError(() => client.couponCode(id))).kind).toBe("couponCodeNotFound");
    }
    expect(api.received.filter((request) => request.path.startsWith("/v1/me/coupon-codes"))).toHaveLength(1);
  });

  it("names the user, the SDK, and the benefit kinds in every request", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", lastPage("responses/listOffers.200"));
    api.on("GET", "/v1/me/categories", answers.ok("responses/listCategories.200"));
    api.on("GET", "/v1/me/coupon-codes", lastPage("responses/listCouponCodes.200"));
    api.on("GET", "/v1/me/coupon-codes/cc-1", answers.ok("responses/getCouponCode.200"));
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    api.on("POST", "/v1/me/coupon-codes", { status: 201, body: fixture("responses/revealCoupon.201") });
    const client = makeClient(api, {
      userId: "u-48151623",
      token: new TokenCallback("t-a"),
      clientHeader: () =>
        clientHeader({
          sdk: `js/${VeraHubClient.sdkVersion}`,
          os: "ios/18.2",
          app: null,
          build: null,
          device: null,
          locale: "de-DE",
          tz: "Europe/Berlin",
        }),
    });

    await client.offers({ category: "fashion" }).loadNext();
    await client.categories();
    await client.couponCodes().loadNext();
    await client.couponCode("cc-1");
    await client.offerDetail("o-1");
    await client.reveal("c-1");
    client.updateConsent({ analytics: false, personalisation: false });
    await eventually("the consent change", () => api.receivedOf("PUT", "/v1/me/consent").length === 2);

    expect(api.received).toHaveLength(8);
    for (const call of api.received) {
      expect(header(call, "Authorization")).toBe("Bearer t-a");
      expect(header(call, "VeraHub-Expected-User")).toBe("u-48151623");
      expect(header(call, "VeraHub-Benefit-Kinds")).toBe("coupon");
      expect(call.query["benefitKinds"]).toBeUndefined();
      expect(header(call, "VeraHub-Client")).toBe(
        `sdk="js/${VeraHubClient.sdkVersion}", os="ios/18.2", locale="de-DE", tz="Europe/Berlin"`,
      );
    }
    expect(api.receivedOf("GET", "/v1/me/offers")[0]?.query["category"]).toEqual(["fashion"]);
    expect(api.receivedOf("POST", "/v1/me/coupon-codes")[0]?.query).toEqual({});
  });

  it("sends nothing from a client without benefit kinds", async () => {
    const api = new FakeAPI();
    const client = makeClient(api, { benefitKinds: [] });

    expect((await veraHubError(() => client.categories())).kind).toBe("misconfigured");
    expect((await veraHubError(() => client.reveal("c-1"))).kind).toBe("misconfigured");
    await settle();
    expect(api.received).toEqual([]);
  });

  it("writes client header values as ASCII strings of at most 128 characters", () => {
    expect(quoted('Zürich "x" \\')).toBe('"Z?rich \\"x\\" \\\\"');
    expect(quoted("a".repeat(200))).toHaveLength(130);
    expect(quoted("😀".repeat(200))).toHaveLength(130);
    expect(
      clientHeader({ sdk: "js/0.3.0", os: null, app: null, build: null, device: null, locale: "", tz: "UTC" }),
    ).toBe('sdk="js/0.3.0", tz="UTC"');
  });

  it("names the platform from the user agent, and the version only where it is truthful", () => {
    expect(
      osFromUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      ),
    ).toBe("ios/17.4.1");
    expect(osFromUserAgent("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15")).toBe("ios/18.0");
    expect(osFromUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0_1 like Mac OS X) AppleWebKit/605.1.15")).toBe(
      "ios/17.0.1",
    );
    expect(osFromUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2_0 like Mac OS X) AppleWebKit/605.1.15")).toBe(
      "ios/18.2",
    );
    expect(
      osFromUserAgent("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile"),
    ).toBe("android");
    expect(osFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe("macos");
    expect(osFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe("windows");
    expect(osFromUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36")).toBe("linux");
    expect(osFromUserAgent("Node.js/26")).toBeNull();
    expect(osFromUserAgent(null)).toBeNull();
  });

  it("follows the cursor and keeps the first page's feed load", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", (request) =>
      request.query["cursor"] === undefined
        ? offerPage(["o-1", "o-2"], "feed-a", "c-2")
        : offerPage(["o-3"], "feed-b", null),
    );
    const offers = makeClient(api).offers();

    const first = await offers.loadNext();
    expect(offers.isComplete).toBe(false);
    const second = await offers.loadNext();
    const third = await offers.loadNext();

    expect(first.map((offer) => offer.id)).toEqual(["o-1", "o-2"]);
    expect(second.map((offer) => offer.id)).toEqual(["o-3"]);
    expect(third).toEqual([]);
    expect(offers.isComplete).toBe(true);
    expect(offers.items.map((offer) => offer.id)).toEqual(["o-1", "o-2", "o-3"]);
    expect(new Set([...first, ...second].map((offer) => offer.feedId))).toEqual(new Set(["feed-a"]));
    expect(api.receivedOf("GET", "/v1/me/offers").map((request) => request.query["cursor"] ?? [])).toEqual([
      [],
      ["c-2"],
    ]);
  });

  it("asks for the chosen page size on every page of a list", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", (request) =>
      request.query["cursor"] === undefined
        ? offerPage(["o-1", "o-2"], "feed-a", "c-2")
        : offerPage(["o-3"], "feed-a", null),
    );
    api.on("GET", "/v1/me/coupon-codes", (request) => {
      const list = fixtureJson("responses/listCouponCodes.200");
      return answers.json(request.query["cursor"] === undefined ? { ...list, nextCursor: "h-2" } : list);
    });
    const client = makeClient(api);

    const offers = client.offers({ category: "fashion", pageSize: 2 });
    await offers.loadNext();
    await offers.loadNext();
    const couponCodes = client.couponCodes({ pageSize: 3 });
    await couponCodes.loadNext();
    await couponCodes.loadNext();

    expect(api.receivedOf("GET", "/v1/me/offers").map((request) => request.query["limit"])).toEqual([["2"], ["2"]]);
    expect(api.receivedOf("GET", "/v1/me/coupon-codes").map((request) => request.query["limit"])).toEqual([
      ["3"],
      ["3"],
    ]);
  });

  it("sends no limit without a page size", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", answers.ok("responses/listOffers.200"));
    api.on("GET", "/v1/me/coupon-codes", answers.ok("responses/listCouponCodes.200"));
    const client = makeClient(api);

    await client.offers().loadNext();
    await client.couponCodes().loadNext();

    expect(api.received.filter((request) => request.method === "GET").map((request) => request.query["limit"])).toEqual(
      [undefined, undefined],
    );
  });

  it.each([
    [0, "1"],
    [-3, "1"],
    [101, "100"],
    [Number.MAX_SAFE_INTEGER, "100"],
    [Number.POSITIVE_INFINITY, "100"],
    [2.7, "2"],
  ])("keeps a page size of %d in the API's range", async (pageSize, limit) => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", answers.ok("responses/listOffers.200"));
    api.on("GET", "/v1/me/coupon-codes", answers.ok("responses/listCouponCodes.200"));
    const client = makeClient(api);

    await client.offers({ pageSize }).loadNext();
    await client.couponCodes({ pageSize }).loadNext();

    expect(api.received.filter((request) => request.method === "GET").map((request) => request.query["limit"])).toEqual(
      [[limit], [limit]],
    );
  });

  it("returns each page once to concurrent loads", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", (request) => {
      const cursor = request.query["cursor"]?.[0];
      const index = cursor === undefined ? 1 : Number(cursor.slice(2));
      return offerPage([`o-${String(index)}`], "f", index < 3 ? `c-${String(index + 1)}` : null);
    });
    const offers = makeClient(api).offers();

    const pages = await Promise.all([offers.loadNext(), offers.loadNext(), offers.loadNext()]);

    expect(
      pages
        .flat()
        .map((offer) => offer.id)
        .toSorted(),
    ).toEqual(["o-1", "o-2", "o-3"]);
  });

  it("loads a failed page again on the next call", async () => {
    const api = new FakeAPI();
    let failures = 1;
    api.on("GET", "/v1/me/coupon-codes", () => {
      failures -= 1;
      return failures >= 0 ? answers.problem("request-invalid") : lastPage("responses/listCouponCodes.200");
    });
    const couponCodes = makeClient(api).couponCodes();
    await expect(couponCodes.loadNext()).rejects.toBeInstanceOf(VeraHubError);
    expect(await couponCodes.loadNext()).toHaveLength(2);
  });
});
