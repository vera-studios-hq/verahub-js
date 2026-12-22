# VeraHub SDK for JavaScript — agent and contributor guide

What the SDK is: [README.md](README.md). This file covers how it is built.

## Layout

- One npm package, `@vera-studios/verahub`, ES modules with declarations, from `src/`:
  - `.` (`src/index.ts`): the client, framework-free, for web apps, Capacitor, and React Native;
  - `./react` (`src/react/`): React hooks on the client;
  - `./preview` (`src/preview/`): the client on sample data, with no network and no backend.
- `src/internal/` is the HTTP and JSON layer and the client's machinery; the entry points never
  export it. `src/internal/platform.ts` is the only module that reads browser globals, each behind
  a check that it exists (`.oxlintrc.json` enforces it).
- The Swift SDK is the public repository `vera-studios-hq/verahub-ios`, the Kotlin SDK
  `vera-studios-hq/verahub-android`; this SDK was ported from them against the same fixtures.
- `spec/publisher.json`: the publisher spec the SDK is built against, copied from a deployment's
  public URL. `spec/source.json` names the VeraHub commit it came from, for maintainers only:
  publishers cannot open VeraHub's repository, so release notes link `spec/publisher.json` at the
  release's tag.
- `fixtures/`: JSON taken from the spec's examples, which every SDK must parse: `responses/`
  (`<operationId>.<status>.json`), `requests/` (`<operationId>.json`), and `problems/`
  (`<code>.json`). Never edit them by hand.
- `sample-images/`: one picture per image size of the spec (`<width>x<height>.png`), the same in
  every SDK. `scripts/fixtures` puts them into the preview's copy of the fixtures as data URLs, so
  the preview shows its images without a network, and fails for a size without one.

## The spec and the fixtures

- `scripts/sync-spec <commit> [<spec URL>]` copies the spec, records the commit, and rewrites the
  fixtures and their copy in the preview module (`src/preview/fixtures.ts`). The default URL is
  the development deployment, which serves the newest spec. `verahub-ios` and `verahub-android`
  sync the same spec with their own copies of the script; all three repositories build a minor
  version against the same spec.
- `scripts/fixtures --check` fails when the fixtures and the spec differ; CI runs it.
- Build against what the spec states. A route the deployment has not built answers `501`; the
  tests against a deployment pass with a note for it only while the spec still documents that
  `501`, and fail once it drops it.

## Rules for every SDK

This section is the same in `verahub-ios`, `verahub-android`, and `verahub-js`: a change of it, and
a change of behaviour it describes, lands in all three.

- Hand-written, with its own public types; the HTTP and JSON layer is internal, so it can be
  replaced without changing what apps see. Swift has no third-party dependency; Kotlin depends
  only on the standard library, kotlinx.coroutines, and kotlinx.serialization (its JSON tree, no
  compiler plugin), at the lowest versions it builds with, which `verahub-android` checks on the
  published artifacts. TypeScript has no dependency: React is an optional peer of its hooks entry
  point alone, at the lowest major version the hooks work with; its core needs only `fetch`,
  `AbortController`, and timers from the runtime, and reads browser-only APIs in one module,
  which checks for each.
- The Kotlin SDK needs Android 8.0 (API 26): its public types use `java.time` (`Instant`), which
  older Android has only when the app turns on core library desugaring. Lowering it means
  public types that do not need `java.time`.
- Nothing on disk: no identifiers, events, or response cache. Storage would need publishers to be
  told first. Kotlin's `HttpURLConnection` cannot opt out of a `CookieHandler` the app installs
  for the whole process; VeraHub's API sets no cookies. TypeScript's requests send no cookies or
  credentials and no referrer; no HTTP cache keeps an answer, as each says
  `Cache-Control: no-store`.
- The `VeraHub-Client` header carries exactly `sdk`, `os`, `app`, `build`, `device`, `locale`, and
  `tz`, as ASCII strings of at most 128 characters. A new value is announced to publishers before
  an SDK sends it.
- Every `/v1/me` request sends `VeraHub-Expected-User` with the client's `userId`. Every request
  carries `VeraHub-Benefit-Kinds` with the kinds the app stated when it created the client: there
  is no default, and none stated fails every call as misconfigured without a request. The SDK
  never states a kind for the app.
- Requests carry only the query parameters and fields the spec names, and leave an optional field
  out instead of sending `null`; the API refuses unknown ones with `400`. The tests' fake API
  checks every request against `spec/publisher.json`.
