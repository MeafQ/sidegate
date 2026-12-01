/* Rule lists' outline: the narrow column beside the inspector, the way to every rule list, bundle and profile, and to the
 * destination test pinned over them. A row reads; what it opens in the inspector acts.
 *
 * Slots: the pinned row [crosshair] [Test a destination / its answer] [× while it holds one]; a hairline; then each group under its
 * quiet label: an object row [kind] [name] [badges] [count] [› narrower than a row], its trouble under it, and under a bundle or
 * profile its lists on a rail, a note where it has none to show.
 * Variant predicate: three row grammars, never mixed: a group's label presses nothing, an object row and a rail row each open what
 * they name, and a rail's note presses nothing. A row's second line is its trouble alone, in its colour; what it is, where it comes
 * from and what uses it are the inspector's to say. Its › stands only where the inspector is pushed over the outline, under `@row`.
 * Worst-case fit: 15rem wide; a name truncates before its badges and count, its full name its title; a trouble wraps to two lines,
 * its full words its title. Under a finger every row is 44px tall (`Item`), the pinned row's × a 44px square of its own. */
import type { MouseEvent, ReactNode } from "react"
import { Link } from "react-router"
import { ChevronRightIcon, CrosshairIcon, FileTextIcon, Link2Icon, PackageIcon, SplitIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item"
import { shownRow, type Shown } from "@/components/inspector"
import { Quiet, Toned } from "@/components/status"
import type { RuleSourceView } from "@/lib/schema"
import type { Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** A row's mark, a line of its name tall, so a second line of trouble hangs under the name. */
const MEDIA = "text-muted-foreground h-[1.625em] self-start [&_svg:not([class*='size-'])]:size-3.5"

/** A press of a row's link that stays on the page: a plain click, which the page takes to move the inspector, rather than one that
 * opens the address elsewhere. */
export const opensHere = (e: MouseEvent, open: () => void) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  open()
}

/** Where the inspector is pushed over the outline, the › that says a row opens a page of its own. */
const Pushes = () => <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0 @row/main:hidden" />

/** What a list is, by where it comes from: its mark and its word. A bundle's or profile's lists share their source's. */
export function listKind(source: RuleSourceView | null): { mark: ReactNode; word: string } {
  if (source === null) return { mark: <FileTextIcon />, word: "Manual list" }
  switch (source.holds.kind) {
    case "single": return { mark: <Link2Icon />, word: "Single URL" }
    case "bundle": return { mark: <PackageIcon />, word: "Bundle" }
    case "profile": return { mark: <SplitIcon />, word: "Profile" }
  }
}

/** The outline's ways: the pinned row, then its groups. */
export function OutlineNav({ label, children }: { label: string; children: ReactNode }) {
  return <nav aria-label={label} className="flex min-w-0 flex-col gap-3">{children}</nav>
}

/** The row pinned over every group: Test a destination, which opens the test in the inspector; while a test's answer stands, that
 * answer under it, and × outside its link, which clears it. */
export function PinnedTest({ to, shown, answer, onOpen, onClear }: { to: string; shown: Shown; answer: string | null; onOpen: () => void; onClear: (() => void) | null }) {
  const row = shownRow(shown, "row")
  return (
    <div data-slot="pinned-test" className="relative border-b pb-3">
      <Item asChild size="xs" {...row} className={cn("pr-2", onClear && "pr-12", row.className)}>
        <Link to={to} onClick={(e) => opensHere(e, onOpen)}>
          <ItemMedia className={MEDIA}><CrosshairIcon /></ItemMedia>
          <ItemContent className="gap-0.5">
            <ItemTitle className="gap-1.5">
              <span className="truncate">Test a destination</span>
              <span className="ml-auto flex shrink-0 items-center"><Pushes /></span>
            </ItemTitle>
            {answer && <ItemDescription className="truncate" title={answer}>{answer}</ItemDescription>}
          </ItemContent>
        </Link>
      </Item>
      {onClear && (
        <span className="absolute top-0 right-1 bottom-3 flex items-center">
          <Button size="icon-sm" variant="ghost" aria-label="Clear destination test" title="Clear destination test"
            className="text-muted-foreground hover:text-foreground pointer-coarse:size-7 pointer-coarse:after:-inset-x-2.5" onClick={onClear}>
            <XIcon />
          </Button>
        </span>
      )}
    </div>
  )
}

/** A group of the outline under its quiet label, which presses nothing. */
export function OutlineGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-0.5">
      <Quiet className="px-2.5 pb-1 text-[11px] leading-tight font-medium">{label}</Quiet>
      <ul className="flex min-w-0 flex-col gap-0.5">{children}</ul>
    </div>
  )
}

/** A row's trouble, the second line it has only in trouble: its words in their colour, two lines at most, whole in its title. */
export type RowTrouble = { readonly tone: Tone; readonly words: string }

/** One row that opens what it names: a list, a bundle or a profile at the top of a group, or a list on its source's rail (`railed`,
 * with no mark of its own). `strong` names a source. `rail` is the source's lists, under it. The `data-*` say what it is. */
export function OutlineRow({ to, shown, mark, kind, name, title, strong = false, railed = false, badges, count, trouble, rail, entry, list, matched, onOpen }: {
  to: string; shown: Shown; mark?: ReactNode; kind?: string; name: string; title: string; strong?: boolean; railed?: boolean
  badges?: ReactNode; count: ReactNode; trouble: RowTrouble | null; rail?: ReactNode
  entry: "list" | "child" | "bundle" | "profile"; list?: string; matched?: boolean; onOpen: () => void
}) {
  const row = shownRow(shown, "row")
  return (
    <li data-entry={entry} data-list={list} data-matched={matched || undefined} className="flex min-w-0 flex-col gap-0.5">
      <Item asChild size="xs" {...row} className={cn("gap-2 pr-2", railed && "pl-2", row.className)}>
        <Link to={to} onClick={(e) => opensHere(e, onOpen)}>
          {mark && <ItemMedia className={MEDIA}>{mark}</ItemMedia>}
          <ItemContent className="gap-0.5">
            <ItemTitle className="gap-1.5 font-normal">
              <span className={cn("truncate", strong && "font-semibold")} title={title}>{name}</span>
              {kind && <span className="sr-only">, {kind}</span>}
              {badges}
              <span className="ml-auto flex shrink-0 items-center gap-1">
                <Quiet className="text-[11px] tabular-nums">{count}</Quiet>
                <Pushes />
              </span>
            </ItemTitle>
            {trouble && <ItemDescription title={trouble.words}><Toned tone={trouble.tone} className="whitespace-normal">{trouble.words}</Toned></ItemDescription>}
          </ItemContent>
        </Link>
      </Item>
      {rail}
    </li>
  )
}

/** A bundle's or profile's lists, on a rail under its row, always open, named for it. */
export function OutlineRail({ label, children }: { label: string; children: ReactNode }) {
  return <ul aria-label={label} className="border-border/80 ml-3.5 flex min-w-0 flex-col gap-0.5 border-l pl-1.5">{children}</ul>
}

/** A rail's quiet line that presses nothing: No lists yet, or how many well lists a filter hides. */
export const RailNote = ({ children }: { children: ReactNode }) => (
  <li data-slot="rail-note"><Quiet className="block px-2 py-1 text-[11px] leading-snug">{children}</Quiet></li>
)
