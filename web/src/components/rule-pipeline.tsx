import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { Blocker } from "react-router"
import { InfoIcon, RotateCcwIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { AddRuleList } from "@/components/add-rule-list-dialog"
import { Rows, type Line } from "@/components/card"
import { EditRuleList } from "@/components/edit-rule-list-dialog"
import { complete, MOST_RULES, patched, type AddRow, type DraftRule, type Focus, type MovedBy } from "@/components/pipeline-card"
import { NoAnswer } from "@/components/source-details"
import { say } from "@/components/toast"
import { newId } from "@/lib/api"
import { counted } from "@/lib/format"
import { insertedRules, type InsertedRule } from "@/lib/rule-profile"
import { listsOf } from "@/lib/rule-sources"
import type { RuleListId, RuleListView, RuleSourceId, RuleSourceView, View } from "@/lib/schema"
import { NEW_SPLIT_ROUTE } from "@/lib/slots"
import { splitRouteRefusalWords } from "@/lib/troubles"
import type { ControlKey, Refusal } from "@/lib/write"
import { cn } from "@/lib/utils"

/** Concise matching summary shown when the header info icon is toggled. */
const MATCHING: readonly Line[] = [
  { name: "Order", words: "First match wins; the rest goes to Everything else." },
  { name: "Domains & UDP", words: "Domains match on TCP; UDP 443 is blocked so browsers fall back. UDP matches IPv4 rules only." },
  { name: "Offline exits", words: "An offline exit blocks its traffic. All offline closes the VPN Client." },
  { name: "Reconnects", words: "Saving rules or exits reconnects clients using this route. Renames and list refreshes don't." },
]

/** The rules with an import's at the rule `to`, or after the rest while that rule is gone. `replace`: the first takes that rule's place
 * and keeps its key, with the import's own Exit: a proxied list's is the owner's to pick, never the Exit the rule had. Otherwise they
 * go in after it, and it stays as it is. Null when they no longer fit the cap: the draft then keeps every rule it has. */
function withInserted(rules: readonly DraftRule[], to: string, made: readonly InsertedRule[], replace: boolean): DraftRule[] | null {
  const at = rules.findIndex((r) => r.localKey === to)
  const takes = replace && at >= 0
  if (rules.length - (takes ? 1 : 0) + made.length > MOST_RULES) return null
  const fresh = made.map((r, i): DraftRule => {
    const rule = { list: r.list, exit: r.exit, serverOnly: r.proxied || undefined }
    return i === 0 && takes ? { ...rules[at], ...rule } : { localKey: newId(), id: null, ...rule }
  })
  return takes ? rules.toSpliced(at, 1, ...fresh) : at >= 0 ? rules.toSpliced(at + 1, 0, ...fresh) : [...rules, ...fresh]
}

/** Says an import's lists, made now or before, were not inserted, as the split route is full. */
const NO_ROOM = "split-route:no-room" as ControlKey
const sayNoRoom = (made: readonly InsertedRule[], added: boolean) => say({
  id: NO_ROOM, mark: "danger", what: added ? `${counted(made.length, "list")} added to Rule lists` : `${counted(made.length, "list")} not inserted`,
  why: `This split route is at its ${MOST_RULES}-rule limit, so they weren't inserted.`, muted: null, button: null, stays: true,
}, () => {})

/** How many rules a New rule list may insert: what the cap leaves, and the place of the rule it fills. */
const roomFor = (rules: readonly DraftRule[]) => MOST_RULES - rules.length + 1

/** Where focus goes once an import's rules stand: the first whose Exit is still to pick, or else the first. */
const insertedFocus = (rules: readonly DraftRule[], before: readonly DraftRule[]): Focus | null => {
  const fresh = rules.filter((r) => !before.includes(r))
  const to = fresh.find((r) => r.exit === null) ?? fresh[0]
  return to ? { key: to.localKey, part: "exit" } : null
}

/** Add rule, which says so at the cap. A rule with no list yet makes one from its picker. */
const addRow = (out: boolean, count: number, rule: () => void): AddRow =>
  count >= MOST_RULES ? { words: `${MOST_RULES}-rule limit reached`, disabled: true, onPress: rule } : { words: "Add rule", disabled: out, onPress: rule }

/** Where each part of a rule is found. Remove is the phone's ⋯ where the screen hides it. */
const PART: Record<Exclude<Focus, "add">["part"], string> = {
  drag: "[data-part=drag]", actions: "[data-part=actions]", remove: "[data-part=remove], [data-part=actions]", list: "[data-field=list] button", exit: "[data-field=exit] button",
}
/** Whether the screen draws `el`, which a hidden one at its width is not. */
const shown = (el: HTMLElement) => el.getClientRects().length > 0

/** Shared hook for managing focus after rule insertion, reorder, or removal inside a pipeline container. A press that takes its own
 * control away, as Discard takes its bar, leaves the focus on Add rule, or else the editor's first control that takes it, never on
 * the body. */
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
  })
  /* After the press's own target, so it takes the focus first. */
  useLayoutEffect(() => {
    const gone = last.current
    if (!container || gone === null || gone.isConnected || document.activeElement !== document.body) return
    last.current = null
    const to = [container.querySelector<HTMLElement>("[data-add-rule]"), ...container.querySelectorAll<HTMLElement>(FIELD)].find(usable)
    to?.focus({ preventScroll: true })
  })
  return (to: Focus) => { focus.current = to }
}

