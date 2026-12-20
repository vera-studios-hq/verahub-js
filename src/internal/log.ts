import type { VeraHubLogLevel } from "../environment.ts";

const rank: Record<VeraHubLogLevel, number> = { off: 0, error: 1, info: 2, debug: 3 };

/** Where log lines go; the console unless a test listens. */
export type LogSink = (level: "error" | "info" | "debug", line: string) => void;

const consoleSink: LogSink = (level, line) => {
  // Logging to the console is what the log level asks for.
  console[level](line);
};

/**
 * The SDK's log, off by default. It never contains a token, a code, a report's comment, or the
 * `userId`.
 */
export class Log {
  private readonly level: number;

  constructor(
    level: VeraHubLogLevel,
    private readonly sink: LogSink = consoleSink,
  ) {
    // A JavaScript app can pass any value: one this SDK does not know logs nothing.
    this.level = Object.prototype.hasOwnProperty.call(rank, level) ? rank[level] : 0;
  }

  error(message: string | (() => string)): void {
    this.write("error", message);
  }

  info(message: string | (() => string)): void {
    this.write("info", message);
  }

  debug(message: string | (() => string)): void {
    this.write("debug", message);
  }

  private write(level: "error" | "info" | "debug", message: string | (() => string)): void {
    if (rank[level] > this.level) {
      return;
    }
    this.sink(level, `[VeraHub] ${typeof message === "function" ? message() : message}`);
  }
}
