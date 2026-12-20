import { describe, expect, it } from "vitest";

import type { VeraHubClient } from "../src/client.ts";
import type { Consent, Offer } from "../src/models.ts";
import {
  answers,
  bodyOf,
  eventually,
  FakeAPI,
  fixtureJson,
  makeClient,
  ManualClock,
  offerPage,
  TokenCallback,
  veraHubError,
} from "./support/support.ts";

let feeds = 0;

/** A client with offers loaded from one feed load, on a manual clock. */
class ViewHarness {
  readonly clock = new ManualClock();
  readonly client: VeraHubClient;
  readonly background = { goToBackground: (): void => undefined };

  constructor(
    readonly api: FakeAPI = new FakeAPI(),
    consent: Consent = { analytics: true, personalisation: false },
  ) {
    api.on("GET", "/v1/me/offers", () => {
      feeds += 1;
      return offerPage(["o-1", "o-2"], `feed-${String(feeds)}`, null);
    });
    this.client = makeClient(api, { consent, clock: this.clock, background: this.background });
  }

  async feed(): Promise<[Offer, Offer]> {
    const [first, second] = await this.client.offers().loadNext();
    if (first === undefined || second === undefined) {
      throw new Error("the feed has fewer than two offers");
    }
    return [first, second];
  }

  get sentViews(): unknown[] {
    return this.api.receivedOf("POST", "/v1/me/events").flatMap((request) => {
      const events = bodyOf(request)["events"];
      return Array.isArray(events) ? events.map((event: { properties: unknown }) => event.properties) : [];
    });
  }

  /** Moves time on in steps, letting the client's timers run between them. */
  async pass(seconds: number): Promise<void> {
    for (let left = seconds * 1000; left > 0; left -= 500) {
      await this.clock.advance(Math.min(left, 500));
    }
  }

  /** Moves time on in steps until the fake API has received `count` of `method path`. */
  async passUntilReceived(count: number, method: string, path: string): Promise<void> {
    for (let steps = 0; this.api.receivedOf(method, path).length < count && steps < 200; steps++) {
      await this.clock.advance(500);
    }
  }

  /** Waits until every timer the client started has reached its sleep. */
  async timersWaiting(count: number): Promise<void> {
    await eventually(`${String(count)} timers`, () => this.clock.waiting >= count);
  }
}

function consentBodies(api: FakeAPI, key: string): unknown[] {
  return api.receivedOf("PUT", "/v1/me/consent").map((request) => bodyOf(request)[key]);
}

