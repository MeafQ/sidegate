// The static GitHub Pages demo's daemon: fake-daemon-core in the browser, the page's API transport over it, and the gateway's
// own links answered with a toast. Never bundled into web/dist.
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { DEMO_CONSOLES, seedDemo } from "../tests/e2e/demo-seed.mjs"
// @ts-expect-error untyped e2e mjs fake daemon core shared with e2e tests
import { createFakeDaemon } from "../tests/e2e/fake-daemon-core.mjs"
import { handlerTransport, parseSseChunks } from "../shared/transport"
import type { ApiTransport } from "../src/lib/transport"
import { sayDemoSimulatedRelease, sayDemoUnavailable } from "./notice"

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
  gateway(): { row: { revert: { trial?: boolean; at: string } | null } | null }
  elapse(ms: number): void
}

const BASE = import.meta.env.BASE_URL || "/sidegate/"
export const DEMO_CONSOLE_LIST = DEMO_CONSOLES as readonly { id: string; label: Record<"en" | "ru", string> }[]

export function activeDemoConsole(): string {
  const param = new URLSearchParams(window.location.search).get("console")
  return DEMO_CONSOLE_LIST.some((c) => c.id === param) ? param! : DEMO_CONSOLE_LIST[0].id
}

const daemon: FakeDaemonHandle = createFakeDaemon({ base: BASE, recordLog: false })
seedDemo(daemon, { version: "v0.4.0", latest: "v0.4.1", candidate: "v0.5.0-rc.2", liveTraffic: true, console: activeDemoConsole() })

export const demoTransport: ApiTransport = handlerTransport(BASE, {
  fetch({ method, url, headers, body, signal }) {
    const rel = new URL(url, window.location.origin).pathname.slice(BASE.length)
    return new Promise<Response>((resolve, reject) => {
      let status = 200
      let resHeaders: Record<string, string> = {}
      const chunks: string[] = []
      let ended = false
      const req: FakeReq = { method, url, headers, on() {} }
      const res: FakeRes = {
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

  events(url, { open, message, error }) {
    const closeListeners = new Set<() => void>()
    let buffer = ""
    let done = false
    const req: FakeReq = {
      method: "GET",
      url,
      headers: { accept: "text/event-stream" },
      on: (event, fn) => { if (event === "close") closeListeners.add(fn) },
    }
    const res: FakeRes = {
      writeHead: (code) => { if (code >= 400) error() },
      write: (chunk) => {
        if (done || !chunk) return
        const parsed = parseSseChunks(buffer + String(chunk))
        buffer = parsed.rest
        for (const frame of parsed.frames) {
          if (frame.kind === "comment") open()
          else message(frame.data, frame.id)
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

let trialTimer: number | undefined
/* The demo has no daemon loop to return an idle gateway. Wake the fake clock at the saved deadline. */
function scheduleReturn() {
  window.clearTimeout(trialTimer)
  const revert = daemon.gateway().row?.revert
  if (revert?.trial) {
    trialTimer = window.setTimeout(() => {
      daemon.elapse(0)
      scheduleReturn()
    }, Math.max(1, Date.parse(revert.at) - Date.now()))
  }
}

/* Simulate async daemon actions finishing so visitors don't see perpetual spinners. */
function finishLater(method: string, rel: string, status: number, body: string) {
  if (rel === "api/slots/gateway" && status === 200) scheduleReturn()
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
