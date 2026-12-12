// In-browser transport shim wiring window.fetch and window.EventSource to fake-daemon-core.
// Used exclusively by the static GitHub Pages demo; never bundled into web/dist.
import { seedDemo } from "../tests/e2e/demo-seed.mjs"
import { createFakeDaemon } from "../tests/e2e/fake-daemon-core.mjs"

const BASE = import.meta.env.BASE_URL || "/sidegate/"
const REPO_URL = "https://github.com/MeafQ/sidegate"

const daemon = createFakeDaemon({ base: BASE })
seedDemo(daemon)

function toHeadersRecord(raw) {
  const out = {}
  if (!raw) return out
  const h = raw instanceof Headers ? raw : new Headers(raw)
  h.forEach((value, key) => { out[key.toLowerCase()] = value })
  return out
}

const origFetch = window.fetch.bind(window)

window.fetch = async function demoFetch(input, init = {}) {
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

  return new Promise((resolve, reject) => {
    let status = 200
    let resHeaders = {}
    const chunks = []
    let settled = false

    const onAbort = () => {
      if (settled) return
      settled = true
      reject(new DOMException("The operation was aborted.", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    const req = { method, url: url.pathname + url.search, headers, on() {} }
    const res = {
      writeHead(code, hdrs = {}) { status = code; resHeaders = hdrs },
      write(chunk) { if (chunk) chunks.push(String(chunk)) },
      end(chunk) {
        if (chunk) chunks.push(String(chunk))
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        resolve(new Response(chunks.join(""), { status, headers: resHeaders }))
      },
      destroy() {},
    }

    daemon.handle(req, res, body).catch((err) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      reject(err)
    })
  })
}

const OrigEventSource = window.EventSource

class DemoEventSource extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  CONNECTING = 0
  OPEN = 1
  CLOSED = 2

  readyState = 0
  url = ""
  withCredentials = false
  onopen = null
  onmessage = null
  onerror = null

  #closeListeners = new Set()
  #buffer = ""

  constructor(urlInput, init = {}) {
    super()
    const url = new URL(String(urlInput), window.location.origin)
    this.url = url.href
    this.withCredentials = Boolean(init.withCredentials)

    if (!url.pathname.startsWith(`${BASE}api/`)) {
      return new OrigEventSource(urlInput, init)
    }

    const req = {
      method: "GET",
      url: url.pathname + url.search,
      headers: { accept: "text/event-stream" },
      on: (event, fn) => { if (event === "close") this.#closeListeners.add(fn) },
    }
    const res = {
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
        if (this.readyState === 2) return
        this.#buffer += String(chunk)
        let sep
        while ((sep = this.#buffer.indexOf("\n\n")) !== -1) {
          const frame = this.#buffer.slice(0, sep)
          this.#buffer = this.#buffer.slice(sep + 2)
          this.#dispatchFrame(frame)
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

  #dispatchFrame(frame) {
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
    const dataLines = []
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

window.EventSource = DemoEventSource

/* In the static demo there is no UniFi OS portal at `/`, so route the top-bar UniFi link to the GitHub repository. */
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href="/"]') : null
  if (!link) return
  event.preventDefault()
  window.open(REPO_URL, "_blank", "noopener,noreferrer")
})

export function resetDemo() {
  seedDemo(daemon)
  window.location.href = BASE
}
