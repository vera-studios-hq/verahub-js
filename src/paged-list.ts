import { VeraHubError } from "./errors.ts";

/** One page of a list as the client fetched it. */
export interface Page<Item> {
  readonly items: readonly Item[];
  readonly next: string | null;
}

/**
 * A list the SDK loads page by page: call {@link PagedList.loadNext} until
 * {@link PagedList.isComplete}.
 *
 * Calls made at the same time load one page after the other, so no page is returned twice. A page
 * that failed to load is loaded again by the next call of `loadNext()`, unless VeraHub can no longer
 * continue the list: then every later call rejects with a {@link VeraHubError} of the kind
 * `listExpired`, and a new list starts from its first page.
 */
export class PagedList<Item> {
  private cursor: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** The error that ended the list before its last page. */
  private expired: VeraHubError | null = null;
  private complete = false;
  private loaded: readonly Item[] = [];

  /** @internal */
  constructor(private readonly fetch: (cursor: string | null) => Promise<Page<Item>>) {}

  /** Whether every page has been loaded. */
  get isComplete(): boolean {
    return this.complete;
  }

  /** Every item loaded so far, in order. */
  get items(): readonly Item[] {
    return this.loaded;
  }

  /** Loads the next page and returns its items; returns none once the list is complete. */
  loadNext(): Promise<Item[]> {
    const page = this.queue.then(() => this.loadPage());
    this.queue = page.catch(() => undefined);
    return page;
  }

  private async loadPage(): Promise<Item[]> {
    if (this.complete) {
      return [];
    }
    if (this.expired !== null) {
      throw this.expired;
    }
    let page: Page<Item>;
    try {
      page = await this.fetch(this.cursor);
    } catch (error) {
      if (error instanceof VeraHubError && error.problemCode === "cursor-invalid" && this.cursor !== null) {
        this.expired = new VeraHubError("listExpired", "VeraHub can no longer continue this list; start a new one.", {
          requestId: error.requestId,
          status: error.status,
          problemCode: error.problemCode,
        });
        throw this.expired;
      }
      throw error;
    }
    this.cursor = page.next;
    this.complete = page.next === null;
    this.loaded = [...this.loaded, ...page.items];
    return [...page.items];
  }
}
