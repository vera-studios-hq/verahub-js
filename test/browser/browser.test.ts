// The SDK in Chromium against a deployment, as a web app or a Capacitor web view uses it: every
// request is cross-origin, so each passes CORS with the VeraHub headers, and the send when the page
// goes to the background uses requests that outlive the page.

import { describe, expect, inject, it } from "vitest";

import { VeraHubClient } from "../../src/client.ts";
import { withDependencies } from "../../src/internal/dependencies.ts";
import type { Offer } from "../../src/models.ts";

const target = inject("deployment");

describe.runIf(target !== null)("in a browser against a deployment", () => {
  it("lists, opens, reveals, and sends the consent and a view", async () => {
    if (target === null) {
      return;
    }
    const lines: string[] = [];
    const background = { send: (): void => undefined };
    const client = new VeraHubClient(
      withDependencies(
        {
          environment: { baseUrl: target.url },
          userId: target.userId,
          benefitKinds: ["coupon"],
          consent: { analytics: true, personalisation: false },
          token: () => Promise.resolve(target.token),
          logLevel: "info",
        },
        {
          logSink: (level, line) => lines.push(`${level} ${line}`),
          observeBackground: (onBackground) => {
            background.send = onBackground;
            return () => undefined;
          },
        },
      ),
    );
    try {
      expect(await client.categories()).not.toEqual([]);
      const offers: Offer[] = await client.offers().loadNext();
      const offer = offers.find((candidate) => candidate.coupons.length > 0);
      if (offer === undefined) {
        throw new Error("The test catalogue has no offer with a coupon");
      }
      expect((await client.offerDetail(offer)).offer.id).toBe(offer.id);
      const coupon = offer.coupons[0];
      if (coupon === undefined) {
        throw new Error("no coupon");
      }
      const result = await client.reveal(coupon);
      expect(result).toMatchObject({ type: "revealed", created: true });
      expect(await client.couponCodes().loadNext()).toHaveLength(1);

      // The consent the client sent at its start, and a view sent as the page goes to the background.
      await expect.poll(() => lines.some((line) => line.includes("PUT /v1/me/consent: 200"))).toBe(true);
      client.offerBecameVisible(offer);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      background.send();
      await expect
        .poll(() => lines.some((line) => line.includes("POST /v1/me/events: 204")), { timeout: 10_000 })
        .toBe(true);
      expect(lines.filter((line) => line.startsWith("error"))).toEqual([]);
    } finally {
      client.signOut();
    }
  });
});
