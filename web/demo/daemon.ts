// The static GitHub Pages demo's daemon: the simulated one in the browser, the page's API transport over it, and the gateway's
// own links answered with a toast. Never bundled into web/dist.
import { seedDemo } from "../sim/demo-seed.ts"
import { createFakeDaemon, type SimRequest, type SimResponse } from "../sim/index.ts"
import { handlerTransport, parseSseChunks } from "../shared/transport"
import type { ApiTransport } from "../src/lib/transport"
import { BASE } from "@/lib/api"
import { activeDemo } from "./presets"
import { sayDemoSimulatedRelease, sayDemoUnavailable } from "./notice"

const daemon = createFakeDaemon({ base: BASE, recordLog: false })
seedDemo(daemon, {
  version: "v0.4.0", latest: "v0.4.1", candidate: "v0.5.0-rc.4", liveTraffic: true,
  console: activeDemo.console.id, setup: activeDemo.setup.id,
})

export const demoTransport: ApiTransport = handlerTransport(BASE, {
  fetch({ method, url, headers, body, signal }) {
    const rel = new URL(url, window.location.origin).pathname.slice(BASE.length)
    return new Promise<Response>((resolve, reject) => {
      let status = 200
      let resHeaders: Record<string, string> = {}
      const chunks: string[] = []
      let ended = false
      const req: SimRequest = { method, url, headers, on() {} }
      const res: SimResponse = {
        writeHead(code, hdrs = {}) { status = code; resHeaders = hdrs },
        write(chunk) { if (chunk) chunks.push(String(chunk)) },
        end(chunk) {
          if (chunk) chunks.push(String(chunk))
          if (ended) return
          ended = true
          if (!signal?.aborted) finishLater(method, rel, status, body)
          resolve(new Response(chunks.join(""), { status, headers: resHeaders }))
        },
        destroy() {},
      }
      daemon.handle(req, res, body).catch(reject)
    })
  },

  events(url, { open, message, keepalive, error }) {
    const closeListeners = new Set<() => void>()
    let buffer = ""
    let done = false
    const req: SimRequest = {
      method: "GET",
      url,
      headers: { accept: "text/event-stream" },
      on: (event, fn) => { if (event === "close") closeListeners.add(fn) },
    }
    const res: SimResponse = {
      writeHead: (code) => { if (code >= 400) error() },
      write: (chunk) => {
        if (done || !chunk) return
        const parsed = parseSseChunks(buffer + String(chunk))
        buffer = parsed.rest
        for (const frame of parsed.frames) {
          if (frame.kind === "comment") open()
          else if (frame.name === "message") message(frame.data)
          else if (frame.name === "keepalive") keepalive()
        }
      },
      end: () => {},
      destroy: () => { if (!done) error() },
    }
    void daemon.handle(req, res, "")
    return {
      close() {
        if (done) return
        done = true
        for (const fn of closeListeners) fn()
        closeListeners.clear()
      },
    }
  },
})

/* Simulate async daemon actions finishing so visitors don't see perpetual spinners. */
function finishLater(method: string, rel: string, status: number, body: string) {
  if (status !== 202 || method !== "POST") return
  if (rel === "api/update") {
    try {
      const targetVersion = (JSON.parse(body) as { version?: string }).version
      if (targetVersion) {
        setTimeout(() => {
          daemon.set({ version: targetVersion })
          daemon.endUpdate({ outcome: "landed" })
        }, 1800)
      }
    } catch {}
    return
  }
  const refreshMatch = rel.match(/^api\/sources\/([^/]+)\/refresh$/)
  if (refreshMatch) {
    const sourceId = decodeURIComponent(refreshMatch[1])
    setTimeout(() => daemon.completeSourceRefresh(sourceId), 600)
  }
}

/* Intercept gateway-only links outside BASE (e.g. UniFi OS `/` and `/network/default/settings`) and simulated `example.test` release URLs so they toast instead of 404ing or navigating to a dead domain. */
function interceptGatewayLinks(event: MouseEvent) {
  if (event.type === "auxclick" && event.button !== 1) return
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null
  if (!(link instanceof HTMLAnchorElement)) return
  const target = new URL(link.href, window.location.origin)
  if (target.hostname === "example.test") {
    event.preventDefault()
    sayDemoSimulatedRelease()
    return
  }
  if (target.origin !== window.location.origin) return
  if (target.pathname === BASE.replace(/\/$/, "") || target.pathname.startsWith(BASE)) return
  event.preventDefault()
  sayDemoUnavailable()
}

export function keepLinksLocal(): void {
  document.addEventListener("click", interceptGatewayLinks)
  document.addEventListener("auxclick", interceptGatewayLinks)
}
