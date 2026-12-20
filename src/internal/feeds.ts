import type { Coupon, Offer } from "../models.ts";

/**
 * One load of an offer list from its first page: its id, the same on every page, and when the SDK
 * loaded it; `loadedAt` is `null` for a `feedId` the app passed, whose load time the SDK does not
 * know.
 */
export interface FeedLoad {
  readonly id: string;
  readonly loadedAt: number | null;
}

/**
 * How long after a feed load its views are counted. The API takes views up to 24 hours after the
 * load, counted from its own clock; the margin covers that and time in the queue.
 */
export const FEED_LIFETIME_MS = 23 * 3600 * 1000;

/** A load of unknown time counts as expired, so its views are never counted. */
export function isExpired(feed: FeedLoad, now: number): boolean {
  return feed.loadedAt === null || now - feed.loadedAt >= FEED_LIFETIME_MS;
}

// The feed load an offer or coupon the client returned came with, kept beside the object so the
// public types stay plain data. A copy of the object has none.
const feeds = new WeakMap<Offer | Coupon, FeedLoad>();

export function withFeed<Item extends Offer | Coupon>(item: Item, feed: FeedLoad | null): Item {
  if (feed !== null) {
    feeds.set(item, feed);
  }
  return item;
}

export function feedOf(item: Offer | Coupon): FeedLoad | null {
  return feeds.get(item) ?? null;
}
