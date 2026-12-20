// The SDK in Chromium against a deployment, as a web app or a Capacitor web view uses it: every
// request is cross-origin, so each passes CORS with the VeraHub headers, and the send when the page
// goes to the background uses requests that outlive the page.

import { describe, expect, inject, it } from "vitest";

import { VeraHubClient } from "../../src/client.ts";
import { type Clock, systemClock } from "../../src/internal/clock.ts";
import { withDependencies } from "../../src/internal/dependencies.ts";
import { fetchTransport, type Transport } from "../../src/internal/transport.ts";
import type { Offer } from "../../src/models.ts";

const target = inject("deployment");

describe.runIf(target !== null)("in a browser against a deployment", () => {
  it("lists, opens, reveals, and sends the consent and a view", async () => {
    if (target === null) {
      return;
    }
    const lines: string[] = [];
    const sent: { method: string; url: string; keepalive: boolean }[] = [];
    const send = fetchTransport();
    const transport: Transport = (request) => {
      sent.push({ method: request.method, url: request.url, keepalive: request.keepalive });
      return send(request);
    };
    // The periodic send never comes, so only the send when the page is hidden can deliver the view.
    const clock: Clock = {
      now: () => systemClock.now(),
      sleep: (ms, options = {}) =>
        options.background === true ? new Promise<void>(() => undefined) : systemClock.sleep(ms, options),
    };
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
        { logSink: (level, line) => lines.push(`${level} ${line}`), transport, clock },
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
      // A code report, a POST whose preflight names the VeraHub headers on a route of its own.
      if (result.type !== "revealed") {
        throw new Error("The reveal gave no coupon code");
      }
      const report = await client.reportCouponCode(result.couponCode, "SDK browser test; please ignore.");
      expect(report.type).toBe("reported");

      // The consent the client sent at its start, and a view sent as the page goes to the background.
      await expect.poll(() => lines.some((line) => line.includes("PUT /v1/me/consent: 200"))).toBe(true);
      client.offerBecameVisible(offer);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const events = (): { method: string; keepalive: boolean }[] =>
        sent
          .filter((request) => request.url.endsWith("/v1/me/events"))
          .map(({ method, keepalive }) => ({ method, keepalive }));
      expect(events()).toEqual([]);
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      try {
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        Reflect.deleteProperty(document, "visibilityState");
      }
      await expect
        .poll(() => lines.some((line) => line.includes("POST /v1/me/events: 204")), { timeout: 10_000 })
        .toBe(true);
      expect(events().length).toBeGreaterThanOrEqual(1);
      expect(events().every((request) => request.method === "POST" && request.keepalive)).toBe(true);
      expect(lines.filter((line) => line.startsWith("error"))).toEqual([]);
    } finally {
      client.signOut();
    }
  });
});
