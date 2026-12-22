// The JSON of the publisher API, kept apart from the public types so this layer can change, or be
// generated, without changing what apps see. Unknown fields are ignored; requests carry only the
// fields the spec names, and leave an optional field out rather than sending null.

import type {
  Brand,
  CodeReport,
  CodeReportState,
  CategorySummary,
  ClickOut,
  Coupon,
  CouponCode,
  Offer,
  OfferDetail,
  RemoteImage,
  RevealUnavailableReason,
} from "../models.ts";
import type { Log } from "./log.ts";

/** An answer, or a part of it, this SDK version cannot read. */
export class Unreadable extends Error {
  constructor(at: string, what: string) {
    super(`${at} ${what}`);
    this.name = "Unreadable";
  }
}

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, at: string): JsonObject {
  if (!isObject(value)) {
    throw new Unreadable(at, "is not an object");
  }
  return value;
}

function field(source: JsonObject, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
}

function string(source: JsonObject, key: string, at: string): string {
  const value = field(source, key);
  if (typeof value !== "string") {
    throw new Unreadable(`${at}.${key}`, "is not a string");
  }
  return value;
}

function optionalString(source: JsonObject, key: string, at: string): string | null {
  const value = field(source, key);
  return value === undefined || value === null ? null : string(source, key, at);
}

function integer(source: JsonObject, key: string, at: string): number {
  const value = field(source, key);
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Unreadable(`${at}.${key}`, "is not an integer");
  }
  return value;
}

function boolean(source: JsonObject, key: string, at: string): boolean {
  const value = field(source, key);
  if (typeof value !== "boolean") {
    throw new Unreadable(`${at}.${key}`, "is not a boolean");
  }
  return value;
}

function array(source: JsonObject, key: string, at: string): readonly unknown[] {
  const value = field(source, key);
  if (!Array.isArray(value)) {
    throw new Unreadable(`${at}.${key}`, "is not an array");
  }
  return value;
}

const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** An RFC 3339 date-time, as the spec's `format: date-time` states it. */
export function parseDate(text: string): Date | null {
  if (!RFC_3339.test(text)) {
    return null;
  }
  const time = Date.parse(text.toUpperCase());
  return Number.isNaN(time) ? null : new Date(time);
}

function date(source: JsonObject, key: string, at: string): Date {
  const value = parseDate(string(source, key, at));
  if (value === null) {
    throw new Unreadable(`${at}.${key}`, "is not an RFC 3339 date-time");
  }
  return value;
}

function optionalDate(source: JsonObject, key: string, at: string): Date | null {
  const value = field(source, key);
  return value === undefined || value === null ? null : date(source, key, at);
}

function url(source: JsonObject, key: string, at: string): string {
  const value = string(source, key, at);
  if (!/^https?:\/\/[^\s]+$/i.test(value)) {
    throw new Unreadable(`${at}.${key}`, "is not an absolute http or https URL");
  }
  return value;
}

/**
 * The items of a list that could be read, logging those that could not: one item this SDK version
 * cannot read does not fail its page.
 */
export function readable<Item>(
  items: readonly unknown[],
  list: string,
  log: Log,
  read: (item: unknown, at: string) => Item,
): Item[] {
  const result: Item[] = [];
  items.forEach((item, index) => {
    try {
      result.push(read(item, `${list}[${String(index)}]`));
    } catch (error) {
      if (!(error instanceof Unreadable)) {
        throw error;
      }
      log.error(`Skipped an item of ${list} this SDK version cannot read: ${error.message}`);
    }
  });
  return result;
}

function image(value: unknown, at: string): RemoteImage {
  const source = object(value, at);
  // The preview's sample images are data URLs, so they show without a network.
  const isInline = string(source, "url", at).startsWith("data:image/");
  return {
    url: isInline ? string(source, "url", at) : url(source, "url", at),
    width: integer(source, "width", at),
    height: integer(source, "height", at),
  };
}