- A report's comment is sent as the API takes it, never refused for its form: line breaks as line
  feeds, any other control character as a space, and the first 500 code points.
- The token is refreshed only after `401` `user-token-expired`, once per request, with one call
  of the callback for concurrent requests. A signed-out client returns nothing, also for answers
  that arrive after the sign-out.
- Transient answers (`429`, `500`, `502`, `503`, `504`, a timeout, a lost connection) are retried
  up to three attempts; `Retry-After` is honoured up to 10 seconds, and a longer one fails the
  call with the wait in the error's `retryAfter` (`VeraHubError`, `VeraHubException`; a reveal's
  can be up to 60 seconds); a `429` is the kind `rateLimited` (`RATE_LIMITED` in Kotlin).
  `fetch` does not tell an offline device from a lost connection, so TypeScript retries every
  failed request before it fails as `noConnection`.
- Offer views: one second at least half visible, once per feed load and offer, only with
  analytics consent and after the consent was sent; never for an offer whose feed load the SDK
  did not list itself, such as a detail opened with an app-passed `feedId`. The TypeScript SDK
  knows a feed load by its id, so a detail's offer opened with the `feedId` of a load it listed
  counts too, and its coupons carry their `feedId` as a public field. `sentAt` is stamped at each
  attempt. The queue is in memory, sent every 5 seconds, at 20 events, and when the app
  goes to the background; an event is dropped after 3 failed sends. The send when the app goes
  to the background runs in background time from Foundation's expiring activity
  (`ProcessInfo.performExpiringActivity`, so no UIKit), asked for only with views to send, and
  given back once: when the send is over, or when the time runs out, which cuts the send off and
  keeps its views queued. Android has no such grant without a dependency: the Kotlin SDK sends
  at once when the system reports the app's UI hidden (`onTrimMemory(TRIM_MEMORY_UI_HIDDEN)`).
  The TypeScript SDK sends at once when the page becomes hidden (`visibilitychange`), with
  requests that outlive the page (`keepalive`); without a document, as in React Native, it has
  no such signal. Views queued before analytics consent
  was withdrawn never leave, also when it is given again, and views of a feed load more than 23
  hours old are not counted or sent (the API takes them for 24 hours).
- Ids from outside (an offer id from a deep link) are one encoded path segment; an id no offer,
  coupon, or coupon code can have is `offerNotFound`, `couponNotFound`, or `couponCodeNotFound`
  without a request. A `feedId` the app passes with an offer id is left
  out when it is empty or longer than 64 code points, as VeraHub counts them, instead of failing
  the call. One list item the SDK cannot read is skipped and logged, not a failed page.
- Background sends (consent, events) recheck before every attempt, and abandon it when the client
  signed out, the analytics consent is withdrawn (events), or a newer consent exists (consent).
  After a transient failure or a refused token they pause for 5 seconds, doubling to 5 minutes
  (at least the `Retry-After`) until a send succeeds or the consent changes; after a permanent
  refusal (other 4xx) they stop, and drop the queue, until the consent changes.
- Logs are off by default and never contain a token, a code, a report's comment, or the
  `userId`. A request is named by its method and its API path, offer and coupon code ids
  included, never by its query. An answer the SDK cannot read is named, in the log and in the
  error, by what could not be read (a field, or that the answer is not JSON), never by a value
  from it or by the parser's text, which can quote one. A failed background send is named by
  the answer's status, problem code, and request id, never by its `detail`, and the token
  callback's own error by its type only, as its text can hold the `userId` or a token.

## How the TypeScript SDK follows the others

