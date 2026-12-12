// In-browser transport shim wiring window.fetch and window.EventSource to fake-daemon-core.
// Used exclusively by the static GitHub Pages demo; never bundled into web/dist.
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { seedDemo } from "../tests/e2e/demo-seed.mjs"
// @ts-expect-error untyped e2e mjs fake daemon core shared with e2e tests
import { createFakeDaemon } from "../tests/e2e/fake-daemon-core.mjs"
import { sayDemoUnavailable } from "./notice"

interface FakeReq {
  method: string
  url: string
  headers: Record<string, string>
  on(event: string, fn: () => void): void
}

interface FakeRes {
  writeHead(code: number, headers?: Record<string, string>): void
  write(chunk?: string): void
  end(chunk?: string): void
  destroy?(): void
}

interface FakeDaemonHandle {
  handle(req: FakeReq, res: FakeRes, body: string): Promise<void>
  set(patch: Record<string, unknown>): void
  endUpdate(result: { outcome: string; reason?: string | null; message?: string | null }): void
  completeSourceRefresh(id: string): void
}

const BASE = import.meta.env.BASE_URL || "/sidegate/"
const daemon: FakeDaemonHandle = createFakeDaemon({ base: BASE, recordLog: false })
seedDemo(daemon)

function toHeadersRecord(raw?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  const h = raw instanceof Headers ? raw : new Headers(raw)
  h.forEach((value, key) => { out[key.toLowerCase()] = value })
  return out
}

const origFetch = window.fetch.bind(window)

window.fetch = async function demoFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const reqObj = input instanceof Request ? input : null
  const url = new URL(reqObj ? reqObj.url : String(input), window.location.origin)
  if (!url.pathname.startsWith(`${BASE}api/`)) return origFetch(input, init)

  const signal = init.signal ?? reqObj?.signal
  if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError")

  const method = (init.method ?? reqObj?.method ?? "GET").toUpperCase()
  const headers = { ...toHeadersRecord(reqObj?.headers), ...toHeadersRecord(init.headers) }
  let body = ""
  if (init.body !== undefined && init.body !== null) {
    body = typeof init.body === "string" ? init.body : await new Response(init.body).text()
  } else if (reqObj && method !== "GET" && method !== "HEAD") {
    body = await reqObj.clone().text()
  }

  const rel = url.pathname.slice(BASE.length)

  return new Promise<Response>((resolve, reject) => {
    let status = 200
    let resHeaders: Record<string, string> = {}
    const chunks: string[] = []
    let settled = false

    const onAbort = () => {
      if (settled) return
      settled = true
      reject(new DOMException("The operation was aborted.", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const req: FakeReq = { method, url: url.pathname + url.search, headers, on() {} }
    const res: FakeRes = {
      writeHead(code, hdrs = {}) { status = code; resHeaders = hdrs },
      write(chunk) { if (chunk) chunks.push(String(chunk)) },
      end(chunk) {
        if (chunk) chunks.push(String(chunk))
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)

        /* Simulate async daemon actions finishing so visitors don't see perpetual spinners. */
        if (status === 202 && method === "POST" && rel === "api/update") {
          try {
            const parsed = JSON.parse(body) as { version?: string }
            const targetVersion = parsed.version
            if (targetVersion) {
              setTimeout(() => {
                daemon.set({ version: targetVersion })
                daemon.endUpdate({ outcome: "landed" })
              }, 1800)
            }
          } catch {}
        }
        const refreshMatch = status === 202 && method === "POST" ? rel.match(/^api\/sources\/([^/]+)\/refresh$/) : null
        if (refreshMatch) {
          const sourceId = decodeURIComponent(refreshMatch[1])
          setTimeout(() => daemon.completeSourceRefresh(sourceId), 600)
        }

        resolve(new Response(chunks.join(""), { status, headers: resHeaders }))
      },
      destroy() {},
    }

    daemon.handle(req, res, body).catch((err: unknown) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      reject(err)
    })
  })
}

