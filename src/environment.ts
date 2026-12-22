/** The VeraHub deployment a client talks to. Its user tokens must come from the same one. */
export interface VeraHubEnvironment {
  /** The address of the publisher API, such as `https://publisher-api.verahub.io`. */
  readonly baseUrl: string;
}

export const VeraHubEnvironment = {
  /** The deployment your users' apps use. */
  production: { baseUrl: "https://publisher-api.verahub.io" } as const satisfies VeraHubEnvironment,
  /** The deployment to build and test against, with a test catalogue whose codes work at no shop. */
  sandbox: { baseUrl: "https://publisher-api.sandbox.verahub.io" } as const satisfies VeraHubEnvironment,
  /** Another deployment, by the address of its publisher API. */
  custom(baseUrl: string): VeraHubEnvironment {
    return { baseUrl };
  },
} as const;

/**
 * How much the SDK logs to the console, each line starting with `[VeraHub]`. The SDK never writes a
 * token, a code, or the `userId` to the log; a failure of your token callback is logged by its
 * type only, as its message can hold the `userId` or a token.
 *
 * - `off`: nothing, the default.
 * - `error`: failed requests and dropped views.
 * - `info`: also every request and its outcome.
 * - `debug`: also offer view timing and the event queue.
 */
export type VeraHubLogLevel = "off" | "error" | "info" | "debug";