describe("offer views", () => {
  it("sends no view of an offer scrolled past in under a second", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();

    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(0.5);
    harness.client.offerBecameHidden(offer);
    await harness.pass(10);

    expect(harness.sentViews).toEqual([]);
  });

  it("sends exactly one view per feed load of an offer that stays", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();

    for (let round = 0; round < 3; round++) {
      harness.client.offerBecameVisible(offer);
      await harness.timersWaiting(1);
      await harness.pass(1.5);
      harness.client.offerBecameHidden(offer);
    }
    await harness.pass(6);

    expect(harness.sentViews).toEqual([{ offerId: "o-1", feedId: offer.feedId }]);

    // A new feed load counts the offer once more.
    const [reloaded] = await harness.feed();
    harness.client.offerBecameVisible(reloaded);
    await harness.timersWaiting(2);
    await harness.pass(6);
    expect(harness.sentViews).toEqual([
      { offerId: "o-1", feedId: offer.feedId },
      { offerId: "o-1", feedId: reloaded.feedId },
    ]);
  });

  it("sends an events request shaped as the spec's example", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(6);

    const request = harness.api.receivedOf("POST", "/v1/me/events")[0];
    if (request === undefined) {
      throw new Error("no events request");
    }
    const example = fixtureJson("requests/sendEvents");
    const body = bodyOf(request);
    expect(Object.keys(body).toSorted()).toEqual(Object.keys(example).toSorted());
    const [event] = body["events"] as Record<string, unknown>[];
    const [exampleEvent] = example["events"] as Record<string, unknown>[];
    expect(Object.keys(event ?? {}).toSorted()).toEqual(Object.keys(exampleEvent ?? {}).toSorted());
    expect(event?.["name"]).toBe("offerViewed");
    expect(Object.keys(event?.["properties"] ?? {}).toSorted()).toEqual(["feedId", "offerId"]);
    expect(Number.isNaN(Date.parse(String(event?.["occurredAt"])))).toBe(false);
  });

  it("lets no view leave the device without analytics consent", async () => {
    const harness = new ViewHarness(new FakeAPI(), { analytics: false, personalisation: true });
    const offers = await harness.feed();

    offers.forEach((offer) => harness.client.offerBecameVisible(offer));
    await harness.pass(20);

    expect(harness.api.receivedOf("POST", "/v1/me/events")).toEqual([]);
    expect(consentBodies(harness.api, "analytics")).toEqual([false]);
  });

  it("drops views not yet sent when consent is withdrawn", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(1.5);

    harness.client.updateConsent({ analytics: false, personalisation: false });
    await harness.pass(10);

    expect(harness.api.receivedOf("POST", "/v1/me/events")).toEqual([]);
    expect(consentBodies(harness.api, "analytics").at(-1)).toBe(false);
  });

  it("sends the consent at the start and on each change only", async () => {
    const harness = new ViewHarness();
    await eventually("the consent at start", () => harness.api.receivedOf("PUT", "/v1/me/consent").length === 1);
    harness.client.updateConsent({ analytics: true, personalisation: false });
    harness.client.updateConsent({ analytics: true, personalisation: true });
    await harness.pass(11);

    const sent = harness.api
      .receivedOf("PUT", "/v1/me/consent")
      .map((request) => Object.keys(bodyOf(request)).toSorted());
    expect(sent).toEqual([
      ["analytics", "personalisation"],
      ["analytics", "personalisation"],
    ]);
    expect(consentBodies(harness.api, "personalisation").at(-1)).toBe(true);
  });

  it("holds views until the consent was sent", async () => {
    const api = new FakeAPI();
    let consentFails = true;
    api.on("PUT", "/v1/me/consent", () =>
      consentFails ? answers.problem("internal-server-error") : answers.ok("responses/replaceConsent.200"),
    );
    const harness = new ViewHarness(api);
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(12);
    expect(harness.sentViews).toEqual([]);

    consentFails = false;
    await harness.pass(30);
    expect(harness.sentViews).toHaveLength(1);
  });

  it("stamps sentAt at each attempt and drops a batch that keeps failing", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/events", answers.problem("internal-server-error"));
    const harness = new ViewHarness(api);
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(40);

    const attempts = api.receivedOf("POST", "/v1/me/events");
    // Three sends of the batch, each retried by the session three times.
    expect(attempts).toHaveLength(9);
    const stamps = attempts.map((request) => bodyOf(request)["sentAt"]);
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  it("does not count offers not taken from a list", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    const harness = new ViewHarness(api);
    const { offer } = await harness.client.offerDetail("o-1");
    harness.client.offerBecameVisible(offer);
    await harness.pass(10);
    expect(harness.sentViews).toEqual([]);
  });

  it("does not count offers opened by id and feedId", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    const harness = new ViewHarness(api);
    const { offer } = await harness.client.offerDetail("o-1", "feed-1");
    harness.client.offerBecameVisible(offer);
    await harness.pass(10);
    expect(harness.sentViews).toEqual([]);
  });

  it("counts a copy of a listed offer, as state libraries and caches hand it on", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    const copy = JSON.parse(JSON.stringify(offer)) as Offer;
    harness.client.offerBecameVisible(copy);
    await harness.timersWaiting(2);
    await harness.pass(6);
    harness.client.offerBecameHidden(copy);
    harness.client.offerBecameVisible(offer);
    await harness.pass(6);
    expect(harness.sentViews).toEqual([{ offerId: "o-1", feedId: offer.feedId }]);
  });

  it("counts a detail's offer opened with the feedId of a load this client listed, once with its copies", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    const harness = new ViewHarness(api);
    const [listed] = await harness.feed();
    const { offer } = await harness.client.offerDetail("o-1", listed.feedId);
    expect(offer.feedId).toBe(listed.feedId);

    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.pass(6);
    harness.client.offerBecameHidden(offer);
    harness.client.offerBecameVisible(structuredClone(offer));
    await harness.pass(6);

    expect(harness.sentViews).toEqual([{ offerId: offer.id, feedId: listed.feedId }]);
  });

  it("does not count views reported to another client than the one that listed the offer", async () => {
    const harness = new ViewHarness();
    const other = new ViewHarness();
    const [offer] = await harness.feed();
    other.client.offerBecameVisible(offer);
    await other.pass(10);
    expect(other.sentViews).toEqual([]);
  });

  it("does not count a copy of an offer whose feed load this client did not list", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible({ ...offer, feedId: "feed-of-another-client" });
    await harness.pass(10);
    expect(harness.sentViews).toEqual([]);
  });

  it("drops views and timers when the client signs out", async () => {
    const harness = new ViewHarness();
    const [first, second] = await harness.feed();
    harness.client.offerBecameVisible(first);
    await harness.timersWaiting(2);
    await harness.pass(1.5);
    harness.client.offerBecameVisible(second);
    harness.client.signOut();
    await harness.pass(10);
    expect(harness.sentViews).toEqual([]);
  });

  it("sends the queue at once, with requests that outlive the page, when the app goes to the background", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.clock.advance(1000);
    expect(harness.sentViews).toEqual([]);

    harness.background.goToBackground();
    await eventually("the send", () => harness.sentViews.length === 1);
    expect(harness.api.receivedOf("POST", "/v1/me/events")[0]?.keepalive).toBe(true);
    // Every send outlives the page, so one under way when the user closes it still arrives.
    expect(harness.api.receivedOf("PUT", "/v1/me/consent")[0]?.keepalive).toBe(true);
  });

  it("sends a paused consent when the app goes to the background", async () => {
    const api = new FakeAPI();
    let consentFails = true;
    api.on("PUT", "/v1/me/consent", () =>
      consentFails
        ? answers.problem("rate-limited", { "Retry-After": "12" })
        : answers.ok("responses/replaceConsent.200"),
    );
    const harness = new ViewHarness(api);
    await eventually("the first consent", () => api.receivedOf("PUT", "/v1/me/consent").length === 1);
    // The pause is over, and the next periodic send is not due yet.
    await harness.pass(13);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(1);
    consentFails = false;

    harness.background.goToBackground();

    await eventually("the consent sent", () => api.receivedOf("PUT", "/v1/me/consent").length === 2);
    expect(api.receivedOf("PUT", "/v1/me/consent")[1]?.keepalive).toBe(true);
  });

  it("stops observing the background when the client signs out", async () => {
    const harness = new ViewHarness();
    const [offer] = await harness.feed();
    harness.client.offerBecameVisible(offer);
    await harness.timersWaiting(2);
    await harness.clock.advance(1000);
    harness.client.signOut();
    harness.background.goToBackground();
    await harness.pass(10);
    expect(harness.sentViews).toEqual([]);
  });
});

