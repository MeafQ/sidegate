// Remote access end to end with nothing played: the real relay (cmd/sidegate-relay) serving a fresh remote page build, the real
// daemon with its remote engine (internal/daemon's TestPageDaemon, PAGE_DAEMON_REMOTE), and Chromium pairing over Noise IKpsk2,
// coming back over IK with its stored key, and being unpaired by the gateway. Needs Go; it builds what it runs into a temp folder.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { build } from "vite"

const REPO = fileURLToPath(new URL("../../../", import.meta.url))
const WEB = path.join(REPO, "web")
const BASE = "/sidegate/"
const SECRET = randomBytes(24).toString("base64url")

const dir = mkdtempSync(path.join(os.tmpdir(), "remote-flow-"))
const children = []
let browser, relay, daemon

process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL")
  rmSync(dir, { recursive: true, force: true })
})

/** Runs a command to its end, failing with what it wrote. */
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: REPO, stdio: ["ignore", "ignore", "pipe"] })
    let said = ""
    child.stderr.on("data", (chunk) => { said += chunk })
    child.on("error", reject)
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")}: ${code}\n${said}`))))
  })
}

/** Starts a binary and resolves with what its line matching `ready` captured, once it writes it. */
function serve(binary, args, env, stream, ready) {
  const stdio = stream === "stdout" ? ["ignore", "pipe", "ignore"] : ["ignore", "ignore", "pipe"]
  const child = spawn(binary, args, { cwd: REPO, env: { ...process.env, ...env }, stdio })
  children.push(child)
  let said = ""
  return new Promise((resolve, reject) => {
    child[stream].on("data", (chunk) => {
      said += chunk
      const m = ready.exec(said)
      if (m) resolve(m[1])
    })
    child.on("exit", (code) => reject(new Error(`${path.basename(binary)} exited with ${code}\n${said}`)))
  })
}

/** The daemon's API as the gateway's own page calls it. */
async function local(method, route, body) {
  const headers = { "X-Sidegate-Csrf": "token-1" }
  if (method !== "GET" && route !== "api/remote/pair") headers["Idempotency-Key"] = randomUUID()
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(daemon + BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  assert.ok(res.ok, `${method} ${route}: ${res.status} ${text}`)
  return JSON.parse(text)
}

async function until(check, message, timeout = 10_000) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out waiting for ${message}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

before(async () => {
  const assets = path.join(dir, "remote")
  const empty = path.join(dir, "page")
  mkdirSync(empty)
  await Promise.all([
    build({ root: WEB, configFile: path.join(WEB, "vite.remote.config.ts"), logLevel: "warn", build: { outDir: assets, emptyOutDir: true } }),
    run("go", ["build", "-o", path.join(dir, "sidegate-relay"), "./cmd/sidegate-relay"]),
    run("go", ["test", "-c", "-o", path.join(dir, "daemon.test"), "./internal/daemon"]),
  ])
  const [relayAt, daemonAt] = await Promise.all([
    serve(path.join(dir, "sidegate-relay"), ["--listen", "127.0.0.1:0", "--assets", assets, "--min-version", "v0.4.0"], { RELAY_SECRET: SECRET },
      "stderr", /listening on (\S+)\n/),
    serve(path.join(dir, "daemon.test"), ["-test.run", "^TestPageDaemon$", "-test.timeout", "0"],
      { TMPDIR: dir, PAGE_DAEMON_PORT: "0", PAGE_DAEMON_DIST: empty, PAGE_DAEMON_BASE: BASE, PAGE_DAEMON_REMOTE: "1" }, "stdout", /page daemon listening on (\S+)\n/),
  ])
  relay = `http://${relayAt}`
  daemon = `http://${daemonAt}`
  /* A dev build, which a relay serving its own assets takes from the gateway and the launcher loads from /app/v/dev/. */
  const set = await fetch(`${daemon}/__control/set`, { method: "POST", body: JSON.stringify({ version: "dev" }) })
  assert.equal(set.status, 200, await set.text())
  browser = await chromium.launch({ channel: "chromium" })
}, { timeout: 180_000 })

after(async () => {
  await browser?.close()
  await Promise.all(children.map((child) => new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done()
    child.removeAllListeners("exit")
    child.on("exit", done)
    child.kill()
  })))
  rmSync(dir, { recursive: true, force: true })
})

