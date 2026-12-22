import { BadTokenError, VeraHubError } from "../errors.ts";
import type { Consent } from "../models.ts";
import { Aborted } from "./clock.ts";
import { type FeedLoad, isExpired } from "./feeds.ts";
import { Abandoned, Problem, type Session } from "./session.ts";
import type { ClientEvent } from "./view-tracker.ts";
import { formatDate } from "./wire.ts";

/** Milliseconds between sends. */
export const INTERVAL_MS = 5000;
/** Queued events that trigger a send at once. */
export const BATCH_SIZE = 20;
/** The API takes at most this many events per request. */
export const REQUEST_LIMIT = 100;
/** The most events held; the oldest go first. */
export const CAPACITY = 500;
/** Failed sends after which an event is dropped. */
export const SEND_ATTEMPTS = 3;
/** The pause after a first failed send; each next one doubles it. */
export const FIRST_PAUSE_MS = 5000;
/** The longest pause. */
export const LONGEST_PAUSE_MS = 300_000;

interface Queued {
  readonly event: ClientEvent;
  readonly feed: FeedLoad;
  /** The consent's withdrawal count when the view was queued; a later withdrawal drops it. */
  readonly withdrawals: number;
  failures: number;
}

type Outcome =
  | { readonly type: "ignore" }
  | { readonly type: "pause"; readonly retryAfter: number | null }
  | { readonly type: "stop" };

/**
 * Sends the consent and the queued events. Consent is sent when the client starts and on each
 * change; events leave the device only with analytics consent, and only after the consent was
 * sent. The queue is in memory: it is sent every few seconds, when it is full, and when the app
 * goes to the background, and a batch that failed a few times is dropped.
 *
 * A send VeraHub or the connection cannot take now, or that the token callback or VeraHub's refusal
 * of the token stopped, pauses every send for a growing time. A send VeraHub refuses for good, such
 * as an invalid request, stops the client's own sends, and drops the queue, until the consent
 * changes.
 */
export class EventPipeline {
  private consent: Consent;
  /** The newest consent's number. */
  private version = 0;
  /** How often analytics consent was withdrawn. */
  private withdrawals = 0;
  private sentVersion: number | null = null;
  private queue: Queued[] = [];
  /** The send under way; every flush waits for it. */
  private sending: Promise<void> | null = null;
  private flushAgain = false;
  private ended = false;
  private readonly loop = new AbortController();
  private started = false;
  private failedSends = 0;
  private pausedUntil: number | null = null;
  private stopped = false;
  /** The consent number the pause or stop belongs to; a newer consent lifts both. */
  private pausedVersion = 0;

  constructor(
    private readonly session: Session,
    consent: Consent,
  ) {
    this.consent = { analytics: consent.analytics, personalisation: consent.personalisation };
  }

  /** Sends the consent now and then the queue every few seconds, until the client ends. */
  start(): void {
    if (this.started || this.ended) {
      return;
    }
    this.started = true;
    void this.run();
  }

  private async run(): Promise<void> {
    await this.flush();
    while (!this.ended) {
      try {
        await this.session.clock.sleep(INTERVAL_MS, { signal: this.loop.signal, background: true });
      } catch (error) {
        if (error instanceof Aborted) {
          return;
        }
        throw error;
      }
      await this.flush();
    }
  }

  /** Records a change of consent at once and sends it soon; an unchanged consent is not sent. */
  setConsent(consent: Consent): void {
    if (consent.analytics === this.consent.analytics && consent.personalisation === this.consent.personalisation) {
      return;
    }
    // Views queued before a withdrawal never leave, also when consent is given again.
    if (this.consent.analytics && !consent.analytics) {
      this.withdrawals += 1;
    }
    this.consent = { analytics: consent.analytics, personalisation: consent.personalisation };
    this.version += 1;
    void this.flush();
  }

  enqueue(event: ClientEvent, feed: FeedLoad): void {
    if (!this.consent.analytics || this.ended || this.stopped) {
      return;
    }
    this.queue.push({ event, feed, withdrawals: this.withdrawals, failures: 0 });
    if (this.queue.length > CAPACITY) {
      this.session.log.error("The event queue is full; dropping the oldest offer view.");
      this.queue.splice(0, this.queue.length - CAPACITY);
    }
    if (this.queue.length >= BATCH_SIZE) {
      void this.flush();
    }
  }

  end(): void {
    this.ended = true;
    this.queue = [];
    this.loop.abort();
  }

  /**
   * Sends the consent if it has not been sent, then the queue in batches; does nothing while sends
   * are paused or stopped. A send under way is not started twice: the call waits for it, and it
   * sends once more for what was queued meanwhile. Its requests outlive the page
   * (`keepalive`), so a send under way when the user closes it still arrives.
   */
  flush(): Promise<void> {
    if (this.ended) {
      return Promise.resolve();
    }
    if (this.sending !== null) {
      this.flushAgain = true;
      return this.sending;
    }
    const sending = this.sendUntilDone().finally(() => {
      this.sending = null;
    });
    this.sending = sending;
    return sending;
  }

  private async sendUntilDone(): Promise<void> {
    do {
      this.flushAgain = false;
      if (!this.mayFlush()) {
        return;
      }
      await this.flushOnce();
    } while (this.flushAgain && !this.ended);
  }