- The public types are plain data (interfaces), so apps can keep them, or copies, in React state
  or a query cache. What ties an offer or a coupon to its list load is its `feedId`, a public
  field of both (Swift and Kotlin keep the coupon's internal); the client remembers when it loaded
  each list (`ViewTracker.recordListed`), so it needs no reference to the objects it returned.
- Swift's and Kotlin's overloads are one method each, told apart by the argument:
  `offerDetail(offer)` or `offerDetail(offerId, feedId?)`, `reveal(coupon)` or `reveal(couponId)`,
  `reportCouponCode(couponCode, comment?)` or `reportCouponCode(couponCodeId, comment?)`.
- Enumerations are string unions (`"coupon"`, `"rateLimited"`); a reveal's result is a union
  tagged by `type`. JavaScript callers can pass any value, so the client checks what it is given
  at runtime: unknown benefit kinds are left out, and a token callback's value that is not a
  string fails as `misconfigured`.
- There is no structured cancellation: a call runs until it answers, and `signOut()` makes every
  pending call reject as `signedOut`. Nothing ends a client but `signOut()`; its periodic send
  keeps no Node process alive (`unref`), but it runs until then.
- Tests and the preview create clients on other dependencies (transport, clock, the background
  signal) through `withDependencies` (`src/internal/dependencies.ts`), which the public
  constructor reads; the constructor takes the options alone.

## Commands

Tools come from `mise.toml` (`mise install`, then `pnpm install`).

- `scripts/check`: the quality gate, as CI runs it (fixtures, shellcheck, `oxfmt`, `oxlint`,
  `tsc`, the unit tests, and the published package's shape with `publint` and
  `@arethetypeswrong/cli`). Run it before every commit.
- `pnpm vitest run <file> [-t "<test name>"]`: one test file or test.
- Tests against a deployment: set `VERAHUB_API_URL` and `VERAHUB_API_KEY` (a publisher API key of
  a test app there) and run `pnpm test:deployment`, in Node, and `pnpm test:browser`, the client in
  Chromium (after `pnpm exec playwright install chromium`), which proves CORS and the send when
  the page goes to the background; both are skipped without them. CI runs them against the
  development deployment, whose seeded test app's key is public on purpose, and against the
  sandbox with the `VERAHUB_SANDBOX_API_KEY` secret; without it, only a pull request passes (forks
  get no secrets). The catalogue tests make a new end user per run and delete it, so runs never
  share its reveal limit; each run takes unique codes of the seeded pool per deployment.
- `pnpm pack`: the package as npm would publish it, for an app to try a change before a release.
- Untested: the tests run in Node and Chromium only, so WebKit (Safari, iOS web views), Firefox,
  Android's WebView, and React Native's `fetch` and Hermes are not exercised, nor React 18, the
  lowest version the peer range names. Whether `keepalive` sends finish when a Capacitor app goes
  to the background needs a check on a device.

## Versions and releases

- Semantic versioning, `0.x` while the API is in preview. The VeraHub SDKs share major and minor
  versions, so a version means the same features on every platform; patch versions run per
  platform. A minor version is released on any platform only once each of its features has landed
  in every SDK that exists at that minor version (today `verahub-ios`, `verahub-android`, and this
  repository).
- A new benefit kind lands in a minor version: it reaches only apps that state it, so apps
  compile and behave unchanged.
- Tags are plain versions (`0.3.0`).
- The version is `version` in `package.json` and `SDK_VERSION` in `src/version.ts`, which the SDK
  names to VeraHub (`js/<version>`); a test keeps them equal.
- A release: set both, add the section `## <version>` to `CHANGELOG.md` (or rename its
  `## Unreleased` section to the version), merge, then run the Release workflow on `main` with the
  version: first as a dry run, its default, then with the box unchecked; the run list and the
  approvals name it "Dry run" or "Release". It checks the version, the notes, that the tag is new,
  and that CI passed on the commit; packs the package (`pnpm pack`) in a job without credentials;
  publishes that tarball to npm with provenance through trusted publishing, refusing a version npm
  has from other bytes (`scripts/npm-publish`); then tags the version and publishes the release. The
  order is fixed, what cannot be undone first: npm, then the tag, then the release, which announces
  the version; when a step fails, the next ones do not start. Both runs release `main` as it is when
  they start, so if `main` moved after the dry run (a Renovate merge, say), run the dry run again
  before the release. A dry run packs the package, checks that npm does not have the version,
  exchanges the job's OIDC token with npm as a publish starts (which proves the trusted publisher's
  repository, workflow, and environment, not that it allows `npm publish`), checks the release app's
  key, takes an existing tag as a warning, and publishes, drafts, and tags nothing; it cannot prove
  that the tag rulesets let the app tag. A version on npm is never published again, also after it
  was unpublished, so a broken one is followed by the next patch version.