describe("Remote access", () => {
  test("a browser pairs through the relay, comes back over its stored key, and is shut out once the gateway unpairs it", async () => {
    await local("PUT", "api/remote", { enabled: true, relayUrl: relay, relaySecret: SECRET })
    await until(async () => (await local("GET", "api/remote")).connected, "the gateway on the relay")
    const { pairUrl } = await local("POST", "api/remote/pair", {})
    assert.ok(pairUrl.startsWith(`${relay}/#pair=`), pairUrl)

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(10_000)
      /* Every API call rides the tunnel: none reaches the relay as HTTP. */
      const leaked = []
      page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith(`${BASE}api/`)) leaked.push(r.url()) })

      await page.goto(pairUrl)
      assert.equal(await page.evaluate(() => location.hash), "", "the link leaves the address bar at once")
      const pair = page.getByRole("button", { name: "Pair this device" })
      await until(() => pair.isEnabled(), "the gateway online on the pairing card")
      assert.deepEqual((await local("GET", "api/remote")).devices, [], "showing the link spends no token")

      await page.getByLabel("This device's name").fill("E2E Chromium")
      await pair.click()
      const strip = page.locator("[data-slot=remote-strip]")
      await strip.getByText("End-to-end encrypted").waitFor()
      const [device] = await until(async () => {
        const { devices } = await local("GET", "api/remote")
        return devices.length === 1 && devices
      }, "the device paired")
      assert.equal(device.name, "E2E Chromium")
      assert.equal(device.allowSecrets, false)
      const tunneled = await page.evaluate(async (base) => {
        const read = async (route) => { const r = await fetch(base + route); return { status: r.status, body: await r.json() } }
        return { state: await read("api/state"), remote: await read("api/remote") }
      }, BASE)
      assert.equal(tunneled.state.status, 200)
      assert.equal(tunneled.remote.status, 200)
      assert.equal(tunneled.remote.body.thisDeviceId, device.id, "the gateway knows the caller as the paired device")

      await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click()
      const card = page.locator("[data-slot=card]").filter({ has: page.getByText("Remote access", { exact: true }) })
      await card.getByText("The relay changes only on the gateway's own page.").waitFor()
      await card.getByText(relay, { exact: true }).waitFor()
      assert.equal(await card.getByLabel("Relay URL", { exact: true }).count(), 0, "no relay form")
      assert.equal(await card.getByRole("switch", { name: "Allow remote access" }).count(), 0, "no switch")
      await card.getByText("E2E Chromium", { exact: true }).waitFor()
      await card.getByText("This device", { exact: true }).waitFor()
      await card.getByText("No secrets", { exact: true }).waitFor()
      assert.equal(await card.getByRole("checkbox").count(), 0, "no device's secrets box")

      await page.reload()
      await strip.getByText("End-to-end encrypted").waitFor()
      assert.equal(await pair.count(), 0, "no pairing again")
      assert.equal((await local("GET", "api/remote")).devices.length, 1)
      const key = await page.evaluate(() => new Promise((resolve, reject) => {
        const open = indexedDB.open("sidegate-remote")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const get = open.result.transaction("keys").objectStore("keys").getAll()
          get.onsuccess = () => resolve(get.result.map((k) => ({ type: k.privateKey.type, extractable: k.privateKey.extractable, algorithm: k.privateKey.algorithm.name })))
        }
      }))
      assert.deepEqual(key, [{ type: "private", extractable: false, algorithm: "X25519" }])
      const again = await page.evaluate(async (base) => (await fetch(`${base}api/remote`)).json(), BASE)
      assert.equal(again.thisDeviceId, device.id, "the same device, over its stored key")

      await local("DELETE", `api/remote/devices/${device.id}`)
      await strip.getByText("This browser is no longer paired").waitFor()
      await strip.getByRole("button", { name: "Forget" }).waitFor()
      assert.deepEqual(leaked, [])
    } finally {
      await context.close()
    }
  })
})
