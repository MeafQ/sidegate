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

/** Where an inspector stands beside its page from: `dock` (60rem of the page's content), as beside a split route, or `row` (40rem),
 * as Rule lists' detail beside its outline. */
export type Beside = "dock" | "row"

/** Whether the inspector stands docked beside the page, rather than pushed over it as a page of its own: the page's content is
 * `@dock` wide, or `@row` wide for an inspector that stands beside it from there, as the layout's own container query reads it. */
export function docked(at: Beside = "dock"): boolean {
  const box = document.querySelector("[data-slot=inspected]")?.closest<HTMLElement>("[class~='@container/main']")
  if (!box) return false
  const root = getComputedStyle(document.documentElement)
  const from = parseFloat(root.getPropertyValue(`--container-${at}`)) * parseFloat(root.fontSize)
  const style = getComputedStyle(box)
  return box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= from
}

/** The inspector's selection, from the address, and the presses that change it. Docked, a selection replaces the address, so Back
 * leaves the page as it would without the inspector. Pushed over the page on a phone, the first selection pushes, so Back returns
 * to the page; one after it replaces, so Back never steps through every row looked at. `also` names another search param that
 * opens the pushed view as `inspect` does, as Rule lists' `test` opens its destination test. */
export function useInspect({ beside = "dock", also = null }: { beside?: Beside; also?: string | null } = {}) {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const asked = inspectOf(params)
  const state = (location.state ?? {}) as InspectState & Record<string, unknown>
  const opens = (p: URLSearchParams) => inspectOf(p) !== null || (also !== null && p.has(also))
  /** To the address `next`, pushed where it opens the view over the page on a phone, replaced otherwise. */
  const go = (next: URLSearchParams) => {
    const pushes = !opens(params) && opens(next) && !docked(beside)
    const pushed = pushes || (opens(params) && state.inspectPushed === true)
    setParams(next, { replace: !pushes, state: { ...state, inspectPushed: opens(next) && pushed } })
  }
  const select = (next: Inspect | null) => go(withInspect(params, next))
  /** Off the inspector, back to the page under it. */
  const back = () => {
    if (state.inspectPushed) return void navigate(-1)
    const next = withInspect(params, null)
    if (also !== null) next.delete(also)
    go(next)
  }
  /** The address `next` in place of this one, whatever it opens: what a view under way writes of itself. */
  const replace = (next: URLSearchParams) => setParams(next, { replace: true, state: location.state })
  return { asked, params, select, go, back, replace }
}
