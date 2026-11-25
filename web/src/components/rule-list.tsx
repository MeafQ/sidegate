import { useState } from "react"
import { InfoIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { asked, type Asked } from "@/components/source-heading"
import { ActionCard } from "@/components/card"
import { actions } from "@/lib/api"
import { listFailureWords } from "@/lib/format"
import type { RuleListView } from "@/lib/schema"
import { fetchedOf, REFRESH_FAILING } from "@/lib/troubles"
import { isPending, useControls } from "@/lib/use-write"
import { cn } from "@/lib/utils"

/** A fetched list's refresh, as every way into it draws it: whether one this page asked for runs, until the daemon has checked since, and
 * the press that asks. Null for a pasted list, which has none. */
export function useListRefresh(list: RuleListView) {
  const controls = useControls()
  const action = actions.refreshRuleList(list.id)
  const write = controls.shown(action)
  const remote = list.origin.kind === "remote" ? list.origin : null
  const [note, setNote] = useState<Asked | null>(null)
  const next = asked(note, { ...write, way: null }, remote?.fetch.checkedAt ?? null)
  if (next !== note) setNote(next)
  if (!remote) return null
  return { remote, running: isPending(write.phase) || next?.kind === "ran", go: () => controls.press(action, undefined, { what: list.name }) }
}
export type ListRefresh = NonNullable<ReturnType<typeof useListRefresh>>

/** Retry of a list's refresh, Pending while one runs. */
export const RetryRefresh = ({ refresh: { running, go } }: { refresh: ListRefresh }) => (
  <Button size="sm" variant="outline" className="shrink-0" disabled={running} aria-busy={running || undefined} onClick={go}>
    {running ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <RotateCcwIcon />}Retry
  </Button>
)

/** A list's refresh, as its row has it. */
export const RefreshButton = ({ name, refresh: { running, go }, disabled = false }: { name: string; refresh: ListRefresh; disabled?: boolean }) => (
  <Button size="icon-xs" variant="ghost" className="text-muted-foreground hover:text-foreground" aria-label={`Refresh ${name}`} title="Refresh" disabled={running || disabled} aria-busy={running || undefined} onClick={go}>
    {running ? <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
  </Button>
)

/** A failing refresh, amber, whose card holds why and Retry: one that never worked has nothing to match. */
export function RefreshTrouble({ refresh, inline = false }: { refresh: ListRefresh; inline?: boolean }) {
  const words = failingWords(refresh)
  const { failureCode } = refresh.remote.fetch
  const why = failureCode ? listFailureWords(failureCode) : "Failed"
  return (
    <ActionCard label={`${words}: ${why}`} lines={[{ words: why }]}
      className={cn("text-warning inline-flex items-center gap-1 underline-offset-4 hover:underline", inline && "relative min-h-0 shrink-0 text-[11px] leading-tight after:absolute after:-inset-x-1 after:-inset-y-2")}
      action={<RetryRefresh refresh={refresh} />}>
      <span>{words}</span>
      <InfoIcon className="size-3 shrink-0 opacity-75" aria-hidden />
    </ActionCard>
  )
}

export const failingWords = ({ remote }: ListRefresh) => (fetchedOf(remote) === "never" ? "Initial fetch failed" : REFRESH_FAILING)
