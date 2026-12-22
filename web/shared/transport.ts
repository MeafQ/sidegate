/// <reference lib="dom" />
// The demo page's API transport: the page's own requests (`${base}api/…`) and its change feed carried by a handler, the
// in-browser fake daemon, instead of the network. Lives outside web/src so no gateway build bundles it.
import type { ApiTransport } from "../src/lib/transport.ts"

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
  message: (data: string) => void
  keepalive: () => void
  error: () => void
}

export interface TransportHandler {
  fetch(req: TransportRequest): Promise<Response>
  /** `url` is path and query, as for fetch. */
  events(url: string, callbacks: EventCallbacks): { close: () => void }
}

/** A comment, or an event under its name, `message` where the frame gives none, as EventSource has it. */
export type SseFrame = { kind: "comment" } | { kind: "event"; name: string; data: string }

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
    let name = ""
    const data: string[] = []
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) name = line.slice(6).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
    }
    if (data.length > 0) frames.push({ kind: "event", name: name || "message", data: data.join("\n") })
  }
  return { frames, rest }
}

const aborted = () => new DOMException("The operation was aborted.", "AbortError")

/** The page's transport over `handler`. A URL off the page's origin or outside `${base}api/` is refused, never carried. The
 * handler's feed callbacks reach the page in microtasks, never inside its own call, and none after the feed errs or closes. */
export function handlerTransport(base: string, handler: TransportHandler): ApiTransport {
  const prefix = `${base.endsWith("/") ? base : `${base}/`}api/`
  const route = (raw: string) => {
    const url = new URL(raw, window.location.origin)
    if (url.origin !== window.location.origin || !url.pathname.startsWith(prefix)) throw new TypeError(`not the page's API: ${raw}`)
    return url.pathname + url.search
  }
  return {
    async fetch(raw, { method, headers, body = "", signal }) {
      const url = route(raw)
      if (signal?.aborted) throw aborted()
      const lower: Record<string, string> = {}
      for (const [name, value] of Object.entries(headers)) lower[name.toLowerCase()] = value
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(aborted())
        signal?.addEventListener("abort", onAbort, { once: true })
        handler.fetch({ method: method.toUpperCase(), url, headers: lower, body, signal }).then(resolve, reject).finally(() => {
          signal?.removeEventListener("abort", onAbort)
        })
      })
    },

    events(raw, on) {
      let state: "connecting" | "open" | "closed" = "connecting"
      let stream: { close: () => void } | null = null
      const later = (fn: () => void) => queueMicrotask(() => { if (state !== "closed") fn() })
      const open = () => {
        if (state !== "connecting") return
        state = "open"
        on.open()
      }
      const fail = () => {
        state = "closed"
        stream?.close()
        stream = null
        on.error()
      }
      try {
        stream = handler.events(route(raw), {
          open: () => later(open),
          message: (data) => later(() => {
            open()
            if (state === "open") on.message(data)
          }),
          keepalive: () => later(() => {
            open()
            if (state === "open") on.keepalive()
          }),
          error: () => later(fail),
        })
      } catch {
        later(fail)
      }
      return {
        close() {
          if (state === "closed") return
          state = "closed"
          stream?.close()
          stream = null
        },
      }
    },
  }
}
