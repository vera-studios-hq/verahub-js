import type { Offer } from "../models.ts";
import type { Clock } from "./clock.ts";
import { type FeedLoad, isExpired } from "./feeds.ts";
import type { Log } from "./log.ts";
import { randomId } from "./platform.ts";
import { formatDate } from "./wire.ts";

/** How long an offer must stay visible to count as viewed. */
export const VIEW_DURATION_MS = 1000;

/** An event as the events request carries it. */
export interface ClientEvent {
  readonly id: string;
  readonly name: string;
  readonly occurredAt: string;
  readonly properties: Readonly<Record<string, string>>;
}

interface Visible {
  readonly feed: FeedLoad;
  readonly timer: AbortController;
}

/**
 * Turns the app's visibility reports into offer views: an offer visible for one second is one view,
 * once per feed load and offer, and only with analytics consent.
 */
export class ViewTracker {
  private ended = false;
  private readonly visible = new Map<string, Visible>();
  /** The offers viewed, by the id of their feed load. */
  private readonly viewed = new Map<string, Set<string>>();
  /**
   * The feed loads this client listed, by id: an offer counts when its `feedId` is of one of them,
   * whether it is the object the client returned, a copy, or a detail's offer opened with that
   * feedId. The client knows when each was loaded; a feedId it did not list never counts.
   */
  private readonly listed = new Map<string, FeedLoad>();

  constructor(
    private analytics: boolean,
    private readonly clock: Clock,
    private readonly log: Log,
    private readonly onViewed: (event: ClientEvent, feed: FeedLoad) => void,
  ) {}

  /** Records a feed load this client listed; loads too old to count are forgotten. */
  recordListed(feed: FeedLoad): void {
    const now = this.clock.now();
    for (const [id, load] of this.listed) {
      if (isExpired(load, now)) {
        this.listed.delete(id);
        this.viewed.delete(id);
      }
    }
    this.listed.set(feed.id, feed);
  }

  becameVisible(offer: Offer): void {
    const feed = offer.feedId === null ? undefined : this.listed.get(offer.feedId);
    if (feed === undefined) {
      this.log.debug(`Offer ${offer.id} was not listed by this client; its visibility is not counted.`);
      return;
    }
    if (isExpired(feed, this.clock.now())) {
      this.log.debug(`Offer ${offer.id} is from a feed load over a day old; load the list again.`);
      return;
    }
    const key = keyOf(feed.id, offer.id);
    if (!this.analytics || this.ended || this.viewed.get(feed.id)?.has(offer.id) === true || this.visible.has(key)) {
      return;
    }
    const timer = new AbortController();
    const entry: Visible = { feed, timer };
    this.visible.set(key, entry);
    this.clock.sleep(VIEW_DURATION_MS, { signal: timer.signal }).then(
      () => this.elapsed(key, offer.id, entry),
      () => undefined,
    );
  }

  becameHidden(offer: Offer): void {
    if (offer.feedId === null) {
      return;
    }
    const key = keyOf(offer.feedId, offer.id);
    this.visible.get(key)?.timer.abort();
    this.visible.delete(key);
  }

  /** Without analytics consent, running timers stop and new reports are ignored. */
  setAnalytics(analytics: boolean): void {
    this.analytics = analytics;
    if (!analytics) {
      this.stopAll();
    }
  }

  end(): void {
    this.ended = true;
    this.stopAll();
  }

  private stopAll(): void {
    for (const entry of this.visible.values()) {
      entry.timer.abort();
    }
    this.visible.clear();
  }

  private elapsed(key: string, offerId: string, entry: Visible): void {
    if (this.visible.get(key) !== entry || !this.analytics || this.ended) {
      return;
    }
    this.visible.delete(key);
    const viewed = this.viewed.get(entry.feed.id) ?? new Set<string>();
    if (viewed.has(offerId)) {
      return;
    }
    viewed.add(offerId);
    this.viewed.set(entry.feed.id, viewed);
    this.log.debug(`Offer ${offerId} was viewed in feed ${entry.feed.id}.`);
    this.onViewed(
      {
        id: randomId(),
        name: "offerViewed",
        occurredAt: formatDate(this.clock.now()),
        properties: { offerId, feedId: entry.feed.id },
      },
      entry.feed,
    );
  }
}

function keyOf(feedId: string, offerId: string): string {
  return JSON.stringify([feedId, offerId]);
}
