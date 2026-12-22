import { describe, expect, it } from "vitest";

import {
  answers,
  eventually,
  FakeAPI,
  fixtureJson,
  LogLines,
  makeClient,
  ManualClock,
  offerPage,
  veraHubError,
} from "./support/support.ts";

const USER_ID = "user-48151623";

/** A `user-mismatch` whose server-written text quotes the `userId`. */
const mismatch = answers.json(
  { ...fixtureJson("problems/user-mismatch"), detail: `The token belongs to another user than ${USER_ID}.` },
  403,
);

// The background sends' lines are the same in every VeraHub SDK.
describe("the log never contains the userId", () => {
  it("when a consent is refused for another user", async () => {
    const api = new FakeAPI();
    api.on("PUT", "/v1/me/consent", mismatch);
    const log = new LogLines();
    makeClient(api, { userId: USER_ID, log });

    const line =
      "error [VeraHub] Sending the consent failed; it is sent again later: HTTP 403 user-mismatch [request req-1]";
    await eventually("the failed consent's log line", () => log.lines.includes(line));

    expect(log.lines.filter((text) => text.includes(USER_ID))).toEqual([]);
  });

  it("when offer views and a call are refused for another user", async () => {
    const api = new FakeAPI();
    api.on("GET", "/v1/me/offers", offerPage(["o-1"], "feed-1", null));
    api.on("GET", "/v1/me/categories", mismatch);
    api.on("POST", "/v1/me/events", mismatch);
    const log = new LogLines();
    const clock = new ManualClock();
    const client = makeClient(api, { userId: USER_ID, log, clock });

    const [offer] = await client.offers().loadNext();
    expect((await veraHubError(() => client.categories())).kind).toBe("userMismatch");
    if (offer === undefined) {
      throw new Error("the feed has no offer");
    }
    client.offerBecameVisible(offer);
    for (let step = 0; step < 12; step++) {
      await clock.advance(500);
    }

    const line = "error [VeraHub] Sending 1 offer views failed: HTTP 403 user-mismatch [request req-4]";
    await eventually("the failed views' log line", () => log.lines.includes(line));
    expect(log.lines.filter((text) => text.includes(USER_ID))).toEqual([]);
  });

  it("when the token callback throws: its error is named by its type only", async () => {
    class BackendError extends Error {
      override readonly name = `BackendError(${this.message})`;
    }
    const log = new LogLines();
    makeClient(new FakeAPI(), {
      userId: USER_ID,
      log,
      token: (userId) => Promise.reject(new BackendError(`https://backend.invalid/token?user=${userId}`)),
    });

    await eventually("the failed consent's log line", () => log.lines.length > 0);

    expect(log.lines).toEqual([
      "error [VeraHub] Sending the consent failed; it is sent again later: the token callback threw BackendError",
    ]);
  });
});
