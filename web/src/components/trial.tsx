/* The Gateway services exit's UniFi OS trial: a pick for good while UniFi OS runs on the exit asks whether to try it for 5 minutes
 * first, naming the Exit it returns to; while a trial runs, a strip across pages names the site, the Exit tried and the one it returns
 * to, the time left on the gateway's clock, Keep and Revert now. The gateway ends a trial nobody kept, whether or not a page is open.
 *
 * Shell: `TrialStrip` [timer][site · Trying X · back to Y in m:ss][Keep][Revert now].
 * Dialog: `TrialChoice` [title][why][Returns to Y][down note?][Cancel][Switch permanently][Try for 5 min], the repair first when Y is down. */
import { useState, useSyncExternalStore } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { TimerIcon, Undo2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { ShellStrip } from "@/components/shell-strip"
import { DialogMedia, Manifest, ManifestRow } from "@/components/manifest"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { ToneNote } from "@/components/status"
import { useTrialWrite } from "@/components/slot-write"
import { trialLeft } from "@/lib/format"
import { keys } from "@/lib/keys"
import { t } from "@/lib/i18n"
import { useServerIndex, useView } from "@/lib/queries"
import type { Exit, ServerView, SlotRevert, View } from "@/lib/schema"
import { exitWords, outageOf, gatewayOf, siteName, type GatewayOn } from "@/lib/slots"

/** Whether a pick for good of the exit offers a trial first: UniFi OS runs on it, so it has an Exit to return to, and no timed
 * switch holds, which has to end first. */
export const trialOffered = (gateway: GatewayOn): boolean => gateway.osStatus === "active" && gateway.revert === null

/** Per page, the view's `generatedAt` and when this page read it: a write's answer patched into the view leaves `generatedAt` as it
 * was, and moves the query's own time, so the time of the read that brought it is kept beside it. */
const reads = new WeakMap<QueryClient, { generatedAt: string; at: number }>()
function readAt(qc: QueryClient): number {
  const state = qc.getQueryState<View>(keys.state)
  const generatedAt = state?.data?.generatedAt
  if (generatedAt && reads.get(qc)?.generatedAt !== generatedAt) reads.set(qc, { generatedAt, at: state.dataUpdatedAt })
  return reads.get(qc)?.at ?? 0
}

/** The page's clock again every second, for what a trial's strip and timers count; one interval for them all. */
let second = Date.now()
const ticking = new Set<() => void>()
let ticker: ReturnType<typeof setInterval> | undefined
function everySecond(listener: () => void) {
  if (ticking.size === 0) {
    second = Date.now()
    ticker = setInterval(() => {
      second = Date.now()
      ticking.forEach((l) => l())
    }, 1000)
  }
  ticking.add(listener)
  return () => {
    ticking.delete(listener)
    if (ticking.size === 0) clearInterval(ticker)
  }
}
const still = () => () => {}

/** What a trial has left, counted on the gateway's clock every second; null while no trial runs. */
export function useTrialLeft(revert: SlotRevert | null): ReturnType<typeof trialLeft> | null {
  const qc = useQueryClient()
  const data = useView().data
  const on = revert?.trial === true
  const now = useSyncExternalStore(on ? everySecond : still, () => (on ? second : 0))
  const at = useSyncExternalStore((change) => qc.getQueryCache().subscribe(change), () => readAt(qc))
  if (!on || !data) return null
  return trialLeft(revert.at, data.generatedAt, at, now)
}

/** The ask a pick for good of the exit makes while a trial is offered: the Exit picked, the one a trial returns to, and the two
 * ways. Where the Exit it returns to is down, the repair leads and the trial says the risk. */
export function TrialChoice({ gateway, exit, words, onTry, onPermanent, onClose }: {
  gateway: GatewayOn; exit: Exit | null; words: (exit: Exit) => string; onTry: (exit: Exit) => void; onPermanent: (exit: Exit) => void; onClose: () => void
}) {
  const site = siteName(useView().data)
  const [shown, setShown] = useState(exit)
  if (exit !== null && exit !== shown) setShown(exit)
  const down = outageOf(gateway)
  const back = words(gateway.exit)
  const choose = (then: (exit: Exit) => void) => () => {
    if (exit === null) return
    onClose()
    then(exit)
  }
  const tryIt = <Button key="try" variant={down ? "outline" : "default"} onClick={choose(onTry)}><TimerIcon aria-hidden />{t("trial.try")}</Button>
  const forGood = <Button key="good" variant={down ? "default" : "outline"} onClick={choose(onPermanent)}>{t("trial.permanent")}</Button>
  return (
    <AlertDialog open={exit !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <AlertDialogContent data-slot="trial-choice">
        <AlertDialogHeader>
          <DialogMedia tone="brand"><TimerIcon aria-hidden /></DialogMedia>
          <AlertDialogTitle>{shown && t("trial.title", { exit: words(shown) })}</AlertDialogTitle>
          <AlertDialogDescription>{t("trial.desc")}</AlertDialogDescription>
        </AlertDialogHeader>
        <Manifest slot="trial-manifest">
          <ManifestRow fact left={<span>{t("trial.site")}</span>} right={<span className="truncate">{site}</span>} />
          <ManifestRow fact left={<span>{t("trial.returnsTo")}</span>} right={<span className="truncate">{back}</span>} />
        </Manifest>
        {down && <ToneNote tone="warn" data-slot="trial-return-down">{t(down === "degraded" ? "trial.returnDegraded" : "trial.returnDown", { back })}</ToneNote>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("commit.cancel")}</AlertDialogCancel>
          {down ? [tryIt, forGood] : [forGood, tryIt]}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The strip under the top bar on every page while a UniFi OS trial runs; nothing otherwise. */
export function TrialStrip({ stale }: { stale: boolean }) {
  const view = useView().data
  const gateway = view ? gatewayOf(view) : null
  const left = useTrialLeft(gateway?.revert ?? null)
  if (!view || !gateway?.revert?.trial || !left) return null
  return <Trial view={view} gateway={gateway} revert={gateway.revert} left={left} stale={stale} />
}

function Trial({ view, gateway, revert, left, stale }: { view: View; gateway: GatewayOn; revert: SlotRevert; left: NonNullable<ReturnType<typeof useTrialLeft>>; stale: boolean }) {
  const servers: Map<ServerView["id"], ServerView> = useServerIndex()
  const write = useTrialWrite(gateway, servers)
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.routes)
  const [tried, back, site] = [words(gateway.exit), words(revert.exit), siteName(view)]
  /* Settled: nothing of the exit's is out, the page is current. The gateway checks the deadline before accepting a press. */
  const busy = write.out || stale
  return (
    <ShellStrip slot="trial-strip" icon={<TimerIcon aria-hidden className="text-warning size-3.5 shrink-0" />}
      actions={<>
        <BusyButton size="sm" variant="outline" busy={busy} spinning={write.sent === "keep"} title={t("delete.keepCurrent", { exit: tried })}
          onClick={write.keep}>{t("trial.keep")}</BusyButton>
        <BusyButton size="sm" variant="secondary" busy={busy} spinning={write.sent === "revertNow"} title={t("exit.revertTo", { back })} icon={<Undo2Icon />}
          onClick={write.revertNow}>
          {t("trial.revertNow")}
        </BusyButton>
      </>}>
      {/* The strip stands outside the page's container, so its words read their own width: a narrow one drops the Exit tried, which
        * the tile and Keep's title still name. */}
      <span className="@container/strip block w-full min-w-0">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          <span className="text-foreground truncate font-medium" title={site}>{site}</span>
          <span className="truncate @max-[22rem]/strip:hidden" title={tried}>{t("trial.strip", { exit: tried })}</span>
          <span className="min-w-0 max-w-full" title={back}>
            {/* The seconds tick out of hearing; what is heard changes once a minute. */}
            <span aria-hidden className="flex gap-x-1">
              <span className="truncate">{t("trial.stripBack", { back })}</span>
              <span className="shrink-0 whitespace-nowrap tabular-nums" data-slot="trial-time">{t("trial.stripTime", { left: left.shown })}</span>
            </span>
            <span className="sr-only">{t("trial.aria", { back, left: left.heard })}</span>
          </span>
        </span>
      </span>
      {write.noAnswer && <NoAnswerRetry status={write.failedWith} onRetry={write.retry} />}
    </ShellStrip>
  )
}