function brand(value: unknown, at: string): Brand {
  const source = object(value, at);
  let logoWide: RemoteImage | null = null;
  const wide = field(source, "logoWide");
  if (wide !== undefined && wide !== null) {
    try {
      logoWide = image(wide, `${at}.logoWide`);
    } catch (error) {
      // An optional image this device cannot read is left out, as if it had none.
      if (!(error instanceof Unreadable)) {
        throw error;
      }
    }
  }
  return { name: string(source, "name", at), logo: image(field(source, "logo"), `${at}.logo`), logoWide };
}

/**
 * A coupon's `revealsNewCode`. A VeraHub that does not state it yet answers as in 0.3: whatever is
 * not waiting may give a new code.
 */
function revealsNewCode(source: JsonObject, nextRevealAt: Date | null, at: string): boolean {
  const stated = field(source, "revealsNewCode");
  return stated === undefined || stated === null ? nextRevealAt === null : boolean(source, "revealsNewCode", at);
}

function clickOut(value: unknown, at: string): ClickOut {
  return { url: url(object(value, at), "url", at) };
}

function coupon(value: unknown, at: string, feedId: string | null): Coupon {
  const source = object(value, at);
  const nextRevealAt = optionalDate(source, "nextRevealAt", at);
  return {
    id: string(source, "id", at),
    title: string(source, "title", at),
    valueText: string(source, "valueText", at),
    conditions: optionalString(source, "conditions", at),
    endsAt: optionalDate(source, "endsAt", at),
    nextRevealAt,
    revealsNewCode: revealsNewCode(source, nextRevealAt, at),
    clickOut: clickOut(field(source, "clickOut"), `${at}.clickOut`),
    feedId,
  };
}

/** An offer, in the list and as the detail's own fields. */
function offer(value: unknown, at: string, feedId: string | null, log: Log): Offer {
  const source = object(value, at);
  const images = object(field(source, "images"), `${at}.images`);
  return {
    id: string(source, "id", at),
    brand: brand(field(source, "brand"), `${at}.brand`),
    valueText: string(source, "valueText", at),
    title: string(source, "title", at),
    subline: optionalString(source, "subline", at),
    description: string(source, "description", at),
    images: {
      wide: image(field(images, "wide"), `${at}.images.wide`),
      square: image(field(images, "square"), `${at}.images.square`),
      tall: image(field(images, "tall"), `${at}.images.tall`),
    },
    categories: array(source, "categories", at).map((item, index) => {
      const categoryAt = `${at}.categories[${String(index)}]`;
      const category = object(item, categoryAt);
      return { key: string(category, "key", categoryAt), name: string(category, "name", categoryAt) };
    }),
    coupons: readable(array(source, "coupons", at), "an offer's coupons", log, (item, itemAt) =>
      coupon(item, itemAt, feedId),
    ),
    feedId,
  };
}

export function couponCode(value: unknown, at = "the coupon code"): CouponCode {
  const source = object(value, at);
  const fromCoupon = object(field(source, "coupon"), `${at}.coupon`);
  const fromOffer = object(field(source, "offer"), `${at}.offer`);
  const nextRevealAt = optionalDate(fromCoupon, "nextRevealAt", `${at}.coupon`);
  return {
    id: string(source, "id", at),
    code: string(source, "code", at),
    revealedAt: date(source, "revealedAt", at),
    expiresAt: optionalDate(source, "expiresAt", at),
    isExpired: boolean(source, "expired", at),
    clickOut: clickOut(field(source, "clickOut"), `${at}.clickOut`),
    coupon: {
      id: string(fromCoupon, "id", `${at}.coupon`),
      title: string(fromCoupon, "title", `${at}.coupon`),
      valueText: string(fromCoupon, "valueText", `${at}.coupon`),
      conditions: optionalString(fromCoupon, "conditions", `${at}.coupon`),
      endsAt: optionalDate(fromCoupon, "endsAt", `${at}.coupon`),
      nextRevealAt,
      revealsNewCode: revealsNewCode(fromCoupon, nextRevealAt, `${at}.coupon`),
    },
    offer: {
      id: string(fromOffer, "id", `${at}.offer`),
      isListed: boolean(fromOffer, "listed", `${at}.offer`),
      brand: brand(field(fromOffer, "brand"), `${at}.offer.brand`),
    },
    codeReport: codeReportState(field(source, "codeReport"), `${at}.codeReport`),
  };
}

