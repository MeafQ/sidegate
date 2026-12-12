// The browser's end of remote access: one WebSocket to the relay, one Noise session inside it to the gateway, and the page's
// HTTP requests and change events carried through that session, exactly as internal/remote/proto.go and internal/relay/wire.go
// define them.
//
// Relay frames (binary): DATA [0x01][connId u32][payload] both ways, GATEWAY_UP [0x04][version], GATEWAY_DOWN [0x05]; the text
// "ping" is answered "pong"; close 4003 is the gateway kicking this socket: a paired device's once more before it counts as unpaired,
// since a gateway also kicks a session it can't take just then. Each GATEWAY_UP starts a handshake: [0x01][msg1] (IK, a
// paired device) or [0x02][tokenId][msg1] (IKpsk2, pairing), answered by msg2; then HELLO or PAIR_CONFIRM, answered by HELLO_OK or
// PAIR_OK. After that every DATA payload is one sealed message: REQ/RESP chunks, REQ_CANCEL, CREDIT, EVENTS_SUB and EVENT.
import type { EventCallbacks, TransportRequest } from "../shared/transport.ts"
import { Initiator, type KeyPair, type Session } from "./noise.ts"

export const FRAME_DATA = 0x01
export const FRAME_GATEWAY_UP = 0x04
export const FRAME_GATEWAY_DOWN = 0x05
export const CLOSE_KICKED = 4003

export const HANDSHAKE_IK = 0x01
export const HANDSHAKE_PAIR = 0x02

export const MSG_REQ = 0x01
export const MSG_REQ_CANCEL = 0x02
export const MSG_RESP = 0x03
export const MSG_CREDIT = 0x04
export const MSG_EVENTS_SUB = 0x05
export const MSG_EVENT = 0x06
export const MSG_PAIR_CONFIRM = 0x07
export const MSG_PAIR_OK = 0x08
export const MSG_HELLO = 0x09
export const MSG_HELLO_OK = 0x0a

export const FLAG_FIRST = 1
export const FLAG_LAST = 2

/** internal/remote's MaxChunk, MaxHead, InitialCredit, MaxCredit and MaxInFlight. */
export const MAX_CHUNK = 60000
export const MAX_HEAD = 4096
export const INITIAL_CREDIT = 32
export const MAX_CREDIT = 48
export const MAX_IN_FLIGHT = 16
/** Credit is granted back up to MAX_CREDIT once this little is left. */
export const LOW_CREDIT = 16
export const PING_MS = 30_000
/** How long a ping sent as the tab comes back into sight waits for its pong before the socket counts as dead. */
export const WAKE_MS = 4_000
const BACKOFF_MIN = 1_000
const BACKOFF_MAX = 30_000
/** The page's API, as the gateway's own page sees it; the tunnel carries `/api/…`. */
const API_PREFIX = "/sidegate/api/"

type Bytes = Uint8Array<ArrayBuffer>

export interface SocketLike {
  binaryType: string
  readyState: number
  send(data: string | ArrayBufferView<ArrayBuffer>): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number }) => void) | null
  onerror: (() => void) | null
}

export interface Visibility {
  hidden(): boolean
  subscribe(change: () => void): () => void
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(id: unknown): void
}

/** What HELLO_OK and PAIR_OK carry. */
export interface Hello {
  deviceId: string
  version: string
}

export type TunnelState =
  | { readonly kind: "connecting" }
  | { readonly kind: "ready"; readonly hello: Hello }
  | { readonly kind: "gatewayDown" }
  /** The gateway closed this browser out: its device is unpaired, or, pairing, the link was used, expired or revoked. */
  | { readonly kind: "unpaired"; readonly pairing: boolean }

