import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { FieldError } from "@/components/ui/field"
import { TextLink } from "@/components/card"
import { NoAnswerRetry } from "@/components/commit"
import { EDITOR_FIELD } from "@/components/discard-dialog"
import { complete, MOST_RULES, patched, type AddRow, type DraftRule, type Focus, type MovedBy } from "@/components/pipeline-card"
import { newId } from "@/lib/api"
import { scrollBehavior, usable } from "@/lib/focus"
import type { InsertedRule } from "@/lib/rule-profile"
import { listsOf } from "@/lib/rule-sources"
import type { LeafExit, RuleListId, RuleListView, RuleSourceId, RuleSourceView, ServerExit, View } from "@/lib/schema"
import { listed, NEW_SPLIT_ROUTE } from "@/lib/slots"
import { splitRouteRefusalWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import type { Refusal } from "@/lib/write"

/** The rules with an import's at the rule `to`, or after the rest while that rule is gone. `replace`: the first takes that rule's place
 * and keeps its key, with the import's own Exit. Otherwise they go in after it, and it stays as it is. Null when they no longer fit
 * the cap: the draft then keeps every rule it has. */
function withInserted(rules: readonly DraftRule[], to: string | null, made: readonly InsertedRule[], replace: boolean): DraftRule[] | null {
  const at = to === null ? -1 : rules.findIndex((r) => r.localKey === to)
  const takes = replace && at >= 0
  if (rules.length - (takes ? 1 : 0) + made.length > MOST_RULES) return null
  const fresh = made.map((r, i): DraftRule => {
    const rule = { list: r.list, exit: r.exit, serverOnly: r.proxied || undefined }
    return i === 0 && takes ? { ...rules[at], ...rule } : { localKey: newId(), id: null, ...rule }
  })
  return takes ? rules.toSpliced(at, 1, ...fresh) : at >= 0 ? rules.toSpliced(at + 1, 0, ...fresh) : [...rules, ...fresh]
}

/** Add rule, which says so at the cap. */
const addRow = (out: boolean, count: number, rule: () => void): AddRow =>
  count >= MOST_RULES ? { words: `${MOST_RULES}-rule limit reached`, disabled: true, full: true, onPress: rule } : { words: "Add rule", disabled: out, full: false, onPress: rule }

/** Where each part of a rule is found. Remove is the phone's ⋯ where the screen hides it. */
const PART: Record<Exclude<Focus, "add">["part"], string> = {
  drag: "[data-part=drag]", actions: "[data-part=actions]", remove: "[data-part=remove], [data-part=actions]", list: "[data-field=list] button", pick: "[data-field=list] button", exit: "[data-field=exit] button",
}
/** Whether the screen draws `el`, which a hidden one at its width is not. */
const shown = (el: HTMLElement) => el.getClientRects().length > 0

/** Shared hook for managing focus after rule insertion, reorder, or removal inside a pipeline container. A press that takes its own
 * control away, as Discard takes its bar, leaves the focus on Add rule, or else the editor's first control that takes it, never on
 * the body. One that goes while the editor is held, as a Retry whose save is out, waits for the hold to end, and the tester's
 * search never takes it, so no keyboard comes up for a field the reader wasn't in. */
function usePipelineFocus(container: HTMLElement | null) {
  const focus = useRef<Focus | null>(null)
  /* The control of the container last focused, null once the focus went elsewhere. */
  const last = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!container) return
    const heard = (e: FocusEvent) => { last.current = e.target instanceof HTMLElement && container.contains(e.target) ? e.target : null }
    document.addEventListener("focusin", heard)
    return () => document.removeEventListener("focusin", heard)
  }, [container])
  useLayoutEffect(() => {
    const to = focus.current
    if (to === null || !container) return
    const card = to === "add" ? null : container.querySelector<HTMLElement>(`[data-rule="${CSS.escape(to.key)}"]`)
    const at = to === "add" ? container.querySelector<HTMLElement>("[data-add-rule]")
      : [...card?.querySelectorAll<HTMLElement>(PART[to.part]) ?? []].find(shown)
    if (!at) return
    focus.current = null
    card?.scrollIntoView({ block: "nearest" })
    at.focus({ preventScroll: card !== null })
    if (to !== "add" && to.part === "pick") at.click()
  })
  /* After the press's own target, so it takes the focus first. */
  useLayoutEffect(() => {
    const gone = last.current
    if (!container || gone === null || gone.isConnected || document.activeElement !== document.body) return
    const to = [container.querySelector<HTMLElement>("[data-add-rule]"), ...container.querySelectorAll<HTMLElement>(EDITOR_FIELD)]
      .find((el) => usable(el) && !el.closest("[data-slot=match-tester]"))
    if (!to) return
    last.current = null
    to.focus({ preventScroll: true })
  })
  return (to: Focus) => { focus.current = to }
}

