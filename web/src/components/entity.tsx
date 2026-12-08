/* Every reference to another thing the app keeps, drawn one way: a pool, a route, a ruleset or a client, by the one mark each has,
 * leading to its own page; and what takes a pool, a route, a ruleset or a server, its Used by run.
 *
 * Slots: `EntityMark` [mark]; `EntityIcon` a kind's icon on a control; a reference's link [mark · name · rule N] [(reverts)]; `UsedBy` ["Used by"] [link · link · link].
 * Variant predicate: a route's mark in a Used by run carries its top-right corner dot when the route (or that specific rule) has trouble; a destination test's route takes the ink where its rule wins,
 * and stays muted where a rule before it does; a run with no label and nothing in it is a muted dash, as a table's empty cell.
 * Worst-case fit: a run wraps between its links, never inside one, a `·` between two on a line and none at a line's start or end; a
 * long name cuts inside its link, its whole name its title; under a finger a link's hit area is 44px (`TextLink`'s `tap`); in a
 * table's cell (`dense`) a fine pointer's link is a line of text tall. */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, LayersIcon, LayoutDashboardIcon, ListIcon, ListTreeIcon, PackageIcon, RssIcon, ServerIcon, SplitIcon, TagIcon, type LucideIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { LinkWords, TextLink } from "@/components/card"
import { DotMark, Quiet } from "@/components/status"
import type { ListKind, RefKind } from "@/lib/lists"
import { exitAt, revealing, routeAt, ruleAt, ruleWordsOf, usageWords, type CarryGroup, type PoolKind, type Use } from "@/lib/slots"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** Each kind of thing's one mark: a pool's by where its servers come from, a route's split, a ruleset's by what it holds, and
 * the nav's top-level Dashboard and Rulesets icons. */
const ICON = {
  dashboard: LayoutDashboardIcon,
  group: LayersIcon, remote: RssIcon, manual: ServerIcon, all: ServerIcon,
  route: SplitIcon,
  rulesets: ListTreeIcon,
  list: ListIcon, feed: RssIcon, tag: TagIcon, profile: PackageIcon,
} as const satisfies Record<PoolKind | "dashboard" | "route" | "rulesets" | "list" | "feed" | "tag" | "profile", LucideIcon>

type EntityKind = keyof typeof ICON

/** The surface behind a badged icon, so its corner status dot's cutout ring matches the background in both themes. */
export type BadgeSurface = "page" | "sidebar" | "popover" | "card"

const SURFACE_RING: Record<BadgeSurface, string> = {
  page: "ring-background",
  sidebar: "ring-sidebar",
  popover: "ring-popover",
  card: "ring-card",
}

const TONE_DOT: Record<Tone, string> = {
  warn: "bg-warning",
  bad: "bg-destructive",
}

/** A ruleset's mark by its kind, or by the kind a rule's ref to it has: pasted, a single feed, a bundle's tag or a profile. */
const RULESET = { manual: "list", single: "feed", geosite: "tag", geoip: "tag", tag: "tag", profile: "profile", gone: "list" } as const satisfies Record<ListKind | RefKind, EntityKind>
export const rulesetKind = (kind: ListKind | RefKind): EntityKind => RULESET[kind]

/** A kind's icon where a control or a sign draws it, sized and inked neutrally by what holds it: a sidebar's entry, a menu's item,
 * a button, an empty page's sign. When `tone` is set, a small corner status dot reports health without tinting the object icon. */
export function EntityIcon({ kind, tone = null, surface = "page", className }: { kind: EntityKind; tone?: Tone | null; surface?: BadgeSurface; className?: string }) {
  const Icon = ICON[kind]
  if (tone === null) return <Icon aria-hidden className={className} />
  return (
    <span data-entity={kind} data-trouble={tone} className="relative inline-flex shrink-0 items-center justify-center">
      <Icon aria-hidden className={className} />
      <span data-slot="status-dot" data-tone={tone} aria-hidden className={cn("pointer-events-none absolute -top-0.5 -right-0.5 size-[7px] rounded-full ring-[1.5px]", TONE_DOT[tone], SURFACE_RING[surface])} />
    </span>
  )
}

