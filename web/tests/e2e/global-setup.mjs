// Builds the page once for every check of a run, however few it takes, and names it in E2E_DIST.
import { rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildPage } from "./built-page.mjs"

/** A folder of this process's own, so runs side by side never build into one another's. */
const DIST = fileURLToPath(new URL(`./.dist-e2e-${process.pid}`, import.meta.url))

export default async function globalSetup() {
  const remove = () => rmSync(DIST, { recursive: true, force: true })
  process.on("exit", remove)
  /* Playwright ends a run on SIGINT by itself. Any other signal's own end runs no exit handler. */
  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]]) process.once(signal, () => process.exit(code))
  await buildPage(DIST)
  process.env.E2E_DIST = DIST
  return remove
}
