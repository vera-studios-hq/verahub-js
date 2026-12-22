/** An end user's consent, as the app has collected it. */
export interface Consent {
  /** Whether the user's activity may be measured. Without it, no offer view leaves the device. */
  readonly analytics: boolean;
  /** Whether offers may be personalised to the user. */
  readonly personalisation: boolean;
}

/**
 * A kind of benefit an offer can carry. State the kinds your screens show when you create the
 * client; a later SDK version can add kinds, which reach only an app that states them.
 *
 * - `coupon`: a code to enter at the brand's checkout ({@link Offer.coupons}).
 */
export type BenefitKind = "coupon";

/** An image with its size in pixels. Its URL is absolute (a data URL in the preview) and immutable: load it unaltered. */
export interface RemoteImage {
  readonly url: string;
  readonly width: number;
  readonly height: number;
}

/** The brand behind an offer. */
export interface Brand {
  /** Up to 40 characters. */
  readonly name: string;
  /** Square, 512 × 512, on an opaque background. */
  readonly logo: RemoteImage;
  /** 3:1, 768 × 256, on an opaque background; fall back to {@link Brand.logo}. */
  readonly logoWide: RemoteImage | null;
}

/** One image of an offer in three ratios; use the one your layout needs. */
export interface OfferImages {
  /** 16:9, 1600 × 900. */
  readonly wide: RemoteImage;
  /** 1:1, 1080 × 1080. */
  readonly square: RemoteImage;
  /** 3:4, 1080 × 1440. */
  readonly tall: RemoteImage;
}

/** A category an offer belongs to. */
export interface OfferCategory {
  /**
   * A stable key such as `sports-outdoors`, never changed or reused. Keys can be added and
   * retired: map the keys you know to your own icons and show a fallback for others.
   */
  readonly key: string;
  /** The German name, which can change. */
  readonly name: string;
}

/** A category with the number of offers listed in it, from `client.categories()`. */
export interface CategorySummary {
  /** A stable key such as `sports-outdoors`; pass it to `client.offers({ category })`. */
  readonly key: string;
  /** The German name, which can change. */
  readonly name: string;
  /** How many offers `client.offers({ category })` lists for it; hide a category with 0. */
  readonly offerCount: number;
}

/**
 * An offer of a brand, with its coupons.
 *
 * Its texts can differ per user and per request: do not keep them across users. Texts are German
 * plain text. It is plain data: keep it, or a copy of it, in your state.
 */
export interface Offer {
  readonly id: string;
  readonly brand: Brand;
  /** The short value, up to 16 characters, such as "bis zu 25 %". */
  readonly valueText: string;
  /** Up to 60 characters. */
  readonly title: string;
  /** Up to 100 characters. */
  readonly subline: string | null;
  /** Plain text, up to 600 characters. */
  readonly description: string;
  readonly images: OfferImages;
  /** One to three, the main category first. */
  readonly categories: readonly OfferCategory[];
  /**
   * The coupons the user can get from the offer, in VeraHub's order; empty unless the client
   * states `coupon`. An offer's detail also keeps a coupon the user holds an unexpired code of
   * that is sold out or not available to your app right now.
   */
  readonly coupons: readonly Coupon[];
  /**
   * The id of the list load the offer came from; `null` for an offer not taken from a list.
   * Opaque: do not parse it. Keep it with the offer's id when your detail screen gets only plain
   * values, and pass both to `client.offerDetail(offerId, feedId)`, so the open is traced to that
   * list; in that detail's offer it is the `feedId` passed.
   */
  readonly feedId: string | null;
}

/** Where a tap on a coupon or a coupon code leads. */
export interface ClickOut {
  /**
   * Open it unaltered in the system browser or an in-app browser tab, never in a web view or an
   * iframe. Valid as long as the app shows the offer; fetch it again with the offer.
   */
  readonly url: string;
}

/** A coupon of an offer: the user reveals it to get a code. */
export interface Coupon {
  readonly id: string;
  /** Up to 60 characters. */
  readonly title: string;
  /** The short value, up to 16 characters, such as "25 %". */
  readonly valueText: string;
  /** What applies to it, up to 500 characters. Make it reachable before the user reveals it. */
  readonly conditions: string | null;
  /** When it can no longer be revealed; `null` while no end is set. */
  readonly endsAt: Date | null;
  /**
   * While the user waits for a new code, when they can reveal it for one; `null` when they do not
   * wait, whether or not there is a new code for them ({@link Coupon.revealsNewCode}). Their
   * latest code is in {@link OfferDetail.couponCodes}.
   */
  readonly nextRevealAt: Date | null;
  /**
   * Whether a reveal gives the user a new code now, their first one included: offer it then. When
   * `false`, {@link Coupon.nextRevealAt} says when it will, if they wait for one; without it, show
   * the code they hold. It is as of when the offer was loaded: load it again once `nextRevealAt`
   * has passed. A reveal can still answer that the coupon is unavailable.
   */
  readonly revealsNewCode: boolean;
  /** Where a tap leads. */
  readonly clickOut: ClickOut;
  /**
   * The id of the list load its offer came from, which its reveal names, so a tap on the code's
   * link counts for that list; `null` for a coupon of an offer not taken from a list. Opaque: do
   * not parse it.
   */
  readonly feedId: string | null;
}

/** An offer with the user's coupon codes from it, from `client.offerDetail(…)`. */
export interface OfferDetail {
  /** The offer in the same shape as in the list. */
  readonly offer: Offer;
  /**
   * The user's coupon codes from the offer, newest first, also from coupons no longer in
   * `offer.coupons`. Show a code from here; reveal only when the user asks for one.
   */
  readonly couponCodes: readonly CouponCode[];
}

