import os from "node:os"
import { defineConfig } from "@playwright/test"

/** `npm run test:real`: the write path's checks against the Go daemon, one at a time, since its controls block their worker. */
const REAL = process.env.E2E_DAEMON === "real"
const chromium = { browserName: "chromium", channel: "chromium" } as const

export default defineConfig({
  testDir: "tests/e2e",
  /* It opens no page, and node:test runs it. */
  testIgnore: "contract.test.mjs",
  outputDir: "tests/e2e/test-results",
  globalSetup: "./tests/e2e/global-setup.mjs",
  globalTeardown: "./tests/e2e/global-teardown.mjs",
  /* Each worker has a daemon of its own, reset before every check, so any check runs beside any other. */
  fullyParallel: !REAL,
  /* A check keeps about two thirds of a core busy, and two cores stay free, so none meets its timeout for want of one. */
  workers: REAL ? 1 : Math.max(1, Math.min(8, os.availableParallelism() - 2)),
  timeout: 120_000,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  /* GitHub's reporter annotates the run with each failure, and with each flake its retry passed. */
  reporter: process.env.CI ? [["list"], ["github"], ["html", { open: "never", outputFolder: "tests/e2e/playwright-report" }]] : "list",
  use: { trace: "on-first-retry", screenshot: "only-on-failure" },
  /* WebKit's checks come last, so the shards before theirs install Chromium alone. */
  projects: REAL
    ? [{ name: "real", testMatch: /\/(e2e|save|retry)\.test\.mjs$/, use: chromium }]
    : [
        { name: "chromium", grepInvert: /@webkit\b/, use: chromium },
        { name: "webkit", grep: /@webkit\b/, use: { browserName: "webkit" } },
      ],
})
