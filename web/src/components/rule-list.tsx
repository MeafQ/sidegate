import { useState } from "react"
import { InfoIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { asked, type Asked } from "@/components/source-heading"
import { ActionCard } from "@/components/card"
import { actions } from "@/lib/api"
import { listFailureWords } from "@/lib/format"
import type { RuleSourceView } from "@/lib/schema"
import { REFRESH_FAILING } from "@/lib/troubles"
import { isPending, useControls } from "@/lib/use-write"
import { cn } from "@/lib/utils"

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

/** Retry of a source's refresh, Pending while one runs. */
export const RetryRefresh = ({ refresh: { running, go } }: { refresh: SourceRefresh }) => (
  <Button size="sm" variant="outline" className="shrink-0" disabled={running} aria-busy={running || undefined} onClick={go}>
    {running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RotateCcwIcon />}Retry
  </Button>
)

/** A source's refresh, as its row has it. While one runs it takes no press yet keeps the keys, so an Enter on it leaves them there,
 * on its spinner, and the pointer reads nothing on it. A held Enter, or a Space pressed while it runs and let go after, asks nothing. */
export const RefreshButton = ({ name, refresh: { running, go }, disabled = false }: { name: string; refresh: SourceRefresh; disabled?: boolean }) => (
  <Button size="icon" variant="ghost" className={cn("text-muted-foreground hover:text-foreground", running && "cursor-default hover:bg-transparent hover:text-muted-foreground dark:hover:bg-transparent")} aria-label={`Refresh ${name}`} title="Refresh"
    disabled={disabled} aria-disabled={running || undefined} aria-busy={running || undefined} onClick={() => { if (!running) go() }}
    onKeyDown={(e) => { if (e.key === " " ? e.repeat || running : e.key === "Enter" && (e.repeat || running)) e.preventDefault() }}>
    {running ? <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
  </Button>
)

/** Why a source's last read failed, in words: a profile's missing tags by name. */
export function whyFailed({ fetch: { failureCode, missingTags } }: RuleSourceView): string {
  if (missingTags.length > 0) return missingTags.length === 1 ? `Missing tag: ${missingTags[0]}` : `Missing tags: ${missingTags.join(", ")}`
  return failureCode ? listFailureWords(failureCode) : "Failed"
}

/** A failing refresh, amber, whose card holds why and Retry. */
export function RefreshTrouble({ refresh, inline = false, className }: { refresh: SourceRefresh; inline?: boolean; className?: string }) {
  const why = whyFailed(refresh.source)
  return (
    <ActionCard label={`${REFRESH_FAILING}: ${why}`} lines={[{ words: why }]}
      className={cn("text-warning inline-flex items-center gap-1 underline-offset-4 hover:underline", inline && "relative min-h-0 shrink-0 text-[11px] leading-tight after:absolute after:-inset-x-1 after:-inset-y-2", className)}
      action={<RetryRefresh refresh={refresh} />}>
      <span>{REFRESH_FAILING}</span>
      <InfoIcon className="size-3 shrink-0 opacity-75" aria-hidden />
    </ActionCard>
  )
}