/** A thing's mark before its name: neutral object icon, with a small corner status dot when in trouble. Its name says what it is,
 * so it is not heard. */
export function EntityMark({ kind, tone = null, surface = "page", className }: { kind: EntityKind; tone?: Tone | null; surface?: BadgeSurface; className?: string }) {
  const Icon = ICON[kind]
  if (tone === null) return <Icon aria-hidden data-entity={kind} className={cn("text-muted-foreground size-3.5 shrink-0", className)} />
  return (
    <span data-entity={kind} data-trouble={tone} className="relative inline-flex shrink-0 items-center justify-center">
      <Icon aria-hidden className={cn("text-muted-foreground size-3.5 shrink-0", className)} />
      <span data-slot="status-dot" data-tone={tone} aria-hidden className={cn("pointer-events-none absolute -top-0.5 -right-0.5 size-[7px] rounded-full ring-[1.5px]", TONE_DOT[tone], SURFACE_RING[surface])} />
    </span>
  )
}

const LINK = "max-w-full min-w-0 gap-1.5"

/** How a link's name fits a run narrower than it: cut, its whole name its title, or, where a column's names must be read whole
 * (`wrap`), wrapped between its words. */
const nameFit = (wrap: boolean) => (wrap ? "min-w-0 whitespace-normal break-words" : "min-w-0 truncate")

/** A reference as its link: its mark, then its name, the whole of it its title. A client that reverts says so after its link; a
 * route's rule after its name, in the link, which its accessible name says as its title does. A pool with no page of its own is
 * its words. `onFollow` hears a press, as a dialog that closes on one. */
export function UseLink({ use, wrap = false, aligned = false, surface = "page", onFollow, className }: { use: Use; wrap?: boolean; aligned?: boolean; surface?: BadgeSurface; onFollow?: () => void; className?: string }) {
  switch (use.kind) {
    case "client": return (
      <>
        <TextLink asChild className={cn(LINK, className)}>
          <Link to="/" state={revealing(use.id)} onClick={onFollow} title={use.reverts ? `${use.name} reverts to this after its timed switch` : use.name}>
            {aligned ? <span className="inline-flex size-3.5 shrink-0 items-center justify-center"><DotMark look={use.dot} decorative /></span> : <DotMark look={use.dot} decorative />}
            <LinkWords className={nameFit(wrap)}>{use.name}</LinkWords>
          </Link>
        </TextLink>
        {use.reverts && <span className="ml-1.5 shrink-0">(reverts)</span>}
      </>
    )
    case "route": {
      const { rule = null, wins } = use
      return (
        <TextLink asChild data-wins={wins || undefined} className={cn(LINK, wins === true && "font-medium", wins === false && "text-muted-foreground", className)}>
          <Link to={use.to ?? (rule?.n ? ruleAt(use.id, rule.id) : routeAt(use.id))} state={{ inApp: true }} onClick={onFollow} title={usageWords(use)} aria-label={rule ? usageWords(use) : undefined}>
            <EntityMark kind="route" tone={use.tone} surface={surface} />
            <LinkWords className={nameFit(wrap)}>{use.name}</LinkWords>
            {rule && " "}
            {rule && <span className="text-muted-foreground shrink-0 whitespace-nowrap tabular-nums">{rule.n === null ? `· ${ruleWordsOf(rule)}` : ruleWordsOf(rule)}</span>}
          </Link>
        </TextLink>
      )
    }
    case "pool": {
      const to = exitAt(use.exit)
      const mark = use.pool !== null && <EntityMark kind={use.pool} />
      if (to === null) return <span className={cn("inline-flex max-w-full min-w-0 items-center gap-1.5", className)} title={use.name}>{mark}<span className={nameFit(wrap)}>{use.name}</span></span>
      return (
        <TextLink asChild className={cn(LINK, className)}>
          <Link to={to} onClick={onFollow} title={use.name}>{mark}<LinkWords className={nameFit(wrap)}>{use.name}</LinkWords></Link>
        </TextLink>
      )
    }
  }
}

