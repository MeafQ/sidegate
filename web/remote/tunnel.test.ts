import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { generateKeyPair, Responder, type KeyPair, type Session } from "./noise.ts"
import {
  chunk, FLAG_FIRST, FLAG_LAST, INITIAL_CREDIT, MAX_CHUNK, MAX_CREDIT, MAX_HEAD, MSG_CREDIT, MSG_EVENT, MSG_EVENTS_SUB, MSG_HELLO, MSG_HELLO_OK,
  MSG_PAIR_CONFIRM, MSG_PAIR_OK, MSG_REQ, MSG_REQ_CANCEL, MSG_RESP, parseChunk, requestChunks, Tunnel, type Hello, type SocketLike, type Timers,
  type TunnelState,
} from "./tunnel.ts"

const GATEWAY = "gateway-0001"
const text = (s: string) => new TextEncoder().encode(s)
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")

/** Lets every pending promise and WebCrypto call run. */
async function until(done: () => boolean, what = "the condition"): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (done()) return
    await new Promise((r) => setImmediate(r))
  }
  assert.fail(`timed out waiting for ${what}`)
}

class FakeSocket implements SocketLike {
  binaryType = "blob"
  readyState = 1
  sent: Array<string | Uint8Array> = []
  closed: number | null = null
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  readonly url: string
  constructor(url: string) {
    this.url = url
  }
  send(data: string | ArrayBufferView<ArrayBuffer>) {
    this.sent.push(typeof data === "string" ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice())
  }
  close(code = 1000) {
    this.closed = code
  }
  deliver(frame: Uint8Array) {
    this.onmessage?.({ data: frame.slice().buffer })
  }
}

class FakeTimers implements Timers {
  timeouts: Array<{ fn: () => void; ms: number }> = []
  intervals: Array<{ fn: () => void; ms: number }> = []
  setTimeout(fn: () => void, ms: number) {
    this.timeouts.push({ fn, ms })
    return this.timeouts.length
  }
  clearTimeout() {}
  setInterval(fn: () => void, ms: number) {
    this.intervals.push({ fn, ms })
    return this.intervals.length
  }
  clearInterval() {}
}

class FakeVisibility {
  isHidden = false
  listeners = new Set<() => void>()
  hidden = () => this.isHidden
  subscribe = (change: () => void) => {
    this.listeners.add(change)
    return () => this.listeners.delete(change)
  }
  set(hidden: boolean) {
    this.isHidden = hidden
    for (const l of this.listeners) l()
  }
}

/** The relay and the gateway behind it, speaking internal/remote's side of the protocol with the same Noise code. */
class FakeGateway {
  sock!: FakeSocket
  session: Session | null = null
  read = 0
  readonly key: KeyPair
  constructor(key: KeyPair) {
    this.key = key
  }

  up(version = "v0.4.0") {
    this.sock.deliver(Uint8Array.of(0x04, ...text(version)))
  }

  /** The client's DATA payloads not read yet, as sent. */
  async nextData(): Promise<Uint8Array> {
    await until(() => this.sock.sent.slice(this.read).some((f) => typeof f !== "string"), "a DATA frame")
    while (true) {
      const f = this.sock.sent[this.read++]
      if (typeof f === "string") continue
      assert.equal(f[0], 0x01, "a client sends DATA frames only")
      return f.subarray(5)
    }
  }

  async handshake(psk?: Uint8Array): Promise<{ first: number; tokenId: Uint8Array | null }> {
    const payload = await this.nextData()
    const first = payload[0]
    const tokenId = first === 0x02 ? payload.slice(1, 9) : null
    const responder = await Responder.create({
      pattern: first === 0x02 ? "IKpsk2" : "IK", prologue: text(`sidegate-remote/1 ${GATEWAY}`), s: this.key, psk, authorize: () => {},
    })
    await responder.readMessage1(payload.subarray(first === 0x02 ? 9 : 1))
    const { message, session } = await responder.writeMessage2()
    this.session = session
    this.sock.deliver(Uint8Array.of(0x01, 0, 0, 0, 7, ...message))
    return { first, tokenId }
  }

