// The remote-access relay on Cloudflare Workers, wire protocol v1: the same contract as
// internal/relay (see its package comment), with one GatewayRoom Durable Object per gateway id.
// The room hibernates between frames, so everything it knows comes from its sockets and their tags
// and attachments: "gw" + "gw:<version>" on the gateway seat, "cl" + "cl:<connId>" on each client.
import { LAUNCHER_FILES } from "./launcher.ts"

export interface Env {
  RELAY_SECRET?: string
  RELEASES_BASE: string
  MIN_VERSION: string
  ROOMS: DurableObjectNamespace
}

const PROTO = 1
const MIN_SECRET = 32
const MAX_PRESENCE = 32
const MAX_PRESENCE_BODY = 16 << 10
const MAX_CLIENTS = 64
/** A full Noise message under a DATA header, as internal/relay's MaxFrame. */
const MAX_FRAME = 5 + 65535

const DATA = 0x01
const PEER_JOINED = 0x02
const PEER_LEFT = 0x03
const GATEWAY_UP = 0x04
const GATEWAY_DOWN = 0x05
const KICK = 0x06
const HEADER = 5

const CLOSE_REPLACED = 4001
const CLOSE_KICKED = 4003
const CLOSE_TOO_BIG = 1009
const CLOSE_FULL = 1013
const OPEN = 1

const GATEWAY_ID = /^[a-zA-Z0-9_-]{8,64}$/
const RELEASE = /^v(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/
const ASSET_NAME = /^remote[.-][a-zA-Z0-9._-]+$/
const TAG_HEX = /^[0-9a-f]{64}$/

const ASSET_TYPES: Record<string, string> = {
  ".json": "application/json",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
}

const LAUNCHER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' wss: ws:; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
/** A release file opened on its own, an SVG above all, runs nothing. */
const ASSET_CSP = "default-src 'none'; sandbox"

/** The launcher's own files besides its page, with the only Content-Type each is served as. */
const LAUNCHER_ASSETS: Record<string, string> = {
  "/launcher.js": "text/javascript; charset=utf-8",
  "/launcher.css": "text/css; charset=utf-8",
  "/manifest.webmanifest": "application/manifest+json",
}

const encoder = new TextEncoder()

type Bytes = Uint8Array<ArrayBuffer>

function fail(status: number, headers: Record<string, string> = {}): Response {
  return new Response(`${status}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers } })
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  })
}

function parseVersion(v: string): [number, number, number] | undefined {
  const m = RELEASE.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

function atLeast(v: string, min: string): boolean {
  const a = parseVersion(v)
  const b = parseVersion(min)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

let hmacKey: { secret: string; key: Promise<CryptoKey> } | undefined

function keyFor(secret: string): Promise<CryptoKey> {
  if (hmacKey?.secret !== secret) {
    hmacKey = { secret, key: crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]) }
  }
  return hmacKey.key
}

/** Verifies hex(HMAC-SHA256(secret, kind || id)) in constant time (WebCrypto's verify). */
async function tagValid(secret: string, kind: "gw" | "cl", id: string, tag: string): Promise<boolean> {
  if (!TAG_HEX.test(tag)) return false
  const mac = Uint8Array.from(tag.match(/../g) as string[], (b) => parseInt(b, 16))
  return crypto.subtle.verify("HMAC", await keyFor(secret), mac, encoder.encode(kind + id))
}

function bearer(header: string | null): string | undefined {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "")
  return m?.[1]
}

function room(env: Env, id: string): DurableObjectStub {
  return env.ROOMS.get(env.ROOMS.idFromName(id))
}

function isUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket"
}

async function gatewaySocket(request: Request, env: Env, secret: string, url: URL): Promise<Response> {
  const id = url.searchParams.get("id") ?? ""
  const version = url.searchParams.get("version") ?? ""
  if (!GATEWAY_ID.test(id)) return fail(400)
  const tag = bearer(request.headers.get("Authorization"))
  if (!tag) return fail(401, { "WWW-Authenticate": "Bearer" })
  if (!(await tagValid(secret, "gw", id, tag))) return fail(403)
  if (!parseVersion(version)) return fail(400)
  if (!isUpgrade(request)) return fail(426)
  return room(env, id).fetch(new Request(`https://room/ws/gateway?version=${encodeURIComponent(version)}`, request))
}

async function clientSocket(request: Request, env: Env, secret: string, url: URL): Promise<Response> {
  const id = url.searchParams.get("id") ?? ""
  const tag = url.searchParams.get("tag") ?? ""
  if (!GATEWAY_ID.test(id)) return fail(400)
  if (!tag) return fail(401)
  if (!(await tagValid(secret, "cl", id, tag))) return fail(403)
  if (!isUpgrade(request)) return fail(426)
  return room(env, id).fetch(new Request("https://room/ws/client", request))
}

interface PresenceAnswer {
  id: string
  online: boolean
  version?: string
}

/** The body as text, or undefined once it is over cap: read in pieces, never buffered whole first. */
async function readCapped(request: Request, cap: number): Promise<string | undefined> {
  if (Number(request.headers.get("Content-Length") ?? 0) > cap) return undefined
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > cap) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.length
  }
  return new TextDecoder().decode(all)
}

