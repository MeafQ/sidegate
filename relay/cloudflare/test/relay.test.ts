// Runs the Worker and its GatewayRoom against fakes of the Workers runtime:
//   node --test relay/cloudflare/test/relay.test.ts
// internal/relay's tests hold the Go relay to the same contract.
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { beforeEach, describe, test } from "node:test"

class FakeSocket {
  readyState = 1
  sent: Array<string | Uint8Array> = []
  closed: { code: number; reason: string } | undefined
  #attachment: unknown = null
  accepted = false
  accept() {
    this.accepted = true
  }
  serializeAttachment(v: unknown) {
    this.#attachment = structuredClone(v)
  }
  deserializeAttachment() {
    return this.#attachment
  }
  send(data: string | Uint8Array) {
    if (this.readyState !== 1) throw new Error("send on a closed socket")
    this.sent.push(typeof data === "string" ? data : new Uint8Array(data))
  }
  close(code: number, reason: string) {
    this.readyState = 2
    this.closed = { code, reason }
  }
  take(): Array<string | Uint8Array> {
    return this.sent.splice(0)
  }
}

const globals = globalThis as unknown as Record<string, unknown>
const pairs: Array<{ 0: FakeSocket; 1: FakeSocket }> = []
globals.WebSocketPair = class {
  0 = new FakeSocket()
  1 = new FakeSocket()
  constructor() {
    pairs.push(this)
  }
}
globals.WebSocketRequestResponsePair = class {
  request: string
  response: string
  constructor(request: string, response: string) {
    this.request = request
    this.response = response
  }
}

class FakeState {
  accepted: Array<{ ws: FakeSocket; tags: string[] }> = []
  autoResponse: unknown
  acceptWebSocket(ws: FakeSocket, tags: string[] = []) {
    this.accepted.push({ ws, tags })
  }
  getWebSockets(tag?: string) {
    return this.accepted.filter((a) => a.ws.readyState < 2 && (!tag || a.tags.includes(tag))).map((a) => a.ws)
  }
  getTags(ws: FakeSocket) {
    return this.accepted.find((a) => a.ws === ws)?.tags ?? []
  }
  setWebSocketAutoResponse(pair: unknown) {
    this.autoResponse = pair
  }
}

const { default: worker, GatewayRoom } = await import("../src/index.ts")
const { LAUNCHER_FILES } = await import("../src/launcher.ts")
type Room = InstanceType<typeof GatewayRoom>

const SECRET = "0123456789abcdef0123456789abcdef"
const ID = "gateway-0001"
const tag = (kind: "gw" | "cl", id: string) => createHmac("sha256", SECRET).update(kind + id).digest("hex")

const frame = (kind: number, connId: number, payload: number[] = []) => {
  const out = new Uint8Array(5 + payload.length)
  out[0] = kind
  new DataView(out.buffer).setUint32(1, connId)
  out.set(payload, 5)
  return out
}
const up = (version: string) => Uint8Array.of(0x04, ...new TextEncoder().encode(version))
const DOWN = Uint8Array.of(0x05)

function newRoom(state = new FakeState()): { state: FakeState; room: Room } {
  const room = new GatewayRoom(state as unknown as DurableObjectState, {} as never)
  return { state, room }
}

/** Moves the room's clock an hour on every look, so no connect is ever limited. */
function unlimited(room: Room): void {
  let t = 0
  room.now = () => (t += 3_600_000)
}

const sock = (ws: FakeSocket) => ws as unknown as WebSocket

