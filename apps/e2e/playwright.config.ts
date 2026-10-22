import { defineConfig } from "@playwright/test";
import { WEB_ORIGIN } from "./support/env";

/**
 * GPTWEB-12 browser E2E. One worker, serial files: every spec shares the stack that global-setup starts (temporary app
 * schema on the stage PostgreSQL, real API process, built web via `vite preview`, MariaDB fixture + `pos_scm`).
 * Uses the installed Chrome (`channel: "chrome"`); override with E2E_BROWSER_CHANNEL (e.g. "msedge") or set it to
 * "chromium" to use a Playwright-downloaded Chromium.
 */
const channel = process.env.E2E_BROWSER_CHANNEL ?? "chrome";

export default defineConfig({
  testDir: "./specs",
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  outputDir: "test-results",
  use: {
    baseURL: WEB_ORIGIN,
    locale: "ko-KR",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    ...(channel === "chromium" ? {} : { channel }),
    viewport: { width: 1440, height: 900 },
  },
});
