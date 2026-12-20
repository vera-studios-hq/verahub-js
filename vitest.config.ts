import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/**/*.test.{ts,tsx}"],
          exclude: ["test/deployment/**", "test/browser/**"],
          setupFiles: ["test/support/setup.ts"],
        },
      },
      {
        // Against a deployment: VERAHUB_API_URL and VERAHUB_API_KEY name it; skipped without them.
        test: {
          name: "deployment",
          include: ["test/deployment/**/*.test.ts"],
          testTimeout: 60_000,
        },
      },
      {
        // The SDK in Chromium against a deployment, CORS included; tokens come from globalSetup.
        test: {
          name: "browser",
          include: ["test/browser/**/*.test.ts"],
          globalSetup: ["test/browser/tokens.ts"],
          testTimeout: 60_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});
