import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArrowRightIcon, CircleArrowUpIcon, RefreshCwIcon } from "lucide-react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { ExternalLink, Fact } from "@/components/card"
import { BusyButton, RetryButton } from "@/components/commit"
import { Cross, Unread, firstControl, useRead, useRecovered } from "@/components/page"
import { FaultIcon, Quiet, ageLine } from "@/components/status"
import { updateControls } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago } from "@/lib/format"
import { updateRead } from "@/lib/queries"
import { standingOf, type Ended, type Offer, type Standing } from "@/lib/update"
import { focusBack, focusLost, useHoldsKeys } from "@/lib/focus"
import { useCheck, useUpdate } from "@/lib/use-update"
import { cn } from "@/lib/utils"

/** A newer release is offered, on what leads to it: the picture Update's button has, in its ink. The primary means a press and
 * what is chosen, so a notice never takes it and never reads as the page that is open. */
export const UpdateMark = ({ version, className }: { version: string; className?: string }) =>
  <CircleArrowUpIcon role="img" aria-label={`Update to ${version}`} className={cn("text-foreground size-3.5 shrink-0", className)} />

/** A version's place while what says it is on its way. */
export const VersionWaiting = () => <span className="flex h-[1.625em] items-center"><Skeleton className="h-2 w-12 rounded-full" /></span>

/** A version line, in ink what runs, and after the arrow the one known and not in effect, muted. `heard` parts the two for a screen
 * reader. */
export function VersionLine({ running, next, heard }: { running: string; next: string; heard: string }) {
  return (
    <span className="flex items-center gap-1.5 tabular-nums">
      <span><span className="sr-only">Running </span>{running}</span>
      <ArrowRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
      <Quiet><span className="sr-only">{heard}</span>{next}</Quiet>
    </span>
  )
}