const usageKey = (use: Use, i: number): string => `${i}:${use.kind}:${use.kind === "pool" ? JSON.stringify(use.exit) : use.id}`

/** An item's dot in a run that wraps: drawn in the 16px before the item (12px in dense table cells), and cut where the item starts a line. */
const RUN_DOT = "before:text-muted-foreground before:inline-flex before:w-4 before:shrink-0 before:justify-center before:content-['·'_/_'']"
const DENSE_DOT = "before:text-muted-foreground before:inline-flex before:w-3 before:shrink-0 before:justify-center before:content-['·'_/_'']"
/** A run's items, moved left inside a sideways clip, so the dot before the item that starts a line is always cut. */
const RUN_SHIFT = "relative -left-4 flex w-[calc(100%+1rem)] flex-wrap"
const DENSE_SHIFT = "relative -left-3 flex w-[calc(100%+0.75rem)] flex-wrap"

/** Shared trigger styling for collapsed `Used by` popovers (`UsedBy` and `UsedByCell`): subtle outlined surface so expandable
 * popover triggers read clearly apart from underlined direct navigation links at rest and on hover. */
export const USED_BY_MORE_TRIGGER = "border-border/60 bg-muted/25 hover:border-border hover:bg-muted/60 text-foreground focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 tap rounded-md border px-2 py-0.5 text-left transition-colors outline-none"

/** A use's mark alone, for compact single-line summaries inside collapsed `UsedBy` and `UsedByCell` triggers. */
export function UseMark({ use, aligned = true, surface = "page" }: { use: Use; aligned?: boolean; surface?: BadgeSurface }) {
  switch (use.kind) {
    case "client": return aligned ? <span className="inline-flex size-3.5 shrink-0 items-center justify-center"><DotMark look={use.dot} decorative /></span> : <DotMark look={use.dot} decorative />
    case "route": return <EntityMark kind="route" tone={use.tone} surface={surface} />
    case "pool": return use.pool !== null ? <EntityMark kind={use.pool} /> : null
  }
}

/** Links that run inline, a `·` between two that share a line and none at a line's start or end: "Home · Work". Each item draws its
 * dot in the 16px before it, and the run starts 16px to the left, past the 4px its clip keeps for a focus ring, so the dot that would
 * start a line is always cut, at any text size. With `singleLine`, items stay on one horizontal line without wrapping (used when
 * `SingleLineUseRun` has verified every item fits, or for a single link that truncates cleanly). */
export function UseRun({ uses, wrap = false, dense = false, aligned = false, singleLine = false, surface = "page", onFollow, className }: {
  uses: readonly Use[]; wrap?: boolean; dense?: boolean; aligned?: boolean; singleLine?: boolean; surface?: BadgeSurface; onFollow?: () => void; className?: string
}) {
  return (
    <span data-slot="use-run" data-inline-links className={cn("-mx-1 block max-w-full min-w-0 overflow-x-clip px-1", dense && !singleLine && "-my-1.5 pointer-coarse:my-0", className)}>
      <span className={cn(dense ? DENSE_SHIFT : RUN_SHIFT, "items-center", singleLine ? "flex-nowrap" : ["pointer-coarse:gap-y-2.5", dense ? "gap-y-0" : "gap-y-1"])}>
        {uses.map((use, i) => (
          <span key={usageKey(use, i)} data-inline-item data-use={use.kind} className={cn("inline-flex max-w-full min-w-0 items-center", singleLine && uses.length > 1 && "shrink-0", dense ? DENSE_DOT : RUN_DOT)}>
            <UseLink use={use} wrap={wrap} aligned={aligned} surface={surface} onFollow={onFollow} />
          </span>
        ))}
      </span>
    </span>
  )
}

