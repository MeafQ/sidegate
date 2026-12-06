/* Every reference to another thing the app keeps, drawn one way: a pool, a route, a ruleset or a client, by the one mark each has,
 * leading to its own page; and what takes a pool, a route, a ruleset or a server, its Used by run.
 *
 * Slots: `EntityMark` [mark]; `EntityIcon` a kind's icon on a control; a reference's link [mark · name · rule N] [(reverts)]; `UsedBy` ["Used by"] [link · link · link].
 * Variant predicate: a route's mark in a Used by run stays muted, its own page and its row carrying its trouble; a destination test's route takes the ink where its rule wins,
 * and stays muted where a rule before it does; a run with no label and nothing in it is a muted dash, as a table's empty cell.
 * Worst-case fit: a run wraps between its links, never inside one, a `·` between two on a line and none at a line's start or end; a
 * long name cuts inside its link, its whole name its title; under a finger a link's hit area is 44px (`TextLink`'s `tap`); in a
 * table's cell (`dense`) a fine pointer's link is a line of text tall. */
import type { ReactNode } from "react"
import { Link } from "react-router"
import { ArrowRightIcon, LayersIcon, ListIcon, PackageIcon, RssIcon, ServerIcon, SplitIcon, TagIcon, type LucideIcon } from "lucide-react"
import { LinkWords, TextLink } from "@/components/card"
import { DotMark, Quiet, TONE_TEXT } from "@/components/status"
import type { ListKind, RefKind } from "@/lib/lists"
import { carryUses, exitAt, revealing, routeAt, ruleAt, ruleWordsOf, SINGLE_SERVER, usageWords, type Carry, type PoolKind, type Use } from "@/lib/slots"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** Each kind of thing's one mark: a pool's by where its servers come from, a route's split, and a ruleset's by what it holds. */
const ICON = {
  group: LayersIcon, remote: RssIcon, manual: ServerIcon, all: ServerIcon,
  route: SplitIcon,
  list: ListIcon, feed: RssIcon, tag: TagIcon, profile: PackageIcon,
} as const satisfies Record<PoolKind | "route" | "list" | "feed" | "tag" | "profile", LucideIcon>

type EntityKind = keyof typeof ICON

/** A ruleset's mark by its kind, or by the kind a rule's ref to it has: pasted, a single feed, a bundle's tag or a profile. */
const RULESET = { manual: "list", single: "feed", geosite: "tag", geoip: "tag", tag: "tag", profile: "profile", gone: "list" } as const satisfies Record<ListKind | RefKind, EntityKind>
export const rulesetKind = (kind: ListKind | RefKind): EntityKind => RULESET[kind]

/** A kind's icon where a control or a sign draws it, sized and inked by what holds it: a sidebar's entry, a menu's item, a button, an
 * empty page's sign. Its words say what it is, so it is not heard. */
export function EntityIcon({ kind, className }: { kind: EntityKind; className?: string }) {
  const Icon = ICON[kind]
  return <Icon aria-hidden className={className} />
}

/** A thing's mark before its name, muted, or in its trouble's colour where it has one. Its name says what it is, so it is not heard. */
export function EntityMark({ kind, tone = null, className }: { kind: EntityKind; tone?: Tone | null; className?: string }) {
  const Icon = ICON[kind]
  return <Icon aria-hidden data-entity={kind} data-trouble={tone ?? undefined} className={cn("size-3.5 shrink-0", tone ? TONE_TEXT[tone] : "text-muted-foreground", className)} />
}

const LINK = "max-w-full min-w-0 gap-1.5"

/** How a link's name fits a run narrower than it: cut, its whole name its title, or, where a column's names must be read whole
 * (`wrap`), wrapped between its words. */
const nameFit = (wrap: boolean) => (wrap ? "min-w-0 whitespace-normal break-words" : "min-w-0 truncate")

/** A reference as its link: its mark, then its name, the whole of it its title. A client that reverts says so after its link; a
 * route's rule after its name, in the link, which its accessible name says as its title does. A pool with no page of its own is
 * its words. `onFollow` hears a press, as a dialog that closes on one. */