  private mayFlush(): boolean {
    if (this.version !== this.pausedVersion) {
      this.pausedVersion = this.version;
      this.failedSends = 0;
      this.pausedUntil = null;
      this.stopped = false;
    }
    if (this.stopped) {
      return false;
    }
    return this.pausedUntil === null || this.session.clock.now() >= this.pausedUntil;
  }

  private async flushOnce(): Promise<void> {
    const consent = this.consent;
    const version = this.version;
    if (!consent.analytics) {
      this.queue = [];
    }
    if (this.sentVersion !== version) {
      try {
        const body = { analytics: consent.analytics, personalisation: consent.personalisation };
        // A newer consent replaces this one, and is sent next.
        await this.session.answerOrProblem({
          method: "PUT",
          path: ["consent"],
          body: () => body,
          precondition: () => this.version === version,
          keepalive: true,
        });
        this.sentVersion = version;
        this.succeeded();
      } catch (error) {
        const outcome = outcomeOf(error);
        switch (outcome.type) {
          case "ignore":
            break;
          case "pause":
            this.session.log.error(`Sending the consent failed; it is sent again later: ${describe(error)}`);
            this.pause(outcome.retryAfter);
            break;
          case "stop":
            this.session.log.error(`VeraHub refused the consent; it is sent again when it changes: ${describe(error)}`);
            this.stop();
            break;
        }
        return;
      }
    }

    while (this.sentVersion === this.version && this.consent.analytics && !this.ended && this.queue.length > 0) {
      // Views from before a withdrawal, or of a feed load the API no longer takes, never leave.
      const withdrawals = this.withdrawals;
      const now = this.session.clock.now();
      this.queue = this.queue.filter((queued) => queued.withdrawals === withdrawals && !isExpired(queued.feed, now));
      if (this.queue.length === 0) {
        return;
      }
      const batch = this.queue.slice(0, REQUEST_LIMIT).map((queued) => queued.event);
      const ids = new Set(batch.map((event) => event.id));
      try {
        // `sentAt` is stamped at each attempt, so the server can correct the device's clock.
        await this.session.answerOrProblem({
          method: "POST",
          path: ["events"],
          body: () => ({ sentAt: formatDate(this.session.clock.now()), events: batch }),
          precondition: () => this.consent.analytics && this.withdrawals === withdrawals,
          keepalive: true,
        });
        this.queue = this.queue.filter((queued) => !ids.has(queued.event.id));
        this.succeeded();
      } catch (error) {
        const outcome = outcomeOf(error);
        switch (outcome.type) {
          case "ignore":
            if (!this.consent.analytics) {
              this.queue = [];
            }
            this.queue = this.queue.filter((queued) => queued.withdrawals === this.withdrawals);
            return;
          case "pause": {
            const before = this.queue.length;
            this.queue = this.queue.filter((queued) => {
              if (!ids.has(queued.event.id)) {
                return true;
              }
              queued.failures += 1;
              return queued.failures < SEND_ATTEMPTS;
            });
            const dropped = before - this.queue.length;
            this.session.log.error(
              `Sending ${String(batch.length)} offer views failed${dropped > 0 ? `; dropped ${String(dropped)}` : ""}: ${describe(error)}`,
            );
            this.pause(outcome.retryAfter);
            return;
          }
          case "stop":
            this.session.log.error(
              `VeraHub refused ${String(batch.length)} offer views; no more are sent: ${describe(error)}`,
            );
            this.stop();
            return;
        }
      }
    }
  }

  private succeeded(): void {
    this.failedSends = 0;
    this.pausedUntil = null;
  }

  private pause(retryAfter: number | null): void {
    this.failedSends += 1;
    const growing = Math.min(FIRST_PAUSE_MS * 2 ** (this.failedSends - 1), LONGEST_PAUSE_MS);
    this.pausedUntil = this.session.clock.now() + Math.max(growing, (retryAfter ?? 0) * 1000);
  }

  private stop(): void {
    this.stopped = true;
    this.queue = [];
  }
}

/**
 * How the log names a failed send's error. The token callback's own is named by its type only: its
 * text can hold the `userId` the callback was given, or a token.
 */
function describe(error: unknown): string {
  if (error instanceof Problem) {
    return error.message;
  }
  if (error instanceof VeraHubError) {
    return error.toString();
  }
  // Not the error's `name`, which any instance can set to any text.
  const type: unknown =
    error instanceof Error && typeof error.constructor === "function" ? error.constructor.name : null;
  return `the token callback threw ${typeof type === "string" && type !== "" ? type : typeof error}`;
}

/** What a failed send means for the next ones. */
function outcomeOf(error: unknown): Outcome {
  if (error instanceof Abandoned) {
    return { type: "ignore" };
  }
  if (error instanceof Problem) {
    const refusedToken = ["user-mismatch", "user-token-invalid", "user-token-expired"];
    if (error.status === 429 || error.status >= 500 || refusedToken.includes(error.code ?? "")) {
      return { type: "pause", retryAfter: error.retryAfter };
    }
    return { type: "stop" };
  }
  if (error instanceof VeraHubError) {
    if (error.kind === "signedOut") {
      return { type: "ignore" };
    }
    if (
      error instanceof BadTokenError ||
      error.kind === "noConnection" ||
      (error.kind === "unexpected" && error.status === null)
    ) {
      return { type: "pause", retryAfter: null };
    }
    return { type: "stop" };
  }
  // The token callback's own error.
  return { type: "pause", retryAfter: null };
}
