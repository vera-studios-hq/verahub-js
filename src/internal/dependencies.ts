import { type Clock, systemClock } from "./clock.ts";
import { type LogSink } from "./log.ts";
import { clientHeader, currentClientValues, observeBackground } from "./platform.ts";
import { fetchTransport, type Transport } from "./transport.ts";

/** What a client takes from its environment, replaced by tests and the preview module. */
export interface Dependencies {
  readonly transport: Transport;
  readonly clock: Clock;
  /** The `VeraHub-Client` header's value, read for each request. */
  readonly clientHeader: () => string;
  /** Calls its argument when the app goes to the background; returns how to stop. */
  readonly observeBackground: (onBackground: () => void) => () => void;
  readonly logSink?: LogSink;
}

export function systemDependencies(): Dependencies {
  return {
    transport: fetchTransport(),
    clock: systemClock,
    clientHeader: () => clientHeader(currentClientValues()),
    observeBackground,
  };
}

// The dependencies a client is created with, by its options object, so the public constructor
// takes the options alone.
const injected = new WeakMap<object, Dependencies>();

/** `options` marked to create a client on `dependencies`, for tests and the preview module. */
export function withDependencies<Options extends object>(
  options: Options,
  dependencies: Partial<Dependencies>,
): Options {
  injected.set(options, { ...systemDependencies(), ...dependencies });
  return options;
}

export function dependenciesOf(options: object): Dependencies {
  return injected.get(options) ?? systemDependencies();
}

/** `to`, created on the dependencies `from` was marked with, if any. */
export function withDependenciesOf<Options extends object>(from: object, to: Options): Options {
  const dependencies = injected.get(from);
  if (dependencies !== undefined) {
    injected.set(to, dependencies);
  }
  return to;
}
