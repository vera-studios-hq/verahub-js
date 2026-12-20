// In Node, before the browser tests: a new end user of the deployment's test app and a token for
// it, which the tests in Chromium get through `inject`, since an API key never works from a
// browser. The user is deleted after the run.

import type { TestProject } from "vitest/node";

import { deleteUser, deployment, runUser, token } from "../deployment/deployment.ts";

declare module "vitest" {
  export interface ProvidedContext {
    deployment: { url: string; userId: string; token: string } | null;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (!deployment.configured) {
    project.provide("deployment", null);
    return async () => undefined;
  }
  const userId = runUser();
  project.provide("deployment", { url: deployment.url, userId, token: await token(userId) });
  return () => deleteUser(userId);
}
