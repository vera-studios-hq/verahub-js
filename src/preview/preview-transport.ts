import type { Clock } from "../internal/clock.ts";
import { randomId } from "../internal/platform.ts";
import { codePoints } from "../internal/session.ts";
import type { HttpRequest, HttpResponse, Transport } from "../internal/transport.ts";
import { parseDate } from "../internal/wire.ts";
import type { RevealUnavailableReason } from "../models.ts";
import { fixtures } from "./fixtures.ts";
import { type Query, SamplePages } from "./sample-pages.ts";

type JsonObject = Record<string, unknown>;

/** What a reveal answers in the preview. */
export type RevealBehaviour =
  | { readonly type: "succeed" }
  | { readonly type: "unavailable"; readonly reason: RevealUnavailableReason }
  | { readonly type: "rateLimited"; readonly retryAfter: number };

/** What the user's coupon codes say about reporting them, and what a report answers, in the preview. */
export type CodeReportBehaviour =
  | { readonly type: "succeed" }
  | { readonly type: "notAllowed" }
  | { readonly type: "expired" }
  | { readonly type: "refusedAtReport"; readonly refusal: "notAllowed" | "expired" };

/** An offer view the client sent, as VeraHub would have received it. */
export interface SentView {
  readonly offerId: string;
  readonly feedId: string;
  readonly occurredAt: Date;
}

const DAY_MS = 24 * 3600 * 1000;

/** A coupon code's `codeReport` when it cannot be reported, with no time to try again. */
const notAllowed: JsonObject = { allowed: false };

/** `couponCode` expired at `at`, as a deployment shows an expired code: it cannot be reported. */
function expired(couponCode: JsonObject, at: number): JsonObject {
  return { ...couponCode, expiresAt: new Date(at).toISOString(), expired: true, codeReport: { ...notAllowed } };
}

/** A refusal of a reveal or a report with a code no SDK version knows yet. */
const unknownConflict: JsonObject = {
  type: "/problems/preview-conflict",
  code: "preview-conflict",
  title: "Conflict",
  status: 409,
  detail: "The preview answers a refusal this SDK version does not know.",
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/** A deep copy of the fixture `name`. */
function fixture(name: string): JsonObject {
  const value: unknown = JSON.parse(JSON.stringify(fixtures[name] ?? null));
  if (!isObject(value)) {
    throw new Error(`The preview has no fixture ${name}`);
  }
  return value;
}

function problem(code: string): [number, JsonObject] {
  const body = fixture(`problems/${code}`);
  return [typeof body["status"] === "number" ? body["status"] : 500, body];
}

/** The offers of the sample's list, which every other route of the preview answers from too. */
function sampleOffers(): JsonObject[] {
  return objects(fixture("responses/listOffers.200")["items"]);
}

/** `couponCode` with its code replaced by a visibly fake one. */
function withPreviewCode(couponCode: JsonObject): JsonObject {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "PREVIEW-";
  for (let index = 0; index < 4; index++) {
    code += letters[Math.floor(Math.random() * letters.length)] ?? "A";
  }
  return { ...couponCode, code };
}

function couponIdOf(couponCode: JsonObject): unknown {
  return isObject(couponCode["coupon"]) ? couponCode["coupon"]["id"] : undefined;
}

/** A comment as VeraHub takes it: at most 500 code points, with the line feed as its only control character. */
function isValidComment(comment: string): boolean {
  return (
    codePoints(comment) <= 500 &&
    Array.from(comment).every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return character === "\n" || !(code <= 0x1f || (code >= 0x7f && code <= 0x9f));
    })
  );
}

/** The path below `/v1/me` and the query of a request's URL; the preview needs no `URL`. */
function split(url: string): { path: string[]; query: Query } {
  const [beforeQuery = "", queryText = ""] = url.split("?", 2);
  const pathText = beforeQuery.replace(/^[a-z]+:\/\/[^/]+/i, "");
  const path = pathText
    .split("/")
    .filter((segment) => segment !== "")
    .map(decodeURIComponent)
    .slice(2);
  const query: Record<string, string[]> = {};
  for (const pair of queryText.split("&").filter((part) => part !== "")) {
    const [key = "", value = ""] = pair.split("=", 2);
    (query[decodeURIComponent(key)] ??= []).push(decodeURIComponent(value));
  }
  return { path, query };
}

/**
 * Answers the client's requests as the publisher API would, from the fixtures, and keeps the
 * coupon codes the user reveals in memory.
 */