/** A coupon code's `codeReport`; `null` without one, or with one this SDK version cannot read. */
function codeReportState(value: unknown, at: string): CodeReportState | null {
  if (value === undefined || value === null) {
    return null;
  }
  try {
    const source = object(value, at);
    return { isAllowed: boolean(source, "allowed", at), nextReportAt: optionalDate(source, "nextReportAt", at) };
  } catch (error) {
    if (!(error instanceof Unreadable)) {
      throw error;
    }
    return null;
  }
}

export function codeReport(value: unknown): CodeReport {
  const at = "the code report";
  const source = object(value, at);
  return {
    id: string(source, "id", at),
    couponCodeId: string(source, "couponCodeId", at),
    comment: optionalString(source, "comment", at),
    createdAt: date(source, "createdAt", at),
    nextReportAt: date(source, "nextReportAt", at),
  };
}

export interface OfferPage {
  readonly feedId: string;
  readonly nextCursor: string | null;
  /** The page's offers, read with the feedId of the list's first page. */
  readonly offers: (feedId: string) => Offer[];
}

export function offerPage(value: unknown, log: Log): OfferPage {
  const source = object(value, "the offer list");
  const items = array(source, "items", "the offer list");
  return {
    feedId: string(source, "feedId", "the offer list"),
    nextCursor: optionalString(source, "nextCursor", "the offer list"),
    offers: (feedId) => readable(items, "the offers", log, (item, at) => offer(item, at, feedId, log)),
  };
}

export function categories(value: unknown, log: Log): CategorySummary[] {
  const source = object(value, "the category list");
  return readable(array(source, "items", "the category list"), "the categories", log, (item, at) => {
    const category = object(item, at);
    return {
      key: string(category, "key", at),
      name: string(category, "name", at),
      offerCount: integer(category, "offerCount", at),
    };
  });
}

export function offerDetail(value: unknown, feedId: string | null, log: Log): OfferDetail {
  // The detail is the offer's own fields with the user's coupon codes beside them.
  const source = object(value, "the offer detail");
  return {
    offer: offer(source, "the offer detail", feedId, log),
    couponCodes: readable(array(source, "couponCodes", "the offer detail"), "an offer's coupon codes", log, couponCode),
  };
}

export function couponCodePage(value: unknown, log: Log): { items: CouponCode[]; nextCursor: string | null } {
  const source = object(value, "the coupon code list");
  return {
    items: readable(array(source, "items", "the coupon code list"), "the coupon codes", log, couponCode),
    nextCursor: optionalString(source, "nextCursor", "the coupon code list"),
  };
}

/** A problem the API answered with: the fields the SDK reads. */
export function problemFields(body: string): {
  code: string | null;
  detail: string | null;
  requestId: string | null;
} {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { code: null, detail: null, requestId: null };
  }
  if (!isObject(value)) {
    return { code: null, detail: null, requestId: null };
  }
  const text = (key: string): string | null => {
    const found = field(value, key);
    return typeof found === "string" ? found : null;
  };
  return { code: text("code"), detail: text("detail"), requestId: text("requestId") };
}

/** The reason a reveal's problem stands for, or `null` for a problem that is an error. */
export function unavailableReason(status: number, code: string | null): RevealUnavailableReason | null {
  if (status !== 409) {
    return null;
  }
  switch (code ?? "") {
    case "sold-out":
      return "soldOut";
    case "quota-reached":
      return "quotaReached";
    case "not-available":
      return "notAvailable";
    default:
      return "other";
  }
}

/** The `nextReportAt` of the problem `already-reported`; `null` when it is missing or unreadable. */
export function alreadyReportedUntil(body: string): Date | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  const until = isObject(value) ? field(value, "nextReportAt") : undefined;
  return typeof until === "string" ? parseDate(until) : null;
}

/** UTC with milliseconds, as the API writes dates. */
export function formatDate(time: number): string {
  return new Date(time).toISOString();
}
