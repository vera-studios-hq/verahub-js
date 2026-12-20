import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { VeraHubClient } from "../../src/client.ts";
import { VeraHubEnvironment } from "../../src/environment.ts";
import { VeraHubError } from "../../src/errors.ts";
import type { CouponCode, Offer } from "../../src/models.ts";
import { veraHubError } from "../support/support.ts";
import { deleteUser, deployment, runUser, token } from "./deployment.ts";

/** Fixed end users of the test app, for the tests that reveal nothing, so runs do not create new ones. */
const userA = "sdk-test-a";
const userB = "sdk-test-b";

/** The publisher spec the SDK is built against. */
const committedSpec = JSON.parse(readFileSync(resolve("spec/publisher.json"), "utf8")) as {
  paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
};

function client(userId: string, callback: (userId: string) => Promise<string> = token): VeraHubClient {
  return new VeraHubClient({
    environment: VeraHubEnvironment.custom(deployment.url),
    userId,
    benefitKinds: ["coupon"],
    consent: { analytics: true, personalisation: true },
    token: callback,
  });
}

/**
 * Runs `body`, and passes with a note when the deployment answers `501` for a route whose `501` the
 * spec still documents: it is not built there yet. Once the spec drops it, a `501` fails.
 */
async function whereBuilt(method: string, path: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (error) {
    if (!(error instanceof VeraHubError) || error.status !== 501) {
      throw error;
    }
    if (committedSpec.paths[path]?.[method.toLowerCase()]?.responses?.["501"] === undefined) {
      throw new Error(`${method} ${path} answered 501, which the spec does not document`, { cause: error });
    }
    // oxlint-disable-next-line no-console -- the note the run shows for a route not built yet
    console.log(`◇ ${method} ${path} is not built on ${deployment.url} yet (501); not tested.`);
  }
}

/**
 * A report of a code the new user holds: stored once, then refused for 24 hours, which the coupon
 * code shows. Dev and the sandbox store reports without notifying anyone.
 */
async function reportACode(walker: VeraHubClient, couponCodeId: string): Promise<void> {
  const before = await walker.couponCode(couponCodeId);
  expect(before.codeReport?.isAllowed).toBe(true);
  const result = await walker.reportCouponCode(before, "  SDK test run: the code works; please ignore.  ");
  if (result.type !== "reported") {
    throw new Error(`The first report of ${couponCodeId} answered ${JSON.stringify(result)}`);
  }
  expect(result.report.couponCodeId).toBe(couponCodeId);
  expect(result.report.comment).toBe("SDK test run: the code works; please ignore.");
  const after = await walker.couponCode(couponCodeId);
  expect(after.codeReport).toEqual({ isAllowed: false, nextReportAt: result.report.nextReportAt });
  expect(await walker.reportCouponCode(couponCodeId)).toEqual({
    type: "alreadyReported",
    nextReportAt: result.report.nextReportAt,
  });
}

function paths(spec: unknown): string {
  return JSON.stringify(typeof spec === "object" && spec !== null && "paths" in spec ? spec.paths : null);
}

async function all<Item>(list: { isComplete: boolean; loadNext: () => Promise<Item[]> }): Promise<Item[]> {
  const items: Item[] = [];
  while (!list.isComplete) {
    items.push(...(await list.loadNext()));
  }
  return items;
}