export class PreviewTransport {
  /** The user's coupon codes, newest first, as the coupon-code list carries them. */
  private readonly couponCodes: JsonObject[];
  /** When the sample's coupons end and its codes expire. */
  private readonly later: string;
  /** When a coupon with a waiting period gives a new code. */
  private readonly nextRevealAt: string;
  readonly sentViews: SentView[] = [];

  constructor(
    private readonly reveal: RevealBehaviour,
    private readonly report: CodeReportBehaviour,
    private readonly latencyMs: number,
    private readonly clock: Clock,
  ) {
    const now = clock.now();
    // A waiting period ends a month after the preview started, so it is always ahead, as a
    // deployment shows it only while the user waits.
    this.nextRevealAt = new Date(now + 30 * DAY_MS).toISOString();
    // A sample coupon ends and a sample code expires a year after the preview started, so the
    // sample never shows an ended coupon or an expired code that says it is not expired. The sample's
    // expired code stays as it is.
    this.later = new Date(now + 365 * DAY_MS).toISOString();
    this.couponCodes = objects(fixture("responses/listCouponCodes.200")["items"]).map((item) => {
      const couponCode = withPreviewCode(item);
      couponCode["coupon"] = this.current(isObject(couponCode["coupon"]) ? couponCode["coupon"] : {});
      if (couponCode["expiresAt"] !== undefined && couponCode["expired"] !== true) {
        couponCode["expiresAt"] = this.later;
      }
      return this.heldAtStart(couponCode, now);
    });
  }

  readonly transport: Transport = async (request: HttpRequest): Promise<HttpResponse> => {
    if (this.latencyMs > 0) {
      await this.clock.sleep(this.latencyMs);
    }
    const { path, query } = split(request.url);
    let body: unknown = null;
    try {
      body = request.body === null ? null : JSON.parse(request.body);
    } catch {
      body = null;
    }
    this.reopenCodeReports();
    const hasKinds = Object.keys(request.headers).some((name) => name.toLowerCase() === "verahub-benefit-kinds");
    // As the API does, a request without the benefit kinds is refused.
    const [status, answer] = hasKinds
      ? this.route(request.method, path, query, isObject(body) ? body : null)
      : problem("request-invalid");
    const headers: Record<string, string> = {
      "content-type": status < 400 ? "application/json" : "application/problem+json",
      "x-request-id": `preview-${randomId().slice(0, 8)}`,
    };
    if (status === 429 && this.reveal.type === "rateLimited") {
      // As a deployment sends it: whole seconds, at least 1; at most the day the client takes.
      const retryAfter = this.reveal.retryAfter;
      const seconds = Number.isNaN(retryAfter) ? 1 : Math.min(Math.max(1, retryAfter), 86_400);
      headers["retry-after"] = String(Math.ceil(seconds));
    }
    return {
      status,
      header: (name) => headers[name.toLowerCase()] ?? null,
      body: answer === null ? "" : JSON.stringify(answer),
    };
  };

