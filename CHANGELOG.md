# Changelog

Each version was built against the publisher API specification in `spec/publisher.json` at its
tag. The VeraHub SDKs share major and minor versions: the iOS SDK
([`verahub-ios`](https://github.com/vera-studios-hq/verahub-ios)) and the Android SDK
([`verahub-android`](https://github.com/vera-studios-hq/verahub-android)) at the same minor version
have the same features.

## 0.2.0

The first version of the VeraHub SDK for JavaScript, `@vera-studios/verahub`, for web apps, apps in
a web view (Capacitor), and React Native, with types; the README shows how to add it.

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
