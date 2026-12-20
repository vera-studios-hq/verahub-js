import { afterEach } from "vitest";

import { FakeAPI } from "./support.ts";

// Every request a test's client sent conforms to the spec: the API refuses one that does not.
afterEach(() => {
  const violations = FakeAPI.instances.flatMap((api) => api.violations);
  FakeAPI.instances.length = 0;
  if (violations.length > 0) {
    throw new Error(`Requests that break the spec:\n${violations.join("\n")}`);
  }
});