  /** The answer to `method /v1/me/<path>`. */
  private route(
    method: string,
    path: readonly string[],
    query: Query,
    body: JsonObject | null,
  ): [number, JsonObject | null] {
    // `offers/<offerId>` and `coupon-codes/<couponCodeId>` match as `offers/*` and so on.
    const id = path[1] ?? "";
    const route = `${method} ${(path.length > 1 ? [path[0], "*", ...path.slice(2)] : path).join("/")}`;
    switch (route) {
      case "GET offers": {
        const list = fixture("responses/listOffers.200");
        let items = sampleOffers().map((offer) => this.offerNow(offer));
        const category = query["category"]?.[0];
        if (category !== undefined) {
          items = items.filter((offer) => objects(offer["categories"]).some((entry) => entry["key"] === category));
        }
        // A list's later pages keep the feed load of its first, as the API's do.
        const feedId = SamplePages.list(query) ?? randomId();
        const page = SamplePages.page(items, feedId, (offer) => String(offer["id"]), query);
        if (page === null) {
          return problem("cursor-invalid");
        }
        const { nextCursor: _, ...rest } = list;
        return [200, { ...rest, items: page.items, feedId, ...(page.next === null ? {} : { nextCursor: page.next }) }];
      }
      case "GET offers/*": {
        const offer = sampleOffers().find((candidate) => candidate["id"] === id);
        if (offer === undefined) {
          return problem("offer-not-found");
        }
        const couponCodes = this.couponCodes.filter(
          (couponCode) => isObject(couponCode["offer"]) && couponCode["offer"]["id"] === id,
        );
        return [200, { ...this.offerNow(offer), couponCodes }];
      }
      case "GET categories":
        return [200, fixture("responses/listCategories.200")];
      case "GET coupon-codes": {
        const page = SamplePages.page(
          this.couponCodes,
          "coupon-codes",
          (couponCode) => String(couponCode["id"]),
          query,
        );
        if (page === null) {
          return problem("cursor-invalid");
        }
        return [200, { items: page.items, ...(page.next === null ? {} : { nextCursor: page.next }) }];
      }
      case "GET coupon-codes/*": {
        const couponCode = this.couponCodes.find((candidate) => candidate["id"] === id);
        return couponCode === undefined ? problem("coupon-code-not-found") : [200, couponCode];
      }
      case "POST coupon-codes":
        return typeof body?.["couponId"] === "string"
          ? this.revealCoupon(body["couponId"])
          : problem("request-invalid");
      case "POST coupon-codes/*/reports": {
        // As the API checks it, before the coupon code: a string of at most 500 code points as sent,
        // whose only control character is the line feed.
        const comment = body?.["comment"];
        if (comment !== undefined && (typeof comment !== "string" || !isValidComment(comment))) {
          return problem("request-invalid");
        }
        return this.reportCouponCode(id, comment);
      }
      case "PUT consent": {
        const analytics = body?.["analytics"];
        const personalisation = body?.["personalisation"];
        if (typeof analytics !== "boolean" || typeof personalisation !== "boolean") {
          return problem("request-invalid");
        }
        return [200, { analytics, personalisation, updatedAt: new Date(this.clock.now()).toISOString() }];
      }
      case "POST events":
        for (const event of objects(body?.["events"])) {
          const properties = isObject(event["properties"]) ? event["properties"] : {};
          const { offerId, feedId } = properties;
          if (event["name"] !== "offerViewed" || typeof offerId !== "string" || typeof feedId !== "string") {
            continue;
          }
          const occurredAt =
            (typeof event["occurredAt"] === "string" ? parseDate(event["occurredAt"]) : null) ??
            new Date(this.clock.now());
          this.sentViews.push({ offerId, feedId, occurredAt });
        }
        return [204, null];
      default:
        return [404, { type: "about:blank", title: "Not Found", status: 404 }];
    }
  }

  /**
   * A code report as a deployment answers it: once per coupon code in 24 hours, not for an expired
   * one; the coupon code's `codeReport` then says when it can be reported again.
   */
  private reportCouponCode(id: string, comment: string | undefined): [number, JsonObject | null] {
    const couponCode = this.couponCodes.find((candidate) => candidate["id"] === id);
    if (couponCode === undefined) {
      return problem("coupon-code-not-found");
    }
    if (couponCode["expired"] === true) {
      return problem("coupon-code-expired");
    }
    const refusal = this.report.type === "refusedAtReport" ? this.report.refusal : undefined;
    // A refusal this SDK version does not know, as a later API version could answer.
    if (this.report.type === "notAllowed" || refusal === "notAllowed") {
      return [409, { ...unknownConflict }];
    }
    // The code expired after the screen loaded it, so it now shows as expired.
    if (refusal === "expired") {
      Object.assign(couponCode, expired(couponCode, this.clock.now()));
      return problem("coupon-code-expired");
    }
    const now = this.clock.now();
    const blocked = isObject(couponCode["codeReport"]) ? couponCode["codeReport"]["nextReportAt"] : undefined;
    const until = typeof blocked === "string" ? parseDate(blocked) : null;
    if (until !== null && until.getTime() > now) {
      const [status, answer] = problem("already-reported");
      return [status, { ...answer, nextReportAt: blocked }];
    }
    const nextReportAt = new Date(now + DAY_MS).toISOString();
    couponCode["codeReport"] = { allowed: false, nextReportAt };
    // Stored trimmed, and an empty or blank comment as none.
    const trimmed = comment?.trim() ?? "";
    return [
      201,
      {
        id: randomId(),
        couponCodeId: id,
        ...(trimmed === "" ? {} : { comment: trimmed }),
        createdAt: new Date(now).toISOString(),
        nextReportAt,
      },
    ];
  }