export function UseLink({ use, wrap = false, onFollow, className }: { use: Use; wrap?: boolean; onFollow?: () => void; className?: string }) {
  switch (use.kind) {
    case "client": return (
      <>
        <TextLink asChild className={cn(LINK, className)}>
          <Link to="/" state={revealing(use.id)} onClick={onFollow} title={use.reverts ? `${use.name} reverts to this after its timed switch` : use.name}>
            <DotMark look={use.dot} decorative />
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
            <EntityMark kind="route" />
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

/** Links that wrap inline, a `·` between two that share a line and none at a line's start or end: "Home · Work". Each item draws its
 * dot in the 16px before it, and the run starts 16px to the left, past the 4px its clip keeps for a focus ring, so the dot that would
 * start a line is always cut, at any text size. It is moved, not pulled by a margin, so a run as wide as its words, as a line of
 * words beside a mark, still holds them on one line. It clips sideways only, so a link's 44px hit area under a finger stays whole above
 * and below it. Under a finger wrapped lines stand 10px apart: a 28px link's hit area reaches 8px past it, short of the next line's
 * link, so no press lands on a neighbour. The dot is drawn, not text, so a copy, a find on the page and a screen reader meet the
 * names alone. A table's cell is `dense`: each link keeps its 24px minimum target height while trimming vertical gaps and separator
 * width so typical single-route cells stay on one 41px line and never drop below WCAG 2.5.8 target height when they wrap. */
export function UseRun({ uses, wrap = false, dense = false, onFollow, className }: { uses: readonly Use[]; wrap?: boolean; dense?: boolean; onFollow?: () => void; className?: string }) {
  return (
    <span data-slot="use-run" data-inline-links className={cn("-mx-1 block max-w-full min-w-0 overflow-x-clip px-1", dense && "-my-1.5 pointer-coarse:my-0", className)}>
      <span className={cn(dense ? DENSE_SHIFT : RUN_SHIFT, "items-center pointer-coarse:gap-y-2.5", dense ? "gap-y-0" : "gap-y-1")}>
        {uses.map((use, i) => (
          <span key={usageKey(use, i)} data-inline-item data-use={use.kind} className={cn("inline-flex max-w-full min-w-0 items-center", dense ? DENSE_DOT : RUN_DOT)}>
            <UseLink use={use} wrap={wrap} onFollow={onFollow} />
          </span>
        ))}
      </span>
    </span>
  )
}

/** A name in a run of words: a short one whole on its line, a long one wrapping between its words, `glued` on its last word's line. */
function RunName({ name, glued }: { name: string; glued?: ReactNode }) {
  const cut = name.length <= 14 ? 0 : name.lastIndexOf(" ") + 1
  if (cut === 0 && glued === undefined) return <span className="whitespace-nowrap">{name}</span>
  return <>{name.slice(0, cut)}<span className="whitespace-nowrap">{name.slice(cut)}{glued}</span></>
}

/** A run's names as words, inside one control of their own, as a table's Used by button draws its first clients: each after its
 * mark, wrapping as a run's links do, a `·` only between two on a line. A name moves to the next line whole, and only one wider than
 * the run wraps, between its words. `end`, a chevron, follows the last name's last word on its line, or with `more` the count of
 * the rest before it, which may take a line of its own: neither stands past the run's edge. Its words are the control's to say, so
 * it is not heard, yet its text holds a space between names so the label contains what it shows (WCAG 2.5.3). */
export function NameRun({ names, more, end }: { names: readonly { key: string; mark: ReactNode; name: string }[]; more: number; end: ReactNode }) {
  return (
    <span aria-hidden data-inline-links className="block overflow-x-clip">
      <span className={cn(RUN_SHIFT, "items-baseline")}>
        {names.map(({ key, mark, name }, i) => {
          const last = i === names.length - 1
          return (
            <span key={key} data-inline-item className={cn("flex max-w-full min-w-0 items-baseline", RUN_DOT)}>
              <span className="min-w-0 break-words">
                <span className="mr-1 inline-flex align-middle">{mark}</span>
                <RunName name={name} glued={last && more === 0 ? end : undefined} />
                {last && more > 0 && <> <span className="whitespace-nowrap"><Quiet className="tabular-nums">+{more}</Quiet>{end}</span></>}
                {!last && " "}
              </span>
            </span>
          )
        })}
      </span>
    </span>
  )
}

/** "Used by" before a run, as tall as a link so it stands level with the run's first line. */
const UsedByLabel = () => <span className="flex min-h-6 shrink-0 items-center pointer-coarse:min-h-7">Used by</span>

/** What takes a thing, the app's one Used by: "Used by" and its run under a heading or in a card (`labelled`), else the run alone, as
 * a table's cell is, a muted dash while nothing takes it. Labelled and empty, nothing. Under a finger a labelled run stands clear of
 * the controls above it. */
export function UsedBy({ uses, labelled = false, wrap = false, dense = false, onFollow, className }: { uses: readonly Use[]; labelled?: boolean; wrap?: boolean; dense?: boolean; onFollow?: () => void; className?: string }) {
  if (uses.length === 0) return labelled ? null : <Quiet>—</Quiet>
  if (!labelled) return <UseRun uses={uses} wrap={wrap} dense={dense} onFollow={onFollow} className={className} />
  return (
    <div data-slot="used-by" className={cn("text-muted-foreground flex min-w-0 items-start gap-x-2 pointer-coarse:pt-1.5", className)}>
      <UsedByLabel />
      <UseRun uses={uses} wrap={wrap} onFollow={onFollow} className="flex-1" />
    </div>
  )
}

/** One live carry on a server: its client and route (or pool), followed inline by `→ pool` when a route goes through a pool
 * (or `→ Single server` when pinned directly), wrapping cleanly only if space runs out. */
export function CarryLine({ carry, onFollow }: { carry: Carry; onFollow?: () => void }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      {/* `UseRun` shifts its clipped dot left by 1rem, leaving 1rem of trailing overhang; trim it before `→`. */}
      <UsedBy uses={carryUses(carry)} wrap onFollow={onFollow} className={carry.how?.kind === "route" ? "-mr-4" : undefined} />
      {carry.how?.kind === "route" && (
        <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <ArrowRightIcon aria-hidden className="text-muted-foreground/60 size-3 shrink-0" />
          {carry.via ? <UseLink use={carry.via} onFollow={onFollow} /> : <Quiet>{SINGLE_SERVER}</Quiet>}
        </span>
      )}
    </span>
  )
}