describe("GatewayRoom", () => {
  test("answers ping without waking and reports presence from its sockets", async () => {
    const { state, room } = newRoom()
    assert.deepEqual({ ...(state.autoResponse as object) }, { request: "ping", response: "pong" })
    assert.deepEqual(await (await room.fetch(new Request("https://room/presence"))).json(), { online: false })
    room.seatGateway(sock(new FakeSocket()), "v0.4.1")
    // A fresh instance on the same state is the room after hibernation.
    const { room: woken } = newRoom(state)
    assert.deepEqual(await (await woken.fetch(new Request("https://room/presence"))).json(), { online: true, version: "v0.4.1" })
  })

  test("routes DATA by connId, stamped by the room", async () => {
    const { room } = newRoom()
    const gw = new FakeSocket()
    room.seatGateway(sock(gw), "v0.4.0")
    const c1 = new FakeSocket()
    const c2 = new FakeSocket()
    const id1 = room.addClient(sock(c1))
    const id2 = room.addClient(sock(c2))
    assert.notEqual(id1, 0)
    assert.notEqual(id1, id2)
    assert.deepEqual(c1.take(), [up("v0.4.0")])
    assert.deepEqual(gw.take(), [frame(0x02, id1), frame(0x02, id2)])
    await room.webSocketMessage(sock(c1), frame(0x01, id2, [1, 2]).buffer)
    assert.deepEqual(gw.take(), [frame(0x01, id1, [1, 2])])
    await room.webSocketMessage(sock(gw), frame(0x01, id2, [3]).buffer)
    await room.webSocketMessage(sock(gw), frame(0x01, 12345, [4]).buffer)
    assert.deepEqual(c2.take(), [up("v0.4.0"), frame(0x01, id2, [3])])
    assert.deepEqual(c1.take(), [])
    await room.webSocketMessage(sock(c2), frame(0x02, 1).buffer)
    assert.deepEqual(c2.closed, { code: 1002, reason: "bad frame" })
    assert.deepEqual(gw.take(), [frame(0x03, id2)])
    await room.webSocketClose(sock(c2))
    assert.deepEqual(gw.take(), [], "PEER_LEFT once")
    await room.webSocketMessage(sock(c1), "hello")
    assert.deepEqual(c1.closed, { code: 1003, reason: "binary frames only" })
  })

  test("KICK closes the client with 4003 and tells PEER_LEFT once", async () => {
    const { room } = newRoom()
    const gw = new FakeSocket()
    room.seatGateway(sock(gw), "v0.4.0")
    const c = new FakeSocket()
    const id = room.addClient(sock(c))
    gw.take()
    await room.webSocketMessage(sock(gw), frame(0x06, id).buffer)
    assert.deepEqual(c.closed, { code: 4003, reason: "kicked" })
    assert.deepEqual(gw.take(), [frame(0x03, id)])
    await room.webSocketClose(sock(c))
    await room.webSocketMessage(sock(gw), frame(0x06, id).buffer)
    assert.deepEqual(gw.take(), [])
  })

  test("frames up to 65,540 bytes pass; a larger one closes its sender with 1009 and goes nowhere", async () => {
    const { room } = newRoom()
    const gw = new FakeSocket()
    room.seatGateway(sock(gw), "v0.4.0")
    const c = new FakeSocket()
    const id = room.addClient(sock(c))
    gw.take()
    c.take()
    const full = frame(0x01, 0, Array(65535).fill(7))
    assert.equal(full.length, 65540)
    await room.webSocketMessage(sock(c), full.slice().buffer)
    const forwarded = gw.take()
    assert.equal(forwarded.length, 1)
    assert.equal((forwarded[0] as Uint8Array).length, 65540)
    const back = frame(0x01, id, Array(65535).fill(8))
    await room.webSocketMessage(sock(gw), back.slice().buffer)
    assert.deepEqual(c.take(), [back])

    const over = new Uint8Array(65541)
    over.set(full)
    await room.webSocketMessage(sock(c), over.buffer)
    assert.deepEqual(c.closed, { code: 1009, reason: "frame too large" })
    assert.deepEqual(gw.take(), [frame(0x03, id)], "only PEER_LEFT, never the frame")

    const c2 = new FakeSocket()
    const id2 = room.addClient(sock(c2))
    c2.take()
    gw.take()
    const overBack = new Uint8Array(65541)
    overBack.set(frame(0x01, id2, [1]))
    await room.webSocketMessage(sock(gw), overBack.buffer)
    assert.deepEqual(gw.closed, { code: 1009, reason: "frame too large" })
    assert.deepEqual(c2.take(), [DOWN], "the client hears the seat empty, never the frame")
  })

  test("the 65th client is upgraded, then closed with 1013, and no one hears of it", async () => {
    const { state, room } = newRoom()
    unlimited(room)
    const gw = room.connect("gw", "v0.4.0") as unknown as FakeSocket
    assert.ok(gw instanceof FakeSocket)
    const seat = pairs.at(-1)![1]
    const clients: FakeSocket[] = []
    for (let i = 0; i < 64; i++) {
      assert.ok(room.connect("cl", "") instanceof FakeSocket)
      clients.push(pairs.at(-1)![1])
    }
    assert.equal(seat.take().length, 64, "64 PEER_JOINED")
    for (const c of clients) c.take()
    const accepted = state.accepted.length

    const upgraded = room.connect("cl", "")
    const extra = pairs.at(-1)!
    assert.equal(upgraded, extra[0], "a 101 with the client's half, as internal/relay upgrades first")
    assert.equal(extra[1].accepted, true)
    assert.deepEqual(extra[1].closed, { code: 1013, reason: "too many clients" })
    assert.deepEqual(extra[1].sent, [], "no GATEWAY_UP for it")
    assert.equal(state.accepted.length, accepted, "not a room socket: no tag, no hibernation handlers, no PEER_LEFT")
    assert.deepEqual(seat.take(), [], "no PEER_JOINED for it")
    assert.equal(room.clients().length, 64)

    await room.webSocketMessage(sock(clients[0]), frame(0x01, 0, [5]).buffer)
    assert.deepEqual(seat.take(), [frame(0x01, room.clients()[0].id, [5])])
    for (const c of clients) assert.equal(c.closed, undefined)
  })

  test("connects are limited per room as internal/relay limits them per gateway id", () => {
    const { room } = newRoom()
    let t = 0
    room.now = () => t
    for (let i = 0; i < 30; i++) assert.ok(room.connect("cl", "") instanceof FakeSocket, `client ${i}`)
    const refused = room.connect("cl", "")
    assert.ok(refused instanceof Response)
    assert.equal(refused.status, 429)
    for (let i = 0; i < 10; i++) assert.ok(room.connect("gw", "v0.4.0") instanceof FakeSocket, `gateway ${i}`)
    assert.equal((room.connect("gw", "v0.4.0") as Response).status, 429)
    t += 1000
    assert.ok(room.connect("cl", "") instanceof FakeSocket, "one client a second")
    assert.equal((room.connect("cl", "") as Response).status, 429)
    t += 5000
    assert.ok(room.connect("gw", "v0.4.0") instanceof FakeSocket, "one gateway each 5 s")
  })

  test("a new gateway takes the seat", async () => {
    const { room } = newRoom()
    const c = new FakeSocket()
    const id = room.addClient(sock(c))
    assert.deepEqual(c.take(), [DOWN])
    const gw1 = new FakeSocket()
    room.seatGateway(sock(gw1), "v0.4.0")
    assert.deepEqual(gw1.take(), [frame(0x02, id)])
    const gw2 = new FakeSocket()
    room.seatGateway(sock(gw2), "v0.5.0")
    assert.deepEqual(gw1.closed, { code: 4001, reason: "replaced" })
    assert.deepEqual(gw2.take(), [frame(0x02, id)])
    assert.deepEqual(c.take(), [up("v0.4.0"), up("v0.5.0")])
    await room.webSocketClose(sock(gw1))
    assert.deepEqual(c.take(), [], "the replaced gateway's end is not GATEWAY_DOWN")
    await room.webSocketMessage(sock(gw1), frame(0x01, id, [9]).buffer)
    assert.deepEqual(c.take(), [], "the replaced gateway routes nothing")
    gw2.readyState = 3
    await room.webSocketClose(sock(gw2))
    assert.deepEqual(c.take(), [DOWN])
  })
})

