/** The app's callback that returns a user token for the `userId`. */
export type TokenCallback = (userId: string) => Promise<string>;

/**
 * Holds the user token in memory and asks the app's callback for one when there is none or the API
 * says it expired. Concurrent requests share one call of the callback.
 */
export class TokenProvider {
  private token: string | null = null;
  private pending: Promise<string> | null = null;
  /** Counts `dropAll`, so a callback call that was under way then never sets the token. */
  private generation = 0;

  constructor(
    private readonly userId: string,
    private readonly callback: TokenCallback,
  ) {}

  /** The token in memory, or a new one from the callback. */
  current(): Promise<string> {
    return this.token === null ? this.fetch() : Promise.resolve(this.token);
  }

  /** A token other than `stale`: the one another request already fetched, or a new one. */
  refresh(stale: string): Promise<string> {
    if (this.token !== null && this.token !== stale) {
      return Promise.resolve(this.token);
    }
    this.token = null;
    return this.fetch();
  }

  /** Forgets `stale`, so the next request asks the callback again. */
  drop(stale: string): void {
    if (this.token === stale) {
      this.token = null;
    }
  }

  dropAll(): void {
    this.token = null;
    this.pending = null;
    this.generation += 1;
  }

  private fetch(): Promise<string> {
    if (this.pending !== null) {
      return this.pending;
    }
    const generation = this.generation;
    // A callback that throws at once fails like one whose promise rejects. A sign-out before it
    // runs, such as a React StrictMode effect's cleanup, asks the app's backend for nothing.
    const pending = Promise.resolve().then(() => {
      if (generation !== this.generation) {
        throw new Error("The client was signed out before it asked for a token.");
      }
      return this.callback(this.userId);
    });
    this.pending = pending;
    pending.then(
      (token) => {
        if (this.pending === pending) {
          this.pending = null;
          if (generation === this.generation) {
            this.token = token;
          }
        }
        return undefined;
      },
      () => {
        if (this.pending === pending) {
          this.pending = null;
        }
        return undefined;
      },
    );
    return pending;
  }
}