/** A name in a run of words: a short one whole on its line, a long one wrapping between its words. */
function RunName({ name }: { name: string }) {
  const cut = name.length <= 14 ? 0 : name.lastIndexOf(" ") + 1
  if (cut === 0) return <span className="whitespace-nowrap">{name}</span>
  return <>{name.slice(0, cut)}<span className="whitespace-nowrap">{name.slice(cut)}</span></>
}

/** A run's names as words, inside an expandable Used by button: each item after its mark with the same vertical rhythm as direct
 * links, wrapping between items (`·` between two on the same line), and `+N` + chevron vertically centred on the right. */
export function NameRun({ names, more, end }: { names: readonly { key: string; mark: ReactNode; name: string }[]; more: number; end: ReactNode }) {
  return (
    <span aria-hidden className="flex min-w-0 flex-1 items-center gap-2">
      <span data-inline-links className="block min-w-0 flex-1 overflow-x-clip">
        <span className={cn(RUN_SHIFT, "items-center gap-y-1")}>
          {names.map(({ key, mark, name }, i) => {
            const last = i === names.length - 1
            return (
              <span key={key} data-inline-item className={cn("inline-flex max-w-full min-w-0 items-center", RUN_DOT)}>
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {mark}
                  <span className="min-w-0 break-words"><RunName name={name} />{!last && " "}</span>
                </span>
              </span>
            )
          })}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1 self-center whitespace-nowrap">
        {more > 0 && <span data-inline-item><Quiet className="tabular-nums">+{more}</Quiet></span>}
        {end}
      </span>
    </span>
  )
}

/** Collapsed `Used by` popover button matching `UsedByCell`'s chrome: shows the leading items that fit on one line plus `+N ⌄`,
 * and opens a vertical popover of every clickable `UseLink`. */
