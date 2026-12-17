import { BASE } from "@/lib/api"
import type { Locale } from "@/lib/i18n"
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { DEMO_CONSOLES } from "../tests/e2e/demo-seed.mjs"

const presets = DEMO_CONSOLES as readonly { id: string; label: Record<Locale, string>; setup?: boolean }[]

export const presetGroups = [
  { label: "gateways", items: presets.filter((item) => !item.setup) },
  { label: "setup", items: presets.filter((item) => item.setup) },
] as const

const STORAGE_KEY = "sidegate:demo-console"

// Sidebar navigation drops the query string. Remember the active preset across both navigation and reloads.
const requested = new URLSearchParams(window.location.search).get("console")
const saved = (() => {
  try {
    if (requested) {
      window.sessionStorage.setItem(STORAGE_KEY, requested)
      return requested
    }
    return window.sessionStorage.getItem(STORAGE_KEY)
  } catch {
    return requested
  }
})()
export const activePreset = presets.find(({ id }) => id === saved) ?? presets[0]

export function openPreset(id: string) {
  try { window.sessionStorage.setItem(STORAGE_KEY, id) } catch {}
  window.location.assign(`${BASE}?${new URLSearchParams({ console: id })}`)
}