async function presence(request: Request, env: Env, secret: string): Promise<Response> {
  const body = await readCapped(request, MAX_PRESENCE_BODY)
  if (body === undefined) return fail(413)
  let query: unknown
  try {
    query = JSON.parse(body)
  } catch {
    return fail(400)
  }
  // As internal/relay decodes it: objects with only id and clTag, each a string when present.
  const wellFormed = (q: unknown): q is { id?: string; clTag?: string } =>
    typeof q === "object" &&
    q !== null &&
    !Array.isArray(q) &&
    Object.entries(q).every(([k, v]) => (k === "id" || k === "clTag") && typeof v === "string")
  if (!Array.isArray(query) || query.length > MAX_PRESENCE || !query.every(wellFormed)) return fail(400)
  const answers = await Promise.all(
    query.map(async ({ id = "", clTag = "" }): Promise<PresenceAnswer> => {
      if (!GATEWAY_ID.test(id) || !(await tagValid(secret, "cl", id, clTag))) return { id, online: false }
      const seat = (await (await room(env, id).fetch("https://room/presence")).json()) as { online: boolean; version?: string }
      return seat.online ? { id, online: true, version: seat.version } : { id, online: false }
    }),
  )
  return json(answers)
}

async function app(env: Env, version: string, file: string): Promise<Response> {
  const dot = file.lastIndexOf(".")
  const ctype = dot > 0 ? ASSET_TYPES[file.slice(dot)] : undefined
  if (!ctype || !ASSET_NAME.test(file) || file.includes("..") || !atLeast(version, env.MIN_VERSION)) return fail(404)
  let upstream: Response
  try {
    upstream = await fetch(`${env.RELEASES_BASE.replace(/\/+$/, "")}/${version}/${file}`, { redirect: "follow" })
  } catch {
    return fail(502)
  }
  if (upstream.status === 404) return fail(404)
  if (upstream.status !== 200) return fail(502)
  // Only the relay's own headers: no upstream Content-Disposition, cookie or type.
  const headers = new Headers({
    "Content-Type": ctype,
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": ASSET_CSP,
  })
  const length = upstream.headers.get("Content-Length")
  if (length) headers.set("Content-Length", length)
  return new Response(upstream.body, { status: 200, headers })
}

function launcherAsset(path: string, ctype: string): Response {
  return new Response(LAUNCHER_FILES[path.slice(1)], {
    headers: { "Content-Type": ctype, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-cache" },
  })
}

/** Every path no other route takes: an app path is the launcher's page, which loads the app. */
function launcher(path: string): Response {
  const base = path.slice(path.lastIndexOf("/") + 1)
  if (path.startsWith("/app/") || path.startsWith("/ws/") || base.includes(".")) return fail(404)
  return new Response(LAUNCHER_FILES["index.html"], {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": LAUNCHER_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-cache",
    },
  })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const secret = env.RELAY_SECRET
    if (!secret || secret.length < MIN_SECRET) return fail(503)
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method === "HEAD" ? "GET" : request.method
    if (method === "GET" && path === "/relay.json") return json({ proto: PROTO, minVersion: env.MIN_VERSION })
    if (path === "/presence") return method === "POST" ? presence(request, env, secret) : fail(405, { Allow: "POST" })
    if (method !== "GET") return fail(405, { Allow: "GET, HEAD" })
    if (path === "/ws/gateway") return gatewaySocket(request, env, secret, url)
    if (path === "/ws/client") return clientSocket(request, env, secret, url)
    const asset = /^\/app\/v\/([^/]+)\/([^/]+)$/.exec(path)
    if (asset) return app(env, asset[1], asset[2])
    if (Object.hasOwn(LAUNCHER_ASSETS, path)) return launcherAsset(path, LAUNCHER_ASSETS[path])
    return launcher(path)
  },
}

