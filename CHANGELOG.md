# Changelog

Each version was built against the publisher API specification in `spec/publisher.json` at its
tag. The VeraHub SDKs share major and minor versions: the iOS SDK
([`verahub-ios`](https://github.com/vera-studios-hq/verahub-ios)) and the Android SDK
([`verahub-android`](https://github.com/vera-studios-hq/verahub-android)) at the same minor version
have the same features.

## 0.4.0

Your app can tell whether a user gets another code of a coupon, and the preview shows more of the
states your screens need. Code written for 0.3.0 builds and runs, with three things to check:

- `usePagedList` is loading (`isLoading`) while its list is `null`, and in the first render of a list
  whose first page is not loaded, so "no offers" no longer shows for a moment. A screen that passes
  `null` for good, such as while no user is signed in or after your own query for the list failed,
  now stays loading: show something else there. A list that has pages shows them in the first
  render.
- A `Coupon` or `CouponCode` your code builds itself, such as a test double, needs `revealsNewCode`.
- A test on the preview's sample data that counts its offers or coupon codes, or expects every code
  the user holds to be current, needs adjusting: there is more of it, as listed below.

What is new:

- A `Coupon`, and the `coupon` of a `CouponCode`, carry `revealsNewCode`: whether a reveal gives the
  user a new code now. A code they keep for good and a code whose waiting period is over looked the
  same before; now your app can offer a new code only when there is one. The README shows what to
  show in each case.
- An offer's detail keeps a coupon the user holds an unexpired code of, also when it is sold out or
  not available to your app right now. So whoever took a coupon's last code still finds the offer,
  the coupon, and their code. `isListed` on a coupon code's offer says whether that detail opens, no
  longer that a coupon of the offer can still be had. This comes from VeraHub and reaches apps with
  0.3 too.
- A report's comment is sent as VeraHub takes it: line breaks as line feeds, any other control
  character as a space, and the first 500 Unicode code points. Such a comment was rejected as
  `unexpected` before, also in the preview. Your own cleaning still works, and you can drop it.
- The preview has more sample data: four offers across categories, one without a subline and a wide
  logo, category counts that match them, a coupon whose new code comes with a `nextRevealAt`, and an
  expired coupon code whose coupon gives a new one. Every sample offer opens, and every sample
  coupon can be revealed. The first offer and its coupons are as before.
- The preview's images load: each is a placeholder in the size VeraHub serves, as a data URL. The
  URLs of before did not resolve. A Content Security Policy where you use the preview needs `data:`
  in its `img-src`.
- The preview can show a code that cannot be reported, an expired code, and a refused report: its
  options take `report`, a `CodeReportBehaviour`. `{ type: "notAllowed" }` shows the user's codes
  as ones that cannot be reported, `{ type: "expired" }` shows the codes the user holds at the
  start expired, and `{ type: "refusedAtReport", refusal }` keeps the codes reportable and answers
  a report with that result (`notAllowed` or `expired`). Without the option, the preview answers as
  before.
- When your token callback fails during one of the client's own sends, the log names the type of its
  error only, no longer its text, which could hold the `userId` or a token. Your own calls still
  reject with it unchanged.
- A consent or offer views send that VeraHub refused is logged with the answer's status, problem
  code, and request id, as in the iOS and Android SDKs.
- An id with half of a surrogate pair is refused as `offerNotFound`, `couponNotFound`, or
  `couponCodeNotFound`, as any other id VeraHub cannot have, no longer with a `URIError`; a
  `feedId` with one is left out. `offers({ category })` with one in the category fails with a
  `VeraHubError`, as any other category VeraHub refuses.

## 0.3.0

The first version on npm (`npm install @vera-studios/verahub`). It includes 0.2.0, which was given
out only as a packed build; that version's section of
[`CHANGELOG.md`](https://github.com/vera-studios-hq/verahub-js/blob/main/CHANGELOG.md#020) lists
what it brought. The SDK is checked in web apps; Capacitor and React Native are not checked yet.

Users can report a coupon code that did not work at the brand's shop. Code written for 0.2.0
that reads the SDK's types builds and behaves as before; a `CouponCode` your code builds itself,
such as a test double, needs `codeReport` (`null` will do).

- `reportCouponCode(couponCode, comment)` reports a coupon code, with the user's comment if they
  wrote one, and `reportCouponCode(couponCodeId, comment)` by its id. It returns a
  `CodeReportResult`: `{ type: "reported", report }`; `{ type: "alreadyReported", nextReportAt }`
  for a code reported in the last 24 hours, which stores nothing and is meant for a thank-you or
  "already reported today", not an error message; `{ type: "expired" }` for an expired code; or
  `{ type: "notAllowed" }` for a refusal this version does not know. A code the user does not hold
  rejects as `couponCodeNotFound`. A comment holds up to 500 Unicode code points, with the line
  feed as its only control character; VeraHub refuses others, which rejects as `unexpected`.
- A `CouponCode` carries `codeReport`: whether it can be reported now (`isAllowed`) and, after a
  report, when it can be reported again (`nextReportAt`).
- The preview answers reports as a deployment does: once, then `alreadyReported` for 24 hours, and
  a comment VeraHub would refuse rejects as `unexpected`.

## 0.2.0

The first version of the VeraHub SDK for JavaScript, `@vera-studios/verahub`, for web apps, with
types; the README shows how to add it.

- `VeraHubClient` for one end user, with the benefit kinds your screens show (`["coupon"]`),
  stated without a default: offers by feed load and category, categories, the offer detail (also
  by id with its list's `feedId`), a coupon's reveal with its result, and the user's coupon codes,
  each list paged by the SDK.
- The user token from your callback, refreshed once when it expires; every request names the
  user, so a token of another user is refused.
- Offer views from `offerBecameVisible` and `offerBecameHidden`, with analytics consent, sent in
  batches and at once when the page becomes hidden.
- `VeraHubError` with a `kind` and the wait VeraHub asked for (`retryAfter`).
- React hooks in `@vera-studios/verahub/react`: `useVeraHubClient`, `VeraHubProvider` and
  `useVeraHub`, `usePagedList`, and `useOfferVisibility`.
- `VeraHubPreviewServer` in `@vera-studios/verahub/preview`: a client on sample data, with no
  network and no backend.
