import { createContext, useContext, useLayoutEffect, useRef, useState } from "react"
import { useBlocker, useLocation, useNavigate, useSearchParams, type Location } from "react-router"
import type { RuleListId, RuleSourceId } from "@/lib/schema"

/* What the docked list inspector shows, as the page's address says it: `?inspect=<listId>`, `?inspect=source:<id>`, or
 * `?inspect=new`, a new list's pane, `&into=<sourceId>` when it adds to a bundle. The address alone holds it, so Back on a phone
 * goes back to the page the inspector was pushed over, and a link opens a route on one of its lists. */

export type Inspect =
  | { readonly kind: "list"; readonly id: RuleListId }
  | { readonly kind: "source"; readonly id: RuleSourceId }
  | { readonly kind: "new"; readonly into: RuleSourceId | null }

export const INSPECT = "inspect"
const INTO = "into"
const SOURCE = "source:"
export const NEW_LIST: Inspect = { kind: "new", into: null }

/** What an address asks the inspector for, or null while it asks for nothing. */
export function inspectOf(params: URLSearchParams): Inspect | null {
  const asked = params.get(INSPECT)
  if (asked === null || asked === "") return null
  if (asked === "new") return { kind: "new", into: (params.get(INTO) || null) as RuleSourceId | null }
  if (asked.startsWith(SOURCE)) return { kind: "source", id: asked.slice(SOURCE.length) as RuleSourceId }
  return { kind: "list", id: asked as RuleListId }
}

/** The search an address takes for `inspect`, the rest of `params` kept. */
export function withInspect(params: URLSearchParams, inspect: Inspect | null): URLSearchParams {
  const next = new URLSearchParams(params)
  next.delete(INSPECT)
  next.delete(INTO)
  if (inspect === null) return next
  next.set(INSPECT, inspect.kind === "new" ? "new" : inspect.kind === "source" ? `${SOURCE}${inspect.id}` : inspect.id)
  if (inspect.kind === "new" && inspect.into !== null) next.set(INTO, inspect.into)
  return next
}

/** A route's address on one of its lists. */
export const inspecting = (path: string, list: RuleListId) => `${path}?${withInspect(new URLSearchParams(), { kind: "list", id: list })}`

export const sameInspect = (a: Inspect | null, b: Inspect | null) =>
  a === b || (a !== null && b !== null && a.kind === b.kind && (a.kind === "new" ? a.into === (b as typeof a).into : a.id === (b as typeof a).id))

/** What a navigation carries for the inspector: that it pushed the inspector over the page, so its back bar goes Back, and the
 * text a new list's pane opens with. */
type InspectState = { readonly inspectPushed?: boolean; readonly seed?: string }

/** Whether the inspector stands docked beside the page, rather than pushed over it as a page of its own. */
export const docked = () => document.querySelector("[data-slot=inspected]")?.getClientRects().length !== 0 && document.querySelector("[data-slot=inspector]")?.getClientRects().length !== 0

/** The inspector's selection, from the address, and the presses that change it. Docked, a selection replaces the address, so Back
 * leaves the page as it would without the inspector. Pushed over the page on a phone, the first selection pushes, so Back returns
 * to the page; one after it replaces, so Back never steps through every row looked at. */
export function useInspect() {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const asked = inspectOf(params)
  const state = (location.state ?? {}) as InspectState & Record<string, unknown>
  const select = (next: Inspect | null, seed?: string) => {
    const pushes = asked === null && next !== null && !docked()
    const pushed = pushes || (asked !== null && state.inspectPushed === true)
    setParams(withInspect(params, next), { replace: !pushes, state: { ...state, inspectPushed: next !== null && pushed, seed } })
  }
  /** Off the inspector, back to the page under it. */
  const back = () => {
    if (state.inspectPushed) void navigate(-1)
    else select(null)
  }
  return { asked, seed: state.seed ?? "", select, back }
}

/** What the inspector holds unsaved, for the page to ask about before its selection moves: the list's or source's name, its
 * Discard and Save, what its Save is called, the VPN Clients a Save interrupts, in words, or null, and whether its last Save
 * ended with no answer (`unheard`), with that Save's Retry. */
export type Held = {
  readonly name: string; readonly discard: () => void; readonly save: (() => void) | null; readonly busy: boolean
  readonly saving: boolean; readonly slow: boolean; readonly word: string; readonly notice: string | null
  readonly unheard: boolean; readonly failedWith: number | null; readonly retry: () => void
}

type HoldBox = { readonly report: (held: Held | null) => void }
const HoldContext = createContext<HoldBox>({ report: () => {} })
export const HoldProvider = HoldContext.Provider

/** Tells the page what the inspector's pane holds unsaved, null for nothing, every time it draws. `release` lets it go at once, for
 * a move the pane makes of its own after dropping its draft, which nothing then holds back. */
export function useHold(held: Held | null) {
  const { report } = useContext(HoldContext)
  useLayoutEffect(() => { report(held) })
  useLayoutEffect(() => () => report(null), [report])
  return { release: () => report(null) }
}

const sameHeld = (a: Held | null, b: Held | null) =>
  a === b || (a !== null && b !== null && a.name === b.name && a.busy === b.busy && a.saving === b.saving && a.slow === b.slow && (a.save !== null) === (b.save !== null) && a.word === b.word && a.notice === b.notice && a.unheard === b.unheard && a.failedWith === b.failedWith)

/** The page's one blocker, as a router takes one: a leave of what the page edits, which its Leave dialog asks about, and a move of
 * the inspector, or a leave, while the inspector holds something unsaved, which the inspector's own bar asks about. `leaves` says
 * whether a navigation leaves the page's draft; a move of `?inspect=` alone never does. `exempt` is a navigation nothing blocks,
 * as a create's move to what it made. */
export function usePageBlocker({ leaves, exempt = () => false }: { leaves: (current: Location, next: Location) => boolean; exempt?: (next: Location) => boolean }) {
  const held = useRef<Held | null>(null)
  const [heldView, setHeldView] = useState<Held | null>(null)
  const [box] = useState<HoldBox>(() => ({
    report: (next) => {
      const prev = held.current
      held.current = next
      if (!sameHeld(prev, next)) setHeldView(next)
    },
  }))
  const holding = heldView !== null
  /* What the last navigation it held was, as the router's own locations said it, which carry the base path the page's don't. */
  const [why, setWhy] = useState<"leave" | "inspector">("leave")
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (exempt(nextLocation)) return false
    const leaving = leaves(currentLocation, nextLocation)
    const moves = held.current !== null && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search)
    if (leaving || moves) setWhy(leaving ? "leave" : "inspector")
    return leaving || moves
  })
  const kind = blocker.state !== "blocked" ? null : why
  return { blocker, kind, held, holding, box } as const
}
export type PageBlocker = ReturnType<typeof usePageBlocker>