/** The confirm of the offer it opened with, which is what its press sends. Its one line is there only when clients will drop. */
function Confirm({ offer, onUpdate, onClose, onClosed }: { offer: Offer; onUpdate: () => void; onClose: () => void; onClosed: () => void }) {
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <AlertDialogContent onCloseAutoFocus={(e) => { e.preventDefault(); onClosed() }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Update to ${offer.version}?`}</AlertDialogTitle>
          {offer.restartsCore && <AlertDialogDescription>All clients will disconnect briefly.</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onUpdate}>Update</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** How the last update ended, the cross that stands where Update would, or before it while the gateway has still to come back. Its
 * card is the words, with the fix there is: Retry, which asks again, or the guide to the recovery over SSH. */
function EndedMark({ ended, guide, onRetry }: { ended: Ended; guide: string | null; onRetry: (() => void) | null }) {
  const action = ended.kind === "recovery" && guide !== null
    ? <Button asChild size="sm" variant="outline" className="shrink-0"><ExternalLink href={guide} label="Open recovery guide">Recovery guide</ExternalLink></Button>
    : onRetry && <RetryButton onClick={onRetry} />
  return <Cross what="Update" words={ended.words} action={action ?? undefined} tone={ended.kind === "interrupted" ? "warn" : ended.kind === "recovery" ? "bad" : undefined} className="min-w-7 justify-center" />
}

/** Why the last check learned nothing, beside Check, whose press is its fix. */
function Unchecked({ words, at }: { words: string; at: string | null }) {
  const now = useNow()
  const age = at && ago(at, now)
  return (
    <Fact label={`Check for updates: ${[words, age].filter(Boolean).join(", ")}`} cue="box" className="text-muted-foreground min-w-7 items-center justify-center"
      lines={[{ words, drawn: <Quiet>{words}</Quiet> }, ...(age ? [ageLine(age, age)] : [])]}>
      <FaultIcon tone="warn" muted />
    </Fact>
  )
}

/** Check: explicit small outline button in Updates' header that asks for a release at once. A press that found nothing newer says
 * Up to date beside it for a moment. */
function Check({ keys, unchecked }: { keys: ReturnType<typeof useHoldsKeys>; unchecked: { readonly words: string; readonly at: string | null } | null }) {
  const check = useCheck()
  return (
    <>
      {check.upToDate && <span role="status" className="text-muted-foreground text-xs pointer-coarse:text-sm">Up to date</span>}
      {unchecked && <Unchecked {...unchecked} />}
      <BusyButton variant="outline" size="sm" icon={<RefreshCwIcon />} busy={check.out} onClick={check.press} {...keys}>Check</BusyButton>
    </>
  )
}

/** Updates card body for a release build: header action (`Check`, `Up to date`, check failure card, or primary `Update` / failure
 * `EndedMark`), an inline offer bar (`v0.1.0 → v0.2.0` + `Release notes`) whenever a newer release is offered or updating, and the
 * `Automatic checks` switch slot below. */
function UpdatesHeader({ standing }: { standing: Standing }) {
  const { version, to, ended, press, guide } = standing
  const update = useUpdate()
  const [asking, setAsking] = useState<Offer | null>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const pending = update.out || (press?.kind === "update" && press.running)
  const offer = press?.kind === "update" || press?.kind === "retry" ? press.offer : null
  const ask = offer && (() => setAsking(offer))
  /* A press that is out stands in Update, whatever the last one left. */
  const drawn = press?.kind === "retry" && update.out ? "update" : press?.kind
  /* Check leaves as the release it found is offered: the keys it held as it left go to Update. A release the load's own check
   * found takes no keys. */
  const updateButton = useRef<HTMLButtonElement>(null)
  const checkHeld = useRef(false)
  const checkKeys = useHoldsKeys(checkHeld)
  const wasCheck = useRef(drawn === "check")
  useLayoutEffect(() => {
    const found = wasCheck.current && drawn === "update" && checkHeld.current
    wasCheck.current = drawn === "check"
    if (drawn !== "check") checkHeld.current = false
    if (found && focusLost()) updateButton.current?.focus({ preventScroll: true })
  }, [drawn])
  return (
    <>
      <div data-slot="update-line" data-control={`${updateControls.update} ${updateControls.check}`} className="flex flex-col gap-(--card-spacing)">
        <CardHeader className="items-center">
          <CardTitle>Updates</CardTitle>
          <CardAction ref={actionsRef} className="flex min-h-7 flex-wrap items-center justify-end gap-2">
            {press?.kind === "check" && <Check keys={checkKeys} unchecked={press.unchecked} />}
            {ended && !pending && <EndedMark ended={ended} guide={guide} onRetry={drawn === "retry" ? ask : null} />}
            {drawn === "update" && (
              <BusyButton ref={updateButton} icon={<CircleArrowUpIcon />} busy={pending} disabled={ask === null} onClick={ask ?? undefined}>Update</BusyButton>
            )}
          </CardAction>
        </CardHeader>
        {to && (
          <div className="bg-muted/50 mx-(--card-spacing) flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2">
            <VersionLine running={version} next={to.version} heard=", newer " />
            {to.notes && (
              <Button asChild size="sm" variant="ghost" className="text-muted-foreground hover:text-foreground -my-1 -mr-1.5 h-6 px-1.5 text-xs">
                <ExternalLink href={to.notes} label={`Release notes for ${to.version}`}>Release notes</ExternalLink>
              </Button>
            )}
          </div>
        )}
      </div>
      {asking && (
        <Confirm offer={asking} onUpdate={() => update.press(asking)} onClose={() => setAsking(null)}
          onClosed={() => { const buttons = actionsRef.current?.querySelectorAll("button"); const last = buttons?.item(buttons.length - 1); if (last) focusBack(last) }} />
      )}
    </>
  )
}

/** The Updates card on Settings: Check / Update action in the header, offered release banner when newer, and the Automatic checks
 * switch. Omitted completely on development builds (which have no releases to check for). Keeps `automatic` in one stable tree slot
 * so the switch never remounts when the update read lands. */
export function UpdatesCard({ automatic }: { automatic: ReactNode }) {
  const update = useRead(updateRead)
  const recovered = useRecovered(update.state, ({ parent }) => firstControl(parent?.querySelector("[data-slot=update-line]")))
  if (update.state === "read" && !update.data.releases) return null
  return (
    <Card {...recovered}>
      {update.state === "read" ? (
        <UpdatesHeader standing={standingOf(update.data)} />
      ) : (
        <CardHeader className="items-center"><CardTitle>Updates</CardTitle></CardHeader>
      )}
      <CardContent>{automatic}</CardContent>
    </Card>
  )
}

/** sidegate's installed version for About: plain version once read, skeleton while loading, quiet dash on failed read. */
export function SidegateVersion() {
  const update = useRead(updateRead)
  if (update.state === "read") return <span className="tabular-nums">{update.data.version}</span>
  return update.state === "failed" ? <Unread words="Version unavailable" /> : <VersionWaiting />
}
