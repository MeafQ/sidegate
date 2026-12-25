// The real daemon's handler and controller behind the fake daemon's interface, so a check written against the fake can
// run against the Go code too. It runs internal/daemon's TestPageDaemon, and calls its controls synchronously because the
// checks read the fake's state synchronously.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"

const REPO = fileURLToPath(new URL("../../../", import.meta.url))
/** Longer than any control takes: one unanswered by then fails its check instead of hanging it. */
const CONTROL_MS = 30_000

/** What the process still has to stop and remove, however it ends: each running child's kill, by which its end is awaited, and each
 * folder's removal. */
const running = new Map()
const folders = new Set()
let stopping = false
function killAll() {
  stopping = true
  for (const kill of running.keys()) kill()
}
function cleanUp() {
  killAll()
  for (const remove of folders) remove()
}
function cleanUpOnExit() {
  if (process.listeners("exit").includes(cleanUp)) return
  process.on("exit", cleanUp)
  /* A signal's own end runs no exit handler. The children end first, so none writes behind the removal. */
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.on(signal, async () => {
      killAll()
      await Promise.all(running.values())
      process.exit(code)
    })
  }
}

/** Runs `child` until it ends, killed by `kill` as the process ends: how it ended, null for well. */
function run(child, kill) {
  const ended = new Promise((done) => {
    child.once("error", (e) => done(e.message))
    child.once("close", (code, signal) => done(code === 0 ? null : (signal ?? `exit code ${code}`)))
  }).finally(() => running.delete(kill))
  running.set(kill, ended)
  return ended
}

/** A folder of its own, and `remove`, which runs as the process ends if not before. */
function tempDir() {
  /* A socket's path in it has to fit 104 bytes, which macOS's own temp folder leaves little of. */
  const dir = mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "sg-rd-"))
  const remove = () => {
    folders.delete(remove)
    /* A child just killed may still be writing. */
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  folders.add(remove)
  return { dir, remove }
}

let built
/** The daemon's test binary, built once a process and removed with it. */
const testBinary = () => (built ??= (async () => {
  const { dir } = tempDir()
  const binary = path.join(dir, "daemon.test")
  /* A group of its own, so a kill takes the compilers and the linker it runs too, and its work folder goes with ours. */
  const go = spawn("go", ["test", "-c", "-o", binary, "./internal/daemon"], { cwd: REPO, env: { ...process.env, GOTMPDIR: dir }, stdio: "inherit", detached: true })
  const failed = await run(go, () => {
    try { process.kill(-go.pid, "SIGKILL") } catch { /* It has ended. */ }
  })
  if (failed) throw new Error(`the daemon's test binary didn't build: ${failed}`)
  return binary
})())

let controls
/** The thread that sends the controls, which never keeps the process up. */
const controlThread = () => (controls ??= (async () => {
  const worker = new Worker(new URL("./real-control.mjs", import.meta.url))
  await once(worker, "online")
  worker.unref()
  return worker
})())

/** `lans` are the host's interfaces, as View.host holds them: br0 alone unless it says. */
export async function startRealDaemon({ dist, base, lans }) {
  cleanUpOnExit()
  const [binary, worker] = await Promise.all([testBinary(), controlThread()])
  const { dir, remove } = tempDir()
  const env = { ...process.env, TMPDIR: dir, PAGE_DAEMON_PORT: "0", PAGE_DAEMON_DIST: dist, PAGE_DAEMON_BASE: base }
  if (lans) env.PAGE_DAEMON_LANS = JSON.stringify(lans)
  const child = spawn(binary, ["-test.run", "^TestPageDaemon$", "-test.timeout", "0"], { env, stdio: ["ignore", "pipe", "inherit"] })
  /** Its last words, which say why it ended by itself. */
  let said = ""
  let closing = false
  const ended = run(child, () => child.kill("SIGKILL")).then((how) => {
    remove()
    if (!closing && !stopping) console.error(`the daemon's test binary ended by itself, ${how ?? "exit code 0"}:\n${said}`)
    return how
  })
  const address = await new Promise((resolve, reject) => {
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      said = (said + chunk).slice(-8192)
      const listening = /^page daemon listening on (\S+)$/m.exec(said)
      if (listening) resolve(listening[1])
    })
    ended.then((how) => reject(new Error(`the daemon's test binary never listened: ${how ?? "exit code 0"}`)))
  })

  const control = (name, { query = {}, body } = {}) => {
    const done = new Int32Array(new SharedArrayBuffer(4))
    const { port1, port2 } = new MessageChannel()
    worker.postMessage({ url: `http://${address}/__control/${name}?${new URLSearchParams(query)}`, body: JSON.stringify(body ?? {}), done, reply: port2 }, [port2])
    Atomics.wait(done, 0, 0, CONTROL_MS)
    const answer = receiveMessageOnPort(port1)?.message ?? { ok: false, text: `no answer in ${CONTROL_MS / 1000} s` }
    port1.close()
    if (!answer.ok) throw new Error(`control ${name} failed: ${answer.text}`)
    return JSON.parse(answer.text)
  }

  return {
    url: `http://${address}${base}`,
    reset: () => control("reset"),
    log: () => control("log") ?? [],
    slot: (id) => control("slot", { query: { id } }) ?? undefined,
    slots: () => control("slots"),
    group: (id) => control("group", { query: { id } }) ?? undefined,
    groups: () => control("groups"),
    renameGroup: (id, name) => control("renameGroup", { query: { id }, body: { name } }),
    deleteGroup: (id) => control("deleteGroup", { query: { id } }),
    settings: () => control("settings"),
    sseClients: () => control("sseClients"),
    set(patch) {
      if (patch.writes) control("forgetKeys")
      if (patch.sources) {
        for (const [id, sub] of patch.sources) {
          control("failFetch", { query: { id }, body: { failures: sub.origin.fetch.failures, failureCode: sub.origin.fetch.failureCode, diagnostics: sub.diagnostics } })
        }
      }
      control("set", { body: patch })
    },
    renameSlot: (id, name) => control("renameSlot", { query: { id }, body: { name } }),
    deleteSlot: (id) => control("deleteSlot", { query: { id } }),
    deleteSource: (id) => control("deleteSource", { query: { id } }),
    source: (id) => control("source", { query: { id } }) ?? undefined,
    secrets: (id) => control("secrets", { query: { id } }),
    sources: () => control("sources"),
    renameSource: (id, name) => control("renameSource", { query: { id }, body: { name } }),
    changeSettings: (patch) => control("changeSettings", { body: patch }),
    endUpdate: (end) => control("endUpdate", { body: end }),
    rotateToken: () => control("rotateToken"),
    prependServer: () => control("prependServer"),
    missServer: (id) => control("missServer", { query: { id } }),
    dropEvents: () => control("dropEvents"),
    setCapabilities: (caps) => control("setCapabilities", { body: caps }),
    reference: (id) => control("reference", { query: { id } }),
    close: async () => {
      closing = true
      child.kill()
      await ended
    },
  }
}