function connFrame(kind: number, connId: number): Bytes {
  const out = new Uint8Array(HEADER)
  out[0] = kind
  new DataView(out.buffer).setUint32(1, connId)
  return out
}

function gatewayUp(version: string): Bytes {
  const v = encoder.encode(version)
  const out = new Uint8Array(1 + v.length)
  out[0] = GATEWAY_UP
  out.set(v, 1)
  return out
}

interface Attachment {
  /** A gateway that a newer one replaced. */
  replaced?: boolean
  /** A socket whose leaving has been told. */
  left?: boolean
}

function attachment(ws: WebSocket): Attachment {
  return (ws.deserializeAttachment() as Attachment | null) ?? {}
}

function mark(ws: WebSocket, change: Attachment): void {
  ws.serializeAttachment({ ...attachment(ws), ...change })
}

type Kind = "gw" | "cl"

/** Connects per room, as internal/relay limits them per gateway id: burst, then one more each every ms. */
const RATES: Record<Kind, { burst: number; every: number }> = {
  gw: { burst: 10, every: 5000 },
  cl: { burst: 30, every: 1000 },
}

function live(ws: WebSocket): boolean {
  const a = attachment(ws)
  return ws.readyState === OPEN && !a.replaced && !a.left
}

export class GatewayRoom {
  ctx: DurableObjectState
  /**
   * Connect buckets in memory only: no storage write, nothing that keeps the room awake. A room evicted
   * while hibernating starts full again, which a hot loop of connects never lets happen.
   */
  buckets: Partial<Record<Kind, { tokens: number; at: number }>> = {}
  now: () => number = Date.now