export interface TunnelOptions {
  relayOrigin: string
  gatewayId: string
  /** The gateway's static key, base64url. */
  noisePubkey: string
  clTag: string
  key: KeyPair
  /** A pairing link's token id and token, base64url, and the name this device pairs under. */
  pair?: { tokenId: string; token: string; name: string }
  /** The release of this bundle; a gateway that answers another (neither "dev") calls `onVersion`. */
  bundleVersion: string
  socket?: (url: string) => SocketLike
  visibility?: Visibility
  timers?: Timers
  onState?: (state: TunnelState) => void
  /** Once a session is confirmed: `paired` the first time a pairing confirms. */
  onHello?: (hello: Hello, paired: boolean) => void
  onVersion?: (version: string) => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function b64urlBytes(s: string): Bytes {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function u32(n: number): Bytes {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

/** A REQ or RESP message; `head` goes only on a first chunk. */
export function chunk(kind: number, reqId: number, flags: number, head: Uint8Array | null, body: Uint8Array): Bytes {
  const first = (flags & FLAG_FIRST) !== 0
  const out = new Uint8Array(6 + (first ? 2 + (head?.length ?? 0) : 0) + body.length)
  const view = new DataView(out.buffer)
  out[0] = kind
  view.setUint32(1, reqId)
  out[5] = flags
  let at = 6
  if (first) {
    view.setUint16(6, head?.length ?? 0)
    if (head) out.set(head, 8)
    at = 8 + (head?.length ?? 0)
  }
  out.set(body, at)
  return out
}

export function parseChunk(msg: Uint8Array): { reqId: number; flags: number; head: Uint8Array | null; body: Uint8Array } | null {
  if (msg.length < 6) return null
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength)
  const reqId = view.getUint32(1)
  const flags = msg[5]
  if ((flags & FLAG_FIRST) === 0) return { reqId, flags, head: null, body: msg.subarray(6) }
  if (msg.length < 8) return null
  const n = view.getUint16(6)
  if (msg.length < 8 + n) return null
  return { reqId, flags, head: msg.subarray(8, 8 + n), body: msg.subarray(8 + n) }
}

/** A request's chunks: the head and up to MAX_CHUNK body bytes each. */
export function requestChunks(reqId: number, head: Uint8Array, body: Uint8Array): Bytes[] {
  const out: Bytes[] = []
  for (let at = 0; ; at += MAX_CHUNK) {
    const first = at === 0
    const last = at + MAX_CHUNK >= body.length
    out.push(chunk(MSG_REQ, reqId, (first ? FLAG_FIRST : 0) | (last ? FLAG_LAST : 0), first ? head : null, body.subarray(at, at + MAX_CHUNK)))
    if (last) return out
  }
}

export const u32Message = (kind: number, n: number): Bytes => concat(Uint8Array.of(kind), u32(n))
export const eventsSub = (on: boolean): Bytes => Uint8Array.of(MSG_EVENTS_SUB, on ? 1 : 0)

function dataFrame(payload: Uint8Array): Bytes {
  return concat(Uint8Array.of(FRAME_DATA, 0, 0, 0, 0), payload)
}

const aborted = () => new DOMException("The operation was aborted.", "AbortError")
const lost = () => new TypeError("remote: the session to the gateway ended")
/** Statuses a Response is built with no body for. */
const NULL_BODY = new Set([101, 103, 204, 205, 304])

const documentVisibility = (): Visibility => ({
  hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  subscribe: (change) => {
    if (typeof document === "undefined") return () => {}
    document.addEventListener("visibilitychange", change)
    return () => document.removeEventListener("visibilitychange", change)
  },
})

interface Pending {
  reqId: number
  chunks: Bytes[]
  resolve: (res: Response) => void
  reject: (err: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
  sent: boolean
  status: number
  headers: Record<string, string>
  body: Uint8Array[]
  started: boolean
}

interface Subscriber {
  callbacks: EventCallbacks
  opened: boolean
}

/** One confirmed or confirming Noise session: everything that ends with it. */
interface Live {
  initiator: Initiator | null
  session: Session | null
  confirmed: boolean
  credit: number
  subscribed: boolean
}

export class Tunnel {
  #o: TunnelOptions
  #timers: Timers
  #visibility: Visibility
  #ws: SocketLike | null = null
  #live: Live | null = null
  #state: TunnelState = { kind: "connecting" }
  #pairing: boolean
  #stopped = false
  #failures = 0
  #retry: unknown = null
  #ping: unknown = null
  #wake: unknown = null
  #awaitingPong = false
  /** The socket that opened, while it is the tunnel's. */
  #open: SocketLike | null = null
  /** Whether this device was kicked with no session confirmed since: a second kick is the gateway's answer. */
  #kicked = false
  #nextId = 1
  #queue: Pending[] = []
  #inFlight = new Map<number, Pending>()
  #subscribers = new Set<Subscriber>()
  #unwatch: (() => void) | null = null

  constructor(options: TunnelOptions) {
    this.#o = options
    this.#timers = options.timers ?? globalThis
    this.#visibility = options.visibility ?? documentVisibility()
    this.#pairing = options.pair !== undefined
  }

  get state(): TunnelState {
    return this.#state
  }

  start(): void {
    this.#stopped = false
    this.#unwatch ??= this.#visibility.subscribe(() => this.#visibilityChanged())
    this.#connect()
  }

  stop(): void {
    this.#stopped = true
    this.#unwatch?.()
    this.#unwatch = null
    this.#timers.clearTimeout(this.#retry)
    this.#endSocket()
    this.#endSession(aborted())
  }

  // ───── The socket ─────

  #connect(): void {
    if (this.#stopped) return
    const url = new URL("/ws/client", this.#o.relayOrigin)
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:"
    url.search = new URLSearchParams({ id: this.#o.gatewayId, tag: this.#o.clTag }).toString()
    const ws = (this.#o.socket ?? ((u) => new WebSocket(u) as unknown as SocketLike))(url.href)
    ws.binaryType = "arraybuffer"
    this.#ws = ws
    this.#setState({ kind: "connecting" })
    ws.onopen = () => {
      if (this.#ws !== ws) return
      this.#open = ws
      this.#awaitingPong = false
      this.#ping = this.#timers.setInterval(() => this.#keepalive(ws), PING_MS)
    }
    ws.onmessage = (ev) => { if (this.#ws === ws) this.#frame(ev.data) }
    ws.onerror = () => {}
    ws.onclose = (ev) => { if (this.#ws === ws) this.#closed(ev.code) }
  }

  #reconnect(): void {
    this.#retry = null
    this.#connect()
  }

  #keepalive(ws: SocketLike): void {
    if (this.#wake !== null) return
    if (this.#awaitingPong) {
      ws.close(4000, "no pong")
      this.#closed(1006)
      return
    }
    this.#awaitingPong = true
    ws.send("ping")
  }

  #endSocket(): void {
    this.#timers.clearInterval(this.#ping)
    this.#ping = null
    this.#timers.clearTimeout(this.#wake)
    this.#wake = null
    this.#open = null
    const ws = this.#ws
    this.#ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = null
      ws.onclose = null
      try {
        ws.close(1000, "")
      } catch {
        // already closed
      }
    }
  }

  #closed(code: number): void {
    this.#endSocket()
    this.#endSession(lost())
    if (code === CLOSE_KICKED && !this.#pairing && !this.#kicked && !this.#stopped) {
      /* A gateway kicks a paired device it can't take just then too (too many sessions unconfirmed, a failed confirm): one
       * prompt try again tells that from a device it no longer knows. */
      this.#kicked = true
      this.#setState({ kind: "connecting" })
      this.#timers.clearTimeout(this.#retry)
      this.#retry = this.#timers.setTimeout(() => this.#reconnect(), BACKOFF_MIN)
      return
    }
    if (code === CLOSE_KICKED) {
      this.#stopped = true
      this.#failQueue(lost())
      this.#setState({ kind: "unpaired", pairing: this.#pairing })
      return
    }
    if (this.#stopped) return
    this.#setState({ kind: "connecting" })
    const wait = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** this.#failures++)
    this.#retry = this.#timers.setTimeout(() => this.#reconnect(), wait)
  }

  #frame(data: unknown): void {
    if (typeof data === "string") {
      if (data === "pong") {
        this.#awaitingPong = false
        if (this.#wake !== null) {
          this.#timers.clearTimeout(this.#wake)
          this.#wake = null
        }
      }
      return
    }
    if (!(data instanceof ArrayBuffer)) return
    const frame = new Uint8Array(data)
    switch (frame[0]) {
      case FRAME_GATEWAY_UP:
        void this.#handshake()
        return
      case FRAME_GATEWAY_DOWN:
        this.#endSession(lost())
        this.#setState({ kind: "gatewayDown" })
        return
      case FRAME_DATA:
        if (frame.length > 5) this.#data(frame.slice(5))
        return
    }
  }

  // ───── The session ─────

  async #handshake(): Promise<void> {
    this.#endSession(lost())
    const o = this.#o
    const live: Live = { initiator: null, session: null, confirmed: false, credit: 0, subscribed: false }
    this.#live = live
    this.#setState({ kind: "connecting" })
    const pair = this.#pairing ? o.pair : undefined
    let initiator: Initiator
    let msg1: Bytes
    try {
      initiator = await Initiator.create({
        pattern: pair ? "IKpsk2" : "IK",
        prologue: encoder.encode(`sidegate-remote/1 ${o.gatewayId}`),
        s: o.key,
        rs: b64urlBytes(o.noisePubkey),
        psk: pair ? b64urlBytes(pair.token) : undefined,
      })
      msg1 = await initiator.writeMessage1()
    } catch {
      return this.#broken(live)
    }
    if (this.#live !== live) return
    live.initiator = initiator
    this.#ws?.send(dataFrame(pair ? concat(Uint8Array.of(HANDSHAKE_PAIR), b64urlBytes(pair.tokenId), msg1) : concat(Uint8Array.of(HANDSHAKE_IK), msg1)))
  }

  /** Each DATA payload in arrival order: msg2, then sealed messages, each decrypted in turn. */
  #data(payload: Bytes): void {
    const live = this.#live
    if (!live) return
    if (live.session) {
      live.session.decrypt(payload).then((msg) => { if (this.#live === live) this.#message(live, msg) }, () => this.#broken(live))
      return
    }
    const initiator = live.initiator
    if (!initiator) return
    live.initiator = null
    initiator.readMessage2(payload).then(({ session }) => {
      if (this.#live !== live) return
      live.session = session
      const confirm = this.#pairing && this.#o.pair
        ? concat(Uint8Array.of(MSG_PAIR_CONFIRM), encoder.encode(JSON.stringify({ name: this.#o.pair.name })))
        : concat(Uint8Array.of(MSG_HELLO), encoder.encode("{}"))
      this.#seal(live, confirm)
    }, () => this.#broken(live))
  }

  /** A session that failed to decrypt is over: the socket goes too, and a fresh one starts anew. */
  #broken(live: Live): void {
    if (this.#live !== live) return
    this.#ws?.close(4000, "broken session")
    this.#closed(1006)
  }

  #seal(live: Live, msg: Uint8Array): void {
    const session = live.session
    if (!session) return
    session.encrypt(msg).then((sealed) => {
      if (this.#live === live) this.#ws?.send(dataFrame(sealed))
    }, () => this.#broken(live))
  }

  #message(live: Live, msg: Bytes): void {
    if (msg.length === 0) return this.#broken(live)
    if (!live.confirmed) {
      const want = this.#pairing ? MSG_PAIR_OK : MSG_HELLO_OK
      if (msg[0] !== want) return this.#broken(live)
      let hello: Hello
      try {
        hello = JSON.parse(decoder.decode(msg.subarray(1))) as Hello
      } catch {
        return this.#broken(live)
      }
      if (typeof hello?.deviceId !== "string" || typeof hello.version !== "string") return this.#broken(live)
      live.confirmed = true
      live.credit = INITIAL_CREDIT
      const paired = this.#pairing
      this.#pairing = false
      this.#failures = 0
      this.#kicked = false
      this.#setState({ kind: "ready", hello })
      this.#o.onHello?.(hello, paired)
      const mine = this.#o.bundleVersion
      if (hello.version !== mine && hello.version !== "dev" && mine !== "dev") this.#o.onVersion?.(hello.version)
      this.#pump()
      this.#syncEvents(false)
      return
    }
    switch (msg[0]) {
      case MSG_RESP:
        this.#spent(live)
        this.#resp(msg)
        return
      case MSG_EVENT: {
        this.#spent(live)
        const data = decoder.decode(msg.subarray(1))
        for (const s of this.#subscribers) s.callbacks.message(data)
        return
      }
      default:
        this.#broken(live)
    }
  }

  /** One RESP or EVENT took a credit: once few are left, grant back up to MAX_CREDIT, never more. */
  #spent(live: Live): void {
    live.credit--
    if (live.credit > LOW_CREDIT) return
    const grant = MAX_CREDIT - live.credit
    live.credit = MAX_CREDIT
    this.#seal(live, u32Message(MSG_CREDIT, grant))
  }

  #endSession(err: unknown): void {
    const live = this.#live
    this.#live = null
    if (!live) return
    for (const p of this.#inFlight.values()) this.#settle(p, err)
    this.#inFlight.clear()
    for (const s of [...this.#subscribers]) {
      this.#subscribers.delete(s)
      s.callbacks.error()
    }
  }

  #setState(state: TunnelState): void {
    if (this.#state.kind === state.kind && state.kind !== "ready") return
    this.#state = state
    this.#o.onState?.(state)
  }

  #ready(): Live | null {
    const live = this.#live
    return live?.confirmed ? live : null
  }

  // ───── Requests ─────

  fetch(req: TransportRequest): Promise<Response> {
    if (req.signal?.aborted) return Promise.reject(aborted())
    if (this.#state.kind === "unpaired") return Promise.reject(lost())
    const url = new URL(req.url, "https://gateway")
    const path = url.pathname.startsWith(API_PREFIX) ? `/api/${url.pathname.slice(API_PREFIX.length)}${url.search}` : url.pathname + url.search
    const reqId = this.#nextId
    this.#nextId = this.#nextId >= 0xffff_ffff ? 1 : this.#nextId + 1
    const head = encoder.encode(JSON.stringify({ method: req.method, path, headers: req.headers }))
    /* The gateway ends a session over a longer head, so it fails here, alone. */
    if (head.length > MAX_HEAD) return Promise.reject(new TypeError(`remote: the request's head takes ${head.length} bytes, over ${MAX_HEAD}`))
    return new Promise<Response>((resolve, reject) => {
      const p: Pending = { reqId, chunks: requestChunks(reqId, head, encoder.encode(req.body)), resolve, reject, signal: req.signal, sent: false, status: 0, headers: {}, body: [], started: false }
      if (req.signal) {
        p.onAbort = () => this.#cancel(p)
        req.signal.addEventListener("abort", p.onAbort, { once: true })
      }
      this.#queue.push(p)
      this.#pump()
    })
  }

  #pump(): void {
    const live = this.#ready()
    if (!live) return
    while (this.#queue.length > 0 && this.#inFlight.size < MAX_IN_FLIGHT) {
      const p = this.#queue.shift() as Pending
      p.sent = true
      this.#inFlight.set(p.reqId, p)
      for (const c of p.chunks) this.#seal(live, c)
    }
  }

  #cancel(p: Pending): void {
    const queued = this.#queue.indexOf(p)
    if (queued >= 0) this.#queue.splice(queued, 1)
    if (this.#inFlight.get(p.reqId) === p) {
      this.#inFlight.delete(p.reqId)
      const live = this.#ready()
      if (live) this.#seal(live, u32Message(MSG_REQ_CANCEL, p.reqId))
    }
    this.#settle(p, aborted())
    this.#pump()
  }

  #settle(p: Pending, result: Response | unknown): void {
    if (p.onAbort) p.signal?.removeEventListener("abort", p.onAbort)
    if (result instanceof Response) p.resolve(result)
    else p.reject(result)
  }

  #failQueue(err: unknown): void {
    for (const p of this.#queue.splice(0)) this.#settle(p, err)
  }

  #resp(msg: Bytes): void {
    const c = parseChunk(msg)
    if (!c) return
    const p = this.#inFlight.get(c.reqId)
    if (!p) return // cancelled: its later chunks still spent their credit
    if (c.head) {
      try {
        const head = JSON.parse(decoder.decode(c.head)) as { status: number; headers?: Record<string, string> }
        p.status = head.status
        p.headers = head.headers ?? {}
        p.started = true
      } catch {
        p.status = 502
        p.started = true
      }
    }
    if (!p.started) return
    p.body.push(c.body.slice())
    if ((c.flags & FLAG_LAST) === 0) return
    this.#inFlight.delete(c.reqId)
    const status = p.status >= 200 && p.status <= 599 ? p.status : 502
    this.#settle(p, new Response(NULL_BODY.has(status) ? null : concat(...p.body), { status, headers: p.headers }))
    this.#pump()
  }

  // ───── Events ─────

  /** The change feed, as an SSE stream would bring it: open once the session subscribes, a message per EVENT, error when the
   * session ends. A tab out of sight unsubscribes, and coming back subscribes again and resyncs, since changes went by unseen. */
  events(_url: string, callbacks: EventCallbacks): { close: () => void } {
    if (this.#state.kind === "unpaired") {
      queueMicrotask(callbacks.error)
      return { close: () => {} }
    }
    const s: Subscriber = { callbacks, opened: false }
    this.#subscribers.add(s)
    this.#syncEvents(false)
    return {
      close: () => {
        if (!this.#subscribers.delete(s)) return
        this.#syncEvents(false)
      },
    }
  }

  #visibilityChanged(): void {
    const visible = !this.#visibility.hidden()
    if (visible) this.#woke()
    this.#syncEvents(visible)
  }

  /** Back in sight, as iOS resumes a page: a socket that may have died while frozen is tried at once, not at the next ping, and
   * one waiting out a backoff connects now. */
  #woke(): void {
    if (this.#stopped) return
    const ws = this.#open
    if (ws) {
      if (this.#wake !== null) return
      this.#awaitingPong = true
      ws.send("ping")
      const timer = this.#timers.setTimeout(() => {
        if (this.#wake !== timer) return
        this.#wake = null
        if (this.#open !== ws || !this.#awaitingPong) return
        ws.close(4000, "no pong")
        this.#closed(1006)
      }, WAKE_MS)
      this.#wake = timer
      return
    }
    if (this.#ws === null && this.#retry !== null) {
      this.#timers.clearTimeout(this.#retry)
      this.#reconnect()
    }
  }

  /** Subscribes while anyone listens and the tab is in sight, and not otherwise. `resumed`: the tab came back into sight. */
  #syncEvents(resumed: boolean): void {
    const live = this.#ready()
    if (!live) return
    const want = this.#subscribers.size > 0 && !this.#visibility.hidden()
    if (want !== live.subscribed) {
      live.subscribed = want
      this.#seal(live, eventsSub(want))
    }
    if (!want) return
    for (const s of this.#subscribers) {
      if (!s.opened) {
        s.opened = true
        s.callbacks.open()
      } else if (resumed) {
        s.callbacks.message(JSON.stringify({ id: "", at: new Date().toISOString(), revision: 0, kind: "resync", slot: null, source: null, resync: true }))
      }
    }
  }
}
