// What the SDK reads from its environment. The only file of src/ that may touch browser globals
// (.oxlintrc.json), each behind a check that it exists, so the SDK runs unchanged in React Native
// and Node, where they are missing.

import { SDK_VERSION } from "../version.ts";

/** The values of the `VeraHub-Client` header; each is left out when the environment does not tell it. */
export interface ClientValues {
  /** `<sdk name>/<version>`. */
  readonly sdk: string;
  /** `<platform>` or `<platform>/<OS version>`. */
  readonly os: string | null;
  readonly app: string | null;
  readonly build: string | null;
  readonly device: string | null;
  readonly locale: string | null;
  readonly tz: string | null;
}

/**
 * The `VeraHub-Client` header: what a request comes from, as an RFC 9651 dictionary of strings.
 *
 * It carries exactly the seven values of {@link ClientValues}, the ones publishers have been told
 * about; a new value is announced to publishers before an SDK sends it.
 */
export function clientHeader(values: ClientValues): string {
  const entries: [string, string | null][] = [
    ["sdk", values.sdk],
    ["os", values.os],
    ["app", values.app],
    ["build", values.build],
    ["device", values.device],
    ["locale", values.locale],
    ["tz", values.tz],
  ];
  return entries
    .filter((entry): entry is [string, string] => entry[1] !== null && entry[1] !== "")
    .map(([name, value]) => `${name}=${quoted(value)}`)
    .join(", ");
}

/** An RFC 9651 string of at most 128 characters: printable ASCII, other characters replaced. */
export function quoted(value: string): string {
  let text = "";
  for (const character of Array.from(value).slice(0, 128)) {
    const code = character.codePointAt(0) ?? 0;
    const printable = code >= 0x20 && code <= 0x7e ? character : "?";
    text += printable === "\\" || printable === '"' ? `\\${printable}` : printable;
  }
  return `"${text}"`;
}

/**
 * This environment's values, read anew for each request so a change of language or time zone
 * reaches the next one. The web has no app version, build, or device model to read.
 */
export function currentClientValues(): ClientValues {
  return { sdk: `js/${SDK_VERSION}`, os: os(), app: null, build: null, device: null, locale: locale(), tz: timeZone() };
}

function userAgent(): string | null {
  return typeof navigator === "object" && navigator !== null && typeof navigator.userAgent === "string"
    ? navigator.userAgent
    : null;
}

/** The platform, and its version where the user agent tells it truthfully (iOS). */
export function osFromUserAgent(agent: string | null): string | null {
  if (agent === null) {
    return null;
  }
  const ios = /\b(?:iPhone|iPad|iPod)\b.*? OS (\d+)_(\d+)(?:_(\d+))?/.exec(agent);
  if (ios !== null) {
    return `ios/${[ios[1], ios[2], ios[3] === "0" ? undefined : ios[3]].filter((part) => part !== undefined).join(".")}`;
  }
  // Browsers freeze the Android, macOS, and Windows versions they report: the platform alone.
  const platforms: [RegExp, string][] = [
    [/\bAndroid\b/, "android"],
    [/\bCrOS\b/, "chromeos"],
    [/\bMacintosh\b/, "macos"],
    [/\bWindows\b/, "windows"],
    [/\bLinux\b/, "linux"],
  ];
  return platforms.find(([pattern]) => pattern.test(agent))?.[1] ?? null;
}

function os(): string | null {
  return osFromUserAgent(userAgent());
}

/** The user's language as a BCP 47 tag: the browser's first, else the runtime's. */
function locale(): string | null {
  if (typeof navigator === "object" && navigator !== null && typeof navigator.language === "string") {
    return navigator.language || null;
  }
  try {
    return new Intl.DateTimeFormat().resolvedOptions().locale || null;
  } catch {
    return null;
  }
}

function timeZone(): string | null {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/**
 * Calls `onBackground` whenever the page becomes hidden: the tab is switched or closed, or the app
 * of a web view goes to the background. Returns how to stop. Without a document, as in React
 * Native, it observes nothing.
 */
export function observeBackground(onBackground: () => void): () => void {
  if (typeof document !== "object" || document === null || typeof document.addEventListener !== "function") {
    return () => undefined;
  }
  const listener = (): void => {
    if (document.visibilityState === "hidden") {
      onBackground();
    }
  };
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/** A random id for an event, from the platform's random source where it has one. */
export function randomId(): string {
  const crypto = typeof globalThis.crypto === "object" ? globalThis.crypto : undefined;
  if (typeof crypto?.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  // A version 4 UUID.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
