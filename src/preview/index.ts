import { VeraHubClient } from "../client.ts";
import { dependenciesOf, withDependencies } from "../internal/dependencies.ts";
import type { BenefitKind, Consent } from "../models.ts";
import {
  type CodeReportBehaviour,
  PreviewTransport,
  type RevealBehaviour,
  type SentView,
} from "./preview-transport.ts";

export type { CodeReportBehaviour, RevealBehaviour, SentView } from "./preview-transport.ts";

/** What a preview is created with. */
export interface VeraHubPreviewServerOptions {
  /** The benefit kinds your screens show, as you state them for the client. */
  readonly benefitKinds: readonly BenefitKind[];
  /** The end user the client acts for; `preview-user` by default. */
  readonly userId?: string;
  /** The consent the user has given; both given by default. */
  readonly consent?: Consent;
  /**
   * What a reveal answers:
   *
   * - `{ type: "succeed" }`, the default: a coupon the user holds no code of gives them a new one,
   *   `revealed` with `created: true`. One they hold a code of, such as the sample's coupon with a
   *   waiting period, answers that code with `created: false`, as a deployment does.
   * - `{ type: "unavailable", reason }`: every reveal of a coupon the user holds no code of answers
   *   as if the coupon were unavailable for this reason; one they hold a code of answers that code,
   *   as on a deployment. `other` answers a refusal this SDK version does not know.
   * - `{ type: "rateLimited", retryAfter }`: every reveal is refused as one over the user's reveal
   *   limit: it rejects with a `VeraHubError` of the kind `rateLimited` whose `retryAfter` is this
   *   many seconds, rounded up to whole seconds as VeraHub sends it and kept between 1 second and a
   *   day. A deployment's reveal wait can be up to 60 seconds. Choose more than 10 to see the state
   *   your users reach: the call rejects at once. The client waits out 10 seconds or less itself
   *   and tries again, so with such a wait the call takes about twice it and then rejects.
   */
  readonly reveal?: RevealBehaviour;
  /**
   * What the user's coupon codes say about reporting them, and what a report answers:
   *
   * - `{ type: "succeed" }`, the default: as on a deployment, a code can be reported once, then
   *   answers `alreadyReported` for 24 hours, with its `codeReport` showing when it can be reported
   *   again.
   * - `{ type: "notAllowed" }`: the user's codes cannot be reported, for a reason this SDK version
   *   does not know: their `codeReport` is not allowed and has no `nextReportAt`, also for a code a
   *   reveal gives. A report of a code that has not expired answers `notAllowed`.
   * - `{ type: "expired" }`: the codes the user holds when the preview starts have expired:
   *   `isExpired` is `true`, and a report answers `expired`. A code a reveal gives is new, as on a
   *   deployment, which never gives an expired one.
   * - `{ type: "refusedAtReport", refusal }`: the codes that have not expired say they can be reported,
   *   but a report is refused with this result (`notAllowed` or `expired`), as when a code expires, or
   *   VeraHub stops allowing its report, after your screen loaded it. An app that disables or hides its report
   *   button for `notAllowed` and `expired` never sends a report there; this option shows how it
   *   handles the result. `expired` expires only the code reported: it then shows as expired, the
   *   others stay current until they are reported. `notAllowed` stores nothing and leaves the code
   *   as it was.
   */
  readonly report?: CodeReportBehaviour;
  /** Seconds each answer takes, to show your loading states; 0.3 by default. */
  readonly latency?: number;
}

/**
 * A stand-in for VeraHub whose {@link VeraHubPreviewServer.client} answers from sample data, with no
 * network and no backend: to build and preview screens before your backend issues tokens. It
 * records what the client sends it ({@link VeraHubPreviewServer.sentViews}).
 *
 * The sample data are the publisher spec's examples, the fixtures every VeraHub SDK is tested
 * against. Codes start with `PREVIEW-` and work in no shop. Use it in development builds,
 * Storybook, and tests only; the app you release should not import `@vera-studios/verahub/preview`.
 *
 * ```ts
 * const client = new VeraHubPreviewServer({ benefitKinds: ["coupon"] }).client;
 * ```
 */
export class VeraHubPreviewServer {
  /** The client to pass to your screens. */
  readonly client: VeraHubClient;
  private readonly preview: PreviewTransport;

  constructor(options: VeraHubPreviewServerOptions) {
    const { clock } = dependenciesOf(options);
    const latency = options.latency ?? 0.3;
    this.preview = new PreviewTransport(
      options.reveal ?? { type: "succeed" },
      options.report ?? { type: "succeed" },
      Number.isFinite(latency) ? Math.max(0, latency) * 1000 : 0,
      clock,
    );
    this.client = new VeraHubClient(
      withDependencies(
        {
          environment: { baseUrl: "https://publisher-api.invalid" },
          userId: options.userId ?? "preview-user",
          benefitKinds: options.benefitKinds,
          consent: options.consent ?? { analytics: true, personalisation: true },
          token: () => Promise.resolve("preview-token"),
        },
        { transport: this.preview.transport, clock },
      ),
    );
  }

  /**
   * The offer views the client has sent so far: offers your app reported visible for a second. A
   * view appears only after the one-second timer and the client's next send, up to about six
   * seconds after the offer became visible.
   */
  get sentViews(): readonly SentView[] {
    return [...this.preview.sentViews];
  }
}
