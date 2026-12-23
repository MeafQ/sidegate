import { BASE } from "@/lib/api"
import type { Locale } from "@/lib/i18n"
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { DEMO_CONSOLES } from "../tests/e2e/demo-seed.mjs"

export interface DemoConsole { id: string; label: Record<Locale, string> }
interface Demo { console: DemoConsole; noKey: boolean; fresh: boolean }

export const consoles = DEMO_CONSOLES as readonly DemoConsole[]
export const consoleOf = (id: string | null) => consoles.find((item) => item.id === id) ?? consoles[0]

const STORAGE_KEY = "sidegate:demo-console"

const read = (params: URLSearchParams): Demo => ({
  console: consoleOf(params.get("console")),
  noKey: params.get("noKey") === "1",
  fresh: params.get("fresh") === "1",
})

/** The demo as a query string, its defaults left out. */
const queryOf = ({ console, noKey, fresh }: Demo) => new URLSearchParams({
  ...(console !== consoles[0] && { console: console.id }),
  ...(noKey && { noKey: "1" }),
  ...(fresh && { fresh: "1" }),
}).toString()

function remember(demo: Demo) {
  try { window.sessionStorage.setItem(STORAGE_KEY, queryOf(demo)) } catch {}
}

/* Sidebar navigation drops the query string, so the tab remembers the demo. An address that names any part of one names it whole. */
function load(): Demo {
  const params = new URLSearchParams(window.location.search)
  if (["console", "noKey", "fresh"].some((key) => params.has(key))) {
    const demo = read(params)
    remember(demo)
    return demo
  }
  try {
    return read(new URLSearchParams(window.sessionStorage.getItem(STORAGE_KEY) ?? ""))
  } catch {
    return read(params)
  }
}

export const activeDemo = load()

/** Reloads the demo with `change` over the active one, or as it started. */
export function openDemo(change: Partial<Demo> = {}) {
  const demo = { ...activeDemo, ...change }
  remember(demo)
  const query = queryOf(demo)
  window.location.assign(query ? `${BASE}?${query}` : BASE)
}