/** Whether some rule list has entries to match, so a new split route opens on a rule to pick one for. */
export const anyLists = (view: View) => view.ruleLists.some((l) => l.domainCount + l.ipCount > 0)

/** A routing profile's lists a split route can match on, in the order its buckets match: those it still holds that have entries. */
export const profileLists = (source: RuleSourceView, lists: readonly RuleListView[]) =>
  listsOf(source, lists).filter((l) => !l.state?.removedUpstream && l.domainCount + l.ipCount > 0)

/** What Proxy exit for all says it fills: the proxied rules still without an Exit by number, a few at most, and Everything else while
 * it proxies the rest too, so the reader finds each one below. Null while fewer than two wait, as one has its own picker. */
export function proxiesWords(rules: readonly DraftRule[], defaultOpen: boolean): string | null {
  const numbers = rules.flatMap((r, i) => (r.serverOnly && r.exit === null ? [i + 1] : []))
  const total = numbers.length + (defaultOpen ? 1 : 0)
  if (total < 2) return null
  const named = numbers.length === 1 ? `Rule ${numbers[0]}` : numbers.length <= 3 ? `Rules ${numbers.join(", ")}` : counted(numbers.length, "rule")
  const which = !defaultOpen ? named.replace(/, (\d+)$/, " and $1") : numbers.length === 0 ? "Everything else" : `${named} and Everything else`
  return `${which} need a server. Pick one exit for ${total === 2 ? "both" : `all ${total}`}, or each below.`
}

/** The search a new split route reads a routing profile's id of, to open on its lists' rules. */
export const FROM_PROFILE = "fromProfile"
export const fromProfileRoute = (source: RuleSourceId) => `${NEW_SPLIT_ROUTE}?${new URLSearchParams({ [FROM_PROFILE]: source })}`

/** A split route's rules as both its editor and its create page change them: add, move, remove, a list picked or made, an import's
 * lists inserted, and the rule list dialogs opened over the card. `onRules` hears the rules each press leaves. `container` is the ref
 * of the element the card is in, which focus after a press is found in. */
export function useRulePipeline({ rules, view, locked, onRules }: { rules: readonly DraftRule[]; view: View; locked: boolean; onRules: (next: readonly DraftRule[]) => void }) {
  const [adding, setAdding] = useState<{ opening: string; to: string; text: string } | null>(null)
  const [editing, setEditing] = useState<RuleListId | null>(null)
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const focus = usePipelineFocus(containerEl)

  const changeRule = (key: string, patch: Partial<DraftRule>) => onRules(rules.map((r) => (r.localKey === key ? patched(r, patch) : r)))
  const addRule = () => {
    const rule: DraftRule = { localKey: newId(), id: null, list: null, exit: null }
    focus({ key: rule.localKey, part: "list" })
    onRules([...rules, rule])
  }
  /* A moved rule keeps the focus on what moved it: its grip, or its phone ⋯. */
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
  const madeList = (id: RuleListId) => {
    if (!adding) return
    focus({ key: adding.to, part: "exit" })
    changeRule(adding.to, { list: id })
  }
  const insertAt = (at: string, made: readonly InsertedRule[], replace: boolean, added: boolean) => {
    const next = withInserted(rules, at, made, replace)
    if (next === null) return sayNoRoom(made, added)
    const to = insertedFocus(next, rules)
    if (to) focus(to)
    onRules(next)
  }
  const insertRules = (made: readonly InsertedRule[]) => { if (adding) insertAt(adding.to, made, true, true) }
  /* Add all fills an empty rule, and goes in after one with a list, which it keeps. */
  const insertAll = (key: string, made: readonly RuleListView[]) => insertAt(key, insertedRules(made), rules.find((r) => r.localKey === key)?.list === null, false)

  const used = new Set(rules.flatMap((r) => r.list ?? []))
  const incompleteAt = rules.findIndex((r) => !complete(r))
  /* Complete rule N takes the reader to that rule's first control still to pick. */
  const toIncomplete = () => {
    const rule = rules[incompleteAt]
    if (!rule || !containerEl) return
    const part = rule.list === null ? "list" : "exit"
    const target = containerEl.querySelector<HTMLElement>(`[data-rule="${CSS.escape(rule.localKey)}"] [data-field=${part}] button`)
    target?.scrollIntoView({ behavior: "smooth", block: "center" })
    target?.focus({ preventScroll: true })
  }
  const editingList = editing === null ? undefined : view.ruleLists.find((l) => l.id === editing)
  return {
    container: setContainerEl,
    incompleteAt,
    toIncomplete,
    card: {
      rules, used, locked,
      add: addRow(locked, rules.length, addRule),
      onChangeRule: changeRule, onMoveRule: moveRule, onRemoveRule: removeRule,
      onNewList: (key: string, text: string) => setAdding({ opening: newId(), to: key, text }), onEditList: setEditing, onInsertAll: insertAll,
    },
    dialogs: (
      <>
        {adding && <AddRuleList key={adding.opening} opening={adding.opening} initialText={adding.text} onAdded={madeList} onInsertRules={insertRules} room={roomFor(rules)}
          used={used} current={rules.find((r) => r.localKey === adding.to)?.list ?? null} onClose={() => setAdding(null)} />}
        {editingList && <EditRuleList key={editingList.id} list={editingList} view={view} focusEntries onClose={() => setEditing(null)} />}
      </>
    ),
  }
}

