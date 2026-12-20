/**
 * One load of an offer list from its first page, as this client listed it: its id, the same on
 * every page and in each of its offers' and coupons' `feedId`, and when the client loaded it.
 */
export interface FeedLoad {
  readonly id: string;
  readonly loadedAt: number;
}

/**
 * How long after a feed load its views are counted. The API takes views up to 24 hours after the
 * load, counted from its own clock; the margin covers that and time in the queue.
 */
export const FEED_LIFETIME_MS = 23 * 3600 * 1000;

export function isExpired(feed: FeedLoad, now: number): boolean {
  return now - feed.loadedAt >= FEED_LIFETIME_MS;
}
