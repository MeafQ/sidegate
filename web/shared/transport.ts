/// <reference lib="dom" />
// Routes the page's own API traffic (`${base}api/…`) through a handler instead of the network:
// window.fetch and window.EventSource are swapped, everything else passes to the originals.
// Lives outside web/src so no production build ever bundles it.

export interface TransportRequest {
  method: string
  /** Path and query, e.g. `/sidegate/api/state?x=1`. */
  url: string
  /** Lowercased names. */
  headers: Record<string, string>
  body: string
  signal?: AbortSignal
}

export interface EventCallbacks {
  open: () => void
  message: (data: string, id?: string) => void
  error: () => void
}

export interface TransportHandler {
  fetch(req: TransportRequest): Promise<Response>
  /** `url` is path and query, as for fetch. */
  events(url: string, callbacks: EventCallbacks): { close: () => void }
}

export type SseFrame = { kind: "comment" } | { kind: "message"; data: string; id?: string }

/** Splits SSE wire text into whole frames; `rest` is the unfinished tail to prepend to the next chunk. */
export function parseSseChunks(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = []
  let rest = buffer
  let sep: number
  while ((sep = rest.indexOf("\n\n")) !== -1) {
    const frame = rest.slice(0, sep)
    rest = rest.slice(sep + 2)
    if (frame.startsWith(":")) {
      frames.push({ kind: "comment" })
      continue
    }
    let id: string | undefined
    const data: string[] = []
    for (const line of frame.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
    }
    if (data.length > 0) frames.push(id === undefined ? { kind: "message", data: data.join("\n") } : { kind: "message", data: data.join("\n"), id })
  }
  return { frames, rest }
}

function headersRecord(raw?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  new Headers(raw).forEach((value, key) => { out[key.toLowerCase()] = value })
  return out
}

const aborted = () => new DOMException("The operation was aborted.", "AbortError")

/** Installs the shim and returns its uninstall, which puts back the originals it replaced. */
export function installTransportShim(base: string, handler: TransportHandler): () => void {
  const origFetch = window.fetch
  const OrigEventSource = window.EventSource
  const prefix = base.endsWith("/") ? base : `${base}/`
  const ours = (url: URL) => url.origin === window.location.origin && url.pathname.startsWith(`${prefix}api/`)

  async function shimFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const reqObj = input instanceof Request ? input : null
    const url = new URL(reqObj ? reqObj.url : String(input), window.location.origin)
    if (!ours(url)) return origFetch.call(window, input, init)

    const signal = init.signal ?? reqObj?.signal ?? undefined
    if (signal?.aborted) throw aborted()
    const method = (init.method ?? reqObj?.method ?? "GET").toUpperCase()
    const headers = { ...headersRecord(reqObj?.headers), ...headersRecord(init.headers) }
    let body = ""
    if (init.body !== undefined && init.body !== null) {
      body = typeof init.body === "string" ? init.body : await new Response(init.body).text()
    } else if (reqObj && method !== "GET" && method !== "HEAD") {
      body = await reqObj.clone().text()
    }
    if (signal?.aborted) throw aborted()

    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(aborted())
      signal?.addEventListener("abort", onAbort, { once: true })
      handler.fetch({ method, url: url.pathname + url.search, headers, body, signal }).then(resolve, reject).finally(() => {
        signal?.removeEventListener("abort", onAbort)
      })
    })
  }

  class ShimEventSource extends EventTarget {
    static readonly CONNECTING = 0 as const
    static readonly OPEN = 1 as const
    static readonly CLOSED = 2 as const
    readonly CONNECTING = 0 as const
    readonly OPEN = 1 as const
    readonly CLOSED = 2 as const

    readyState: number = 0
    readonly url: string
    readonly withCredentials: boolean
    onopen: ((ev: Event) => unknown) | null = null
    onmessage: ((ev: MessageEvent) => unknown) | null = null
    onerror: ((ev: Event) => unknown) | null = null

    #stream: { close: () => void } | null = null

    constructor(urlInput: string | URL, init: EventSourceInit = {}) {
      super()
      const url = new URL(String(urlInput), window.location.origin)
      this.url = url.href
      this.withCredentials = Boolean(init.withCredentials)
      if (!ours(url)) return new OrigEventSource(urlInput, init) as unknown as ShimEventSource

      const later = (fn: () => void) => queueMicrotask(() => { if (this.readyState !== 2) fn() })
      const open = () => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.#fire(new Event("open"), this.onopen)
      }
      const fail = () => {
        if (this.readyState === 2) return
        this.readyState = 2
        this.#stream?.close()
        this.#stream = null
        this.#fire(new Event("error"), this.onerror)
      }
      queueMicrotask(() => {
        if (this.readyState === 2) return
        try {
          this.#stream = handler.events(url.pathname + url.search, {
            open: () => later(open),
            message: (data, id) => later(() => {
              open()
              if (this.readyState !== 1) return
              this.#fire(new MessageEvent("message", { data, lastEventId: id ?? "", origin: window.location.origin }), this.onmessage)
            }),
            error: () => later(fail),
          })
        } catch {
          fail()
          return
        }
        if (this.readyState === 2) this.#stream.close()
      })
    }

    #fire<E extends Event>(ev: E, handler: ((ev: E) => unknown) | null) {
      handler?.call(this, ev)
      this.dispatchEvent(ev)
    }

    close() {
      if (this.readyState === 2) return
      this.readyState = 2
      this.#stream?.close()
      this.#stream = null
    }
  }

  window.fetch = shimFetch
  window.EventSource = ShimEventSource as unknown as typeof EventSource
  return () => {
    if (window.fetch === shimFetch) window.fetch = origFetch
    if (window.EventSource === (ShimEventSource as unknown)) window.EventSource = OrigEventSource
  }
}