function UsedByMore({ uses, lead, more, dense, open, onOpenChange, onFollow }: {
  uses: readonly Use[]; lead: readonly Use[]; more: number; dense: boolean; open: boolean; onOpenChange: (open: boolean) => void; onFollow?: () => void
}) {
  const visible = `${lead.map(usageWords).join(" ")} +${more}`
  const label = `Used by ${visible}: ${uses.map(usageWords).join(", ")}`
  return (
    <span className="flex max-w-full min-w-0" onClick={(e) => e.stopPropagation()}>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button type="button" data-slot="used-by-more" aria-label={label}
            className={cn(USED_BY_MORE_TRIGGER, "inline-flex min-h-6 max-w-full min-w-0 items-center pointer-coarse:min-h-7")}>
            <span aria-hidden data-inline-links className="flex min-w-0 items-center">
              {lead.map((u, i) => (
                <span key={usageKey(u, i)} data-inline-item data-use={u.kind}
                  className={cn("inline-flex min-w-0 items-center", i === 0 ? "shrink" : "shrink-0", i > 0 && (dense ? DENSE_DOT : RUN_DOT))}>
                  <span className={cn("inline-flex min-w-0 items-center gap-1.5", u.kind === "route" && u.wins === true && "font-medium", u.kind === "route" && u.wins === false && "text-muted-foreground")}>
                    <UseMark use={u} aligned={false} />
                    <span className="min-w-0 truncate">{u.name}</span>
                    {u.kind === "route" && u.rule && <span className="text-muted-foreground shrink-0 whitespace-nowrap tabular-nums">{u.rule.n === null ? `· ${ruleWordsOf(u.rule)}` : ruleWordsOf(u.rule)}</span>}
                    {u.kind === "client" && u.reverts && <span className="text-muted-foreground shrink-0">(reverts)</span>}
                  </span>
                  {i < lead.length - 1 && " "}
                </span>
              ))}
              <span className="ml-1 inline-flex shrink-0 items-center whitespace-nowrap">
                <Quiet className="tabular-nums">+{more}</Quiet>
                <ChevronDownIcon aria-hidden className="text-muted-foreground ml-1 size-3 shrink-0" />
              </span>
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label={`Used by ${uses.length}`} className="w-auto max-w-[min(28rem,calc(100vw-2rem))] gap-1.5">
          <ul className="flex min-w-0 flex-col gap-1.5 pointer-coarse:gap-2.5">
            {uses.map((u, i) => (
              <li key={usageKey(u, i)} className="min-w-0">
                <UseLink use={u} wrap aligned surface="popover" onFollow={() => { onOpenChange(false); onFollow?.() }} />
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </span>
  )
}

/** Measures how many leading `uses` fit on one line inside `box` using a transient probe that inherits the box's exact font,
 * rem scale, and icon/gap metrics, leaving zero extra DOM nodes behind after measurement. */
function measureSingleLineFit(box: HTMLElement, uses: readonly Use[], dense: boolean): number | null {
  const avail = box.getBoundingClientRect().width
  if (avail <= 0) return null
  const probe = document.createElement("span")
  probe.setAttribute("aria-hidden", "true")
  probe.style.cssText = "position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;white-space:nowrap;display:inline-flex;align-items:center;"
  const dot = document.createElement("span")
  dot.className = dense ? "inline-block shrink-0 w-3" : "inline-block shrink-0 w-4"
  probe.append(dot)
  const itemEls = uses.map((u) => {
    const el = document.createElement("span")
    el.className = "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
    const markSize = u.kind === "client" ? "size-2" : u.kind === "route" || u.pool !== null ? "size-3.5" : null
    if (markSize) {
      const m = document.createElement("span")
      m.className = `inline-block shrink-0 ${markSize}`
      el.append(m)
    }
    const name = document.createElement("span")
    if (u.kind === "route" && u.wins === true) name.className = "font-medium"
    name.textContent = u.name
    el.append(name)
    if (u.kind === "route" && u.rule) {
      const r = document.createElement("span")
      r.className = "shrink-0 whitespace-nowrap tabular-nums"
      r.textContent = u.rule.n === null ? `· ${ruleWordsOf(u.rule)}` : ruleWordsOf(u.rule)
      el.append(r)
    }
    if (u.kind === "client" && u.reverts) {
      const rev = document.createElement("span")
      rev.className = "shrink-0"
      rev.textContent = "(reverts)"
      el.append(rev)
    }
    probe.append(el)
    return el
  })
  const more = document.createElement("span")
  more.className = "ml-1 inline-flex shrink-0 items-center whitespace-nowrap tabular-nums"
  more.textContent = `+${uses.length}`
  const chev = document.createElement("span")
  chev.className = "ml-1 inline-block size-3 shrink-0"
  more.append(chev)
  probe.append(more)
  box.append(probe)
  try {
    const dotW = dot.getBoundingClientRect().width
    const moreW = more.getBoundingClientRect().width
    const widths = itemEls.map((el) => el.getBoundingClientRect().width)
    const total = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, widths.length - 1) * dotW
    if (total <= avail + 0.5) return uses.length
    let acc = 0
    let fit = 1
    for (let i = 0; i < widths.length - 1; i++) {
      const next = acc + (i > 0 ? dotW : 0) + (widths[i] as number)
      if (next + moreW <= avail + 0.5) {
        acc = next
        fit = i + 1
      } else {
        break
      }
    }
    return fit
  } finally {
    probe.remove()
  }
}

/** Adaptive single-line run: renders direct clickable links while all items fit on one line, and collapses into `UsedByMore`
 * whenever the run would otherwise wrap onto a second line. */
function SingleLineUseRun({ uses, dense = false, onFollow, className }: {
  uses: readonly Use[]; dense?: boolean; onFollow?: () => void; className?: string
}) {
  const host = useRef<HTMLSpanElement>(null)
  const [shown, setShown] = useState<number>(uses.length)
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    const box = host.current
    if (!box) return
    const compute = () => {
      const fit = measureSingleLineFit(box, uses, dense)
      if (fit !== null) setShown(fit)
    }
    compute()
    const ro = new ResizeObserver(compute)
    ro.observe(box)
    const stop = new AbortController()
    document.fonts?.ready.then(() => { if (!stop.signal.aborted) compute() })
    return () => { stop.abort(); ro.disconnect() }
  }, [uses, dense])

  const collapsed = shown < uses.length
  const lead = collapsed ? uses.slice(0, shown) : uses
  const rest = uses.length - lead.length

  return (
    <span ref={host} data-slot="used-by-fit" className={cn("relative block max-w-full min-w-0", className)}>
      {collapsed
        ? <UsedByMore uses={uses} lead={lead} more={rest} dense={dense} open={open} onOpenChange={setOpen} onFollow={onFollow} />
        : <UseRun uses={uses} dense={dense} singleLine onFollow={onFollow} />}
    </span>
  )
}

