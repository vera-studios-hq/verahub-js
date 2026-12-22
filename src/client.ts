import type { VeraHubEnvironment, VeraHubLogLevel } from "./environment.ts";
import { VeraHubError } from "./errors.ts";
import { dependenciesOf } from "./internal/dependencies.ts";
import { EventPipeline } from "./internal/event-pipeline.ts";
import { Log } from "./internal/log.ts";
import { checkedId, codePoints, hasLoneSurrogate, limit, Problem, Session } from "./internal/session.ts";
import { ViewTracker } from "./internal/view-tracker.ts";
import * as wire from "./internal/wire.ts";
import type {
  BenefitKind,
  CategorySummary,
  CodeReportResult,
  Consent,
  Coupon,
  CouponCode,
  Offer,
  OfferDetail,
  RevealResult,
} from "./models.ts";
import { PagedList } from "./paged-list.ts";
import { SDK_VERSION } from "./version.ts";

/** What a client is created with. */
export interface VeraHubClientOptions {
  /** The deployment your backend's user tokens come from. */
  readonly environment: VeraHubEnvironment;
  /**
   * Your id of the user, as your backend names them when it asks VeraHub for a token: 1 to 128
   * letters, digits, `.`, `_`, `~`, or `-`, starting with a letter or digit.
   */
  readonly userId: string;
  /**
   * The benefit kinds your screens show, such as `["coupon"]`. Offers, their counts, and their
   * details are computed from these kinds only, so a kind a later SDK version adds reaches your app
   * only once you state it. With none, every call fails as `misconfigured`.
   */
  readonly benefitKinds: readonly BenefitKind[];
  /** The consent the user has given. Pass changes to `updateConsent(…)`. */
  readonly consent: Consent;
  /**
   * Returns a user token for `userId` from your backend. The client calls it when it starts,
   * because it then sends the consent; when VeraHub says the token expired; and again, after
   * growing pauses for its own background sends, after VeraHub refused a token or the callback
   * failed. An error it throws is rethrown by the call that needed the token. A value that cannot be
   * a token (empty, or with a character a header cannot carry, such as a trailing newline) is never
   * sent: the call fails as `misconfigured`, without the value in the error or the log, and the next
   * call asks the callback again.
   */
  readonly token: (userId: string) => Promise<string>;
  /** How much the SDK logs to the console; `off` by default. */
  readonly logLevel?: VeraHubLogLevel;
}

/** What `offers(…)` lists. */
export interface OffersOptions {
  /** Only offers in this category, by its key; all without one. */
  readonly category?: string | null;
  /**
   * Up to this many offers per page, 1 to 100: a smaller size counts as 1, a larger one as 100.
   * Without one, VeraHub's default of 50.
   */
  readonly pageSize?: number | null;
}

/** What `couponCodes(…)` lists. */
export interface CouponCodesOptions {
  /**
   * Up to this many codes per page, 1 to 100: a smaller size counts as 1, a larger one as 100.
   * Without one, VeraHub's default of 50.
   */
  readonly pageSize?: number | null;
}

/**
 * The VeraHub client for one end user of your app.
 *
 * Create one when a user signs in and keep it while they stay signed in; when they sign out or
 * another user signs in, call {@link VeraHubClient.signOut} and create a new client. The client
 * keeps nothing on disk: its token, offer views, and timers live in memory, and `signOut()` ends
 * them.
 *
 * ```ts
 * const client = new VeraHubClient({
 *   environment: VeraHubEnvironment.sandbox,
 *   userId: user.id,
 *   benefitKinds: ["coupon"],
 *   consent,
 *   token: (userId) => myBackend.verahubToken(userId),
 * });
 * const offers = client.offers();
 * const firstPage = await offers.loadNext();
 * ```
 */
export class VeraHubClient {
  /** This SDK's version, as it names itself to VeraHub. */
  static readonly sdkVersion: string = SDK_VERSION;

  /** The end user this client acts for. */
  readonly userId: string;

  private readonly session: Session;
  private readonly views: ViewTracker;
  private readonly pipeline: EventPipeline;
  private readonly stopObserving: () => void;

  constructor(options: VeraHubClientOptions) {
    const dependencies = dependenciesOf(options);
    const log = new Log(options.logLevel ?? "off", dependencies.logSink);
    this.userId = options.userId;
    this.session = new Session(
      options.environment,
      options.userId,
      options.benefitKinds,
      options.token,
      dependencies.transport,
      dependencies.clock,
      dependencies.clientHeader,
      log,
    );
    const pipeline = new EventPipeline(this.session, options.consent);
    this.pipeline = pipeline;
    this.views = new ViewTracker(options.consent.analytics, dependencies.clock, log, (event, feed) =>
      pipeline.enqueue(event, feed),
    );
    pipeline.start();
    this.stopObserving = dependencies.observeBackground(() => this.wentToBackground());
  }

  // Offers

