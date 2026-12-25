// Exits, and how a slot or a rule runs on one.
import { isObject } from "./decode.ts"
import type { Exit, LeafExit, Selection, ServerView, SlotRuleView, SlotView } from "./types.ts"

/** An Exit's fields as a request may send them. */
export const EXIT = { kind: "string", server: "string", group: "string", source: "string", route: "string" } as const

/** Stands in for Go's Exit admission: one arm, and only that arm's field. */
const LEAF_FIELD = new Map<unknown, string | null>([["server", "server"], ["group", "group"], ["source", "source"], ["all", null], ["direct", null], ["block", null]])
const isArm = (exit: unknown, field: string | null | undefined) => isObject(exit) && field !== undefined
  && Object.keys(exit).every((k) => k === "kind" || k === field) && (field === null || Boolean(exit[field]))
export const isLeafExit = (exit: unknown): exit is LeafExit => isObject(exit) && isArm(exit, LEAF_FIELD.get(exit.kind))
/** A route is an Exit of a slot only. */
export const isExit = (exit: unknown): exit is Exit => isLeafExit(exit) || (isObject(exit) && exit.kind === "route" && isArm(exit, "route"))

/** The one item an Exit names. */
const targetOf = (exit: Exit) => {
  switch (exit.kind) {
    case "server": return exit.server
    case "group": return exit.group
    case "source": return exit.source
    case "route": return exit.route
    default: return ""
  }
}
/** Whether two Exits are one: the same arm on the same item. */
export const sameExit = (a: Exit, b: Exit) => a.kind === b.kind && targetOf(a) === targetOf(b)

type Running = Pick<SlotRuleView, "status" | "downReason" | "server" | "appliedServer" | "applied">
export const UNSELECTED: Selection = { kind: "down", reason: "unselected" }

/** How a slot or a rule runs once on `exit`: failed on a server `catalogue` says is dead. */
export const running = (exit: Exit, catalogue: ServerView[] = []): Running => {
  if (exit.kind === "direct" || exit.kind === "block") return { status: exit.kind, downReason: null, server: null, appliedServer: null, applied: { kind: exit.kind } }
  if (exit.kind === "server" && catalogue.find((l) => l.id === exit.server)?.health.verdict === "failed") {
    return { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } }
  }
  const server = exit.kind === "server" ? exit.server : "l-ams"
  return { status: "serving", downReason: null, server, appliedServer: server, applied: { kind: "up", server } }
}

/** One rule of a slot as Go sends it, running on its Exit: `rest` changes any of it. */
export const ruleView = (id: string, exit: LeafExit, rest: Partial<SlotRuleView> = {}, catalogue?: ServerView[]): SlotRuleView =>
  ({ id, exit, ...running(exit, catalogue), leavingBy: null, pending: false, entriesPending: false, ...rest })

/** What keeps a slot's other fields as `running` leaves them: its status and server, and apart from them what the core applied. */
export const runningSlot = (exit: Exit, catalogue?: ServerView[]): { now: Pick<SlotView, "status" | "downReason" | "server" | "appliedServer">; applied: Selection } => {
  const { applied, ...now } = running(exit, catalogue)
  return { now, applied }
}
