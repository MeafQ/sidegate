import { useLocation, useNavigate, useSearchParams } from "react-router"
import type { RuleListId, RuleSourceId } from "@/lib/schema"

/* What the docked list inspector shows, as the page's address says it: `?inspect=<listId>` or `?inspect=source:<id>`. The address
 * alone holds it, so Back on a phone goes back to the page the inspector was pushed over, and a link opens a route on one of its
 * lists. The inspector reads and acts: what it edits opens in a dialog, so a move of it never drops a draft. */

export type Inspect =
  | { readonly kind: "list"; readonly id: RuleListId }
  | { readonly kind: "source"; readonly id: RuleSourceId }

export const INSPECT = "inspect"
const SOURCE = "source:"

/** What an address asks the inspector for, or null while it asks for nothing. */
export function inspectOf(params: URLSearchParams): Inspect | null {
  const asked = params.get(INSPECT)
  if (asked === null || asked === "") return null
  if (asked.startsWith(SOURCE)) return { kind: "source", id: asked.slice(SOURCE.length) as RuleSourceId }
  return { kind: "list", id: asked as RuleListId }
}

/** The search an address takes for `inspect`, the rest of `params` kept. */
export function withInspect(params: URLSearchParams, inspect: Inspect | null): URLSearchParams {
  const next = new URLSearchParams(params)
  next.delete(INSPECT)
  if (inspect !== null) next.set(INSPECT, inspect.kind === "source" ? `${SOURCE}${inspect.id}` : inspect.id)
  return next
}

/** A route's address on one of its lists. */
export const inspecting = (path: string, list: RuleListId) => `${path}?${withInspect(new URLSearchParams(), { kind: "list", id: list })}`

export const sameInspect = (a: Inspect | null, b: Inspect | null) => a === b || (a !== null && b !== null && a.kind === b.kind && a.id === b.id)

/** What a navigation carries for the inspector: that it pushed the inspector over the page, so its back bar goes Back. */
type InspectState = { readonly inspectPushed?: boolean }

/** Whether the inspector stands docked beside the page, rather than pushed over it as a page of its own: the page's content is
 * `@dock` wide, as the layout's own container query reads it. */
export function docked(): boolean {
  const box = document.querySelector("[data-slot=inspected]")?.closest<HTMLElement>("[class~='@container/main']")
  if (!box) return false
  const root = getComputedStyle(document.documentElement)
  const dock = parseFloat(root.getPropertyValue("--container-dock")) * parseFloat(root.fontSize)
  const style = getComputedStyle(box)
  return box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= dock
}

/** The inspector's selection, from the address, and the presses that change it. Docked, a selection replaces the address, so Back
 * leaves the page as it would without the inspector. Pushed over the page on a phone, the first selection pushes, so Back returns
 * to the page; one after it replaces, so Back never steps through every row looked at. */
export function useInspect() {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const asked = inspectOf(params)
  const state = (location.state ?? {}) as InspectState & Record<string, unknown>
  const select = (next: Inspect | null) => {
    const pushes = asked === null && next !== null && !docked()
    const pushed = pushes || (asked !== null && state.inspectPushed === true)
    setParams(withInspect(params, next), { replace: !pushes, state: { ...state, inspectPushed: next !== null && pushed } })
  }
  /** Off the inspector, back to the page under it. */
  const back = () => {
    if (state.inspectPushed) void navigate(-1)
    else select(null)
  }
  return { asked, select, back }
}