const OrigEventSource = window.EventSource

class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0 as const
  static readonly OPEN = 1 as const
  static readonly CLOSED = 2 as const
  readonly CONNECTING = 0 as const
  readonly OPEN = 1 as const
  readonly CLOSED = 2 as const

  readyState = 0
  readonly url: string
  readonly withCredentials: boolean
  onopen: ((ev: Event) => unknown) | null = null
  onmessage: ((ev: MessageEvent) => unknown) | null = null
  onerror: ((ev: Event) => unknown) | null = null

  #closeListeners = new Set<() => void>()
  #buffer = ""

  constructor(urlInput: string | URL, init: EventSourceInit = {}) {
    super()
    const url = new URL(String(urlInput), window.location.origin)
    this.url = url.href
    this.withCredentials = Boolean(init.withCredentials)

    if (!url.pathname.startsWith(`${BASE}api/`)) {
      return new OrigEventSource(urlInput, init) as unknown as DemoEventSource
    }

    const req: FakeReq = {
      method: "GET",
      url: url.pathname + url.search,
      headers: { accept: "text/event-stream" },
      on: (event, fn) => { if (event === "close") this.#closeListeners.add(fn) },
    }
    const res: FakeRes = {
      writeHead: (code) => {
        if (code >= 400) {
          queueMicrotask(() => {
            if (this.readyState === 2) return
            this.readyState = 2
            const ev = new Event("error")
            this.onerror?.(ev)
            this.dispatchEvent(ev)
          })
        }
      },
      write: (chunk) => {
        if (this.readyState === 2 || !chunk) return
        this.#buffer += String(chunk)
        let sep: number
        while ((sep = this.#buffer.indexOf("\n\n")) !== -1) {
          const frame = this.#buffer.slice(0, sep)
          this.#buffer = this.#buffer.slice(sep + 2)
          queueMicrotask(() => {
            if (this.readyState !== 2) this.#dispatchFrame(frame)
          })
        }
      },
      end: () => {},
      destroy: () => {
        if (this.readyState === 2) return
        this.readyState = 2
        const ev = new Event("error")
        this.onerror?.(ev)
        this.dispatchEvent(ev)
      },
    }

    queueMicrotask(() => {
      if (this.readyState === 2) return
      void daemon.handle(req, res, "")
    })
  }

  #dispatchFrame(frame: string) {
    if (frame.startsWith(":")) {
      if (this.readyState === 0) {
        this.readyState = 1
        const ev = new Event("open")
        this.onopen?.(ev)
        this.dispatchEvent(ev)
      }
      return
    }
    let id = ""
    const dataLines: string[] = []
    for (const line of frame.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim()
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) return
    const ev = new MessageEvent("message", { data: dataLines.join("\n"), lastEventId: id, origin: window.location.origin })
    this.onmessage?.(ev)
    this.dispatchEvent(ev)
  }

  close() {
    if (this.readyState === 2) return
    this.readyState = 2
    for (const fn of this.#closeListeners) fn()
    this.#closeListeners.clear()
  }
}

window.EventSource = DemoEventSource as unknown as typeof EventSource

/* Intercept same-origin links outside BASE (e.g. UniFi OS `/` and `/network/default/settings`) so they toast instead of 404ing. */
function interceptGatewayLinks(event: MouseEvent) {
  if (event.type === "auxclick" && event.button !== 1) return
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null
  if (!(link instanceof HTMLAnchorElement)) return
  const target = new URL(link.href, window.location.origin)
  if (target.origin !== window.location.origin) return
  if (target.pathname === BASE.replace(/\/$/, "") || target.pathname.startsWith(BASE)) return
  event.preventDefault()
  sayDemoUnavailable()
}

document.addEventListener("click", interceptGatewayLinks)
document.addEventListener("auxclick", interceptGatewayLinks)
