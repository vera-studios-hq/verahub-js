import type { Offer } from "../models.ts";
import type { Clock } from "./clock.ts";
import { type FeedLoad, feedOf, isExpired } from "./feeds.ts";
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
  private readonly viewed = new Set<string>();
  /**
   * The feed loads this client listed, by id, so a copy of a listed offer, which has no feed load
   * beside it (src/internal/feeds.ts), still counts: apps keep offers in state and caches that copy.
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
      }
    }
    this.listed.set(feed.id, feed);
  }

  becameVisible(offer: Offer): void {
    // The offer's own feed load decides: one of unknown time, such as a detail opened with an
    // app-passed feedId, never counts. Only a copy, which has none, is looked up by its feedId.
    const feed = feedOf(offer) ?? (offer.feedId === null ? null : (this.listed.get(offer.feedId) ?? null));
    if (feed === null || feed.loadedAt === null) {
      this.log.debug(`Offer ${offer.id} was not listed by this client; its visibility is not counted.`);
      return;
    }
    if (isExpired(feed, this.clock.now())) {
      this.log.debug(`Offer ${offer.id} is from a feed load over a day old; load the list again.`);
      return;
    }
    const key = keyOf(feed.id, offer.id);
    if (!this.analytics || this.ended || this.viewed.has(key) || this.visible.has(key)) {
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
    const feedId = feedOf(offer)?.id ?? offer.feedId;
    if (feedId === null) {
      return;
    }
    const key = keyOf(feedId, offer.id);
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
    if (this.viewed.has(key)) {
      return;
    }
    this.viewed.add(key);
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