/** What the client's own sends do when something changes or fails while they are under way. */
/** A view of the first offer, queued and sent by the periodic send. */
async function viewQueued(harness: ViewHarness): Promise<void> {
  const [offer] = await harness.feed();
  harness.client.offerBecameVisible(offer);
  await harness.timersWaiting(2);
  await harness.pass(1.5);
}

describe("background sends", () => {
  const withdrawn = { analytics: false, personalisation: false };

  it("stop retrying a send under way when consent is withdrawn", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/events", answers.problem("internal-server-error"));
    const harness = new ViewHarness(api);
    await viewQueued(harness);
    await harness.passUntilReceived(1, "POST", "/v1/me/events");

    harness.client.updateConsent(withdrawn);
    await harness.pass(30);

    expect(api.receivedOf("POST", "/v1/me/events")).toHaveLength(1);
    expect(consentBodies(api, "analytics").at(-1)).toBe(false);
  });

  it("stop retrying a send under way when the client signs out", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/events", answers.problem("internal-server-error"));
    const harness = new ViewHarness(api);
    await viewQueued(harness);
    await harness.passUntilReceived(1, "POST", "/v1/me/events");

    harness.client.signOut();
    await harness.pass(30);

    expect(api.receivedOf("POST", "/v1/me/events")).toHaveLength(1);
  });

  it("end a call being retried as signed out when the client signs out", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/categories", answers.problem("internal-server-error"));
    const clock = new ManualClock();
    const client = makeClient(api, { clock });
    const call = client.categories();
    call.catch(() => undefined);
    await eventually(
      "the first attempt",
      () => api.receivedOf("GET", "/v1/me/categories").length === 1 && clock.waiting >= 2,
    );

    client.signOut();
    await clock.advance(5000);

    expect((await veraHubError(() => call)).kind).toBe("signedOut");
    expect(api.receivedOf("GET", "/v1/me/categories")).toHaveLength(1);
  });

  it("replace a consent being retried with a newer one", async () => {
    const api = new FakeAPI();
    let puts = 0;
    api.on("PUT", "/v1/me/consent", () => {
      puts += 1;
      return puts === 1 ? answers.problem("internal-server-error") : answers.ok("responses/replaceConsent.200");
    });
    const harness = new ViewHarness(api);
    await eventually("the first consent", () => api.receivedOf("PUT", "/v1/me/consent").length === 1);

    harness.client.updateConsent({ analytics: true, personalisation: true });
    await harness.pass(3);

    // The old consent is not sent again, and the new one is sent without a pause.
    expect(consentBodies(api, "personalisation")).toEqual([false, true]);
  });

  it("pause longer after each failure", async () => {
    const api = new FakeAPI();
    api.on("PUT", "/v1/me/consent", answers.problem("internal-server-error"));
    const harness = new ViewHarness(api);
    await eventually("the first consent", () => api.receivedOf("PUT", "/v1/me/consent").length > 0);

    // Each round is three attempts of the session; the second round waits 10 seconds, not 5.
    await harness.pass(16);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(6);
    await harness.pass(10);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(9);
  });

  it("ask for a token VeraHub refuses again only after growing pauses", async () => {
    const api = new FakeAPI();
    api.on("PUT", "/v1/me/consent", answers.problem("user-token-invalid"));
    const token = new TokenCallback("t-1");
    const clock = new ManualClock();
    const client = makeClient(api, { clock, token });
    await eventually("the first consent", () => api.receivedOf("PUT", "/v1/me/consent").length > 0);

    for (let step = 0; step < 24; step++) {
      await clock.advance(500);
    }

    // At the start, after 5 seconds, and after 15 more; not every 5 seconds.
    expect(token.calls).toBe(2);
    client.signOut();
  });

  it("pause after a callback value that cannot be a token", async () => {
    const api = new FakeAPI();
    const token = new TokenCallback("t-1\n");
    const clock = new ManualClock();
    const client = makeClient(api, { clock, token });
    await eventually("the first callback call", () => token.calls === 1);

    for (let step = 0; step < 24; step++) {
      await clock.advance(500);
    }

    // At the start, after 5 seconds, and after 15 more, as after a refused token.
    expect(token.calls).toBe(2);
    expect(api.received).toEqual([]);
    client.signOut();
  });

  it("pause after the callback fails", async () => {
    const api = new FakeAPI();
    let calls = 0;
    const clock = new ManualClock();
    const client = makeClient(api, {
      clock,
      token: () => {
        calls += 1;
        return Promise.reject(new Error("backend down"));
      },
    });
    await eventually("the first callback call", () => calls === 1);

    for (let step = 0; step < 24; step++) {
      await clock.advance(500);
    }

    // Not every 5 seconds: at the start, after 5 seconds, and after 15 more.
    expect(calls).toBe(2);
    client.signOut();
  });

  it("keep a Retry-After longer than the pause", async () => {
    const api = new FakeAPI();
    api.on("PUT", "/v1/me/consent", answers.problem("rate-limited", { "Retry-After": "30" }));
    const harness = new ViewHarness(api);
    await eventually("the first consent", () => api.receivedOf("PUT", "/v1/me/consent").length > 0);

    await harness.pass(25);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(1);
    await harness.pass(15);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(2);
  });

  it("stop after a refused consent until the consent changes", async () => {
    const api = new FakeAPI();
    let refused = true;
    api.on("PUT", "/v1/me/consent", () =>
      refused ? answers.problem("user-not-found") : answers.ok("responses/replaceConsent.200"),
    );
    const harness = new ViewHarness(api);
    const [first, second] = await harness.feed();
    harness.client.offerBecameVisible(first);
    await harness.timersWaiting(2);
    await harness.pass(60);
    expect(api.receivedOf("PUT", "/v1/me/consent")).toHaveLength(1);
    expect(harness.sentViews).toEqual([]);

    refused = false;
    harness.client.updateConsent({ analytics: true, personalisation: true });
    await eventually("the consent to be sent again", () => api.receivedOf("PUT", "/v1/me/consent").length === 2);
    harness.client.offerBecameVisible(second);
    await harness.timersWaiting(1);
    await harness.pass(10);

    // The view from while the sends were stopped is gone; the one after is sent.
    expect(harness.sentViews).toEqual([{ offerId: "o-2", feedId: second.feedId }]);
  });

  it("stop after refused views and drop them", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/events", answers.problem("request-invalid"));
    const harness = new ViewHarness(api);
    const [first, second] = await harness.feed();
    harness.client.offerBecameVisible(first);
    await harness.timersWaiting(2);
    await harness.pass(10);
    harness.client.offerBecameVisible(second);
    await harness.timersWaiting(1);
    await harness.pass(60);

    expect(api.receivedOf("POST", "/v1/me/events")).toHaveLength(1);
  });
});
