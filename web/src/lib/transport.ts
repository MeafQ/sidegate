// The page's one way to its daemon: each API request and the change feed. The gateway's own page goes over the browser's
// fetch and EventSource; the demo page hands `mount` its own, which carries this traffic alone.

export interface ApiRequest {
  method: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
  /** Sent to its end though the page closes. */
  keepalive?: boolean
}

/** Callbacks run only after `events` returns and never after `close`.
 * A feed opens once, sends a message per change and a keepalive while none comes, and closes on the first error. */
export interface FeedEvents {
  open(): void
  message(data: string): void
  keepalive(): void
  error(): void
}

export interface ApiTransport {
  /** `url` is the page's own, `${BASE}api/…` with its query. Answers as fetch does: rejects when no answer came, an AbortError once `signal` aborts. */
  fetch(url: string, req: ApiRequest): Promise<Response>
  /** Opens the feed at `url`, the page's own as for fetch. */
  events(url: string, on: FeedEvents): { close(): void }
  /** Triggers one DNS lookup of `hostname` from this browser; its HTTP outcome is ignored. Omitted on offline transports. */
  probeHost?(hostname: string, signal?: AbortSignal): void
}

export const browserTransport: ApiTransport = {
  fetch: (url, req) => fetch(url, { ...req, credentials: "same-origin" }),
  probeHost(hostname, signal) {
    fetch(`https://${hostname}/`, { mode: "no-cors", cache: "no-store", signal }).catch(() => {})
  },
  events(url, on) {
    const source = new EventSource(url)
    const listening = new AbortController()
    const { signal } = listening
    const close = () => {
      listening.abort()
      source.close()
    }
    source.addEventListener("open", () => on.open(), { signal })
    source.addEventListener("message", (event: MessageEvent<string>) => on.message(event.data), { signal })
    source.addEventListener("keepalive", () => on.keepalive(), { signal })
    /* EventSource would retry on its own schedule; the page owns its retries, so an error ends this stream. */
    source.addEventListener("error", () => {
      close()
      on.error()
    }, { signal })
    return { close }
  },
}

let current = browserTransport

export const transport = (): ApiTransport => current

/** Carries the page's API over `next` from now on, until the returned dispose puts the browser's back. `mount` calls it before the page starts. */
export function installTransport(next: ApiTransport): () => void {
  current = next
  return () => {
    if (current === next) current = browserTransport
  }
}