  /**
   * The offers listed for the user, as a new feed load: each call starts a new one.
   */
  offers(options: OffersOptions = {}): PagedList<Offer> {
    let feedId: string | null = null;
    return new PagedList(async (cursor) => {
      const query: [string, string][] = limit(options.pageSize);
      if (options.category !== undefined && options.category !== null) {
        query.push(["category", options.category]);
      }
      if (cursor !== null) {
        query.push(["cursor", cursor]);
      }
      const page = await this.session.json({ method: "GET", path: ["offers"], query }, (json) =>
        wire.offerPage(json, this.session.log),
      );
      // One feed load keeps the feedId of its first page; the client records when it loaded it.
      if (feedId === null) {
        feedId = page.feedId;
        this.views.recordListed({ id: feedId, loadedAt: this.session.clock.now() });
      }
      return { items: page.offers(feedId), next: page.nextCursor };
    });
  }

  /** Every category, in VeraHub's order, each with the number of offers listed in it. */
  categories(): Promise<CategorySummary[]> {
    return this.session.json({ method: "GET", path: ["categories"] }, (json) =>
      wire.categories(json, this.session.log),
    );
  }

  /** The detail of an offer from a list, with the user's coupon codes from it. */
  offerDetail(offer: Offer): Promise<OfferDetail>;
  /**
   * The detail of an offer by its id: without a `feedId`, for an offer opened from elsewhere, such
   * as a deep link or a coupon code; with the list's {@link Offer.feedId}, for a detail screen that
   * gets only plain values, so the open is traced to that list. A `null` or empty `feedId` is left
   * out, and so is one longer than VeraHub takes (64 code points). Views of the detail's offer count
   * when its `feedId` is of a list this client loaded, and otherwise do not.
   */
  offerDetail(offerId: string, feedId?: string | null): Promise<OfferDetail>;
  async offerDetail(offerOrId: Offer | string, feedId: string | null = null): Promise<OfferDetail> {
    if (typeof offerOrId === "string") {
      return this.loadOfferDetail(offerOrId, passedFeedId(feedId));
    }
    return this.loadOfferDetail(offerOrId.id, passedFeedId(offerOrId.feedId));
  }

  private async loadOfferDetail(offerId: string, feedId: string | null): Promise<OfferDetail> {
    const id = checkedId(offerId, "offerNotFound");
    // The feed load it was opened from, so the open traces back to its list; VeraHub ignores one
    // that is too old.
    const query: [string, string][] = feedId === null ? [] : [["feedId", feedId]];
    return this.session.json({ method: "GET", path: ["offers", id], query }, (json) =>
      wire.offerDetail(json, feedId, this.session.log),
    );
  }

  // Coupons

  /**
   * Reveals a coupon to the user: gives them a code, or tells why they cannot get one now. Takes a
   * {@link Coupon} of an offer, or a coupon's id, such as a coupon code's `coupon.id` when its
   * `revealsNewCode` is `true`.
   *
   * Reveal only when the user asks for a code. To show a code the user holds, read it from
   * {@link OfferDetail.couponCodes}, `couponCodes()`, or `couponCode(…)`: a reveal of a coupon whose
   * {@link Coupon.revealsNewCode} is `true` gives the user a new code. A reveal of a coupon the user
   * holds a code of otherwise returns that code, so a repeated or retried reveal never gives a
   * second one.
   */
  async reveal(coupon: Coupon | string): Promise<RevealResult> {
    const couponId = checkedId(idOf(coupon), "couponNotFound", false);
    // A coupon is the app's data by now: a feedId VeraHub would refuse is left out.
    const feedId = typeof coupon === "object" && coupon !== null ? passedFeedId(coupon.feedId) : null;
    const body = feedId === null ? { couponId } : { couponId, feedId };
    const endpoint = { method: "POST", path: ["coupon-codes"], body: () => body } as const;
    let received;
    try {
      received = await this.session.answerOrProblem(endpoint);
    } catch (error) {
      if (error instanceof Problem) {
        const reason = wire.unavailableReason(error.status, error.code);
        if (reason === null) {
          throw this.session.error(error);
        }
        return { type: "unavailable", reason };
      }
      throw error;
    }
    const couponCode = this.session.read(endpoint, received.body, (json) => wire.couponCode(json));
    return { type: "revealed", couponCode, created: received.status === 201 };
  }

  /** The user's coupon codes, newest first, expired ones included. */
  couponCodes(options: CouponCodesOptions = {}): PagedList<CouponCode> {
    return new PagedList(async (cursor) => {
      const query: [string, string][] = limit(options.pageSize);
      if (cursor !== null) {
        query.push(["cursor", cursor]);
      }
      const page = await this.session.json({ method: "GET", path: ["coupon-codes"], query }, (json) =>
        wire.couponCodePage(json, this.session.log),
      );
      return { items: page.items, next: page.nextCursor };
    });
  }

