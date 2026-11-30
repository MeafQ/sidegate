import { useState, type ReactNode } from "react"
import { asked, type Asked } from "@/components/source-heading"
import { actions } from "@/lib/api"
import { addressParts } from "@/lib/rule-sources"
import type { RuleSourceView } from "@/lib/schema"
import { cn } from "@/lib/utils"
import { isPending, useControls } from "@/lib/use-write"

/** A rule source's refresh, as every way into it draws it: whether one this page asked for runs, until the daemon has checked since,
 * and the press that asks. */
export function useSourceRefresh(source: RuleSourceView) {
  const controls = useControls()
  const action = actions.refreshRuleSource(source.id)
  const write = controls.shown(action)
  const [note, setNote] = useState<Asked | null>(null)
  const next = asked(note, { ...write, way: null }, source.fetch.checkedAt)
  if (next !== note) setNote(next)
  return { source, running: isPending(write.phase) || next?.kind === "ran", go: () => controls.press(action, undefined, { what: source.name }) }
}
export type SourceRefresh = ReturnType<typeof useSourceRefresh>

/** A source's address, its middle cut on a narrow row: the host and folders, then the file and what is hidden after it. */
export function Address({ source }: { source: Pick<RuleSourceView, "address" | "hasHidden"> }) {
  const { dir, file } = addressParts(source)
  return <span className="flex min-w-0" title={`https://${source.address}`}><span className="truncate">{dir}</span><span className="shrink-0">{file}</span></span>
}

const BADGE = "inline-flex h-4 shrink-0 items-center rounded-full px-1.5 text-[0.625rem] font-medium"
const BADGES = {
  /** A list a profile added this week. */
  new: "bg-secondary text-secondary-foreground border",
  /** What a source is: Bundle or Profile. */
  kind: "text-muted-foreground ring-border/70 rounded ring-1 ring-inset",
  /** A list the destination tested matches. */
  matched: "bg-primary/10 text-primary ring-primary/30 ring-1 ring-inset",
} as const

/** A small mark beside a rule list's or source's name: New, what kind it is, or Matched. */
export const RowBadge = ({ kind, children }: { kind: keyof typeof BADGES; children: ReactNode }) => <span data-badge={kind} className={cn(BADGE, BADGES[kind])}>{children}</span>
