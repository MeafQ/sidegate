import { routeOf } from "@/components/route-line"
import { actions } from "@/lib/api"
import { t } from "@/lib/i18n"
import { refLabel } from "@/lib/lists"
import { useView } from "@/lib/queries"
import type { Exit, LeafExit, ListId, RouteInput, RouteView, RuleId, ServerView, View } from "@/lib/schema"
import { exitWords, LISTS, ruleWords, toRuleInput } from "@/lib/slots"
import { isPending, useControl } from "@/lib/use-write"

type Servers = Map<ServerView["id"], ServerView>

/** The reasons the daemon refuses a picked leaf Exit for. */
const EXIT_REFUSALS: ReadonlySet<string> = new Set(["groupGone", "groupEmpty", "sourceGone", "sourceEmpty", "builtInEmpty", "serverGone"])

const inputOf = (route: RouteView): RouteInput => ({ name: route.name, default: route.default, rules: route.rules.map(toRuleInput) })

/** What a repoint changes: Everything else's Exit, a rule's Exit, or a list's refs taken out of a rule, the rule with them once
 * nothing of its own is left. */
type Edit = { readonly kind: "default" } | { readonly kind: "rule"; readonly rule: RuleId } | { readonly kind: "unref"; readonly rule: RuleId; readonly list: ListId }

/** A rule without a list's refs, or null once it matches nothing more. */
const unrefd = (rule: RouteInput["rules"][number], list: ListId) => {
  const refs = rule.refs.filter((r) => r.source !== list)
  return refs.length === 0 && rule.inline.length === 0 ? null : { ...rule, refs }
}

/** A single-field write of a stored route from a delete dialog's row, apart from its page's draft: the route as stored with one Exit
 * picked anew, or a list's refs taken out of one rule. A conflict names what is stored now and rebuilds only this edit over it. */
export function useRouteRepoint(route: RouteView, servers: Servers) {
  const write = useControl(actions.route(route.id), "repoint")
  const view = useView().data
  const stored = inputOf(route)
  const rebuilt = (edit: Edit, mine: RouteInput, now: RouteView): RouteInput => {
    const base = inputOf(now)
    if (edit.kind === "default") return { ...base, default: mine.default }
    if (edit.kind === "unref") return { ...base, rules: base.rules.flatMap((r) => (r.id !== edit.rule ? [r] : [unrefd(r, edit.list)].filter((x) => x !== null))) }
    const kept = mine.rules.find((r) => r.id === edit.rule)
    return { ...base, rules: base.rules.map((r) => (r.id === edit.rule && kept ? { ...r, exit: kept.exit } : r)) }
  }
  const press = (input: RouteInput, edit: Edit) => {
    const ruleOf = (of: RouteInput) => (edit.kind === "default" ? undefined : of.rules.find((r) => r.id === edit.rule))
    return write.press(input, {
      what: route.name,
      precondition: { kind: "replace", revision: route.revision },
      refused: (refusal) => {
        if (edit.kind === "unref") return { what: refLabel({ source: edit.list, slice: "" }, view?.lists ?? []), open: LISTS }
        const exit = edit.kind === "default" ? input.default : ruleOf(input)?.exit
        return exit && EXIT_REFUSALS.has(refusal.reason) ? { what: exitWords(exit, view?.groups ?? [], view?.sources ?? [], servers), open: routeOf(exit) } : undefined
      },
      conflict: (data) => {
        const { routes, groups, sources } = data as View
        const now = routes.find((r) => r.id === route.id)
        if (!now) return null
        const words = (exit: Exit) => exitWords(exit, groups, sources, servers)
        if (edit.kind === "default") {
          return { kind: "control", theirs: words(now.default), mine: words(input.default), again: { pressed: rebuilt(edit, input, now), precondition: { kind: "replace", revision: now.revision } } }
        }
        const theirs = now.rules.find((r) => r.id === edit.rule)
        if (!theirs) return { kind: "agreed" }
        const mine = ruleOf(input)
        return {
          kind: "control",
          theirs: `${ruleWords(now.rules, edit.rule)} → ${words(theirs.exit)}`,
          mine: edit.kind === "unref" ? (mine ? t("rule.withoutIt", { rule: ruleWords(now.rules, edit.rule) }) : t("delete.removeRule")) : mine ? words(mine.exit) : "",
          again: { pressed: rebuilt(edit, input, now), precondition: { kind: "replace", revision: now.revision } },
        }
      },
    })
  }
  return {
    shown: write.sent ?? stored,
    pending: isPending(write.phase),
    pickDefault: (exit: LeafExit) => press({ ...stored, default: exit }, { kind: "default" }),
    pickRule: (rule: RuleId, exit: LeafExit) => press({ ...stored, rules: stored.rules.map((r) => (r.id === rule ? { ...r, exit } : r)) }, { kind: "rule", rule }),
    /** Takes a list's refs out of a rule, and the rule with them when nothing of its own is left to match. */
    unref: (rule: RuleId, list: ListId) => press({ ...stored, rules: stored.rules.flatMap((r) => (r.id !== rule ? [r] : [unrefd(r, list)].filter((x) => x !== null))) }, { kind: "unref", rule, list }),
    /** Whether taking a list's refs out of a rule takes the whole rule. */
    takesRule: (rule: RuleId, list: ListId) => { const r = stored.rules.find((x) => x.id === rule); return r !== undefined && unrefd(r, list) === null },
  }
}