  /**
   * Reports that a coupon code did not work at the brand's shop, with the user's comment, if they
   * wrote one. Takes a {@link CouponCode} or a coupon code's id, such as one your app stored; an id
   * the user holds no coupon code with rejects as `couponCodeNotFound`. Someone at VeraHub follows
   * the report up; the app gets no follow-up status.
   *
   * Offer it as a button at the code, disabled while {@link CouponCode.codeReport} is not allowed
   * and hidden for expired codes, then thank the user. A code can be reported once in 24 hours: a
   * further report is `alreadyReported`, not an error.
   *
   * @param comment What the user says about the code, as they typed it. VeraHub takes up to 500
   *   Unicode code points (`[...comment].length`), and the SDK sends the first 500: limit your text
   *   field, so the user sees where it ends. Line breaks are sent as line feeds, and any other
   *   control character, such as a tab, as a space. VeraHub stores the comment trimmed, and an empty
   *   or blank one as none. One that is not a string rejects as `unexpected` without a request.
   */
  async reportCouponCode(couponCode: CouponCode | string, comment?: string | null): Promise<CodeReportResult> {
    const id = checkedId(idOf(couponCode), "couponCodeNotFound");
    if (comment !== undefined && comment !== null && typeof comment !== "string") {
      // A JavaScript app can pass any value: only a string, which the spec names, leaves the device.
      throw new VeraHubError("unexpected", "The comment of a code report must be a string; nothing was sent.");
    }
    const body = comment === undefined || comment === null ? {} : { comment: acceptedComment(comment) };
    const endpoint = { method: "POST", path: ["coupon-codes", id, "reports"], body: () => body } as const;
    let received;
    try {
      received = await this.session.answerOrProblem(endpoint);
    } catch (error) {
      if (!(error instanceof Problem)) {
        throw error;
      }
      if (error.status !== 409) {
        throw this.session.error(error);
      }
      switch (error.code ?? "") {
        case "coupon-code-expired":
          return { type: "expired" };
        case "already-reported": {
          // The session logged the answer already.
          const nextReportAt = wire.alreadyReportedUntil(error.body);
          if (nextReportAt === null) {
            throw new VeraHubError("unexpected", "VeraHub answered already-reported without a readable nextReportAt.", {
              requestId: error.requestId,
              status: error.status,
              problemCode: error.code,
            });
          }
          return { type: "alreadyReported", nextReportAt };
        }
        default:
          // A refusal this version does not know, as for reveals.
          return { type: "notAllowed" };
      }
    }
    return { type: "reported", report: this.session.read(endpoint, received.body, (json) => wire.codeReport(json)) };
  }

  /** One of the user's coupon codes by its id, such as one your app stored. */
  async couponCode(couponCodeId: string): Promise<CouponCode> {
    const id = checkedId(couponCodeId, "couponCodeNotFound");
    return this.session.json({ method: "GET", path: ["coupon-codes", id] }, (json) => wire.couponCode(json));
  }

  // Consent and offer views

  /**
   * Passes a change of the user's consent. The client sends it to VeraHub and, without analytics
   * consent, stops counting offer views and drops those not yet sent.
   */
  updateConsent(consent: Consent): void {
    this.views.setAnalytics(consent.analytics);
    this.pipeline.setConsent(consent);
  }

  /**
   * Reports that an offer of a list became at least half visible.
   *
   * An offer that stays visible for one second counts as one view, once per feed load. Report
   * {@link VeraHubClient.offerBecameHidden} when less than half of it is visible again.
   */
  offerBecameVisible(offer: Offer): void {
    this.views.becameVisible(offer);
  }

  /** Reports that less than half of an offer is visible again. */
  offerBecameHidden(offer: Offer): void {
    this.views.becameHidden(offer);
  }

  // Ending

  /**
   * Ends the client when its user signs out or another user signs in: drops the token, the offer
   * views not yet sent, and the timers. Later calls reject with `signedOut`.
   */
  signOut(): void {
    this.stopObserving();
    this.views.end();
    this.pipeline.end();
    this.session.end();
  }

  /**
   * Sends what is queued when the app goes to the background, with requests that outlive the page,
   * so views reach VeraHub also when the user closes the tab.
   */
  private wentToBackground(): void {
    if (this.session.isEnded) {
      return;
    }
    void this.pipeline.flush();
  }
}

/**
 * The id of an object the client returned, or the id passed instead. A JavaScript app can pass any
 * value: one that is neither goes to `checkedId`, which rejects it as not found without a request.
 */
function idOf(value: { readonly id: string } | string): unknown {
  return typeof value === "object" && value !== null ? value.id : value;
}

/**
 * A report's comment as VeraHub takes it: line feeds as its only control characters, and at most
 * 500 code points, so none is cut in two.
 */
function acceptedComment(comment: string): string {
  // oxlint-disable-next-line eslint/no-control-regex -- the control characters VeraHub refuses
  const text = comment.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ");
  return Array.from(text).slice(0, 500).join("");
}

/** A `feedId` the app passed: left out when VeraHub would refuse it, so a stored value never fails the call. */
function passedFeedId(feedId: string | null | undefined): string | null {
  if (typeof feedId !== "string") {
    return null;
  }
  const length = codePoints(feedId);
  return length >= 1 && length <= 64 && !hasLoneSurrogate(feedId) ? feedId : null;
}