/** The heading's info button, which shows and hides how matching works. */
export function MatchingToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <Button type="button" variant="outline" size="icon" aria-label="How matching works" title="How matching works" aria-expanded={open}
      className={cn("text-muted-foreground hover:text-foreground", open && "text-foreground")} onClick={onToggle}>
      <InfoIcon />
    </Button>
  )
}

/** How matching works, under the heading while its toggle is on. */
export const MatchingHelp = () => (
  <div data-slot="matching-help" className="bg-muted/35 rounded-lg border px-3 py-2.5 text-xs/relaxed">
    <Rows lines={MATCHING} className="gap-x-4 gap-y-1.5" />
  </div>
)

/** Under the card: why the daemon refused the write, and Retry while it never answered. */
export function WriteTrouble({ refusal, unheard, onRetry }: { refusal: Refusal | null; unheard: boolean; onRetry: () => void }) {
  return (
    <>
      {refusal !== null && <FieldError>{splitRouteRefusalWords(refusal)}</FieldError>}
      {unheard && (
        <div className="flex items-center gap-2">
          <NoAnswer />
          <Button size="sm" variant="outline" onClick={onRetry}><RotateCcwIcon />Retry</Button>
        </div>
      )}
    </>
  )
}

/** "Complete rule N to save", which takes the reader to that rule. */
export const CompleteRule = ({ at, verb, onPress }: { at: number; verb: string; onPress: () => void }) => (
  <button type="button" className="text-warning mr-auto truncate text-left underline-offset-4 hover:underline" onClick={onPress}>
    Complete rule {at + 1} to {verb}
  </button>
)

/** A control of the editor's form a leave called off goes back to: the name's field, a picker, a rule's own button, Add rule. */
const FIELD = "input, textarea, [role=combobox], [data-part], [data-add-rule]"
const usable = (el: HTMLElement | null | undefined): el is HTMLElement => el != null && el.isConnected && !el.matches(":disabled, [aria-disabled=true]")
const firstPicker = () => [...document.querySelectorAll<HTMLElement>("[data-slot=main] [role=combobox]")].find(usable)

/** Once a leave has gone, the page it went to has its heading take the focus that went with the editor, so it never drops to the
 * body. A page that focuses something of its own keeps it. */
function focusLanding(from: string) {
  let frames = 120
  const look = () => {
    if (--frames < 0) return
    const at = document.activeElement
    if (window.location.href === from || at?.closest("[role=alertdialog]")) return void requestAnimationFrame(look)
    if (at !== null && at !== document.body && at.isConnected) return
    const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
    if (!heading) return
    if (!heading.hasAttribute("tabindex")) {
      heading.tabIndex = -1
      heading.addEventListener("blur", () => heading.removeAttribute("tabindex"), { once: true })
    }
    heading.focus({ preventScroll: true })
  }
  requestAnimationFrame(look)
}

/** Asks before a blocked leave drops the draft. Discard drops it and goes on, the page it lands on taking the focus; `keep` closes
 * the ask and stays, focus going back to the editor's control it was last in, or else its first picker, or else what `back` finds. */
export function LeaveDialog({ open, blocker, title, keep, back, onDiscard }: { open: boolean; blocker: Blocker; title: string; keep: string; back: () => HTMLElement | null; onDiscard: () => void }) {
  const last = useRef<HTMLElement | null>(null)
  const leaving = useRef(false)
  useEffect(() => {
    const heard = (e: FocusEvent) => {
      const el = e.target
      if (el instanceof HTMLElement && el.matches(FIELD) && el.closest("[data-slot=main]") && !el.closest("[role=dialog], [role=alertdialog]")) last.current = el
    }
    document.addEventListener("focusin", heard)
    return () => document.removeEventListener("focusin", heard)
  }, [])
  const leave = () => {
    onDiscard()
    if (blocker.state !== "blocked") return
    leaving.current = true
    focusLanding(window.location.href)
    blocker.proceed()
  }
  const backToEditor = (e: Event) => {
    if (leaving.current) return void e.preventDefault()
    const to = [last.current, firstPicker(), back()].find(usable)
    if (!to) return
    e.preventDefault()
    to.focus()
  }
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && blocker.state === "blocked") blocker.reset() }}>
      <AlertDialogContent onCloseAutoFocus={backToEditor}>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>{title}</AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col sm:flex-row">
          <AlertDialogCancel>{keep}</AlertDialogCancel>
          <Button variant="destructive" onClick={leave}>Discard</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