/**
 * A coupon code the user got from one reveal. It has the same shape wherever it appears; its texts
 * are read when it is fetched, so a correction reaches it.
 */
export interface CouponCode {
  readonly id: string;
  /** The code to enter at the brand's checkout. Show it unaltered. */
  readonly code: string;
  /** When the user got it. */
  readonly revealedAt: Date;
  /** When it stops working at the brand's shop; `null` if it never does. */
  readonly expiresAt: Date | null;
  /** Whether {@link CouponCode.expiresAt} has passed. Expired codes stay listed; hide them if you like. */
  readonly isExpired: boolean;
  /** Where a tap leads. */
  readonly clickOut: ClickOut;
  /** The coupon it came from. */
  readonly coupon: CouponCodeCoupon;
  /** The offer it came from. */
  readonly offer: CouponCodeOffer;
  /**
   * Whether the user can report now that the code did not work at the brand's shop
   * (`client.reportCouponCode(…)`); `null` when VeraHub's answer did not say,
   * or said it in a way this SDK version cannot read.
   */
  readonly codeReport: CodeReportState | null;
}

/** The coupon a coupon code came from. */
export interface CouponCodeCoupon {
  /**
   * The coupon's id; pass it to `client.reveal(couponId)` for a new code when
   * {@link CouponCodeCoupon.revealsNewCode} is `true`.
   */
  readonly id: string;
  readonly title: string;
  readonly valueText: string;
  readonly conditions: string | null;
  readonly endsAt: Date | null;
  /** While the user waits for a new code, when they can reveal the coupon for one. */
  readonly nextRevealAt: Date | null;
  /**
   * Whether a reveal of the coupon gives the user a new code now, as {@link Coupon.revealsNewCode}.
   * Every code the user holds of one coupon says the same: offer a new one once per coupon.
   */
  readonly revealsNewCode: boolean;
}

/** The offer a coupon code came from. */
export interface CouponCodeOffer {
  readonly id: string;
  /**
   * Whether the offer's detail can be opened for the user now. It does not say that a coupon of the
   * offer can still be had.
   */
  readonly isListed: boolean;
  readonly brand: Brand;
}

/**
 * What revealing a coupon gave the user, from `client.reveal(…)`.
 *
 * - `revealed`: the user's coupon code. `created` is `true` when this reveal gave it to them, and
 *   `false` when they held it already: a code they keep for good, or their latest while they wait
 *   for a new one ({@link CouponCodeCoupon.nextRevealAt}). A retry after a lost answer also gives
 *   `false`, so show both alike.
 * - `unavailable`: the user cannot get a code of the coupon now, for the `reason` given.
 *
 * While the SDK's version is `0.x`, a minor version can add a type here and a reason to
 * {@link RevealUnavailableReason}; whether they stay closed is decided before `1.0`.
 */
export type RevealResult =
  | { readonly type: "revealed"; readonly couponCode: CouponCode; readonly created: boolean }
  | { readonly type: "unavailable"; readonly reason: RevealUnavailableReason };

/**
 * Why a coupon cannot be revealed now.
 *
 * - `soldOut`: no codes are left.
 * - `quotaReached`: the coupon is not available to your app right now.
 * - `notAvailable`: the coupon is not offered to this user now, such as one that has ended.
 * - `other`: a reason this SDK version does not know; treat it like `notAvailable`.
 */
export type RevealUnavailableReason = "soldOut" | "quotaReached" | "notAvailable" | "other";

/**
 * A report that a coupon code did not work at the brand's shop, which VeraHub stored. Someone at
 * VeraHub follows it up; the app gets no follow-up status.
 */
export interface CodeReport {
  readonly id: string;
  /** The coupon code reported. */
  readonly couponCodeId: string;
  /** The comment as VeraHub stored it: trimmed; `null` when the user wrote none. */
  readonly comment: string | null;
  /** When the report was made. */
  readonly createdAt: Date;
  /** When the coupon code can be reported again, 24 hours after this report. */
  readonly nextReportAt: Date;
}

/**
 * What reporting a coupon code gave, from `client.reportCouponCode(…)`. Thank the user for
 * `reported` and `alreadyReported` alike, or say for the latter that the code was reported today;
 * neither is an error.
 *
 * - `reported`: VeraHub stored the report.
 * - `alreadyReported`: the code was reported within the last 24 hours, by this or another device of
 *   the user; nothing was stored now. It can be reported again at `nextReportAt`. A retry after a
 *   lost answer also gives it, for the report the lost answer stored, so thank the user alike.
 * - `expired`: the code has expired, so it cannot be reported. Hide the report for expired codes
 *   ({@link CouponCode.isExpired}).
 * - `notAllowed`: VeraHub refused the report for a reason this SDK version does not know, as
 *   {@link CodeReportState.isAllowed} can be `false` for; nothing was stored. Disable the report.
 *   It catches every such refusal, and a later version can tell a specific one apart.
 *
 * While the SDK's version is `0.x`, a minor version can add a type here; whether it stays closed is
 * decided before `1.0`.
 */
export type CodeReportResult =
  | { readonly type: "reported"; readonly report: CodeReport }
  | { readonly type: "alreadyReported"; readonly nextReportAt: Date }
  | { readonly type: "expired" }
  | { readonly type: "notAllowed" };

/**
 * Whether a coupon code can be reported now, from {@link CouponCode.codeReport}. Offer the report
 * at the code, and disable it while `isAllowed` is `false`; hide it for an expired code.
 */
export interface CodeReportState {
  /**
   * Whether the user can report the code now: `false` for an expired code and within 24 hours of
   * its last report, and possibly for other reasons later. Read it rather than working it out.
   */
  readonly isAllowed: boolean;
  /** While a report of the last 24 hours blocks a new one: when the code can be reported again. */
  readonly nextReportAt: Date | null;
}