interface Env {
  RELAY_SECRET?: string
  RELEASES_BASE: string
  MIN_VERSION: string
  ROOMS: DurableObjectNamespace
}

let touched: string[] = []
const seats: Record<string, string> = {}
function env(secret = SECRET): Env {
  return {
    RELAY_SECRET: secret,
    RELEASES_BASE: "https://releases.test/download/",
    MIN_VERSION: "v0.4.0",
    ROOMS: {
      idFromName: (name: string) => {
        touched.push(name)
        return { toString: () => name }
      },
      get: (id: { toString(): string }) => ({
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (url.pathname === "/presence") {
            const v = seats[id.toString()]
            return Response.json(v ? { online: true, version: v } : { online: false })
          }
          return new Response(`room ${url.pathname}${url.search}`)
        },
      }),
    },
  }
}

const call = (path: string, init?: RequestInit, e = env()) => worker.fetch(new Request(`https://relay.test${path}`, init), e as never)
const upgrade = { Upgrade: "websocket" }

describe("Worker", () => {
  beforeEach(() => {
    touched = []
  })

  test("fails closed without a secret", async () => {
    const unset = env()
    delete unset.RELAY_SECRET
    assert.equal((await call("/relay.json", {}, unset)).status, 503)
    assert.equal((await call(`/ws/client?id=${ID}&tag=${tag("cl", ID)}`, { headers: upgrade }, env(""))).status, 503)
    assert.equal((await call("/relay.json", {}, env(SECRET.slice(1)))).status, 503)
  })

  test("relay.json and the launcher", async () => {
    const r = await call("/relay.json")
    assert.deepEqual(await r.json(), { proto: 1, minVersion: "v0.4.0" })
    const l = await call("/g/gateway-0001")
    assert.match(l.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'; base-uri 'none'; form-action 'none'$/)
    assert.doesNotMatch(l.headers.get("Content-Security-Policy") ?? "", /unsafe-inline/)
    assert.equal((await call("/favicon.ico")).status, 404)
  })

  test("the launcher is internal/relay's, byte for byte", () => {
    const dir = new URL("../../../internal/relay/launcher/", import.meta.url)
    const names = readdirSync(dir).sort()
    assert.deepEqual(Object.keys(LAUNCHER_FILES).sort(), names, "run node relay/cloudflare/scripts/sync-launcher.mjs")
    for (const name of names) {
      assert.ok(Buffer.from(LAUNCHER_FILES[name], "utf8").equals(readFileSync(new URL(name, dir))), `${name} differs: run node relay/cloudflare/scripts/sync-launcher.mjs`)
    }
  })

  test("serves the launcher's page and files with their types", async () => {
    const page = { "Content-Type": "text/html; charset=utf-8", file: "index.html" }
    const cases: Record<string, { "Content-Type": string; file: string }> = {
      "/": page,
      "/sidegate/servers": page,
      "/launcher.js": { "Content-Type": "text/javascript; charset=utf-8", file: "launcher.js" },
      "/launcher.css": { "Content-Type": "text/css; charset=utf-8", file: "launcher.css" },
      "/manifest.webmanifest": { "Content-Type": "application/manifest+json", file: "manifest.webmanifest" },
    }
    for (const [path, want] of Object.entries(cases)) {
      const r = await call(path)
      assert.equal(r.status, 200, path)
      assert.equal(r.headers.get("Content-Type"), want["Content-Type"], path)
      assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff", path)
      assert.equal(r.headers.get("Cache-Control"), "no-cache", path)
      assert.equal(r.headers.get("Referrer-Policy"), "no-referrer", path)
      assert.equal(await r.text(), LAUNCHER_FILES[want.file], path)
      assert.equal(r.headers.get("Content-Security-Policy") !== null, want === page, path)
    }
    for (const path of ["/index.html", "/launcher.mjs", "/app/launcher.js"]) assert.equal((await call(path)).status, 404, path)
    assert.equal((await call("/launcher.js", { method: "POST" })).status, 405)
  })

  test("checks tags before touching a room", async () => {
    const gw = (q: string, auth?: string) => call(`/ws/gateway?${q}`, { headers: { ...upgrade, ...(auth ? { Authorization: auth } : {}) } })
    const cases: Array<[Promise<Response>, number]> = [
      [gw(`id=${ID}&version=v0.4.0`), 401],
      [gw(`id=${ID}&version=v0.4.0`, `Bearer ${"0".repeat(64)}`), 403],
      [gw(`id=${ID}&version=v0.4.0`, `Bearer ${tag("cl", ID)}`), 403],
      [gw(`id=${ID}&version=v0.4.0`, `Bearer ${tag("gw", ID).toUpperCase()}`), 403],
      [gw(`id=short&version=v0.4.0`, `Bearer ${tag("gw", "short")}`), 400],
      [gw(`id=${ID}&version=dev`, `Bearer ${tag("gw", ID)}`), 400],
      [call(`/ws/gateway?id=${ID}&version=v0.4.0`, { headers: { Authorization: `Bearer ${tag("gw", ID)}` } }), 426],
      [call(`/ws/client?id=${ID}`, { headers: upgrade }), 401],
      [call(`/ws/client?id=${ID}&tag=${tag("gw", ID)}`, { headers: upgrade }), 403],
    ]
    for (const [i, [res, status]] of cases.entries()) assert.equal((await res).status, status, `case ${i}`)
    assert.deepEqual(touched, [])
    const ok = await gw(`id=${ID}&version=v0.4.2`, `Bearer ${tag("gw", ID)}`)
    assert.equal(await ok.text(), "room /ws/gateway?version=v0.4.2")
    const cl = await call(`/ws/client?id=${ID}&tag=${tag("cl", ID)}`, { headers: upgrade })
    assert.equal(await cl.text(), "room /ws/client")
    assert.deepEqual(touched, [ID, ID])
  })

  test("presence answers only valid tags", async () => {
    seats[ID] = "v0.4.3"
    const ask = (body: unknown) => call("/presence", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })
    const r = await ask([
      { id: ID, clTag: tag("cl", ID) },
      { id: "gateway-0002", clTag: tag("cl", "gateway-0002") },
      { id: ID, clTag: tag("gw", ID) },
      { id: "bad" },
    ])
    assert.deepEqual(await r.json(), [
      { id: ID, online: true, version: "v0.4.3" },
      { id: "gateway-0002", online: false },
      { id: ID, online: false },
      { id: "bad", online: false },
    ])
    assert.deepEqual(touched, [ID, "gateway-0002"])
    for (const bad of ["{", "null", '{"id":"x"}', '[{"id":1}]', '[{"id":"x","z":"y"}]', JSON.stringify(Array(33).fill({ id: "x" }))]) {
      assert.equal((await ask(bad)).status, 400, bad)
    }
    const get = await call("/presence")
    assert.equal(get.status, 405)
    assert.equal(get.headers.get("Allow"), "POST")
  })

  test("presence refuses a body over 16 KiB without buffering it", async () => {
    const big = "[" + " ".repeat(16 << 10) + "]"
    assert.equal((await call("/presence", { method: "POST", body: big })).status, 413)
    assert.equal((await call("/presence", { method: "POST", body: "[" + " ".repeat((16 << 10) - 2) + "]" })).status, 200)
    // Streamed with no Content-Length, it stops reading at the cap: the endless rest is never pulled.
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(new Uint8Array(4096).fill(0x20))
      },
    })
    const r = await call("/presence", { method: "POST", body: endless, duplex: "half" } as RequestInit)
    assert.equal(r.status, 413)
    assert.ok(pulled <= 6, `pulled ${pulled} chunks`)
  })

  test("app files stream with the relay's own headers", async () => {
    const fetched: string[] = []
    const saved = globalThis.fetch
    globalThis.fetch = async (input: RequestInfo | URL) => {
      fetched.push(String(input))
      if (String(input).endsWith("remote.missing.js")) return new Response("no", { status: 404 })
      return new Response("body", { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment", "Set-Cookie": "x=1" } })
    }
    try {
      const r = await call("/app/v/v0.4.0/remote-abc.js")
      assert.equal(await r.text(), "body")
      assert.equal(r.headers.get("Content-Type"), "text/javascript; charset=utf-8")
      assert.equal(r.headers.get("Cache-Control"), "public, max-age=31536000, immutable")
      assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff")
      assert.equal(r.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox")
      assert.equal(r.headers.get("Content-Disposition"), null)
      assert.equal(r.headers.get("Set-Cookie"), null)
      assert.deepEqual(fetched, ["https://releases.test/download/v0.4.0/remote-abc.js"])
      assert.equal((await call("/app/v/v0.4.0/remote.missing.js")).status, 404)
      fetched.length = 0
      for (const path of ["/app/v/v0.3.9/remote.js", "/app/v/dev/remote.js", "/app/v/v0.4.0/index.js", "/app/v/v0.4.0/remote.exe", "/app/v/v0.4.0/remote..js", "/app/v/v0.4.0/remote%2Fx.js"]) {
        assert.equal((await call(path)).status, 404, path)
      }
      assert.deepEqual(fetched, [])
    } finally {
      globalThis.fetch = saved
    }
  })
})