/** Whether some rule list has entries to match, so a new split route opens on a rule to pick one for. */
export const anyLists = (view: View) => view.ruleLists.some((l) => l.domainCount + l.ipCount > 0)

/** A routing profile's lists a split route can match on, in the order its buckets match: those it still holds that have entries. */
export const profileLists = (source: RuleSourceView, lists: readonly RuleListView[]) =>
  listsOf(source, lists).filter((l) => !l.state?.removedUpstream && l.domainCount + l.ipCount > 0)

/** The search a new split route reads a routing profile's id of, to open on its lists' rules. */
export const FROM_PROFILE = "fromProfile"
export const fromProfileRoute = (source: RuleSourceId) => `${NEW_SPLIT_ROUTE}?${new URLSearchParams({ [FROM_PROFILE]: source })}`

/** A split route's rules as both its editor and its create page change them: add, move, remove, a list picked, and what the docked
 * inspector does to them: a list it made fills the rule it was asked for, a profile's lists go in as rules, and Undo takes them out.
 * `onRules` hears the rules each press leaves, `onDefault` Everything else's Exit an import sets. `container` is the ref of the
 * element the card is in, which focus after a press is found in. `asking` is the rule whose New rule list… the inspector's new
 * list's pane fills. */
export function useRulePipeline({ rules, defaultExit, locked, onRules, onDefault }: {
  rules: readonly DraftRule[]; defaultExit: LeafExit | null; locked: boolean; onRules: (next: readonly DraftRule[]) => void; onDefault: (exit: LeafExit) => void
}) {
  const [asking, setAsking] = useState<string | null>(null)
  const [undo, setUndo] = useState<{ rules: readonly DraftRule[]; default: LeafExit | null } | null>(null)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const focus = usePipelineFocus(containerEl)

  const changeRule = (key: string, patch: Partial<DraftRule>) => onRules(rules.map((r) => (r.localKey === key ? patched(r, patch) : r)))
  /* A rule added has its list picked first, so its picker opens with it. */
  const addRule = () => {
    const rule: DraftRule = { localKey: newId(), id: null, list: null, exit: null }
    focus({ key: rule.localKey, part: "pick" })
    onRules([...rules, rule])
  }
  /* A moved rule keeps the focus on what moved it: its number, or its phone ⋯. */
  const moveRule = (from: number, to: number, by: MovedBy) => {
    if (to === from || to < 0 || to >= rules.length) return
    focus({ key: rules[from].localKey, part: by })
    onRules(rules.toSpliced(from, 1).toSpliced(to, 0, rules[from]))
  }
  const removeRule = (i: number) => {
    const neighbour = rules[i + 1] ?? rules[i - 1]
    focus(neighbour ? { key: neighbour.localKey, part: "remove" } : "add")
    onRules(rules.toSpliced(i, 1))
  }
  const asked = asking === null ? undefined : rules.find((r) => r.localKey === asking)
  /* A list the inspector made fills the rule it was asked for, or a rule of its own after the rest. */
  const added = (id: RuleListId) => {
    if (asked) {
      focus({ key: asked.localKey, part: "exit" })
      return changeRule(asked.localKey, { list: id })
    }
    if (rules.length >= MOST_RULES) return
    const rule: DraftRule = { localKey: newId(), id: null, list: id, exit: null }
    focus({ key: rule.localKey, part: "exit" })
    onRules([...rules, rule])
  }
  /* A profile's lists go in at the rule asked for, taking its place while it has no list yet, with the one proxy for its proxied
   * ones; Everything else takes `to` when asked. Undo puts back what the draft was. */
  const insert = (made: readonly InsertedRule[], proxy: ServerExit | null, to: LeafExit | null): number | null => {
    const filled = made.map((r) => (r.proxied && r.exit === null ? { ...r, exit: proxy } : r))
    const next = withInserted(rules, asked?.localKey ?? null, filled, asked?.list === null)
    if (next === null) return null
    /* The focus stays in the inspector, on the import's Undo, so the keys coming into a row don't move the inspector off it. */
    setUndo({ rules, default: defaultExit })
    onRules(next)
    if (to !== null) onDefault(to)
    return filled.length
  }
  const undoInsert = () => {
    if (!undo) return
    onRules(undo.rules)
    if (undo.default !== null && undo.default !== defaultExit) onDefault(undo.default)
    setUndo(null)
  }
  const ruleOf = (list: RuleListId) => rules.findIndex((r) => r.list === list)
  const removeRuleOf = (list: RuleListId) => { const i = ruleOf(list); if (i >= 0) removeRule(i) }
  /* Pick another opens that rule's list picker, its focus with it. */
  const pickAnother = (list: RuleListId) => {
    const rule = rules[ruleOf(list)]
    const picker = rule && containerEl?.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=list] [role=combobox]`)
    if (!picker) return
    picker.scrollIntoView({ block: "nearest" })
    picker.focus({ preventScroll: true })
    picker.click()
  }

  const used = new Set(rules.flatMap((r) => r.list ?? []))
  const incompleteAt = rules.findIndex((r) => !complete(r))
  /* Complete rule N takes the reader to that rule's first control still to pick. */
  const toIncomplete = () => {
    const rule = rules[incompleteAt]
    if (!rule || !containerEl) return
    const part = rule.list === null ? "list" : "exit"
    const target = containerEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=${part}] button`)
    target?.scrollIntoView({ behavior: scrollBehavior(), block: "center" })
    target?.focus({ preventScroll: true })
  }
  return {
    container: setContainerEl,
    incompleteAt,
    toIncomplete,
    asking: asked?.localKey ?? null,
    ask: setAsking,
    /** How many rules an import may add: what the cap leaves, with the empty rule it fills. */
    room: MOST_RULES - rules.length + (asked?.list === null ? 1 : 0),
    route: { added, insert, undoInsert, removeRuleOf, pickAnother },
    card: {
      rules, used, locked,
      add: addRow(locked, rules.length, addRule),
      onChangeRule: changeRule, onMoveRule: moveRule, onRemoveRule: removeRule,
    },
  }
}

