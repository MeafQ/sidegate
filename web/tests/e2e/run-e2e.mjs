// `npm run test:e2e`: builds the page once, then runs every browser check against it, a file a process.
import { readdirSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import { run } from "node:test"
import { spec } from "node:test/reporters"
import { fileURLToPath } from "node:url"
import { buildPage } from "./built-page.mjs"

const HERE = fileURLToPath(new URL("./", import.meta.url))
const DIST = `${HERE}.dist-e2e`
/** A file keeps about two thirds of a core busy, and two cores stay free, so no check meets its timeout for want of one. */
const JOBS = Math.max(1, Math.min(8, os.availableParallelism() - 2))
/** The largest first, as the longest, so none starts last and runs on alone. `npm run test:contract` runs the contract's, which
 * opens no page. */
const FILES = readdirSync(HERE).filter((file) => file.endsWith(".test.mjs") && file !== "contract.test.mjs").map((file) => HERE + file)
  .toSorted((a, b) => statSync(b).size - statSync(a).size)

process.on("exit", () => rmSync(DIST, { recursive: true, force: true }))
const stop = new AbortController()
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop.abort(); process.exit(1) })

await buildPage(DIST)
process.env.E2E_DIST = DIST
run({ files: FILES, concurrency: JOBS, signal: stop.signal })
  .on("test:fail", () => { process.exitCode = 1 })
  .compose(spec)
  .pipe(process.stdout)
