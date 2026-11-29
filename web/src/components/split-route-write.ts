import { NAME_REFUSALS } from "@/components/name-edit"
import { routeOf } from "@/components/route-line"
import { actions, type ItemWay } from "@/lib/api"
import { useView } from "@/lib/queries"
import type { Exit, LeafExit, RuleId, ServerView, SplitRouteInput, SplitRouteView, View } from "@/lib/schema"
import { exitWords, listName, toRuleInput } from "@/lib/slots"
import { isPending, useControl } from "@/lib/use-write"
import type { Refusal } from "@/lib/write"

type Servers = Map<ServerView["id"], ServerView>

/** The name a rename's field opened over, and the revision it was stored at. */
export type RenameFrom = Pick<SplitRouteView, "name" | "revision">

/** The reasons the daemon refuses a picked leaf Exit for. */
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "builtInEmpty", "serverGone"])
/** The reasons the daemon refuses a rule's list for. */
const RULE_REFUSALS: ReadonlySet<string> = new Set(["ruleListGone", "ruleListEmpty", "duplicateRuleList", "tooManyRules"])

const inputOf = (sr: SplitRouteView): SplitRouteInput => ({ name: sr.name, default: sr.default, rules: sr.rules.map(toRuleInput) })

/** A single-field write of a stored split route: its heading rename, or a delete dialog's repoint / rule removal.
 * A conflict names what is stored now and rebuilds only the reader's edit over it. */
export function useSplitRouteWrite(splitRoute: SplitRouteView, servers: Servers, way: Extract<ItemWay, "rename" | "repoint">) {
  const write = useControl(actions.splitRoute(splitRoute.id), way)
  const view = useView().data
  const stored = inputOf(splitRoute)
  type Edit = "name" | "default" | { readonly kind: "rule"; readonly rule: RuleId }
  const rebuilt = (edit: Edit, mine: SplitRouteInput, now: SplitRouteView): SplitRouteInput => {
    const base = inputOf(now)
    if (edit === "name") return { ...base, name: mine.name }
    if (edit === "default") return { ...base, default: mine.default }
    const kept = mine.rules.find((r) => r.id === edit.rule)
    return { ...base, rules: base.rules.flatMap((r) => (r.id !== edit.rule ? [r] : kept ? [{ ...r, exit: kept.exit }] : [])) }
  }
  const press = (input: SplitRouteInput, edit: Edit, revision = splitRoute.revision, shows?: (refusal: Refusal) => boolean) => {
    const rule = typeof edit === "object" ? edit.rule : null
    const ruleOf = (of: SplitRouteInput) => of.rules.find((r) => r.id === rule)
    return write.press(input, {
      what: splitRoute.name,
      shows,
      precondition: { kind: "replace", revision },
      refused: (refusal) => {
        if (edit === "name") return undefined
        const list = RULE_REFUSALS.has(refusal.reason) ? splitRoute.rules.find((r) => r.id === rule)?.list : undefined
        if (list !== undefined) return { what: listName(list, view?.ruleLists ?? []), open: "/rule-lists" }
        const exit = edit === "default" ? input.default : ruleOf(input)?.exit
        return exit && EXIT_REFUSALS.has(refusal.reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers), open: routeOf(exit) } : undefined
      },
      conflict: (data) => {
        const { splitRoutes, groups, sources, ruleLists } = data as View
        const now = splitRoutes.find((s) => s.id === splitRoute.id)
        if (!now) return null
        const words = (exit: Exit) => exitWords(exit, groups, sources, servers)
        const base = inputOf(now)
        const [theirs, mine] = [ruleOf(base), ruleOf(input)]
        if (rule !== null && !theirs) return { kind: "agreed" }
        return {
          kind: "control",
          theirs: edit === "name" ? base.name : edit === "default" ? words(base.default) : theirs ? `${listName(theirs.list, ruleLists)} → ${words(theirs.exit)}` : "",
          mine: edit === "name" ? input.name : edit === "default" ? words(input.default) : mine ? words(mine.exit) : "Remove rule",
          again: { pressed: rebuilt(edit, input, now), precondition: { kind: "replace", revision: now.revision } },
        }
      },
    })
  }
  return {
    shown: write.sent ?? stored,
    pending: isPending(write.phase),
    way: write.way,
    refusal: write.refusal,
    /* A rename over a name that changed since the field opened (`from`) is a conflict, never an overwrite of the other writer's. A
     * refused name is its field's to draw while `canDraw` says the field can, and otherwise its toast's. */
    rename: (name: string, from: RenameFrom | null, canDraw: () => boolean) => press({ ...stored, name }, "name", from && from.name !== splitRoute.name ? from.revision : splitRoute.revision,
      (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw()),
    pickDefault: (exit: LeafExit) => press({ ...stored, default: exit }, "default"),
    pickRule: (rule: RuleId, exit: LeafExit) => press({ ...stored, rules: stored.rules.map((r) => (r.id === rule ? { ...r, exit } : r)) }, { kind: "rule", rule }),
    removeRule: (rule: RuleId) => press({ ...stored, rules: stored.rules.filter((r) => r.id !== rule) }, { kind: "rule", rule }),
  }
}
