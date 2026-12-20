/**
 * What went wrong, as a value to branch on. New kinds can be added in a minor version.
 *
 * - `noConnection`: VeraHub cannot be reached: the device is offline, or the browser refused the
 *   answer. Try again once it has a connection.
 * - `serviceUnavailable`: VeraHub cannot answer right now, also after retrying. Try again later,
 *   after {@link VeraHubError.retryAfter} when it is set.
 * - `rateLimited`: VeraHub is limiting requests, such as reveals tapped many times in a short time.
 *   Try again after {@link VeraHubError.retryAfter}. A token VeraHub refuses again and again is
 *   limited too; the message says so.
 * - `signedOut`: the client was signed out with `signOut()`. Create a new one.
 * - `userDeleted`: the user no longer exists at VeraHub: your backend deleted them. Create a new
 *   client once your backend has a token for them again.
 * - `userMismatch`: the token your callback returned belongs to another user than the client's
 *   `userId`. Nothing was shown; the next call asks your callback for a token again.
 * - `offerNotFound`: the offer is no longer listed for the user. Reload the list.
 * - `couponNotFound`: no coupon has the id a reveal named. Reload the offer. A coupon that exists
 *   but cannot be revealed now is an `unavailable` `RevealResult` instead.
 * - `couponCodeNotFound`: the user holds no coupon code with the id passed to `couponCode(…)` or
 *   `reportCouponCode(…)`.
 * - `listExpired`: VeraHub can no longer continue this list. Start a new one with `offers(…)` or
 *   `couponCodes(…)`.
 * - `sdkUnsupported`: this SDK version is no longer served. Update the app's VeraHub SDK.
 * - `misconfigured`: the client is set up wrongly: an invalid `userId`, no benefit kinds stated, a
 *   token callback that returns an empty value or one with characters a token cannot have, or
 *   tokens VeraHub refuses, such as tokens of another environment. The message says which.
 * - `unexpected`: VeraHub answered something this SDK version does not understand, or the SDK
 *   refused to send a value VeraHub would refuse, such as a report's comment that is not a string.
 *   Quote the request id, if there is one, when reporting it.
 */
export type VeraHubErrorKind =
  | "noConnection"
  | "serviceUnavailable"
  | "rateLimited"
  | "signedOut"
  | "userDeleted"
  | "userMismatch"
  | "offerNotFound"
  | "couponNotFound"
  | "couponCodeNotFound"
  | "listExpired"
  | "sdkUnsupported"
  | "misconfigured"
  | "unexpected";

/**
 * The error the client's calls reject with. Branch on {@link VeraHubError.kind}; show users your
 * own words, not `message`, which is for developers.
 *
 * A reveal that does not give the user a coupon code is not an error: it is a `RevealResult`; nor is
 * a report of a coupon code that VeraHub did not store: it is a `CodeReportResult`.
 * An error thrown by your token callback is rethrown unchanged by the call that needed the token;
 * the client calls the callback again for a later call, and, after growing pauses, for its own
 * background sends.
 */
export class VeraHubError extends Error {
  /** What went wrong. */
  readonly kind: VeraHubErrorKind;
  /** The id of the request VeraHub answered, to quote when reporting a problem. */
  readonly requestId: string | null;
  /** The HTTP status VeraHub answered with, if it answered. */
  readonly status: number | null;
  /** The problem code VeraHub answered with, if any. */
  readonly problemCode: string | null;
  /**
   * How many seconds VeraHub asked to wait before trying again, if its last answer named a wait
   * (at most a day): after too many reveals in a short time, it can be up to a minute.
   */
  readonly retryAfter: number | null;

  /** @internal */
  constructor(
    kind: VeraHubErrorKind,
    message: string,
    details: {
      readonly requestId?: string | null;
      readonly status?: number | null;
      readonly problemCode?: string | null;
      readonly retryAfter?: number | null;
    } = {},
  ) {
    super(message);
    this.name = "VeraHubError";
    this.kind = kind;
    this.requestId = details.requestId ?? null;
    this.status = details.status ?? null;
    this.problemCode = details.problemCode ?? null;
    this.retryAfter = details.retryAfter ?? null;
  }

  override toString(): string {
    let text = `VeraHubError.${this.kind}: ${this.message}`;
    if (this.status !== null) {
      text += ` (status ${String(this.status)}${this.problemCode === null ? "" : `, ${this.problemCode}`})`;
    }
    if (this.retryAfter !== null) {
      text += ` (retry after ${String(this.retryAfter)} s)`;
    }
    if (this.requestId !== null) {
      text += ` [request ${this.requestId}]`;
    }
    return text;
  }
}

/**
 * A token callback's value that cannot be a token: `misconfigured`, and the background sends pause
 * as after a callback failure. Internal: the package's entry points do not export it.
 */
export class BadTokenError extends VeraHubError {}
