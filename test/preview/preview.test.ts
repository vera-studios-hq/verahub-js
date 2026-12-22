import { describe, expect, it } from "vitest";

import type { Clock } from "../../src/internal/clock.ts";
import { withDependencies } from "../../src/internal/dependencies.ts";
import { VeraHubPreviewServer, type VeraHubPreviewServerOptions } from "../../src/preview/index.ts";
import { eventually, veraHubError } from "../support/support.ts";

/** A clock whose waits take no real time: each one moves its time on by the wait. */
class RunawayClock implements Clock {
  readonly waits: number[] = [];

  constructor(private offset = 0) {}

  now(): number {
    return Date.now() + this.offset;
  }

  async sleep(ms: number): Promise<void> {
    this.offset += Math.max(0, ms);
    this.waits.push(ms);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function preview(options: Partial<VeraHubPreviewServerOptions> = {}, clock?: Clock): VeraHubPreviewServer {
  const all: VeraHubPreviewServerOptions = { benefitKinds: ["coupon"], latency: 0, ...options };
  return new VeraHubPreviewServer(clock === undefined ? all : withDependencies(all, { clock }));
}

async function firstOffer(server: VeraHubPreviewServer): Promise<import("../../src/models.ts").Offer> {
  const [offer] = await server.client.offers().loadNext();
  if (offer === undefined) {
    throw new Error("no sample offer");
  }
  return offer;
}

describe("the preview", () => {
  it("acts for the preview user", () => {
    expect(preview().client.userId).toBe("preview-user");
  });

  it("shows the sample offers and categories without a backend", async () => {
    const { client } = preview();
    const offers = await client.offers().loadNext();
    expect(offers.map((offer) => offer.brand.name)).toEqual(["Alpenwerk", "Kaffeestube Nord", "Grünhof", "Fadenlauf"]);
    const categories = await client.categories();
    expect(categories[0]?.key).toBe("fashion");
    for (const { key, offerCount } of categories) {
      const filtered = await client.offers({ category: key }).loadNext();
      expect(filtered.map((offer) => offer.id)).toEqual(
        offers.filter((offer) => offer.categories.some((category) => category.key === key)).map((offer) => offer.id),
      );
      expect(filtered).toHaveLength(offerCount);
    }
    const detail = await client.offerDetail(offers[0]!);
    expect(detail.offer.coupons).toHaveLength(2);
    expect(detail.couponCodes).toHaveLength(1);
  });

  it("opens every sample offer and reveals every sample coupon", async () => {
    const { client } = preview();
    for (const offer of await client.offers().loadNext()) {
      const { feedId: _, ...listed } = offer;
      expect((await client.offerDetail(offer)).offer).toMatchObject(listed);
      for (const coupon of offer.coupons) {
        const result = await client.reveal(coupon);
        if (result.type !== "revealed") {
          throw new Error(`expected a code, got ${result.type}`);
        }
        expect(result.couponCode.coupon.id).toBe(coupon.id);
        expect(result.couponCode.offer.id).toBe(offer.id);
        expect((await client.offerDetail(offer)).couponCodes).toContainEqual(result.couponCode);
      }
    }
  });

  it("pages the sample offers", async () => {
    const list = preview().client.offers({ pageSize: 3 });
    expect(await list.loadNext()).toHaveLength(3);
    expect(list.isComplete).toBe(false);
    expect(await list.loadNext()).toHaveLength(1);
    expect(list.isComplete).toBe(true);
  });

  it("gives a new code with a waiting period", async () => {
    const { client } = preview();
    const offer = (await client.offers().loadNext())[1]!;
    expect(offer.coupons[0]?.nextRevealAt).toBeNull();

    const first = await client.reveal(offer.coupons[0]!);
    if (first.type !== "revealed" || !first.created) {
      throw new Error(`expected a new code, got ${JSON.stringify(first)}`);
    }
    const { nextRevealAt } = first.couponCode.coupon;
    expect(nextRevealAt?.getTime()).toBeGreaterThan(Date.now());
    expect((await client.offerDetail(offer)).offer.coupons[0]?.nextRevealAt).toEqual(nextRevealAt);
    expect(await client.reveal(offer.coupons[0]!)).toEqual({ ...first, created: false });
  });

  it("shows an expired code whose coupon gives a new one, once", async () => {
    const { client } = preview();
    const expired = (await client.couponCodes().loadNext())[1]!;
    expect(expired.isExpired).toBe(true);
    expect(expired.expiresAt!.getTime()).toBeLessThan(Date.now());
    expect(expired.codeReport).toEqual({ isAllowed: false, nextReportAt: null });
    expect(await client.reportCouponCode(expired)).toEqual({ type: "expired" });
    expect(expired.coupon).toMatchObject({ nextRevealAt: null, revealsNewCode: true });

    const next = await client.reveal(expired.coupon.id);
    if (next.type !== "revealed" || !next.created) {
      throw new Error(`expected a new code, got ${JSON.stringify(next)}`);
    }
    expect(next.couponCode.isExpired).toBe(false);
    expect(next.couponCode.coupon.revealsNewCode).toBe(false);
    expect(next.couponCode.coupon.nextRevealAt?.getTime()).toBeGreaterThan(Date.now());
    const { offer, couponCodes } = await client.offerDetail(expired.offer.id);
    expect(couponCodes.map((couponCode) => couponCode.id)).toEqual([next.couponCode.id, expired.id]);
    expect(couponCodes[1]?.coupon).toEqual(next.couponCode.coupon);
    expect(offer.coupons[0]).toMatchObject({
      nextRevealAt: next.couponCode.coupon.nextRevealAt,
      revealsNewCode: false,
    });
    expect(await client.reveal(expired.coupon.id)).toEqual({ ...next, created: false });
  });

  it("says before a reveal whether it gives a new code", async () => {
    const { client } = preview();
    const said = async () =>
      (await client.offers().loadNext()).map((offer) =>
        offer.coupons.map((coupon) => [coupon.revealsNewCode, coupon.nextRevealAt !== null]),
      );
    // Held with a waiting period, not held; not held; held and expired, with a new one ready; not held.
    expect(await said()).toEqual([
      [
        [false, true],
        [true, false],
      ],
      [[true, false]],
      [[true, false]],
      [[true, false]],
    ]);
    for (const offer of await client.offers().loadNext()) {
      for (const coupon of offer.coupons) {
        expect(await client.reveal(coupon)).toMatchObject({ created: coupon.revealsNewCode });
      }
    }
    // Now each is held: for good, or until its waiting period ends.
    expect(await said()).toEqual([
      [
        [false, true],
        [false, false],
      ],
      [[false, true]],
      [[false, true]],
      [[false, false]],
    ]);
  });

  it("pages the sample lists by the chosen page size", async () => {
    const { client } = preview();
    const [offer] = await client.offers({ pageSize: 1 }).loadNext();
    await client.reveal(offer!.coupons[1]!);

    const couponCodes = client.couponCodes({ pageSize: 1 });
    const first = await couponCodes.loadNext();
    expect(couponCodes.isComplete).toBe(false);
    const second = await couponCodes.loadNext();
    expect(couponCodes.isComplete).toBe(false);
    const third = await couponCodes.loadNext();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(third).toHaveLength(1);
    expect(couponCodes.isComplete).toBe(true);
    expect(first[0]?.coupon.id).toBe(offer!.coupons[1]!.id);
    expect(second[0]?.coupon.id).toBe(offer!.coupons[0]!.id);
    expect(await client.couponCodes().loadNext()).toHaveLength(3);
  });

  it("gives codes that are visibly fake", async () => {
    const couponCodes = await preview().client.couponCodes().loadNext();
    expect(couponCodes).toHaveLength(2);
    expect(couponCodes.every((couponCode) => couponCode.code.startsWith("PREVIEW-"))).toBe(true);
  });

  it("gives a new code once and then the same one", async () => {
    const server = preview();
    const { client } = server;
    const offer = await firstOffer(server);
    const notHeld = offer.coupons[1]!;

    const first = await client.reveal(notHeld);
    if (first.type !== "revealed" || !first.created) {
      throw new Error(`expected a new code, got ${JSON.stringify(first)}`);
    }
    const { couponCode } = first;
    expect(couponCode.code.startsWith("PREVIEW-")).toBe(true);
    expect(couponCode.coupon.id).toBe(notHeld.id);
    expect(couponCode.coupon.title).toBe("10 % auf alles");
    // A code that is the user's for good: no new one comes, before the reveal or after it.
    expect(couponCode.coupon.nextRevealAt).toBeNull();
    expect((await client.offerDetail(offer)).offer.coupons[1]?.nextRevealAt).toBeNull();
    expect(await client.reveal(notHeld)).toEqual({ type: "revealed", couponCode, created: false });
    expect((await client.couponCodes().loadNext())[0]).toEqual(couponCode);
    expect(await client.couponCode(couponCode.id)).toEqual(couponCode);
    expect((await client.offerDetail(offer)).couponCodes).toHaveLength(2);
  });

  it("answers the held code for a held coupon with a waiting period", async () => {
    const server = preview();
    const { client } = server;
    const offer = await firstOffer(server);
    const [held] = await client.couponCodes().loadNext();
    // The sample: the first coupon is held, and a new code comes when its waiting period ends.
    expect(held?.coupon.id).toBe(offer.coupons[0]?.id);
    const nextRevealAt = offer.coupons[0]?.nextRevealAt;
    expect(nextRevealAt?.getTime()).toBeGreaterThan(Date.now());
    expect(held?.coupon.nextRevealAt).toEqual(nextRevealAt);

    expect(await client.reveal(offer.coupons[0]!)).toEqual({ type: "revealed", couponCode: held, created: false });
    expect(await client.couponCodes().loadNext()).toHaveLength(2);
  });

  it("answers an unknown coupon or coupon code as not found", async () => {
    const { client } = preview();
    expect((await veraHubError(() => client.reveal("nope"))).kind).toBe("couponNotFound");
    expect((await veraHubError(() => client.couponCode("nope"))).kind).toBe("couponCodeNotFound");
    expect((await veraHubError(() => client.offerDetail("nope"))).kind).toBe("offerNotFound");
  });

  it("fails without benefit kinds as the client does", async () => {
    const { client } = preview({ benefitKinds: [] });
    expect((await veraHubError(() => client.categories())).kind).toBe("misconfigured");
  });

  it("can answer reveals as unavailable and still gives a held code", async () => {
    const server = preview({ reveal: { type: "unavailable", reason: "soldOut" } });
    const offer = await firstOffer(server);
    expect(await server.client.reveal(offer.coupons[1]!)).toEqual({ type: "unavailable", reason: "soldOut" });
    // As on a deployment, the user who holds a code of a sold-out coupon gets that code.
    const [held] = await server.client.couponCodes().loadNext();
    expect(await server.client.reveal(offer.coupons[0]!)).toEqual({
      type: "revealed",
      couponCode: held,
      created: false,
    });
  });

  it("can answer a reason the SDK does not know", async () => {
    const server = preview({ reveal: { type: "unavailable", reason: "other" } });
    const offer = await firstOffer(server);
    expect(await server.client.reveal(offer.coupons[1]!)).toEqual({ type: "unavailable", reason: "other" });
  });

  it("keeps the sample's coupons and codes current when the preview runs later", async () => {
    // A preview that starts in 2028, after the sample's own dates.
    const clock = new RunawayClock(1_831_629_600_000 - Date.now());
    const server = preview({ consent: { analytics: false, personalisation: false } }, clock);
    const now = clock.now();
    const offer = await firstOffer(server);
    expect(offer.coupons.every((coupon) => coupon.endsAt === null || coupon.endsAt.getTime() > now)).toBe(true);
    const [held] = await server.client.couponCodes().loadNext();
    expect(held?.expiresAt?.getTime()).toBeGreaterThan(now);
    expect(held?.coupon.endsAt?.getTime()).toBeGreaterThan(now);
    expect(held?.isExpired).toBe(false);
    const revealed = await server.client.reveal(offer.coupons[1]!);
    expect(revealed.type === "revealed" ? revealed.couponCode.expiresAt?.getTime() : 0).toBeGreaterThan(now);
  });

  it("can rate-limit reveals", async () => {
    const server = preview({ reveal: { type: "rateLimited", retryAfter: 42 } });
    const offer = await firstOffer(server);
    const error = await veraHubError(() => server.client.reveal(offer.coupons[1]!));
    expect(error.kind).toBe("rateLimited");
    expect(error.status).toBe(429);
    expect(error.problemCode).toBe("rate-limited");
    expect(error.retryAfter).toBe(42);
    expect(await server.client.couponCodes().loadNext()).toHaveLength(2);
  });

  it("waits out a short rate limit before the reveal rejects", async () => {
    const clock = new RunawayClock();
    const server = preview({ reveal: { type: "rateLimited", retryAfter: 2.5 } }, clock);
    const offer = await firstOffer(server);
    const error = await veraHubError(() => server.client.reveal(offer.coupons[1]!));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfter).toBe(3);
    expect(clock.waits.filter((wait) => wait === 3000)).toHaveLength(2);
  });

  it.each([
    [Number.NaN, 1],
    [Number.NEGATIVE_INFINITY, 1],
    [-5, 1],
    [0, 1],
    [Number.POSITIVE_INFINITY, 86_400],
    [1e300, 86_400],
  ])("keeps a Retry-After of %d in the API's range", async (retryAfter, expected) => {
    const server = preview({ reveal: { type: "rateLimited", retryAfter } }, new RunawayClock());
    const offer = await firstOffer(server);
    const error = await veraHubError(() => server.client.reveal(offer.coupons[1]!));
    expect(error.kind).toBe("rateLimited");
    expect(error.retryAfter).toBe(expected);
  });

  it("records the views the client sends", async () => {
    const server = preview({ consent: { analytics: true, personalisation: false } }, new RunawayClock());
    const offer = await firstOffer(server);
    server.client.offerBecameVisible(offer);
    await eventually("the view", () => server.sentViews.length > 0, 5000);
    expect(server.sentViews.map((view) => view.offerId)).toEqual([offer.id]);
    server.client.signOut();
  });

  it("shows every image without a network, in the size it states", async () => {
    const { client } = preview();
    const offers = await client.offers().loadNext();
    const codes = await client.couponCodes().loadNext();
    const revealed = await client.reveal(offers[1]!.coupons[0]!);
    const brands = [...offers, ...codes.map((code) => code.offer)].map((entry) => entry.brand);
    if (revealed.type === "revealed") {
      brands.push(revealed.couponCode.offer.brand);
    }
    const images = [
      ...offers.flatMap(({ images: { wide, square, tall } }) => [wide, square, tall]),
      ...brands.flatMap(({ logo, logoWide }) => (logoWide === null ? [logo] : [logo, logoWide])),
    ];
    expect(images.length).toBeGreaterThan(20);
    for (const { url, width, height } of images) {
      const response = await fetch(url);
      expect(response.headers.get("content-type")).toBe("image/png");
      const png = new DataView(await response.arrayBuffer());
      // A PNG's header: its signature, then the width and height at bytes 16 and 20.
      expect(png.getUint32(0)).toBe(0x89504e47);
      expect([png.getUint32(16), png.getUint32(20)]).toEqual([width, height]);
    }
  });

  it("answers a code report once a day, as a deployment does", async () => {
    const server = preview();
    const { client } = server;
    const [held] = await client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    expect(held.codeReport?.isAllowed).toBe(true);

    const result = await client.reportCouponCode(held, "  Not valid at checkout. ");
    if (result.type !== "reported") {
      throw new Error(`expected reported, got ${result.type}`);
    }
    const { report } = result;
    expect(report.couponCodeId).toBe(held.id);
    expect(report.comment).toBe("Not valid at checkout.");
    expect(report.nextReportAt.getTime() - report.createdAt.getTime()).toBe(24 * 3600 * 1000);

    const after = await client.couponCode(held.id);
    expect(after.codeReport).toEqual({ isAllowed: false, nextReportAt: report.nextReportAt });
    expect(await client.reportCouponCode(held)).toEqual({ type: "alreadyReported", nextReportAt: report.nextReportAt });

    const offer = await firstOffer(server);
    const revealed = await client.reveal(offer.coupons[1]!);
    if (revealed.type !== "revealed") {
      throw new Error("expected a new code");
    }
    expect((await client.reportCouponCode(revealed.couponCode)).type).toBe("reported");
    expect((await veraHubError(() => client.reportCouponCode("nope"))).kind).toBe("couponCodeNotFound");
  });

  it("can refuse a report for a reason the SDK does not know", async () => {
    const server = preview({ report: { type: "refusedAtReport", refusal: "notAllowed" } });
    const { client } = server;
    const [held] = await client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    expect(held.codeReport).toEqual({ isAllowed: true, nextReportAt: null });
    const revealed = await client.reveal((await firstOffer(server)).coupons[1]!);
    if (revealed.type !== "revealed") {
      throw new Error("expected a new code");
    }
    expect(revealed.couponCode.codeReport).toEqual({ isAllowed: true, nextReportAt: null });

    expect(await client.reportCouponCode(held, "Not valid.")).toEqual({ type: "notAllowed" });
    expect(await client.reportCouponCode(revealed.couponCode)).toEqual({ type: "notAllowed" });

    // Nothing was stored, so the code still says it can be reported.
    expect((await client.couponCode(held.id)).codeReport).toEqual({ isAllowed: true, nextReportAt: null });
    expect(await client.reportCouponCode(held)).toEqual({ type: "notAllowed" });
    client.signOut();
  });

  it("can find a code expired since the screen loaded it", async () => {
    const clock = new RunawayClock();
    const server = preview({ report: { type: "refusedAtReport", refusal: "expired" } }, clock);
    const { client } = server;
    const [held] = await client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    expect(held.isExpired).toBe(false);
    expect(held.codeReport).toEqual({ isAllowed: true, nextReportAt: null });
    const offer = await firstOffer(server);
    const revealed = await client.reveal(offer.coupons[1]!);
    if (revealed.type !== "revealed") {
      throw new Error("expected a new code");
    }
    expect(revealed.couponCode.isExpired).toBe(false);

    expect(await client.reportCouponCode(held)).toEqual({ type: "expired" });

    // The reported code now shows as expired; the other stays current until it is reported.
    const after = await client.couponCode(held.id);
    expect(after.isExpired).toBe(true);
    expect(after.expiresAt!.getTime()).toBeLessThanOrEqual(clock.now());
    expect(after.codeReport).toEqual({ isAllowed: false, nextReportAt: null });
    expect((await client.couponCode(revealed.couponCode.id)).isExpired).toBe(false);
    expect(await client.reportCouponCode(held)).toEqual({ type: "expired" });
    expect(await client.reportCouponCode(revealed.couponCode)).toEqual({ type: "expired" });
    // As on a deployment, the held code answers a reveal of its coupon, expired or not.
    expect(await client.reveal(offer.coupons[0]!)).toEqual({ type: "revealed", couponCode: after, created: false });
    client.signOut();
  });

  it("can show codes as not allowed to report", async () => {
    const server = preview({ report: { type: "notAllowed" } });
    const { client } = server;
    const [held] = await client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    expect(held.codeReport).toEqual({ isAllowed: false, nextReportAt: null });
    expect(held.isExpired).toBe(false);
    const revealed = await client.reveal((await firstOffer(server)).coupons[1]!);
    if (revealed.type !== "revealed") {
      throw new Error("expected a new code");
    }
    expect(revealed.couponCode.codeReport).toEqual({ isAllowed: false, nextReportAt: null });

    expect(await client.reportCouponCode(held)).toEqual({ type: "notAllowed" });
    expect(await client.reportCouponCode(revealed.couponCode)).toEqual({ type: "notAllowed" });
    client.signOut();
  });

  it("can show codes expired", async () => {
    const clock = new RunawayClock();
    const server = preview({ report: { type: "expired" } }, clock);
    const { client } = server;
    const [held, past] = await client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    expect(past?.expiresAt).toEqual(new Date("2026-11-15T22:59:59.000Z"));
    expect(held.isExpired).toBe(true);
    expect(held.expiresAt!.getTime()).toBeLessThanOrEqual(clock.now());
    expect(held.codeReport).toEqual({ isAllowed: false, nextReportAt: null });
    const offer = await firstOffer(server);
    const revealed = await client.reveal(offer.coupons[1]!);
    if (revealed.type !== "revealed") {
      throw new Error("expected a new code");
    }
    // A deployment never gives an expired code, so a new one is current and can be reported.
    expect(revealed.couponCode.isExpired).toBe(false);
    expect(revealed.couponCode.codeReport).toEqual({ isAllowed: true, nextReportAt: null });

    expect(await client.reportCouponCode(held)).toEqual({ type: "expired" });
    expect((await client.reportCouponCode(revealed.couponCode)).type).toBe("reported");
    // As on a deployment, a held code answers a reveal of its coupon, expired or not.
    expect(await client.reveal(offer.coupons[0]!)).toEqual({ type: "revealed", couponCode: held, created: false });
    client.signOut();
  });

  it("lets a reported code be reported again after a day", async () => {
    const clock = new RunawayClock();
    const server = preview({ consent: { analytics: false, personalisation: false } }, clock);
    const [held] = await server.client.couponCodes().loadNext();
    if (held === undefined) {
      throw new Error("no sample coupon code");
    }
    const first = await server.client.reportCouponCode(held);

    await clock.sleep(24 * 3600 * 1000);

    expect((await server.client.couponCode(held.id)).codeReport).toEqual({ isAllowed: true, nextReportAt: null });
    const second = await server.client.reportCouponCode(held);
    if (first.type !== "reported" || second.type !== "reported") {
      throw new Error("expected two stored reports");
    }
    expect(second.report.nextReportAt.getTime()).toBeGreaterThan(first.report.nextReportAt.getTime());
    server.client.signOut();
  });
});
