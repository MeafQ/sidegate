// `npm run test:e2e`: builds the page once, then runs every browser check against it, a file a process.
// `--shard=K/N` (or E2E_SHARD=K/N) runs the K-th of N parts alone, as CI's matrix does; `--shard=K/N --needs-webkit` prints
// whether that part opens WebKit, and `--list-shards=N` prints every part, and neither builds or runs anything.
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import { basename } from "node:path"
import { finished } from "node:stream/promises"
import { run } from "node:test"
import { spec } from "node:test/reporters"
import { fileURLToPath } from "node:url"
import { buildPage } from "./built-page.mjs"

const HERE = fileURLToPath(new URL("./", import.meta.url))
/** A folder of this process's own, so runs side by side never build into one another's. */
const DIST = `${HERE}.dist-e2e-${process.pid}`
/** A file keeps about two thirds of a core busy, and two cores stay free, so no check meets its timeout for want of one. */
const JOBS = Math.max(1, Math.min(8, os.availableParallelism() - 2))

/** Each file's seconds, as a full run on 8 jobs measured them. A file not listed weighs a second a kilobyte, which is about what
 * the listed ones run, so a new file is shared out without a line here. */
const SECONDS = {
  "page-board.test.mjs": 180, "page-settings.test.mjs": 150, "page-shell.test.mjs": 141, "page-groups.test.mjs": 137,
  "page-source-heading.test.mjs": 126, "page-servers.test.mjs": 113, "page-sources.test.mjs": 113,
  "page-exit-menu.test.mjs": 105, "page-group-draft.test.mjs": 95, "e2e.test.mjs": 88, "page-stability.test.mjs": 76,
  "page-route.test.mjs": 68, "page-activity.test.mjs": 61, "page-listeners.test.mjs": 60, "page-lists.test.mjs": 50,
  "page-name-edit.test.mjs": 44, "retry.test.mjs": 37, "page-text-fit.test.mjs": 25, "save.test.mjs": 23,
  "page-routing.test.mjs": 21, "page-timed-switch.test.mjs": 19, "page-gateway.test.mjs": 18, "page-trial.test.mjs": 18,
  "page-draft-guards.test.mjs": 16, "page-i18n.test.mjs": 15, "page-pickers.test.mjs": 13, "page-search-field.test.mjs": 10,
  "page-source-replace.test.mjs": 9, "page-group-activity.test.mjs": 7, "store.test.mjs": 4,
}
/** A file that names WebKit or the harness's ENGINES opens WebKit, so its part installs it. */
const WEBKIT = /\bwebkit\b|\bENGINES\b/

/** Every browser check's file, the longest first, so none starts last and runs on alone. `npm run test:contract` runs the
 * contract's, which opens no page. */
const FILES = readdirSync(HERE).filter((name) => name.endsWith(".test.mjs") && name !== "contract.test.mjs")
  .map((name) => ({ name, seconds: SECONDS[name] ?? statSync(HERE + name).size / 1000, webkit: WEBKIT.test(readFileSync(HERE + name, "utf8")) }))
  .toSorted((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name))

/** The files in `n` parts of about equal seconds, each the longest left onto the lightest part (ties to the first). WebKit's
 * files go first, onto the fewest leading parts that hold their share, so the other parts install Chromium alone. */
function shards(n) {
  const parts = Array.from({ length: n }, () => ({ seconds: 0, files: [] }))
  const total = FILES.reduce((sum, f) => sum + f.seconds, 0)
  const webkit = FILES.filter((f) => f.webkit)
  const leading = Math.min(n, Math.max(1, Math.ceil((n * webkit.reduce((sum, f) => sum + f.seconds, 0)) / total)))
  const place = (file, among) => {
    const part = parts.slice(0, among).reduce((min, p) => (p.seconds < min.seconds ? p : min))
    part.seconds += file.seconds
    part.files.push(file)
  }
  for (const file of webkit) place(file, leading)
  for (const file of FILES.filter((f) => !f.webkit)) place(file, n)
  return parts.map((p) => ({ ...p, files: p.files.toSorted((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name)) }))
}

const args = process.argv.slice(2)
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const fail = (message) => { console.error(`run-e2e: ${message}`); process.exit(2) }
const count = (text) => (/^[1-9]\d*$/.test(text) ? Number(text) : fail(`not a count of parts: ${text}`))
const unknown = args.find((a) => !/^--(shard|list-shards)=/.test(a) && a !== "--needs-webkit")
if (unknown) fail(`usage: run-e2e.mjs [--shard=K/N [--needs-webkit]] | [--list-shards=N]; not ${unknown}`)

const listed = flag("list-shards")
if (listed !== undefined) {
  for (const [i, part] of shards(count(listed)).entries()) {
    console.log(`${i + 1}/${listed} ~${Math.round(part.seconds)}s webkit=${part.files.some((f) => f.webkit)} ${part.files.map((f) => f.name).join(" ")}`)
  }
  process.exit(0)
}

const shard = flag("shard") ?? process.env.E2E_SHARD
let files = FILES
if (shard !== undefined) {
  const [k, n] = shard.split("/")
  const part = shards(count(n ?? ""))[count(k) - 1] ?? fail(`no part ${shard}`)
  files = part.files
}
if (args.includes("--needs-webkit")) {
  if (shard === undefined) fail("--needs-webkit names no --shard")
  console.log(files.some((f) => f.webkit))
  process.exit(0)
}

process.on("exit", () => rmSync(DIST, { recursive: true, force: true }))
const stop = new AbortController()
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop.abort(); process.exit(1) })

await buildPage(DIST)
process.env.E2E_DIST = DIST

async function runBatch(paths, concurrency) {
  const failed = new Set()
  const stream = run({ files: paths, concurrency, signal: stop.signal })
  stream.on("test:fail", (event) => {
    if (event.file) failed.add(event.file)
    else failed.add("")
  })
  const formatted = stream.compose(spec)
  formatted.pipe(process.stdout, { end: false })
  await finished(formatted)
  return failed
}

const firstFailed = await runBatch(files.map((f) => HERE + f.name), JOBS)
if (firstFailed.size > 0) {
  const retryable = [...firstFailed].filter((f) => f !== "")
  if (process.env.CI && retryable.length > 0 && retryable.length === firstFailed.size) {
    const names = retryable.map((f) => basename(f)).join(", ")
    console.log(`\nRetrying failed E2E file(s) sequentially on CI: ${names}\n`)
    const secondFailed = await runBatch(retryable, 1)
    if (secondFailed.size === 0) {
      console.log(`::warning::E2E flake: ${names} failed on pass 1 and passed on retry (concurrency=1)`)
    } else {
      process.exitCode = 1
    }
  } else {
    process.exitCode = 1
  }
}