// Tests in a file run one after the other unless they ask otherwise.
describe.runIf(deployment.configured)("against a deployment", () => {
  it("serves the spec these fixtures came from", async () => {
    const served: unknown = await (await fetch(`${deployment.url}/v1/openapi.json`)).json();
    expect(served).toHaveProperty("paths");
    if (paths(served) !== paths(committedSpec)) {
      // oxlint-disable-next-line no-console -- a note, not a failure: a deployment may be ahead
      console.log("◇ The deployment serves another spec than spec/publisher.json; sync it to build against it.");
    }
  });

  it("accepts the consent and offer views", async () => {
    // A client with consent sends it at the start; a view needs a listed offer and a second, so the
    // events request is checked by sending what the pipeline would.
    const tokenOfA = await token(userA);
    const headers = {
      Authorization: `Bearer ${tokenOfA}`,
      "VeraHub-Expected-User": userA,
      "VeraHub-Benefit-Kinds": "coupon",
      "Content-Type": "application/json",
    };
    const consent = await fetch(`${deployment.url}/v1/me/consent`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ analytics: true, personalisation: false }),
    });
    expect(consent.status).toBe(200);
    const events = await fetch(`${deployment.url}/v1/me/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sentAt: new Date().toISOString(),
        events: [
          {
            id: crypto.randomUUID(),
            name: "offerViewed",
            occurredAt: new Date(Date.now() - 2000).toISOString(),
            properties: { offerId: "019a8f2e-3a02-7f18-a4b6-1d9c8e5f2a70", feedId: "sdk-test-feed" },
          },
        ],
      }),
    });
    expect(events.status).toBe(204);
  });

  it("refuses a token of another user", async () => {
    const tokenOfA = await token(userA);
    const other = client(userB, () => Promise.resolve(tokenOfA));
    try {
      await whereBuilt("GET", "/v1/me/categories", async () => {
        const error = await veraHubError(() => other.categories());
        if (error.status === 501) {
          throw error;
        }
        expect(error.kind).toBe("userMismatch");
      });
    } finally {
      other.signOut();
    }
  });

  it("answers a token of no deployment as misconfigured", async () => {
    const wrong = client(userA, () => Promise.resolve("not-a-token"));
    try {
      const error = await veraHubError(() => wrong.categories());
      expect(error.kind).toBe("misconfigured");
      expect(error.requestId).not.toBeNull();
    } finally {
      wrong.signOut();
    }
  });

  /**
   * The seeded test catalogue, as an app walks it: categories, every page of offers, an offer's
   * detail from the list and by id, a reveal of each of its coupons, and the coupon codes. The user
   * is new and has no country, so every coupon gives a new code, and the app's default country
   * decides the offers. Their deletion ends the walk, also when it fails.
   */
  it("lets the catalogue be browsed and a coupon revealed", async () => {
    const user = runUser();
    const walker = client(user);
    try {
      await walkTheCatalogue(walker);
    } catch (error) {
      walker.signOut();
      await deleteUser(user).catch(() => undefined);
      throw error;
    }
    await deleteUser(user);
    // The client holds a token, so this asks nothing of the token callback, which would make the
    // user again.
    await whereBuilt("GET", "/v1/me/categories", async () => {
      const error = await veraHubError(() => walker.categories());
      if (error.status === 501) {
        throw error;
      }
      expect(error.kind).toBe("userDeleted");
    });
    walker.signOut();
  });
});

async function walkTheCatalogue(walker: VeraHubClient): Promise<void> {
  await whereBuilt("GET", "/v1/me/categories", async () => {
    expect(await walker.categories()).not.toEqual([]);
  });
  await whereBuilt("GET", "/v1/me/offers", async () => {
    const offers: Offer[] = await all(walker.offers());
    expect(offers).not.toEqual([]);
    expect(new Set(offers.map((offer) => offer.id)).size).toBe(offers.length);
    expect(new Set(offers.map((offer) => offer.feedId)).size).toBe(1);
    const offer = offers.find((candidate) => candidate.coupons.length > 0);
    if (offer === undefined) {
      throw new Error("The test catalogue has no offer with a coupon");
    }
    await whereBuilt("GET", "/v1/me/offers/{offerId}", async () => {
      const detail = await walker.offerDetail(offer);
      expect(detail.offer.id).toBe(offer.id);
      expect(detail.offer.feedId).toBe(offer.feedId);
      expect((await walker.offerDetail(offer.id)).offer.id).toBe(offer.id);
      expect((await walker.offerDetail(offer.id, offer.feedId)).offer.feedId).toBe(offer.feedId);
    });
    const held = new Set<string>();
    await whereBuilt("POST", "/v1/me/coupon-codes", async () => {
      for (const coupon of offer.coupons) {
        const result = await walker.reveal(coupon);
        if (result.type !== "revealed" || !result.created) {
          throw new Error(`The first reveal of ${coupon.id} for a new user answered ${JSON.stringify(result)}`);
        }
        const { couponCode } = result;
        expect(couponCode.coupon.id).toBe(coupon.id);
        expect(couponCode.offer.id).toBe(offer.id);
        expect(couponCode.code).not.toBe("");
        held.add(couponCode.id);
        // A second reveal gives no new code: the same one.
        const again = await walker.reveal(coupon);
        expect(again).toMatchObject({ type: "revealed", created: false, couponCode: { id: couponCode.id } });
        expect((await walker.couponCode(couponCode.id)).id).toBe(couponCode.id);
      }
      expect(held.size).toBeGreaterThan(0);
      const detail = await walker.offerDetail(offer);
      expect(new Set(detail.couponCodes.map((couponCode) => couponCode.id))).toEqual(held);
    });
    await whereBuilt("GET", "/v1/me/coupon-codes", async () => {
      const couponCodes: CouponCode[] = await all(walker.couponCodes());
      expect(new Set(couponCodes.map((couponCode) => couponCode.id))).toEqual(held);
    });
    const [reported] = [...held].toSorted();
    if (reported !== undefined) {
      await whereBuilt("POST", "/v1/me/coupon-codes/{couponCodeId}/reports", () => reportACode(walker, reported));
    }
  });
}