  async recv(): Promise<Uint8Array> {
    return (this.session as Session).decrypt(await this.nextData())
  }

  async send(msg: Uint8Array) {
    const sealed = await (this.session as Session).encrypt(msg)
    this.sock.deliver(Uint8Array.of(0x01, 0, 0, 0, 7, ...sealed))
  }

  async hello(version = "v0.4.0", kind = MSG_HELLO_OK) {
    await this.send(Uint8Array.of(kind, ...text(JSON.stringify({ deviceId: "dev-1", version }))))
  }

  async resp(reqId: number, flags: number, head: object | null, body: string) {
    await this.send(chunk(MSG_RESP, reqId, flags, head ? text(JSON.stringify(head)) : null, text(body)))
  }
}

async function setup(opts: { version?: string; pair?: boolean; bundleVersion?: string } = {}) {
  const gatewayKey = await generateKeyPair(true)
  const gw = new FakeGateway(gatewayKey)
  const timers = new FakeTimers()
  const visibility = new FakeVisibility()
  const sockets: FakeSocket[] = []
  const states: TunnelState[] = []
  const hellos: Array<{ hello: Hello; paired: boolean }> = []
  const versions: string[] = []
  const token = crypto.getRandomValues(new Uint8Array(32))
  const tokenId = crypto.getRandomValues(new Uint8Array(8))
  const tunnel = new Tunnel({
    relayOrigin: "https://relay.test",
    gatewayId: GATEWAY,
    noisePubkey: b64url(gatewayKey.publicKey),
    clTag: "a".repeat(64),
    key: await generateKeyPair(),
    pair: opts.pair ? { tokenId: b64url(tokenId), token: b64url(token), name: "iPhone Safari" } : undefined,
    bundleVersion: opts.bundleVersion ?? "v0.4.0",
    socket: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      gw.sock = s
      return s
    },
    visibility,
    timers,
    onState: (s) => states.push(s),
    onHello: (hello, paired) => hellos.push({ hello, paired }),
    onVersion: (v) => versions.push(v),
  })
  tunnel.start()
  sockets[0].onopen?.()
  return { tunnel, gw, timers, visibility, sockets, states, hellos, versions, token, tokenId }
}

async function ready(opts: Parameters<typeof setup>[0] = {}) {
  const t = await setup(opts)
  t.gw.up(opts.version)
  await t.gw.handshake()
  assert.deepEqual([...(await t.gw.recv())], [MSG_HELLO, ...text("{}")])
  await t.gw.hello(opts.version)
  await until(() => t.tunnel.state.kind === "ready", "ready")
  return t
}

describe("framing", () => {
  test("a chunk carries its id, flags and, first, its head", () => {
    const first = chunk(MSG_REQ, 0x01020304, FLAG_FIRST, text('{"a":1}'), text("body"))
    assert.deepEqual([...first.subarray(0, 8)], [MSG_REQ, 1, 2, 3, 4, FLAG_FIRST, 0, 7])
    const parsed = parseChunk(first)
    assert.equal(parsed?.reqId, 0x01020304)
    assert.equal(new TextDecoder().decode(parsed?.head ?? undefined), '{"a":1}')
    assert.equal(new TextDecoder().decode(parsed?.body), "body")
    const later = parseChunk(chunk(MSG_RESP, 9, FLAG_LAST, null, text("tail")))
    assert.deepEqual([later?.reqId, later?.flags, later?.head, new TextDecoder().decode(later?.body)], [9, FLAG_LAST, null, "tail"])
    assert.equal(parseChunk(Uint8Array.of(1, 0, 0)), null)
    assert.equal(parseChunk(Uint8Array.of(1, 0, 0, 0, 1, FLAG_FIRST, 0, 9, 1)), null, "a head longer than the chunk")
  })

  test("a request's body goes in chunks of 60,000 bytes, its head on the first", () => {
    const body = new Uint8Array(2 * MAX_CHUNK + 5).fill(7)
    const chunks = requestChunks(3, text("{}"), body).map((c) => parseChunk(c))
    assert.deepEqual(chunks.map((c) => c?.flags), [FLAG_FIRST, 0, FLAG_LAST])
    assert.deepEqual(chunks.map((c) => c?.body.length), [MAX_CHUNK, MAX_CHUNK, 5])
    assert.deepEqual(chunks.map((c) => c?.head !== null), [true, false, false])
    assert.deepEqual(requestChunks(4, text("{}"), new Uint8Array(0)).map((c) => parseChunk(c)?.flags), [FLAG_FIRST | FLAG_LAST])
  })
})

