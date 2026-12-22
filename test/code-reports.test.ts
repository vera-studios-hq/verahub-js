import { describe, expect, it } from "vitest";

import { ConnectionError } from "../src/internal/transport.ts";
import {
  answers,
  bodyOf,
  date,
  FakeAPI,
  fixture,
  fixtureJson,
  lastPage,
  LogLines,
  makeClient,
  ManualClock,
  drive,
  veraHubError,
} from "./support/support.ts";

const COUPON_CODE = "019a8f2e-7c41-7d30-9b5e-3f0c2a6d8e14";
const REPORTS = `/v1/me/coupon-codes/${COUPON_CODE}/reports`;

describe("code reports", () => {
  it("send the comment and read the stored report", async () => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, { status: 201, body: fixture("responses/reportCouponCode.201") });
    const client = makeClient(api);

    const result = await client.reportCouponCode(COUPON_CODE, "The shop says the code is not valid.");

    expect(result).toEqual({
      type: "reported",
      report: {
        id: "019a9a41-5b20-7c83-8e1f-2d4b6c8a0f35",
        couponCodeId: COUPON_CODE,
        comment: "The shop says the code is not valid.",
        createdAt: date("2026-12-07T18:05:00.000Z"),
        nextReportAt: date("2026-12-08T18:05:00.000Z"),
      },
    });
    const [sent] = api.receivedOf("POST", REPORTS);
    expect(sent && bodyOf(sent)).toEqual(fixtureJson("requests/reportCouponCode"));
    expect(sent?.query).toEqual({});
  });

  it("send an empty object without a comment", async () => {
    const api = new FakeAPI();
    const { comment: _, ...report } = fixtureJson("responses/reportCouponCode.201");
    api.on("POST", REPORTS, answers.json(report, 201));
    api.on("GET", `/v1/me/coupon-codes/${COUPON_CODE}`, answers.ok("responses/getCouponCode.200"));
    const client = makeClient(api);
    const couponCode = await client.couponCode(COUPON_CODE);

    const result = await client.reportCouponCode(couponCode);

    expect(result.type === "reported" ? result.report.comment : "not reported").toBeNull();
    expect(api.receivedOf("POST", REPORTS).map((request) => request.body)).toEqual(["{}"]);
  });

  it("answer a code reported within a day as a result with when it can be reported again", async () => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, answers.problem("already-reported"));
    expect(await makeClient(api).reportCouponCode(COUPON_CODE)).toEqual({
      type: "alreadyReported",
      nextReportAt: date("2026-12-08T18:05:00.000Z"),
    });
  });

  it("answer an expired code as a result", async () => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, answers.problem("coupon-code-expired"));
    expect(await makeClient(api).reportCouponCode(COUPON_CODE)).toEqual({ type: "expired" });
  });

  it("reject a code the user does not hold as couponCodeNotFound, and send no id no code can have", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes/cc-1/reports", answers.problem("coupon-code-not-found"));
    const client = makeClient(api);
    expect((await veraHubError(() => client.reportCouponCode("cc-1"))).kind).toBe("couponCodeNotFound");
    for (const id of ["", ".", "..", "a".repeat(65)]) {
      expect((await veraHubError(() => client.reportCouponCode(id))).kind).toBe("couponCodeNotFound");
    }
    expect(api.received.filter((request) => request.path.endsWith("/reports"))).toHaveLength(1);
  });

  it("send an id as one encoded path segment", async () => {
    const api = new FakeAPI();
    api.on("POST", "/v1/me/coupon-codes/a/b?c/reports", answers.problem("coupon-code-not-found"));
    await veraHubError(() => makeClient(api).reportCouponCode("a/b?c"));
    expect(api.received.filter((request) => request.method === "POST").map((request) => request.rawPath)).toEqual([
      "/v1/me/coupon-codes/a%2Fb%3Fc/reports",
    ]);
  });

  it("reject an already-reported answer without its time as unexpected", async () => {
    const api = new FakeAPI();
    const { nextReportAt: _, ...problem } = fixtureJson("problems/already-reported");
    api.on("POST", REPORTS, answers.json(problem, 409));
    const error = await veraHubError(() => makeClient(api).reportCouponCode(COUPON_CODE));
    expect(error.kind).toBe("unexpected");
    expect(error.problemCode).toBe("already-reported");
  });

  it("answer a conflict this version does not know as notAllowed", async () => {
    const api = new FakeAPI();
    // A refusal code a later API version could answer, and a conflict without a readable code.
    const bodies = [
      '{"type":"/problems/later","code":"later","title":"Conflict","status":409}',
      "<html>Conflict</html>",
    ];
    api.on("POST", REPORTS, () => ({ status: 409, body: bodies.shift() ?? "" }));
    const client = makeClient(api);
    expect(await client.reportCouponCode(COUPON_CODE)).toEqual({ type: "notAllowed" });
    expect(await client.reportCouponCode(COUPON_CODE)).toEqual({ type: "notAllowed" });
  });

  it("send an empty object for a null comment", async () => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, { status: 201, body: fixture("responses/reportCouponCode.201") });
    await makeClient(api).reportCouponCode(COUPON_CODE, null);
    expect(api.receivedOf("POST", REPORTS).map((request) => request.body)).toEqual(["{}"]);
  });

  // The fake API refuses a body the spec does not take, so each of these is one VeraHub stores.
  it.each([
    ["line breaks", "a\r\nb\rc\nd", "a\nb\nc\nd"],
    ["other control characters", "a\tb\u0000c\u007fd\u0085e", "a b c d e"],
    ["more than 500 code points", `${"😀".repeat(499)}\r\nend`, `${"😀".repeat(499)}\n`],
    ["what VeraHub takes", `${"😀".repeat(498)}\u00a0\n`, `${"😀".repeat(498)}\u00a0\n`],
  ])("send a comment as VeraHub takes it: %s", async (_, typed, sent) => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, { status: 201, body: fixture("responses/reportCouponCode.201") });
    await makeClient(api).reportCouponCode(COUPON_CODE, typed);
    expect(api.receivedOf("POST", REPORTS).map(bodyOf)).toEqual([{ comment: sent }]);
  });

  it.each([42, { text: "x", email: "a@example.com" }, () => "x"])(
    "send no comment that is not a string: %s",
    async (comment) => {
      const api = new FakeAPI();
      // @ts-expect-error -- a JavaScript app can pass any value
      const error = await veraHubError(() => makeClient(api).reportCouponCode(COUPON_CODE, comment));
      expect(error.kind).toBe("unexpected");
      expect(api.receivedOf("POST", REPORTS)).toEqual([]);
    },
  );

  it("reject a value that is no coupon code as couponCodeNotFound without a request", async () => {
    const api = new FakeAPI();
    const client = makeClient(api);
    for (const value of [undefined, null, 42]) {
      // @ts-expect-error -- a JavaScript app can pass any value
      expect((await veraHubError(() => client.reportCouponCode(value))).kind).toBe("couponCodeNotFound");
      // @ts-expect-error -- a JavaScript app can pass any value
      expect((await veraHubError(() => client.reveal(value))).kind).toBe("couponNotFound");
    }
    expect(api.received.filter((request) => request.method === "POST")).toEqual([]);
  });

  it("answer alreadyReported when the report is retried after its answer was lost", async () => {
    const api = new FakeAPI();
    let attempts = 0;
    api.on("POST", REPORTS, () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ConnectionError("failed", "The connection was lost.");
      }
      return answers.problem("already-reported");
    });
    const clock = new ManualClock();
    const result = await drive(clock, makeClient(api, { clock }).reportCouponCode(COUPON_CODE, "x"));
    expect(result).toEqual({ type: "alreadyReported", nextReportAt: date("2026-12-08T18:05:00.000Z") });
    expect(attempts).toBe(2);
  });

  it("never write the comment to the log, whatever VeraHub answers", async () => {
    // The engine's text of a JSON syntax error quotes about ten characters around the error: the
    // marker is short enough to show up in it.
    const marker = "SECRET";
    const comment = `my ${marker} note`;
    const answersInTurn = [
      {
        status: 201,
        body: fixture("responses/reportCouponCode.201").replace("The shop says the code is not valid.", comment),
      },
      answers.problem("request-invalid"),
      answers.problem("coupon-code-not-found"),
      answers.problem("already-reported"),
      // A malformed answer whose syntax error the engine would quote with the comment.
      { status: 201, body: `{"comment": x${marker}}` },
    ];
    const api = new FakeAPI();
    api.on("POST", REPORTS, () => answersInTurn.shift() ?? answers.noContent);
    const log = new LogLines();
    const client = makeClient(api, { log });
    const messages: string[] = [];
    for (let index = 0; index < 5; index++) {
      await client.reportCouponCode(COUPON_CODE, comment).catch((error: unknown) => messages.push(String(error)));
    }
    expect(log.lines.length).toBeGreaterThan(0);
    expect([...log.lines, ...messages].filter((line) => line.includes(marker))).toEqual([]);
  });

  it("reject another refusal status as an error", async () => {
    const api = new FakeAPI();
    api.on("POST", REPORTS, answers.problem("request-invalid"));
    const error = await veraHubError(() => makeClient(api).reportCouponCode(COUPON_CODE, "ok"));
    expect(error.kind).toBe("unexpected");
    expect(error.status).toBe(400);
  });
});

