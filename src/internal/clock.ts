/** The time and waiting, so tests can move time on by hand. */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /**
   * Resolves after `ms`, or rejects with {@link Aborted} once `signal` aborts. A `background` wait
   * does not keep a Node process alive, so a client nobody signed out never holds up its exit.
   */
  sleep(
    ms: number,
    options?: { readonly signal?: AbortSignal | undefined; readonly background?: boolean },
  ): Promise<void>;
}

/** A wait or a request that was stopped on purpose: neither a failure nor a problem of the API. */
export class Aborted extends Error {
  constructor() {
    super("Aborted");
    this.name = "Aborted";
  }
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, options = {}) =>
    new Promise<void>((resolve, reject) => {
      const { signal, background = false } = options;
      if (signal?.aborted === true) {
        reject(new Aborted());
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new Aborted());
      };
      const timer = setTimeout(
        () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        Math.max(0, ms),
      );
      if (background) {
        unref(timer);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

/** Lets Node exit while `timer` waits; elsewhere a timer is a number and nothing happens. */
function unref(timer: unknown): void {
  const method: unknown = typeof timer === "object" && timer !== null && "unref" in timer ? timer.unref : undefined;
  if (typeof method === "function") {
    Reflect.apply(method, timer, []);
  }
}