describe("the tunnel", () => {
  test("connects to the gateway's id with its tag, and pings while open", async () => {
    const { sockets, timers } = await setup()
    assert.equal(sockets[0].url, `wss://relay.test/ws/client?id=${GATEWAY}&tag=${"a".repeat(64)}`)
    assert.equal(sockets[0].binaryType, "arraybuffer")
    assert.equal(timers.intervals[0].ms, 30_000)
    timers.intervals[0].fn()
    assert.deepEqual(sockets[0].sent, ["ping"])
  })

  test("answers GATEWAY_UP with an IK handshake and HELLO, and carries a request through", async () => {
    const { tunnel, gw, hellos } = await ready()
    assert.deepEqual(hellos, [{ hello: { deviceId: "dev-1", version: "v0.4.0" }, paired: false }])
    const answer = tunnel.fetch({ method: "POST", url: "/sidegate/api/slots?x=1", headers: { "content-type": "application/json" }, body: '{"n":1}' })
    const req = parseChunk(await gw.recv())
    assert.equal(req?.flags, FLAG_FIRST | FLAG_LAST)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(req?.head ?? undefined)), { method: "POST", path: "/api/slots?x=1", headers: { "content-type": "application/json" } })
    assert.equal(new TextDecoder().decode(req?.body), '{"n":1}')
    await gw.resp(req!.reqId, FLAG_FIRST, { status: 201, headers: { "Sidegate-Revision": "9" } }, '{"ok"')
    await gw.resp(req!.reqId, FLAG_LAST, null, ":true}")
    const res = await answer
    assert.equal(res.status, 201)
    assert.equal(res.headers.get("sidegate-revision"), "9")
    assert.deepEqual(await res.json(), { ok: true })
  })

  test("pairs with IKpsk2 and the token id, confirms with its name, and is paired on PAIR_OK", async () => {
    const t = await setup({ pair: true })
    t.gw.up()
    const { first, tokenId } = await t.gw.handshake(t.token)
    assert.equal(first, 0x02)
    assert.deepEqual(tokenId, t.tokenId)
    const confirm = await t.gw.recv()
    assert.equal(confirm[0], MSG_PAIR_CONFIRM)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(confirm.subarray(1))), { name: "iPhone Safari" })
    await t.gw.hello("v0.4.0", MSG_PAIR_OK)
    await until(() => t.hellos.length === 1, "PAIR_OK")
    assert.equal(t.hellos[0].paired, true)
    // The next session is a paired device's.
    t.gw.up()
    assert.equal((await t.gw.handshake()).first, 0x01)
  })

  test("keeps the gateway's credit at most 48, granting it back before it runs out", async () => {
    const { tunnel, gw } = await ready()
    const answer = tunnel.fetch({ method: "GET", url: "/sidegate/api/servers", headers: {}, body: "" })
    const req = parseChunk(await gw.recv())!
    let outstanding = INITIAL_CREDIT
    const credits: number[] = []
    const n = 200
    for (let i = 0; i < n; i++) {
      assert.ok(outstanding > 0, "the gateway is never left without credit")
      outstanding--
      await gw.resp(req.reqId, (i === 0 ? FLAG_FIRST : 0) | (i === n - 1 ? FLAG_LAST : 0), i === 0 ? { status: 200, headers: {} } : null, "x")
      // A CREDIT the client sent for what it has read so far.
      await new Promise((r) => setImmediate(r))
      while (gw.sock.sent.slice(gw.read).some((f) => typeof f !== "string")) {
        const msg = await gw.recv()
        assert.equal(msg[0], MSG_CREDIT)
        const grant = new DataView(msg.buffer, msg.byteOffset).getUint32(1)
        credits.push(grant)
        outstanding = Math.min(outstanding + Math.min(grant, MAX_CREDIT), MAX_CREDIT)
        assert.ok(outstanding <= MAX_CREDIT)
      }
    }
    assert.equal((await (await answer).text()).length, n)
    assert.ok(credits.length > 0)
    assert.ok(credits.every((g) => g > 0 && g <= MAX_CREDIT))
  })

  test("an abort sends REQ_CANCEL and ignores what comes for it after", async () => {
    const { tunnel, gw } = await ready()
    const ac = new AbortController()
    const answer = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "", signal: ac.signal })
    const req = parseChunk(await gw.recv())!
    ac.abort()
    await assert.rejects(answer, { name: "AbortError" })
    const cancel = await gw.recv()
    assert.deepEqual([...cancel], [MSG_REQ_CANCEL, 0, 0, 0, req.reqId])
    await gw.resp(req.reqId, FLAG_FIRST | FLAG_LAST, { status: 200, headers: {} }, "late")
    const next = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" })
    const again = parseChunk(await gw.recv())!
    assert.notEqual(again.reqId, req.reqId)
    await gw.resp(again.reqId, FLAG_FIRST | FLAG_LAST, { status: 200, headers: {} }, "fresh")
    assert.equal(await (await next).text(), "fresh")
  })

  test("subscribes to events while visible, pauses while hidden, and resyncs on return", async () => {
    const { tunnel, gw, visibility } = await ready()
    const seen: string[] = []
    let opened = 0
    tunnel.events("/sidegate/api/events", { open: () => opened++, message: (d) => seen.push(d), error: () => seen.push("error") })
    assert.deepEqual([...(await gw.recv())], [MSG_EVENTS_SUB, 1])
    assert.equal(opened, 1)
    await gw.send(Uint8Array.of(MSG_EVENT, ...text('{"kind":"slot"}')))
    await until(() => seen.length === 1)
    assert.deepEqual(seen, ['{"kind":"slot"}'])
    visibility.set(true)
    assert.deepEqual([...(await gw.recv())], [MSG_EVENTS_SUB, 0])
    visibility.set(false)
    assert.deepEqual([...(await gw.recv())], [MSG_EVENTS_SUB, 1])
    assert.equal(seen.length, 2)
    assert.equal(JSON.parse(seen[1]).resync, true, "a return resyncs")
    assert.equal(opened, 1)
  })

  test("a gateway that went down ends the requests and event streams of its session", async () => {
    const { tunnel, gw, states } = await ready()
    let errored = false
    tunnel.events("/sidegate/api/events", { open: () => {}, message: () => {}, error: () => { errored = true } })
    await gw.recv()
    const answer = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" })
    await gw.recv()
    gw.sock.deliver(Uint8Array.of(0x05))
    await assert.rejects(answer, TypeError)
    assert.equal(errored, true)
    assert.equal(states.at(-1)?.kind, "gatewayDown")
  })

  test("a gateway on another release asks for the matching bundle; dev never does", async () => {
    assert.deepEqual((await ready({ version: "v0.5.0" })).versions, ["v0.5.0"])
    assert.deepEqual((await ready({ version: "v0.4.0" })).versions, [])
    assert.deepEqual((await ready({ version: "dev" })).versions, [])
    assert.deepEqual((await ready({ version: "v0.5.0", bundleVersion: "dev" })).versions, [])
  })

  test("closed with 4003, a paired device tries once more, then is unpaired, stops retrying and fails what waits", async () => {
    const { tunnel, gw, sockets, timers, states } = await ready()
    const inFlight = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" })
    await gw.recv()
    gw.sock.onclose?.({ code: 4003 })
    await assert.rejects(inFlight, TypeError)
    assert.equal(states.at(-1)?.kind, "connecting", "one kick isn't yet unpaired")
    assert.equal(timers.timeouts.length, 1)
    assert.equal(timers.timeouts[0].ms, 1000)
    const queued = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" })
    timers.timeouts[0].fn()
    assert.equal(sockets.length, 2)
    sockets[1].onopen?.()
    sockets[1].onclose?.({ code: 4003 })
    await assert.rejects(queued, TypeError)
    assert.deepEqual(states.at(-1), { kind: "unpaired", pairing: false })
    assert.equal(timers.timeouts.length, 1, "no reconnect after the second kick")
    await assert.rejects(tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" }), TypeError)
    assert.equal(sockets.length, 2)
  })

  test("a kick after a session confirmed since is tried once more again", async () => {
    const { gw, sockets, timers, states } = await ready()
    gw.sock.onclose?.({ code: 4003 })
    timers.timeouts[0].fn()
    sockets[1].onopen?.()
    gw.read = 0
    gw.up()
    await gw.handshake()
    await gw.recv()
    await gw.hello()
    await until(() => states.at(-1)?.kind === "ready", "ready again")
    sockets[1].onclose?.({ code: 4003 })
    assert.equal(states.at(-1)?.kind, "connecting")
    assert.equal(timers.timeouts.length, 2)
  })

  test("pairing, a 4003 fails at once: the link was used, expired or revoked", async () => {
    const { sockets, timers, states } = await setup({ pair: true })
    sockets[0].onclose?.({ code: 4003 })
    assert.deepEqual(states.at(-1), { kind: "unpaired", pairing: true })
    assert.equal(timers.timeouts.length, 0)
  })

  test("a request whose head is over 4096 bytes fails alone, never sent", async () => {
    const { tunnel, gw } = await ready()
    const before = gw.sock.sent.length
    const big = { "x-big": "a".repeat(MAX_HEAD) }
    await assert.rejects(tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: big, body: "" }), TypeError)
    assert.equal(gw.sock.sent.length, before)
    const fine = tunnel.fetch({ method: "GET", url: "/sidegate/api/state", headers: {}, body: "" })
    const req = parseChunk(await gw.recv())!
    await gw.resp(req.reqId, FLAG_FIRST | FLAG_LAST, { status: 200, headers: {} }, "ok")
    assert.equal(await (await fine).text(), "ok")
  })

  test("back in sight, it pings at once and drops a socket that doesn't pong in 4 s", async () => {
    const { gw, sockets, timers, visibility } = await ready()
    visibility.set(true)
    visibility.set(false)
    assert.equal(gw.sock.sent.at(-1), "ping")
    const wake = timers.timeouts.at(-1)!
    assert.equal(wake.ms, 4000)
    gw.sock.onmessage?.({ data: "pong" })
    wake.fn()
    assert.equal(sockets.length, 1, "a pong keeps the socket")
    visibility.set(true)
    visibility.set(false)
    timers.timeouts.at(-1)!.fn()
    assert.notEqual(sockets[0].closed, null, "no pong drops the socket")
    assert.equal(timers.timeouts.at(-1)!.ms, 1000, "a dead socket reconnects")
  })

  test("an overdue keepalive tick during a wake ping does not close a healthy socket", async () => {
    const { gw, sockets, timers, visibility } = await ready()
    visibility.set(true)
    visibility.set(false)
    assert.equal(gw.sock.sent.at(-1), "ping")
    timers.intervals[0].fn()
    assert.equal(sockets[0].closed, null, "keepalive skips while wake ping is in flight")
    gw.sock.onmessage?.({ data: "pong" })
    // A regular keepalive ping fired after the wake pong must not trip the cleared wake timer.
    const wake = timers.timeouts.at(-1)!
    timers.intervals[0].fn()
    wake.fn()
    assert.equal(sockets[0].closed, null, "cleared wake timer does not close after a later keepalive ping")
  })

  test("back in sight while waiting out a backoff, it connects at once", async () => {
    const { gw, sockets, visibility } = await ready()
    gw.sock.onclose?.({ code: 1006 })
    assert.equal(sockets.length, 1)
    visibility.set(true)
    visibility.set(false)
    assert.equal(sockets.length, 2)
  })

  test("any other close reconnects with a growing wait", async () => {
    const { gw, sockets, timers } = await ready()
    gw.sock.onclose?.({ code: 1006 })
    assert.equal(timers.timeouts[0].ms, 1000)
    timers.timeouts[0].fn()
    assert.equal(sockets.length, 2)
    sockets[1].onclose?.({ code: 1006 })
    assert.equal(timers.timeouts[1].ms, 2000)
  })
})