describe("a coupon code's codeReport", () => {
  it("says whether the code can be reported, and when again", async () => {
    const api = new FakeAPI();
    api.on("GET", `/v1/me/coupon-codes/${COUPON_CODE}`, answers.ok("responses/getCouponCode.200"));
    api.on(
      "GET",
      "/v1/me/coupon-codes/blocked",
      answers.json({
        ...fixtureJson("responses/getCouponCode.200"),
        codeReport: { allowed: false, nextReportAt: "2026-12-08T18:05:00.000Z" },
      }),
    );
    const client = makeClient(api);
    expect((await client.couponCode(COUPON_CODE)).codeReport).toEqual({ isAllowed: true, nextReportAt: null });
    expect((await client.couponCode("blocked")).codeReport).toEqual({
      isAllowed: false,
      nextReportAt: date("2026-12-08T18:05:00.000Z"),
    });
  });

  it("is null when the answer has none or one this version cannot read, and the code still reads", async () => {
    const api = new FakeAPI();
    const { codeReport: _, ...without } = fixtureJson("responses/getCouponCode.200");
    api.on("GET", "/v1/me/coupon-codes/older", answers.json(without));
    api.on("GET", "/v1/me/coupon-codes/odd", answers.json({ ...without, codeReport: "yes" }));
    const client = makeClient(api);
    for (const id of ["older", "odd"]) {
      const couponCode = await client.couponCode(id);
      expect(couponCode.code).toBe("ALPEN-7K4Q-92XD");
      expect(couponCode.codeReport).toBeNull();
    }
  });

  it("comes with every coupon code the fixtures carry", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/coupon-codes", lastPage("responses/listCouponCodes.200"));
    api.on("GET", "/v1/me/offers/o-1", answers.ok("responses/getOffer.200"));
    api.on("POST", "/v1/me/coupon-codes", { status: 201, body: fixture("responses/revealCoupon.201") });
    const client = makeClient(api);
    const allowed = { isAllowed: true, nextReportAt: null };
    // The second is expired, so it cannot be reported.
    expect((await client.couponCodes().loadNext()).map((couponCode) => couponCode.codeReport)).toEqual([
      allowed,
      { isAllowed: false, nextReportAt: null },
    ]);
    expect((await client.offerDetail("o-1")).couponCodes.map((couponCode) => couponCode.codeReport)).toEqual([allowed]);
    const revealed = await client.reveal("c-1");
    expect(revealed.type === "revealed" ? revealed.couponCode.codeReport : null).toEqual(allowed);
  });
});