/** "Used by" before a run, as tall as a link so it stands level with the run's first line. */
const UsedByLabel = () => <span className="flex min-h-6 shrink-0 items-center pointer-coarse:min-h-7">Used by</span>

/** What takes a thing, the app's one Used by: "Used by" and its run under a heading or in a card (`labelled`), else the run alone, as
 * a table's cell is, a muted dash while nothing takes it. Labelled and empty, nothing. Unless `wrap` is set (inside already-expanded
 * popovers and details), runs stay on one line and automatically collapse into a `UsedByCell`-style `+N ⌄` popover when they would
 * wrap onto a second line. */
export function UsedBy({ uses, labelled = false, wrap = false, dense = false, onFollow, className }: { uses: readonly Use[]; labelled?: boolean; wrap?: boolean; dense?: boolean; onFollow?: () => void; className?: string }) {
  if (uses.length === 0) return labelled ? null : <Quiet>—</Quiet>
  const run = (fitClass?: string) => (
    !wrap && uses.length > 1
      ? <SingleLineUseRun uses={uses} dense={dense} onFollow={onFollow} className={fitClass} />
      : <UseRun uses={uses} wrap={wrap} dense={dense} singleLine={!wrap} onFollow={onFollow} className={fitClass} />
  )
  if (!labelled) return run(className)
  return (
    <div data-slot="used-by" className={cn("text-muted-foreground flex min-w-0 items-center gap-x-2", !dense && "pointer-coarse:pt-1.5", className)}>
      <UsedByLabel />
      {run("flex-1")}
    </div>
  )
}

/** Exit-grouped server `Used by` list (U1) shared by `UsedByCell`'s popover and `ServerDetails`: direct pins first, then pools
 * and sources naming the deduplicated routes or clients currently riding each exit on this server. */
export function CarryGroups({ groups, surface = "page", onFollow }: { groups: readonly CarryGroup[]; surface?: BadgeSurface; onFollow?: () => void }) {
  return (
    <ul data-slot="carries" className="flex min-w-0 flex-col divide-y">
      {groups.map((g) => (
        <li key={g.key} data-slot="carry" className="flex min-w-0 flex-col gap-1 py-1.5 first:pt-0 last:pb-0 pointer-coarse:gap-2.5 pointer-coarse:py-2.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <UseLink use={g.parent} wrap aligned surface={surface} onFollow={onFollow} className={g.through.length > 0 ? "font-medium" : undefined} />
            {g.through.length > 0 && <Quiet className="text-2xs pointer-coarse:text-xs">active for</Quiet>}
          </span>
          {g.through.length > 0 && (
            <span className="pl-5">
              <UseRun uses={g.through} wrap aligned surface={surface} onFollow={onFollow} />
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}
