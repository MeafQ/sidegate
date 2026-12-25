// Builds the page once for every check of a run, however few it takes, and names it in E2E_DIST.
import { rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildPage } from "./built-page.mjs"

/** A folder of this process's own, so runs side by side never build into one another's. */
const DIST = fileURLToPath(new URL(`./.dist-e2e-${process.pid}`, import.meta.url))
const remove = () => rmSync(DIST, { recursive: true, force: true })

let building = Promise.resolve()
/** Removes the build once nothing more is written to it. global-teardown.mjs's, which Playwright runs on SIGINT too, even mid-build. */
export async function removeBuild() {
  await Promise.allSettled([building])
  remove()
}

export default async function globalSetup() {
  process.on("exit", remove)
  /* Playwright leaves these to the system, whose end runs no teardown. npm passes on a signal its group has had, so one can come twice. */
  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.on(signal, async () => {
      await removeBuild()
      process.exit(code)
    })
  }
  building = buildPage(DIST)
  await building
  process.env.E2E_DIST = DIST
}