- npm's trusted publisher of the package (its settings on npmjs.com) names this repository, the
  workflow `release.yml`, and the environment `npm`, and allows `npm publish` (npm sets new ones to
  `npm stage publish` alone otherwise); no npm token exists for it, and the package refuses tokens
  (Require two-factor authentication and disallow tokens), so every version comes from the workflow,
  with provenance. Staged publishing, where each version waits for a maintainer's approval with
  npm's second factor, was weighed and left out: it would add an approval in another console to
  every release and stop the run until it is given, while the SDKs are to release together in one
  run (Android, then npm, then the iOS tag); and the gap it would close, that an agent on the
  operator's GitHub account can approve a run, is the same for Maven Central and the iOS tag, so it
  is closed for every SDK at once or not at all. Whether a promoted staged version keeps the
  workflow's provenance is open.
- npm lets a trusted publisher be set only for a package that exists, and drops one that no
  publish used within 48 hours; once dropped, it cannot be edited, only deleted and set again. So
  a new package's first version is published like this, by an owner of the npm organisation
  `vera-studios`, once its release is approved and can run within those 48 hours:
  1. Publish a placeholder: an empty package of that name at version `0.0.0`, with a README saying
     so, from their machine (`npm publish --access public`); npm refuses it from an account without
     two-factor authentication. When the package is created, npm adds a placeholder of its own,
     `0.0.0-stage`. Until the release, the placeholders are the package's only versions, without
     provenance.
  2. Set the trusted publisher as above, and make the package refuse tokens.
  3. Run the dry run, then the release.
  4. Only after the release published the version, unpublish both placeholders
     (`npm unpublish @vera-studios/verahub@0.0.0`, then `@0.0.0-stage`; npm allows it within 72
     hours of their publish). Unpublishing a package's only versions removes the package.
- A release's notes are the section of `CHANGELOG.md` headed by its tag (`## 0.3.0`), with
  wrapped lines joined (`scripts/release-notes <tag>`). They are written for publishers and never
  refer to VeraHub's repository (an issue, a pull request, a commit); the release workflow refuses
  notes that do. Code in them is fenced.

## What the repository enforces

- `main` takes changes only through pull requests whose `required` check passed (the CI job that
  needs every other job); no one pushes to it directly, force-pushes, or deletes it. That a
  change was reviewed is a convention (agent reviews, `AGENTS.md`), not enforced: a pull request
  needs no approval.
- Two environments hold what a release needs, each waiting for the operator's approval of every
  job that uses it, with no administrator bypass, and accepting runs on `main` only, so a branch
  with its own copy of a workflow cannot release:
  - `npm`: no secret. npm's trusted publisher accepts the OIDC token of the Release workflow's
    `publish` job, which alone runs in it.
  - `release`: the release app's `RELEASE_APP_CLIENT_ID` variable and `RELEASE_APP_PRIVATE_KEY`
    secret, a key of its own for this repository. The Release workflow's `release` job runs in
    it.
    The workflow releases only a commit whose CI run from its push to `main` passed, and waits for
    approval twice: before it publishes to npm, and before it tags.
- Tags: only the GitHub App `verahub-sdk-release` (installed on `verahub-ios`, `verahub-android`,
  and this repository, with contents write) may create one; it gets its token just before it tags.
  No one may move or delete a tag. Releases are immutable: a published release's tag and assets
  never change, and a version once released is never released again, also after deleting it.
- A run drafts the release, tags, then publishes the draft. A run that failed before the tag
  leaves a draft to delete; one that failed after it leaves a tag that stays and a draft. A release
  whose publish npm accepted but that failed later is finished with "Re-run failed jobs":
  `publish` finds exactly that build's tarball on npm and succeeds without uploading, then
  `release` drafts again, tags, or keeps the tag it made at that commit, and publishes the draft
  (or the operator publishes the draft left after the tag:
  `gh release edit <tag> --draft=false --verify-tag`). Never
  "Re-run all jobs" then: it packs again, and a new tarball need not match the published bytes,
  which `publish` then refuses.
- Renovate opens dependency updates and merges some itself once `required` passed, without a
  review: `renovate.json5` says which merge themselves, which wait for a person, and which it never
  moves.
- Not enforced:
  - Agents work with the operator's GitHub account, which is the release reviewer and an
    administrator, so nothing technical stops an agent from approving a release run: agents
    never approve one.
  - Administrators can change these settings; a change is shown to the operator before it is
    made.
- Every credential of an environment reaches every job in it. A job that runs build code (pnpm
  and the dependencies it installs) never runs in an environment: the release packs in a job
  without credentials, and `publish` only publishes what that job packed, with this repository's
  script and npm. So neither the app key nor a publish to npm can come from a build dependency.
