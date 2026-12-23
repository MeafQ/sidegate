import { BASE } from "@/lib/api"
import type { Locale } from "@/lib/i18n"
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { DEMO_CONSOLES, DEMO_SETUPS } from "../tests/e2e/demo-seed.mjs"

export interface DemoOption { id: string; label: Record<Locale, string> }
interface Demo { console: DemoOption; setup: DemoOption }

export const consoles = DEMO_CONSOLES as readonly DemoOption[]
export const setups = DEMO_SETUPS as readonly DemoOption[]
const optionOf = (options: readonly DemoOption[], id: string | null) => options.find((item) => item.id === id) ?? options[0]

const STORAGE_KEY = "sidegate:demo-console"

const read = (params: URLSearchParams): Demo => ({
  console: optionOf(consoles, params.get("console")),
  setup: optionOf(setups, params.get("setup")),
})

/** The demo as a query string, its defaults left out. */
const queryOf = ({ console, setup }: Demo) => new URLSearchParams({
  ...(console !== consoles[0] && { console: console.id }),
  ...(setup !== setups[0] && { setup: setup.id }),
}).toString()

function remember(demo: Demo) {
  try { window.sessionStorage.setItem(STORAGE_KEY, queryOf(demo)) } catch {}
}

/* Sidebar navigation drops the query string, so the tab remembers the demo. An address that names any part of one names it whole. */
function load(): Demo {
  const params = new URLSearchParams(window.location.search)
  if (params.has("console") || params.has("setup")) {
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