  constructor(ctx: DurableObjectState, _env: Env) {
    this.ctx = ctx
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))
  }

  /** The seated gateway and its version, from the sockets alone. */
  gateway(): { ws: WebSocket; version: string } | undefined {
    const ws = this.ctx.getWebSockets("gw").find(live)
    if (!ws) return undefined
    const tag = this.ctx.getTags(ws).find((t) => t.startsWith("gw:")) ?? "gw:"
    return { ws, version: tag.slice(3) }
  }

  connId(ws: WebSocket): number {
    const tag = this.ctx.getTags(ws).find((t) => t.startsWith("cl:")) ?? "cl:0"
    return Number(tag.slice(3))
  }

  clients(): Array<{ ws: WebSocket; id: number }> {
    return this.ctx
      .getWebSockets("cl")
      .filter(live)
      .map((ws) => ({ ws, id: this.connId(ws) }))
  }

  client(id: number): WebSocket | undefined {
    return this.ctx.getWebSockets(`cl:${id}`).find(live)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/presence") {
      const g = this.gateway()
      return Response.json(g ? { online: true, version: g.version } : { online: false })
    }
    const gateway = url.pathname === "/ws/gateway"
    if (!gateway && url.pathname !== "/ws/client") return new Response(null, { status: 404 })
    const ws = this.connect(gateway ? "gw" : "cl", url.searchParams.get("version") ?? "")
    return ws instanceof Response ? ws : new Response(null, { status: 101, webSocket: ws })
  }

  /** Takes in a gateway or a client and returns the socket to upgrade with, or a refusal before the upgrade. */
  connect(kind: Kind, version: string): WebSocket | Response {
    if (!this.allow(kind)) return fail(429)
    const pair = new WebSocketPair()
    if (kind === "gw") this.seatGateway(pair[1], version)
    else if (this.clients().length < MAX_CLIENTS) this.addClient(pair[1])
    else {
      // As internal/relay: upgraded, then closed with a code the browser can read, never a room client.
      pair[1].accept()
      pair[1].close(CLOSE_FULL, "too many clients")
    }
    return pair[0]
  }

  allow(kind: Kind): boolean {
    const rate = RATES[kind]
    const now = this.now()
    const b = (this.buckets[kind] ??= { tokens: rate.burst, at: now })
    b.tokens = Math.min(rate.burst, b.tokens + (now - b.at) / rate.every)
    b.at = now
    if (b.tokens < 1) return false
    b.tokens--
    return true
  }

  /** Seats ws, closing any earlier gateway with 4001, and introduces it to the clients. */
  seatGateway(ws: WebSocket, version: string): void {
    for (const old of this.ctx.getWebSockets("gw").filter(live)) {
      mark(old, { replaced: true })
      old.close(CLOSE_REPLACED, "replaced")
    }
    this.ctx.acceptWebSocket(ws, ["gw", `gw:${version}`])
    ws.serializeAttachment({})
    const up = gatewayUp(version)
    for (const c of this.clients()) {
      c.ws.send(up)
      ws.send(connFrame(PEER_JOINED, c.id))
    }
  }

  /** Accepts ws under a random non-zero connId no socket holds, and introduces it to the gateway. */
  addClient(ws: WebSocket): number {
    let id = 0
    while (id === 0 || this.ctx.getWebSockets(`cl:${id}`).length > 0) id = crypto.getRandomValues(new Uint32Array(1))[0]
    this.ctx.acceptWebSocket(ws, ["cl", `cl:${id}`])
    ws.serializeAttachment({})
    const g = this.gateway()
    if (g) {
      ws.send(gatewayUp(g.version))
      g.ws.send(connFrame(PEER_JOINED, id))
    } else {
      ws.send(Uint8Array.of(GATEWAY_DOWN))
    }
    return id
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const isGateway = this.ctx.getTags(ws).includes("gw")
    if (typeof message === "string") {
      this.end(ws, 1003, "binary frames only", isGateway)
      return
    }
    if (message.byteLength > MAX_FRAME) {
      this.end(ws, CLOSE_TOO_BIG, "frame too large", isGateway)
      return
    }
    const frame = new Uint8Array(message)
    const ok = isGateway ? this.fromGateway(ws, frame) : this.fromClient(ws, frame)
    if (!ok) this.end(ws, 1002, "bad frame", isGateway)
  }

  fromClient(ws: WebSocket, frame: Bytes): boolean {
    if (frame.length < HEADER || frame[0] !== DATA) return false
    const g = this.gateway()
    if (!g || !live(ws)) return true
    const out = frame.slice()
    new DataView(out.buffer).setUint32(1, this.connId(ws))
    g.ws.send(out)
    return true
  }

  fromGateway(ws: WebSocket, frame: Bytes): boolean {
    if (frame.length < HEADER || (frame[0] === KICK && frame.length !== HEADER)) return false
    if (this.gateway()?.ws !== ws) return true
    const id = new DataView(frame.buffer, frame.byteOffset).getUint32(1)
    const c = this.client(id)
    if (frame[0] === DATA) {
      c?.send(frame)
      return true
    }
    if (frame[0] === KICK) {
      if (c) {
        this.clientLeft(c)
        c.close(CLOSE_KICKED, "kicked")
      }
      return true
    }
    return false
  }

  end(ws: WebSocket, code: number, reason: string, isGateway: boolean): void {
    if (isGateway) this.gatewayLeft(ws)
    else this.clientLeft(ws)
    ws.close(code, reason)
  }

  /** Tells the gateway a client is gone, once. */
  clientLeft(ws: WebSocket): void {
    if (attachment(ws).left) return
    mark(ws, { left: true })
    this.gateway()?.ws.send(connFrame(PEER_LEFT, this.connId(ws)))
  }

  /** Tells the clients the seat is empty, unless a newer gateway took it. */
  gatewayLeft(ws: WebSocket): void {
    const a = attachment(ws)
    if (a.left || a.replaced) return
    mark(ws, { left: true })
    if (this.gateway()) return
    const down = Uint8Array.of(GATEWAY_DOWN)
    for (const c of this.clients()) c.ws.send(down)
  }

  left(ws: WebSocket): void {
    if (this.ctx.getTags(ws).includes("gw")) this.gatewayLeft(ws)
    else this.clientLeft(ws)
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.left(ws)
    try {
      ws.close(1000, "")
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.left(ws)
  }
}
