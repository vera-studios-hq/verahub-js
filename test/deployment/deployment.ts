// The deployment the tests run against, from the environment: `VERAHUB_API_URL` (such as
// `https://publisher-api.sandbox.verahub.io`) and `VERAHUB_API_KEY`, a publisher API key of a test
// app there. The tests act as that app's backend and its app. Runs in Node only: an API key never
// works from a browser.

import { randomUUID } from "node:crypto";

const { VERAHUB_API_URL: url = "", VERAHUB_API_KEY: key = "" } = process.env;

export const deployment = {
  url: url.replace(/\/+$/, ""),
  configured: url !== "" && key !== "",
};

/** A user token for `userId`, as a publisher's backend gets one. */
export async function token(userId: string): Promise<string> {
  const response = await fetch(`${deployment.url}/v1/user-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ userId }),
  });
  const body: unknown = await response.json();
  if (
    (response.status !== 201 && response.status !== 200) ||
    typeof body !== "object" ||
    body === null ||
    !("token" in body) ||
    typeof body.token !== "string"
  ) {
    throw new Error(`POST /v1/user-tokens answered ${String(response.status)}: ${JSON.stringify(body)}`);
  }
  return body.token;
}

/** Deletes the end user at VeraHub, as a publisher's backend does. */
export async function deleteUser(userId: string): Promise<void> {
  const response = await fetch(`${deployment.url}/v1/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${key}` },
  });
  if (response.status !== 204) {
    throw new Error(`DELETE /v1/users answered ${String(response.status)}: ${await response.text()}`);
  }
}

/**
 * A new end user for one run, so concurrent runs never share a reveal limit; the run deletes it.
 */
export function runUser(): string {
  return `sdk-run-${randomUUID().slice(0, 8)}`;
}
