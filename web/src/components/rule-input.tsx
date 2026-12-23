/* A rule's matches, picked in one popover under its match box: what it matches is typed or pasted in the search, domains and IPv4
 * ranges of its own, or ticked in the list under it, a list, a bundle's tag or one of a profile's lists, a tick again taking it out.
 *
 * Slots: the search at the top, a refused entry's reason under it, then each bundle whose tags couldn't be read, with Retry; one
 * list, [Add <typed>] then the groups Rulesets, Bundle tags, Profiles and, while the rule has entries of its own, Custom, each row
 * [✓ where the rule holds it, else its icon] [name] [meta], a tick again taking it out; a footer saying a paste may hold many.
 * An entry of the rule's own opened from its chip has the popover to itself (`EditEntryMenu`): the entry in a field, its kind or why
 * it was refused under it, and Save.
 * Variant predicate: none of its own; `locked` while the route's Save is out. A destination test edges the rule's matched rows.
 * Worst-case fit: at least 32rem and the box's width, at most the screen, where a row's meta, or a move's question and its buttons,
 * go under its name; the list grows to the available room and scrolls. */
import { useRef, useState, type ComponentProps, type RefObject } from "react"
import { useQueries } from "@tanstack/react-query"
import { PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandGroup, CommandList } from "@/components/ui/command"
import { FieldError } from "@/components/ui/field"
import { PopoverContent } from "@/components/ui/popover"
import { chipBack, ChipEditor } from "@/components/chip-box"
import { CLOSING_TAKES_NOTHING, FailedList, ListSearch, Menu, menuKeyHandOff, PickerItem, takeEntry, takeKeys } from "@/components/pickers"
import { failureOf, useRead } from "@/components/page"
import { EntityMark, rulesetKind } from "@/components/entity"
import { Quiet, TONE_TEXT } from "@/components/status"
import { itemsOf, refHeld, refRoom, type DraftRule, type Held, type Item, type RuleVerdict } from "@/components/route-draft"
import { focusLost } from "@/lib/focus"
import { count } from "@/lib/format"
import { t } from "@/lib/i18n"
import { countWords, entryKind, entryText, FAULT_WORDS, kindOf, listOf, pickable, refKey, refLabel, refMeta, refTrouble, type RefKind } from "@/lib/lists"
import { catalogRead } from "@/lib/queries"
import { inlineBytes, parseEntry, splitEntries } from "../../shared/route-entry.ts"
import { MAX_INLINE_BYTES, MAX_INLINE_ENTRIES, type MatchSourceView, type SliceRef } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** Where the daemon pinned a refusal of the Save: an entry of the rule's own, or a ref. */
export type Pin = { readonly entryIndex?: number; readonly ref?: SliceRef; readonly words: string }

/** How a destination test lights an item: it holds the destination in the winning rule, or in a rule one above shadows. */
export type Lit = "won" | "shadowed" | null

/** The rule with one of its items taken out. */
export const withoutItem = (rule: DraftRule, item: Item): Partial<Pick<DraftRule, "inline" | "refs">> =>
  (item.ref !== null ? { refs: rule.refs.filter((r) => r !== item.ref) } : { inline: rule.inline.filter((_, i) => i !== item.at) })

