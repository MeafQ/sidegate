// The page as Vite builds it for the browser checks. run-e2e.mjs builds it once and names it in E2E_DIST; a file run alone
// builds its own, so it needs nothing run before it.
import { mkdtempSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
export const BASE = "/proxy/"

export const buildPage = (dist, demo = false) =>
  build({ root: ROOT, base: BASE, logLevel: "warn", ...(demo && { configFile: `${ROOT}vite.demo.config.ts` }), build: { outDir: dist, emptyOutDir: true } })

/** The built page's folder, and `remove`, which takes it away unless the runner shares it. `demo` builds the demo, which the runner
 * never shares. */
export async function builtPage(demo = false) {
  if (process.env.E2E_DIST && !demo) return { dist: process.env.E2E_DIST, remove: () => {} }
  const dist = mkdtempSync(fileURLToPath(new URL("./.dist-", import.meta.url)))
  const remove = () => rmSync(dist, { recursive: true, force: true })
  process.on("exit", remove)
  await buildPage(dist, demo)
  return { dist, remove }
}