  /**
   * A code the user holds when the preview starts, as the preview's report behaviour shows it: not
   * allowed to report, or expired at `at`, as a deployment shows an expired code.
   */
  private heldAtStart(couponCode: JsonObject, at: number): JsonObject {
    switch (this.report.type) {
      case "succeed":
      case "refusedAtReport":
        return couponCode;
      case "notAllowed":
        return { ...couponCode, codeReport: { ...notAllowed } };
      case "expired":
        return couponCode["expired"] === true ? couponCode : expired(couponCode, at);
      // For a behaviour from untyped JavaScript that this version does not know.
      default:
        return couponCode;
    }
  }

  /** Turns each coupon code whose report window has passed reportable again, as a deployment shows it. */
  private reopenCodeReports(): void {
    const now = this.clock.now();
    for (const couponCode of this.couponCodes) {
      const state = couponCode["codeReport"];
      const until =
        isObject(state) && typeof state["nextReportAt"] === "string" ? parseDate(state["nextReportAt"]) : null;
      if (until !== null && until.getTime() <= now) {
        couponCode["codeReport"] = { allowed: true };
      }
    }
  }

  private revealCoupon(couponId: string): [number, JsonObject | null] {
    const isAsked = (candidate: JsonObject): boolean => candidate["id"] === couponId;
    const offer = sampleOffers().find((candidate) => objects(candidate["coupons"]).some(isAsked));
    const coupon = objects(offer?.["coupons"]).find(isAsked);
    if (offer === undefined || coupon === undefined) {
      return problem("coupon-not-found");
    }
    // The reveal limit counts before anything else, as on a deployment.
    if (this.reveal.type === "rateLimited") {
      return problem("rate-limited");
    }
    // As the API answers: the code the user holds of the coupon, whatever has happened to the coupon
    // since; in the preview it always blocks a new one, a waiting period, where it has one, being ahead.
    const held = this.couponCodes.find((couponCode) => couponIdOf(couponCode) === couponId);
    if (held !== undefined) {
      return [200, held];
    }
    if (this.reveal.type === "unavailable") {
      switch (this.reveal.reason) {
        case "soldOut":
          return problem("sold-out");
        case "quotaReached":
          return problem("quota-reached");
        case "notAvailable":
          return problem("not-available");
        case "other":
          // A refusal this SDK version does not know, as a later API version could answer.
          return [409, { ...unknownConflict }];
      }
    }
    // A new code is the user's for good, except of the coupon the sample's reveal is of: that one
    // gives another code after a waiting period.
    const sample = fixture("responses/revealCoupon.201");
    const { clickOut, ...source } =
      couponIdOf(sample) === couponId && isObject(sample["coupon"])
        ? { ...coupon, nextRevealAt: sample["coupon"]["nextRevealAt"] }
        : coupon;
    const couponCode: JsonObject = {
      ...withPreviewCode(sample),
      id: randomId(),
      revealedAt: new Date(this.clock.now()).toISOString(),
      expiresAt: this.later,
      clickOut,
      coupon: this.current(source),
      offer: { id: offer["id"], listed: true, brand: offer["brand"] },
      ...(this.report.type === "notAllowed" && { codeReport: { ...notAllowed } }),
    };
    this.couponCodes.unshift(couponCode);
    return [201, couponCode];
  }

  /** `coupon` with its end and its waiting period, if it has them, ahead. */
  private current(coupon: JsonObject): JsonObject {
    return {
      ...coupon,
      ...(coupon["endsAt"] !== undefined && { endsAt: this.later }),
      ...(coupon["nextRevealAt"] !== undefined && { nextRevealAt: this.nextRevealAt }),
    };
  }

  /**
   * An offer as it stands for the user: a coupon they hold a code of waits until `nextRevealAt`,
   * one they hold none of answers at once.
   */
  private offerNow(offer: JsonObject): JsonObject {
    return {
      ...offer,
      coupons: objects(offer["coupons"]).map((entry) => {
        const { nextRevealAt: _, ...coupon } = this.current(entry);
        const held = this.couponCodes.find((couponCode) => couponIdOf(couponCode) === coupon["id"]);
        if (held === undefined) {
          return coupon;
        }
        const heldCoupon = isObject(held["coupon"]) ? held["coupon"] : {};
        return heldCoupon["nextRevealAt"] === undefined
          ? coupon
          : { ...coupon, nextRevealAt: heldCoupon["nextRevealAt"] };
      }),
    };
  }
}
