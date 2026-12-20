import { describe, expect, it } from "vitest";

import { Spec } from "./support/spec.ts";

/** The check the fake API runs on every request: the API refuses what its spec does not define. */
describe("the spec check", () => {
  const kinds = { "verahub-benefit-kinds": "coupon" };
  const spec = Spec.publisher;

  it("passes a request the spec defines", () => {
    expect(
      spec.violations({ method: "GET", rawPath: "/v1/me/offers", query: { cursor: ["c-2"] }, headers: kinds }),
    ).toEqual([]);
    expect(
      spec.violations({
        method: "PUT",
        rawPath: "/v1/me/consent",
        query: {},
        headers: kinds,
        body: '{"analytics":true,"personalisation":false}',
      }),
    ).toEqual([]);
  });

  it("finds an unknown query parameter", () => {
    expect(
      spec.violations({ method: "GET", rawPath: "/v1/me/offers/o-1", query: { sort: ["new"] }, headers: kinds }),
    ).toEqual(["GET /v1/me/offers/{offerId}: query parameter sort is not in the spec"]);
  });

  it("finds a missing required header", () => {
    expect(spec.violations({ method: "GET", rawPath: "/v1/me/categories", query: {} })).toEqual([
      "GET /v1/me/categories: required header VeraHub-Benefit-Kinds is missing",
    ]);
  });

  it("finds an unknown benefit kind", () => {
    expect(
      spec.violations({
        method: "GET",
        rawPath: "/v1/me/categories",
        query: {},
        headers: { "VeraHub-Benefit-Kinds": "voucher" },
      }),
    ).not.toEqual([]);
  });

  it("finds an unknown or null body field", () => {
    expect(
      spec.violations({
        method: "PUT",
        rawPath: "/v1/me/consent",
        query: {},
        headers: kinds,
        body: '{"analytics":true,"personalisation":false,"updatedAt":null}',
      }),
    ).toEqual(["PUT /v1/me/consent: body.updatedAt is not in the schema"]);
    expect(
      spec.violations({
        method: "POST",
        rawPath: "/v1/me/events",
        query: {},
        headers: kinds,
        body: '{"sentAt":"2026-11-29T10:00:00Z","events":[{"id":"e-1","name":"offerViewed","occurredAt":"2026-11-29T09:59:58Z","properties":{"offerId":"o-1"},"extra":1}]}',
      }),
    ).toEqual(["POST /v1/me/events: body.events[0].extra is not in the schema"]);
  });

  it("finds a path the spec does not have", () => {
    expect(spec.violations({ method: "GET", rawPath: "/v1/me/offers/a/b", query: {} })).toEqual([
      "GET /v1/me/offers/a/b is not in the spec",
    ]);
  });

  it("finds an empty path parameter", () => {
    expect(spec.violations({ method: "GET", rawPath: "/v1/me/offers/", query: {}, headers: kinds })).toEqual([
      "GET /v1/me/offers/ is not in the spec",
    ]);
  });

  it("checks a path parameter as the server decodes it", () => {
    expect(
      spec.violations({ method: "GET", rawPath: `/v1/me/offers/${"a".repeat(65)}`, query: {}, headers: kinds }),
    ).toEqual(["GET /v1/me/offers/{offerId}: path.offerId is longer than 64"]);
    // 64 characters, each sent as three encoded bytes.
    expect(
      spec.violations({ method: "GET", rawPath: `/v1/me/offers/${"%C3%A4".repeat(64)}`, query: {}, headers: kinds }),
    ).toEqual([]);
  });
});
