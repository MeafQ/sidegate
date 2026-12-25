// The browser checks' `test`: a worker's browser and daemon, which every check it runs shares, the daemon reset before each. The
// daemon serves the built page from a port the system picks, so workers run side by side.
import { test as base } from "@playwright/test"
import { BASE, builtPage } from "./built-page.mjs"
import { startDaemon } from "./daemon-under-test.mjs"

/** The worker's own, from its first check on. */
export let browser
export let daemon

export const test = base.extend({
  /** Serves the demo, whose daemon is its own, for `test.use({ demo: true })`. */
  demo: [false, { option: true, scope: "worker" }],
  /* The first real daemon waits for the Go build. */
  served: [async ({ browser: launched, demo }, provide) => {
    const page = await builtPage(demo)
    daemon = await startDaemon({ dist: page.dist, base: BASE })
    browser = launched
    await provide(daemon)
    await daemon.close()
    page.remove()
  }, { scope: "worker", auto: true, timeout: 600_000 }],
  fresh: [async ({ served }, provide) => {
    served.reset()
    await provide()
  }, { auto: true }],
})

export const describe = test.describe
