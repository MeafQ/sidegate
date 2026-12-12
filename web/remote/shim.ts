// Routes the page's API through the tunnel: its requests as REQ/RESP and its change feed as EVENTS_SUB/EVENT, never an HTTP
// request or SSE stream to the relay. Links to UniFi's own pages, which only the gateway serves, say so instead of leaving.
import { installTransportShim } from "../shared/transport.ts"
import type { Tunnel } from "./tunnel.ts"

/** The page's base, as the gateway serves it; the launcher puts the app under it on the relay too. */
export const REMOTE_BASE = "/sidegate/"

export function installRemoteShim(tunnel: Tunnel, sayLocalOnly: () => void): () => void {
  const uninstall = installTransportShim(REMOTE_BASE, {
    fetch: (req) => tunnel.fetch(req),
    events: (url, callbacks) => tunnel.events(url, callbacks),
  })
  /* UniFi's console (`/`), its Network settings (`/network/…`) and its login live on the gateway alone. */
  const intercept = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null
    if (!(link instanceof HTMLAnchorElement)) return
    const target = new URL(link.href, window.location.origin)
    if (target.origin !== window.location.origin) return
    if (target.pathname === REMOTE_BASE.replace(/\/$/, "") || target.pathname.startsWith(REMOTE_BASE)) return
    event.preventDefault()
    sayLocalOnly()
  }
  document.addEventListener("click", intercept)
  document.addEventListener("auxclick", intercept)
  return () => {
    uninstall()
    document.removeEventListener("click", intercept)
    document.removeEventListener("auxclick", intercept)
  }
}