/** The names of the draft's lists with no entries loaded, which a rule can't match on yet. */
const unloadedOf = (rules: readonly DraftRule[], view: View) =>
  [...new Set(rules.flatMap((rule) => view.ruleLists.filter((l) => l.id === rule.list && l.domainCount + l.ipCount === 0).map((l) => l.name)))]

/** Over the Save bar's buttons, so it is in sight wherever the page is scrolled: why the daemon refused the write, naming the lists it
 * is about where the draft knows them, and Retry while it never answered. Nothing while the write has neither. */
export function WriteTrouble({ refusal, unheard, failedWith, rules, view, onRetry, className }: {
  refusal: Refusal | null; unheard: boolean; failedWith: number | null; rules: readonly DraftRule[]; view: View; onRetry: () => void; className?: string
}) {
  if (refusal === null && !unheard) return null
  const unloaded = refusal?.reason === "ruleListEmpty" ? unloadedOf(rules, view) : []
  return (
    <div data-slot="write-trouble" className={cn("flex flex-col gap-1", className)}>
      {refusal !== null && <FieldError>{unloaded.length > 0 ? `${listed(unloaded)} not loaded yet` : splitRouteRefusalWords(refusal)}</FieldError>}
      {unheard && <NoAnswerRetry status={failedWith} onRetry={onRetry} />}
    </div>
  )
}

/** What the Save bar waits for, "Complete rule N to save", as a link that takes the reader to what is missing. */
export const CompleteRule = ({ words, onPress }: { words: string; onPress: () => void }) => (
  <TextLink className="text-warning mr-auto" onClick={onPress}><span className="truncate underline-offset-4 group-hover/link:underline">{words}</span></TextLink>
)
