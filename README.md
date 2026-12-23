# VeraHub SDK for JavaScript

The TypeScript SDK for web apps that show VeraHub offers. Apps in a web view (Capacitor) and React
Native are meant to use it too, but it is not yet checked in either: until it is, test the parts
you use there before you release. The Swift SDK for iOS is
[`verahub-ios`](https://github.com/vera-studios-hq/verahub-ios), the Kotlin SDK for Android
[`verahub-android`](https://github.com/vera-studios-hq/verahub-android).

> **Preview.** Versions `0.x` follow the publisher API while it is being built, and can change
> between minor versions. Routes not built yet answer `501`.

No dependencies, nothing written to disk, and types included. It is tested in Chromium and Node;
it needs only `fetch`, `AbortController`, and timers. React hooks come as a second entry point,
for React 18 or later (tested with React 19).

## Add the package

```sh
npm install @vera-studios/verahub
```

Each version is published from this repository's release workflow, with
[provenance](https://docs.npmjs.com/generating-provenance-statements) that names the commit it was
built from.

It has three entry points:

- `@vera-studios/verahub`: the client;
- `@vera-studios/verahub/react`: React hooks on the client;
- `@vera-studios/verahub/preview`: sample data for building screens without a backend, where you
  build and preview them. It does not belong in the app you release.

The package is ES modules only; every current bundler, Metro included, reads them.

## Build a screen on sample data

`VeraHubPreviewServer` stands in for VeraHub: its `client` answers from sample offers, categories,
and coupon codes, with no network and no token. Its codes start with `PREVIEW-` and work in no shop,
and its images are placeholders in the sizes VeraHub serves, as data URLs.

```tsx
import type { Offer, VeraHubClient } from "@vera-studios/verahub";
import { VeraHubPreviewServer } from "@vera-studios/verahub/preview";
import { useOfferVisibility, usePagedList } from "@vera-studios/verahub/react";
import { useMemo } from "react";

function OfferList({ client }: { client: VeraHubClient }) {
  const list = useMemo(() => client.offers(), [client]);
  const { items, isLoading, isComplete, loadNext } = usePagedList(list);
  return (
    <ul>
      {items.map((offer) => (
        <OfferCard key={offer.id} client={client} offer={offer} />
      ))}
      {isLoading && <li>Loading…</li>}
      {isComplete && items.length === 0 && <li>No offers right now.</li>}
      {!isComplete && !isLoading && <button onClick={loadNext}>More</button>}
    </ul>
  );
}

function OfferCard({ client, offer }: { client: VeraHubClient; offer: Offer }) {
  const ref = useOfferVisibility(client, offer);
  return (
    <li ref={ref}>
      <strong>{offer.brand.name}</strong> {offer.valueText} {offer.title}
    </li>
  );
}

// In Storybook or a development build:
const client = new VeraHubPreviewServer({ benefitKinds: ["coupon"] }).client;
```

Reveals answer as on a deployment. The sample user holds a code of the first offer's first coupon,
and a new code for it comes later (its `nextRevealAt`): revealing it answers
`{ type: "revealed", couponCode, created: false }` with the held code. Its second coupon gives a new
code, `created: true`, which is the user's for good: revealing it again answers that code with
`created: false`. The second offer's coupon gives a new code that has a `nextRevealAt` itself, and
the user holds an expired code of the third's, whose waiting period is over: it gives a new one.

A report of a code answers as on a deployment too: once, and then `alreadyReported` for 24 hours,
with the code's `codeReport` showing it.

To see your other states, pass options: `reveal: { type: "unavailable", reason: "soldOut" }` answers
every reveal that would give a new code as unavailable, as when the coupon ran out after your screen
loaded it, `reveal: { type: "rateLimited", retryAfter: 30 }` refuses every reveal as too many in a
short time ([Errors](#errors)), and `latency` sets the seconds each answer takes. `sentViews` lists
the offer views the client has sent.

For reports, two options show a state your report button reads before any report:
`report: { type: "notAllowed" }` shows the user's codes, also ones revealed later, as ones that
cannot be reported (`codeReport?.isAllowed` is `false`, with no `nextReportAt`), and
`report: { type: "expired" }` shows the codes the user holds at the start expired, while a code
revealed afterwards is current; a report of one answers `notAllowed` or `expired`. A button you
disable or hide for these never sends that report, so
`report: { type: "refusedAtReport", refusal: "notAllowed" }` (or `refusal: "expired"`) keeps the
codes reportable and answers a report with that result instead, as when VeraHub refuses a code after
your screen loaded it; after `expired`, the reported code shows as expired. The sample's own expired
code stays expired under every option: it cannot be reported, and a report of it answers `expired`.

## Create the client for a signed-in user

Your app never holds a VeraHub API key. Your backend asks VeraHub for a user token with its key
(`POST /v1/user-tokens`) and passes the `token` of VeraHub's answer to your app. The client asks
for it through a callback that gets the `userId` and returns that token.

```ts
import { VeraHubClient, VeraHubEnvironment } from "@vera-studios/verahub";

const client = new VeraHubClient({
  environment: VeraHubEnvironment.sandbox,
  userId: user.id,
  benefitKinds: ["coupon"],
  consent: { analytics: user.allowsAnalytics, personalisation: user.allowsPersonalisation },
  token: (userId) => myBackend.verahubToken(userId),
});
```

- `benefitKinds` states the kinds of benefit your screens show; today that is `"coupon"`. There is
  no default: offers, their counts, and their details are computed from the kinds you state, so a
  kind a later SDK version adds reaches your app only once you state it and show it.
- Create one client per signed-in user and keep it. When the user signs out or another user signs
  in, call `client.signOut()` and create a new client. A client runs a periodic send until it is
  signed out, so never create one per render.
- The client asks your callback for a token when it starts (it sends the consent then), when
  VeraHub says the token expired, and again, with growing pauses for its own background sends,
  after VeraHub refused a token or the callback failed. Every request names the `userId`, and
  VeraHub refuses a token of another user, so one user never sees another's codes.
- The client keeps the token in memory only, so a web app asks your callback once per page load.
  Get a new token from VeraHub each time and do not cache it on your backend: when VeraHub refused
  a token, the next call of your callback replaces it.
- An error your callback throws is rethrown by the call that needed the token. A value that cannot
  be a token, not a string, empty, or with a character a header cannot carry (a trailing newline
  from a plain-text answer, say), is never sent: the call fails as `misconfigured` without the
  value in the error or the log. In both cases the next call asks the callback again, and the
  client's background sends pause as after any callback failure.
- Pass consent changes with `client.updateConsent(consent)`. Without analytics consent, no offer
  view leaves the device; a send under way stops at its next attempt when the consent is withdrawn
  or the user signs out.
- Use `VeraHubEnvironment.sandbox` while you build and test, `VeraHubEnvironment.production` in the
  app you release; the tokens must come from the same environment.

In React, `useVeraHubClient` does this for you: it creates the client for the options you pass,
signs it out when the user changes or the component unmounts, and passes consent changes on.
`VeraHubProvider` and `useVeraHub` hand it to your screens:

```tsx
import { VeraHubEnvironment } from "@vera-studios/verahub";
import { useVeraHubClient, VeraHubProvider } from "@vera-studios/verahub/react";

function App({ user }: { user: User | null }) {
  const client = useVeraHubClient(
    user && {
      environment: VeraHubEnvironment.sandbox,
      userId: user.id,
      benefitKinds: ["coupon"],
      consent: { analytics: user.allowsAnalytics, personalisation: user.allowsPersonalisation },
      token: (userId) => myBackend.verahubToken(userId),
    },
  );
  return <VeraHubProvider client={client}>{/* your screens: useVeraHub() */}</VeraHubProvider>;
}
```

It returns `null` until the client exists, after the first render, and while no user is signed in.
A client starts sending (the consent, with a token from your callback) as soon as it is created, so
create it in the browser or the app, never while rendering on a server.

## Offers, categories, and the detail

```ts
const feed = client.offers({ category: "sports-outdoors" }); // a new feed load
const firstPage = await feed.loadNext();
if (!feed.isComplete) {
  const nextPage = await feed.loadNext(); // the SDK keeps the cursor
}

const categories = await client.categories(); // CategorySummary[]
const detail = await client.offerDetail(offer); // or offerDetail(offerId) for a deep link

const carousel = client.offers({ pageSize: 10 }); // up to 10 per page instead of 50
```

When your list hands its detail screen only plain values, such as a route's parameters, pass the
offer's `feedId` with its id, so the open and its click-outs are traced to the list:

```ts
navigate(`/offers/${offer.id}?feed=${encodeURIComponent(offer.feedId ?? "")}`);
// on the detail screen:
const detail = await client.offerDetail(params.offerId, searchParams.get("feed"));
```

`feedId` is opaque: store it as it is and do not parse it. VeraHub ignores one more than 24 hours
old; the detail still loads. It is `null` for an offer not taken from a list, and
`offerDetail(offerId)` without it is for an offer opened from elsewhere, such as a deep link or a
coupon code.

A `CategorySummary` has a `key` (what `offers({ category })` takes), a German `name`, and an
`offerCount`; hide a category with 0.

`offers` and `couponCodes` take a `pageSize` of 1 to 100; without one, a page holds up to 50. A
smaller size counts as 1, a larger one as 100, and every page of a list asks for its first page's
size. `usePagedList(list)` renders a list in React: it loads the first page and the next on
`loadNext()`; pass a new list (`useMemo`) to start a new feed load. Pass `null` while there is no
client yet: it is loading, as a list whose first page is. A list is empty once it `isComplete`
without items. While no user is signed in, or when your own query for the list failed, show
something else instead.

Report each offer of a list with `client.offerBecameVisible(offer)` and
`client.offerBecameHidden(offer)`: visible when at least half of it is on screen, hidden when less
is. On the web, `useOfferVisibility(client, offer)` returns a ref that does it with an
`IntersectionObserver`; in React Native (not checked yet), call the two from your list's
`onViewableItemsChanged` with `itemVisiblePercentThreshold: 50`. Offers are plain data: keep them,
or copies, in your state or query cache; the client knows an offer's list load by its `feedId`. An
offer visible for one second counts as one view, once per feed load; the SDK keeps the timer, sends
the views in batches, and drops them when the user has not given analytics consent. When VeraHub or
the connection fails, it sends again after pauses growing from 5 seconds to 5 minutes; when VeraHub
refuses the consent or the views for good, it stops sending until the consent changes. When the page
becomes hidden (the user switches tabs or closes the page), it sends what is queued at once; whether
that send finishes when a web view's app goes to the background is not yet checked.

## Coupons and coupon codes

An offer carries its `coupons`. A coupon has a `title`, a `valueText`, its `conditions`, an
`endsAt`, a `clickOut`, whether a reveal gives the user a new code now (`revealsNewCode`), and,
while they wait for one, `nextRevealAt`. The user gets a code of a coupon by revealing it; a
`CouponCode` is what one reveal gave them: the `code`, when it was revealed and when it expires, its
`clickOut`, the `coupon` it came from, and the `offer` (its brand, and whether its detail still
opens).

`revealsNewCode` decides what to show at a coupon, also at the `coupon` of a code the user holds:

| `revealsNewCode` | `nextRevealAt` | Show                                                                                |
| ---------------- | -------------- | ----------------------------------------------------------------------------------- |
| `true`           | `null`         | a button that reveals it: the user's first code, or another one                     |
| `false`          | a date         | the code they hold, and when a new one comes                                        |
| `false`          | `null`         | the code they hold, without a button: it is theirs for good, or no new code is left |

It is as of when you loaded the offer or code: load it again once `nextRevealAt` has passed.

Read a code to show it, and reveal only when the user asks for one. The offer's detail carries the
user's codes from that offer, newest first; `couponCodes()` lists all of them, expired ones
included, and `couponCode(couponCodeId)` reads one:

```ts
const detail = await client.offerDetail(offer);
const held = detail.couponCodes.find((couponCode) => couponCode.coupon.id === coupon.id); // show it, if the user has one

const result = await client.reveal(coupon); // when the user taps "Get code"
switch (result.type) {
  case "revealed":
    show(result.couponCode.code, result.couponCode.clickOut);
    break;
  case "unavailable":
    showUnavailable(result.reason); // "soldOut", "quotaReached", "notAvailable", "other"
    break;
}

const couponCodes = client.couponCodes(); // the user's codes, newest first
const firstCodes = await couponCodes.loadNext(); // CouponCode[]
const one = await client.couponCode(storedId);
```

A reveal of a coupon the user holds a code of returns that code, `created: false`: a code they keep
for good, or their latest while they wait for a new one (`couponCode.coupon.nextRevealAt`). So a
repeated tap or a retry never gives a second code. Once the waiting period is over, though, a reveal
gives a new code if the coupon has one: that is why a screen that only shows a code reads it
instead. `reveal(couponId)` reveals by id, such as a coupon code's `coupon.id` when its
`revealsNewCode` is `true`.

Every coupon and coupon code carries a click-out. Open its `url` unaltered in the system browser
or an in-app browser tab, never in a web view or an iframe: on the web a link that opens a new tab
(`<a href={url} target="_blank" rel="noopener">`), as browsers can block `window.open`; in
Capacitor the Browser plugin, in React Native `Linking.openURL` or an in-app browser (neither
checked yet). Do not store it: use the one that comes with the offer or code each time you load it.

### Report a code that did not work

When a code fails at the brand's shop, the user can report it from your app; someone at VeraHub
follows it up, and the app gets no follow-up status. Offer a button at the code with an optional
comment, and thank the user:

```ts
// The button: disabled while reporting is not allowed, hidden for an expired code.
const canReport = couponCode.codeReport?.isAllowed ?? true;
const showButton = !couponCode.isExpired;

const result = await client.reportCouponCode(couponCode, comment);
switch (result.type) {
  case "reported":
    showThanks();
    break;
  case "alreadyReported":
    showThanks({ reportedToday: true }); // a result, not an error
    break;
  case "expired":
    hideReportButton();
    break;
  case "notAllowed":
    disableReportButton(); // a refusal this SDK version does not know
    break;
}
```

A code can be reported once in 24 hours; within them a report answers `alreadyReported` with
`nextReportAt`, and stores nothing. The SDK retries a report whose answer was lost, so a first
report can also answer `alreadyReported`: thank the user either way. `notAllowed` is VeraHub
refusing the report for a reason this SDK version does not know; nothing was stored. `codeReport`
says whether a report is allowed now and, after one, `nextReportAt`; read it again with the code
after a report. It is `null` when VeraHub's answer did not carry it, or carried one this SDK
version cannot read.

Pass the comment as the user typed it. VeraHub takes up to 500 Unicode code points
(`[...comment].length`), and the SDK sends the first 500: limit your text field, so the user sees
where the comment ends. The SDK sends line breaks as line feeds and any other control character,
such as a tab, as a space. A comment that is not a string is never sent: the call rejects as
`unexpected`. VeraHub stores the comment trimmed, and a blank one as none.
`reportCouponCode(couponCodeId, comment)` reports by id; an id the user holds no code with rejects
as `couponCodeNotFound`.

## Errors

Calls reject with a `VeraHubError`; branch on its `kind`:

| Kind                 | What happened                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `noConnection`       | VeraHub cannot be reached: the device is offline, or the browser refused it.                        |
| `serviceUnavailable` | VeraHub cannot answer now, also after retrying; see `retryAfter`.                                   |
| `rateLimited`        | Too many requests in a short time; try again after `retryAfter`.                                    |
| `signedOut`          | The client was signed out; create a new one.                                                        |
| `userDeleted`        | Your backend deleted the user at VeraHub; call `signOut()`.                                         |
| `userMismatch`       | The token callback returned a token of another user; nothing shown.                                 |
| `offerNotFound`      | The offer is no longer listed; reload.                                                              |
| `couponNotFound`     | No coupon has the id a reveal named; reload the offer.                                              |
| `couponCodeNotFound` | The user holds no coupon code with this id.                                                         |
| `listExpired`        | VeraHub can no longer continue the list; start a new one.                                           |
| `sdkUnsupported`     | This SDK version is no longer served; update it.                                                    |
| `misconfigured`      | An invalid `userId`, no benefit kinds, an unusable token, or no `fetch`.                            |
| `unexpected`         | An answer this SDK version does not understand (quote the request id), or a value it will not send. |

After `noConnection`, `serviceUnavailable`, and `rateLimited`, the user can try again; the SDK has
already retried what can pass by itself. `misconfigured`, `userMismatch`, and `unexpected` are for
you to look into: show users a general text, as for a kind you do not know.

An error's `message` is for developers; show users your own words. An error your token callback
throws is rethrown unchanged. A reveal that gives no code is a result, not an error, and so is a
report that VeraHub did not store.

A client whose user was deleted answers `userDeleted` until its token expires, within 60 minutes.
The next token your backend issues for that `userId`, to this client or a new one, starts a new
user at VeraHub without coupon codes.

The SDK waits out a `Retry-After` of up to 10 seconds itself. A longer one fails the call at once,
and the error's `retryAfter` says how many seconds to wait. After many reveals in a short time the
kind is `rateLimited` and the wait can be up to a minute, so tell the user when they can try again.

To see what the SDK does, pass `logLevel: "info"` (or `"debug"`) and filter the console for
`[VeraHub]`. The SDK never logs a token, a code, a report's comment, or the `userId`; it names
each request by its path, offer and coupon code ids included, so keep logging off in the app you
release.

## Versions

The SDK uses semantic versioning. The VeraHub SDKs share major and minor versions: the iOS and
Android SDKs at the same minor version have the same features, while patch versions are each SDK's
own. Each version was built against the publisher API specification in
[`spec/publisher.json`](spec/publisher.json).

## Licence

MIT, see [LICENSE](LICENSE).