/** Words with what a text search found in them marked. */
export function Found({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase()
  const at = q === "" ? -1 : text.toLowerCase().indexOf(q)
  if (at < 0) return <>{text}</>
  return <>{text.slice(0, at)}<mark className="bg-primary/15 text-foreground rounded-xs">{text.slice(at, at + q.length)}</mark>{text.slice(at + q.length)}</>
}

/** The most tags the menu lists at once: a bundle holds thousands, and typing narrows them. */
const MOST_TAGS = 40

/** An entry of the rule's own, as an item. */
type Entry = Extract<Item, { ref: null }>

type Row = { value: string; ref: SliceRef; label: string; meta: string; tone: "warn" | "bad" | null; held: Held | null; full: boolean; kind: RefKind; lit: Lit }

/** A matched row: the winning rule's in the brand's edge, a shadowed rule's in a firmer one. */
const LIT_ROW = { won: "ring-1 ring-inset ring-brand", shadowed: "ring-1 ring-inset ring-foreground/30" } as const

/** What a row of the list says of a ref the route already holds in another rule. */
const heldWords = (held: Held): string | null => (held.kind === "elsewhere" ? t("rule.inRuleN", { n: held.n }) : null)

/** What one press adds of typed text: the entries it holds that are entries, and why the rest aren't, or the limit it meets. */
function adding(text: string, inline: readonly string[]) {
  const have = new Set<string>()
  const add: string[] = []
  const bad: string[] = []
  const left: string[] = []
  for (const raw of inline) {
    const entry = parseEntry(raw)
    if (entry.kind !== "fault") have.add(entry.at)
  }
  const entries = splitEntries(text)
  for (const raw of entries) {
    const entry = parseEntry(raw)
    if (entry.kind === "fault") {
      left.push(raw)
      bad.push(`${raw}: ${FAULT_WORDS[entry.fault]}`)
    } else if (!have.has(entry.at)) {
      have.add(entry.at)
      add.push(raw)
    }
  }
  if (have.size > MAX_INLINE_ENTRIES) return { add: [], left: entries, refused: t("rule.maxEntriesPerRule", { max: MAX_INLINE_ENTRIES }) }
  if (inlineBytes([...inline, ...add]) > MAX_INLINE_BYTES || inlineBytes([...have]) > MAX_INLINE_BYTES) return { add: [], left: entries, refused: t("rule.maxBytesPerRule") }
  return { add, left, refused: bad.length > 0 ? bad.join(" · ") : null }
}

/** The rule's entries with what is typed in place of one of them, at its place, all of it or, with why, none. */
function replacing(text: string, inline: readonly string[], at: number): { inline: readonly string[] } | { refused: string } {
  const { add, refused } = adding(text, inline.filter((_, i) => i !== at))
  if (refused !== null) return { refused }
  if (add.length === 0) return { refused: splitEntries(text).length === 0 ? FAULT_WORDS.invalid : t("rule.alreadyInRule") }
  const [was, now] = [parseEntry(inline[at]), parseEntry(add[0])]
  const same = add.length === 1 && was.kind !== "fault" && now.kind !== "fault" && was.at === now.at
  return { inline: same ? inline : inline.toSpliced(at, 1, ...add) }
}

/** How a match popover closes: a press on another entry's chip opens that one in its place, so it closes nothing first, and keys that
 * already moved on, as into that entry, stay where they are. */
const MAKES_WAY: Pick<ComponentProps<typeof PopoverContent>, "onInteractOutside" | "onCloseAutoFocus"> = {
  onInteractOutside: (e) => {
    const chip = e.detail.originalEvent.type === "pointerdown" && e.target instanceof Element && e.target.closest("[data-part=edit-match]")
    if (chip && !chip.closest("[data-editing]")) e.preventDefault()
  },
  onCloseAutoFocus: (e) => { if (!focusLost()) e.preventDefault() },
}

/** One entry of the rule's own, edited in its match popover. Save, Cancel and Escape give the keys back to its chip in `box`; a press
 * outside leaves them where it put them. */
export function EditEntryMenu({ rule, at, locked, box, onChange, onClose }: {
  rule: DraftRule; at: number; locked: boolean; box: RefObject<HTMLElement | null>
  onChange: (patch: Pick<DraftRule, "inline">) => void; onClose: () => void
}) {
  const content = useRef<HTMLDivElement>(null)
  const back = useRef(false)
  const value = entryText(rule.inline[at] ?? "")
  const name = t("chip.edit", { label: value })
  return (
    <PopoverContent ref={content} aria-label={name} align="start" className="w-[min(24rem,calc(100vw-2rem))] gap-0 p-0"
      onOpenAutoFocus={(e) => { e.preventDefault(); takeEntry(content.current) }}
      onEscapeKeyDown={() => { back.current = true }}
      {...MAKES_WAY}
      onCloseAutoFocus={(e) => {
        if (back.current) chipBack(e, box.current, (chip) => chip.dataset.at === String(at))
        else MAKES_WAY.onCloseAutoFocus?.(e)
      }} {...CLOSING_TAKES_NOTHING}>
      <ChipEditor value={value} label={name} placeholder={t("rule.entryPlaceholder")} locked={locked}
        hint={(text) => { const entry = parseEntry(text); return entry.kind === "fault" ? null : entryKind(text) }}
        onSave={(text) => {
          const next = replacing(text, rule.inline, at)
          if ("refused" in next) return next.refused
          if (next.inline !== rule.inline) onChange({ inline: [...next.inline] })
          return null
        }}
        onDone={() => { back.current = true; onClose() }} />
    </PopoverContent>
  )
}

/** A bundle whose tags couldn't be read, so none past those in use can be offered. */
function FailedTags({ bundle }: { bundle: MatchSourceView }) {
  const failed = failureOf(useRead(catalogRead(bundle.id, bundle.revision)))
  return failed && <FailedList what={bundle.name} read={failed} named />
}

/** Keeps a row whole in its list as its question makes it taller. */
const inSight = (question: HTMLElement | null) => question?.closest("[cmdk-item]")?.scrollIntoView({ block: "nearest" })

/** A rule's match popover, the content of the Popover its match box opens. */
export function MatchMenu({ rule, at, rules, lists, locked, words, verdict, lit, pin, onChange, onMoveRef }: {
  rule: DraftRule; at: number; rules: readonly DraftRule[]; lists: readonly MatchSourceView[]; locked: boolean
  /** A text search's words, marked in the rows' names. */
  words: string
  verdict: RuleVerdict | null
  lit: Lit
  /** Where the daemon pinned a refusal of the Save on this rule. */
  pin: Pin | null
  onChange: (patch: Partial<Pick<DraftRule, "inline" | "refs">>) => void
  onMoveRef?: (ref: SliceRef, fromIndex: number) => void
}) {
  const n = at + 1
  const name = t("rule.addToRule", { n })
  const [text, setText] = useState("")
  const [highlight, setHighlight] = useState("")
  const [armed, setArmed] = useState<string | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  const content = useRef<HTMLDivElement>(null)
  const q = text.trim().toLowerCase()

  const bundles = lists.filter((l) => l.kind === "feed" && l.holds.kind === "geodat")
  /* A bundle's catalog is read once the menu opens, and kept, so `youtube` offers geosite.dat:youtube as it is typed. */
  const catalogs = useQueries({ queries: bundles.map((l) => catalogRead(l.id, l.revision, true)) })
  const full = refRoom(rule.refs) <= 0
  const rowOf = (ref: SliceRef, meta?: string): Row => {
    const held = refHeld(ref, rules, at)
    const here = held?.kind === "here"
    const trouble = refTrouble(ref, lists)
    const list = listOf(ref, lists)
    const kind = list === null ? "gone" : kindOf(list)
    const blocked = held && heldWords(held)
    const pinned = here && pin?.ref !== undefined && pin.ref.source === ref.source && pin.ref.slice === ref.slice ? pin.words : null
    const unloaded = here && (verdict?.unloaded.has(refKey(ref)) ?? false)
    return {
      value: `ref:${refKey(ref)}`, ref, label: refLabel(ref, lists), kind: kind === "geosite" || kind === "geoip" ? "tag" : kind, held, full: full && !here,
      meta: pinned ?? (blocked || (trouble ? trouble.meta : unloaded ? t("rule.saveToTest") : meta ?? refMeta(ref, lists))), tone: pinned ? "bad" : blocked ? null : trouble?.tone ?? null,
      lit: here && verdict !== null && verdict.refs.has(refKey(ref)) ? lit : null,
    }
  }
  const named = (row: Row) => q === "" || row.label.toLowerCase().includes(q)
  /* Every ref the rule holds has its row, ticked, whatever its list offers now: one whose list is gone among the rulesets. */
  const held = rule.refs.map((r) => rowOf(r)).filter(named)
  const withHeld = (rows: Row[], kinds: readonly RefKind[]) => [...rows, ...held.filter((h) => kinds.includes(h.kind) && !rows.some((r) => r.value === h.value))]
  const usableFirst = (a: Row, b: Row) => Number(a.tone === "bad" && a.held === null) - Number(b.tone === "bad" && b.held === null)
  const plain = withHeld(lists.filter((l) => l.kind === "manual" || l.holds.kind === "single").flatMap((l) => pickable(l)).map((r) => rowOf(r)).filter(named), ["manual", "single", "gone"]).toSorted(usableFirst)
  const profiles = withHeld(lists.filter((l) => l.kind === "feed" && l.holds.kind === "profile").flatMap((l) => pickable(l)).map((r) => rowOf(r)).filter(named), ["profile"])
  /* Matched by name alone, since a bundle holds thousands: only the tags listed are made into rows. */
  const offered = bundles.flatMap((list, i) => {
    const catalog = catalogs[i]?.data
    const live = new Set(pickable(list).map((r) => r.slice))
    /* A tag the bundle dropped, frozen on its last snapshot, is offered no more, as `pickable` leaves it out. */
    const tags = catalog ? catalog.tags.flatMap((t) => (t.failure === null ? [{ name: t.name, holds: t }] : [])) : [...live].map((name) => ({ name, holds: null }))
    return tags.filter((t) => (q === "" ? live.has(t.name) : `${list.name}:${t.name}`.toLowerCase().includes(q)))
      .map(({ name, holds }) => ({ ref: { source: list.id, slice: name }, holds }))
  })
  /* Tags past the most listed give way, never the rule's own. */
  const own = new Set(rule.refs.map(refKey))
  const tags = withHeld(offered.filter((t, i) => i < MOST_TAGS || own.has(refKey(t.ref))).map(({ ref, holds }) => rowOf(ref, holds ? countWords(holds) : undefined)), ["tag"])
  const custom = itemsOf(rule, lists).filter((item): item is Entry => item.ref === null && (q === "" || item.label.toLowerCase().includes(q)))
  const loadingTags = q !== "" && catalogs.some((c) => c.isFetching)

  const one = splitEntries(text).length === 1 ? parseEntry(text) : null
  const word = one?.kind === "fault" && one.fault === "invalid"
  /* A word that is no entry may still name a tag of a bundle not read yet, so nothing is said of it until every one is. */
  const unsure = word && catalogs.some((c) => c.data === undefined)
  /* One that names a list or a tag is a search, so Add isn't offered for it. */
  const searching = word && plain.length + tags.length + profiles.length > 0
  const typed = q === "" || unsure || searching ? null : adding(text, rule.inline)
  /* Typed entries the rule already holds, every one: nothing to add, and the text stays as typed. */
  const already = typed !== null && typed.add.length === 0 && typed.refused === null
  const addMeta = one === null
    ? t("rule.thisRuleOnly")
    : one.kind === "fault"
      ? FAULT_WORDS[one.fault]
      : t("rule.kindThisRuleOnly", { kind: entryKind(one.at) })

  const type = (next: string) => {
    setText(next)
    setRefused(null)
    setArmed(null)
    setHighlight(next.trim() === "" ? "" : "add")
  }
  const addText = (from = text) => {
    if (locked) return
    const { add, left, refused: why } = adding(from, rule.inline)
    if (add.length === 0 && why === null && splitEntries(from).length > 0) { setRefused(t("rule.alreadyInRule")); return }
    if (add.length > 0) onChange({ inline: [...rule.inline, ...add] })
    setText(left.join(", "))
    setRefused(why)
    setArmed(null)
    setHighlight(left.length > 0 ? "add" : "")
  }
  const confirmMove = (row: Row, fromIndex: number) => {
    if (locked || !onMoveRef) return
    setArmed(null)
    onMoveRef(row.ref, fromIndex)
    setText("")
    setRefused(null)
    setHighlight(row.value)
  }

  /* A tick puts a ref in the rule, takes it out, or arms an inline confirmation before moving it from another rule in the draft. */
  const pick = (row: Row) => {
    if (locked) return
    if (row.held?.kind === "here") {
      setArmed(null)
      onChange({ refs: rule.refs.filter((r) => refKey(r) !== refKey(row.ref)) })
    } else if (row.held === null && !row.full) {
      setArmed(null)
      onChange({ refs: [...rule.refs, row.ref] })
    } else if (row.held?.kind === "elsewhere" && !row.full && onMoveRef) {
      if (armed !== row.value) {
        setArmed(row.value)
        setHighlight(row.value)
        return
      }
      confirmMove(row, row.held.n - 1)
      return
    } else return
    setText("")
    setRefused(null)
    setHighlight(row.value)
  }

  /* A tick on an entry of the rule's own takes it out; the highlight stays where it was, on the entry after it, else the one before. */
  const untick = (item: Entry) => {
    if (locked) return
    onChange(withoutItem(rule, item))
    const next = custom.filter((c) => c.at !== item.at)
    const stay = next.find((c) => c.at > item.at) ?? next.at(-1)
    setHighlight(stay ? `in:${stay.at > item.at ? stay.at - 1 : stay.at}` : "")
  }

  const group = (heading: string, rows: Row[]) => rows.length > 0 && (
    <CommandGroup heading={heading}>
      {rows.map((row) => {
        const here = row.held?.kind === "here"
        const elsewhere = row.held?.kind === "elsewhere" ? row.held : null
        const canMove = elsewhere !== null && !row.full && onMoveRef !== undefined
        const isArmed = armed === row.value && elsewhere !== null
        const aside = isArmed ? (
          <span ref={inSight} className="-my-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Quiet>{t("rule.moveFromRule", { n: elsewhere.n })}</Quiet>
            <span className="flex gap-1.5">
              <Button type="button" size="xs" variant="outline"
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
                onClick={(e) => { e.stopPropagation(); setArmed(null) }}>
                {t("commit.cancel")}
              </Button>
              <Button type="button" size="xs"
                onMouseDown={(e) => { e.preventDefault(); e.stopPropagation() }}
                onClick={(e) => { e.stopPropagation(); confirmMove(row, elsewhere.n - 1) }}>
                {t("rule.move")}
              </Button>
            </span>
          </span>
        ) : (
          <span className={cn("tabular-nums", row.tone ? TONE_TEXT[row.tone] : "text-muted-foreground")}>{row.full && row.held === null ? t("rule.refsLimit", { max: refRoom([]) }) : row.meta}</span>
        )
        return (
          <PickerItem key={row.value} value={row.value} checked={here} lead={<EntityMark kind={rulesetKind(row.kind)} />}
            data-ref={here ? refKey(row.ref) : undefined} data-lit={row.lit ?? undefined} className={cn(row.lit && LIT_ROW[row.lit])}
            disabled={locked || (!here && (row.full || (row.held !== null && !canMove)))} onSelect={() => pick(row)}
            wraps aside={aside}>
            <span className={cn(row.kind !== "manual" && row.ref.slice !== "" && "font-mono text-2xs tracking-tight")}>{row.label}</span>
          </PickerItem>
        )
      })}
    </CommandGroup>
  )
  return (
    <PopoverContent ref={content} aria-label={name} align="start" className="w-[min(max(var(--radix-popover-trigger-width),32rem),calc(100vw-2rem))] gap-0 overflow-hidden p-0"
      onOpenAutoFocus={(e) => { e.preventDefault(); takeKeys(content.current) }}
      onEscapeKeyDown={(e) => { if (armed !== null) { e.preventDefault(); setArmed(null) } }}
      onKeyDown={menuKeyHandOff(text, type)} {...MAKES_WAY} {...CLOSING_TAKES_NOTHING}>
      <Menu label={name} shouldFilter={false} loop highlighted={highlight} onHighlight={(v) => { setHighlight(v); if (armed !== null && v !== "" && v !== armed) setArmed(null) }} onType={(c) => type(text + c)} className="min-h-0 flex-1">
        <div data-part="smart-input" className="shrink-0"
          onKeyDown={(e) => {
            /* Enter adds what is typed unless the highlight is on a list to tick, so a refused entry says why under the field. */
            if (e.key === "Enter" && text.trim() !== "" && (highlight === "add" || highlight === "")) { e.preventDefault(); e.stopPropagation(); if (!unsure) addText() }
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text")
            if (!pasted.includes(",") && splitEntries(pasted).length < 2) return
            e.preventDefault()
            addText(pasted)
          }}>
          <ListSearch value={text} onValueChange={type} label={name} placeholder={t("rule.searchPlaceholder")} />
        </div>
        {refused !== null && <FieldError className="shrink-0 px-2.5 pt-1 text-2xs leading-tight [overflow-wrap:anywhere]">{refused}</FieldError>}
        {bundles.map((bundle) => <FailedTags key={bundle.id} bundle={bundle} />)}
        <CommandList label={t("rule.listLabel", { n })} className="mt-1 max-h-none min-h-0 flex-1 px-1">
          {typed !== null && (
            <PickerItem value="add" lead={<PlusIcon aria-hidden className="text-muted-foreground" />} disabled={locked || typed.add.length === 0} onSelect={() => addText()}
              wraps aside={!already && <span className={one?.kind === "fault" ? TONE_TEXT.bad : "text-muted-foreground"}>{typed.add.length === 0 && typed.refused && one === null ? typed.refused : addMeta}</span>}>
              {/* The field above holds what is typed, however long, so it alone is cut. */}
              <span className="max-w-full truncate">
                {already ? t("rule.alreadyInRule") : typed.add.length > 1 ? t("rule.addNEntries", { n: typed.add.length }) : <>{t("rule.addOne")}<span className="font-mono text-2xs">{text.trim()}</span></>}
              </span>
            </PickerItem>
          )}
          {group(t("rule.group.rulesets"), plain)}
          {group(t("rule.group.bundleTags"), tags)}
          {offered.length > MOST_TAGS && <Quiet className="block px-3.5 py-1.5">{t("lists.showingOf", { shown: MOST_TAGS, total: count(offered.length) })}</Quiet>}
          {loadingTags && tags.length === 0 && <Quiet className="block px-2.5 py-1.5">{t("lists.loadingTags")}</Quiet>}
          {group(t("rule.group.profiles"), profiles)}
          {custom.length > 0 && (
            <CommandGroup heading={t("rule.group.custom")}>
              {custom.map((item) => {
                const entry = rule.inline[item.at] ?? item.label
                const typedAs = parseEntry(entry)
                const fault = verdict?.faults.get(item.at) ?? null
                const bad = pinnedOn(item, pin) ?? (fault ? FAULT_WORDS[fault] : typedAs.kind === "fault" ? FAULT_WORDS[typedAs.fault] : null)
                const shown = litOf(item, verdict, lit)
                return (
                  <PickerItem key={item.key} value={`in:${item.at}`} checked data-entry={item.label} data-lit={shown ?? undefined}
                    className={cn(shown && LIT_ROW[shown], bad && !shown && "ring-destructive/45 ring-1 ring-inset")} disabled={locked} onSelect={() => untick(item)}
                    wraps aside={<span className={bad ? TONE_TEXT.bad : "text-muted-foreground"}>{bad ?? entryKind(entry)}</span>}>
                    <span className="font-mono text-2xs tracking-tight"><Found text={item.label} query={words} /></span>
                  </PickerItem>
                )
              })}
            </CommandGroup>
          )}
        </CommandList>
        <Quiet className="mt-1 block shrink-0 border-t px-2.5 py-1.5">{t("rule.pasteHint")}</Quiet>
      </Menu>
    </PopoverContent>
  )
}

/** How a destination test lit an item of the rule: in the winning rule, or in one a rule above shadows. */
export function litOf(item: Item, verdict: RuleVerdict | null, lit: Lit): Lit {
  if (verdict === null || lit === null) return null
  const on = item.ref !== null ? verdict.refs.has(refKey(item.ref)) : verdict.inline.has(item.at)
  return on ? lit : null
}

/** The refusal the daemon pinned to one item of the rule, by its words. */
export function pinnedOn(item: Item, pin: Pin | null): string | null {
  if (pin === null) return null
  if (item.ref !== null) return pin.ref !== undefined && pin.ref.source === item.ref.source && pin.ref.slice === item.ref.slice ? pin.words : null
  return pin.entryIndex === item.at ? pin.words : null
}
