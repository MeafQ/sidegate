/* The Gateway services exit's own controls, which its Dashboard tile and the board's Add box hold: Turn off, the settings popover
 * with UniFi OS & Network's status and each installed app's box, Restart and Re-apply, and the card that turns it on.
 *
 * Slots: the popover [locked box · "UniFi OS & Network" · status words] [what it carries] [Restart | Re-apply]; then, with any app
 * installed or still taken, [box · app] × n and a write's no answer. The card: [ring · mark · "Gateway services"]; [ExitMenu];
 * with any app installed [locked box · "UniFi OS"] [box · app] × n; a create's no answer; [Cancel] [Create].
 * Variant predicate: an app's box saves at once, without the Exit, so a timed switch holds; one taken but no longer installed stays
 * ticked until it is let go. The card's boxes are a draft Create sends with its Exit.
 * Worst-case fit: the popover's status words go under the name past its 18rem; the card's boxes wrap. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { useIsMutating, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { PowerIcon, Settings2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tip } from "@/components/card"
import { BoxMark, BusyButton, DraftActions, NoAnswerRetry, TickBox } from "@/components/commit"
import { EntityMark } from "@/components/entity"
import { ExitMenu } from "@/components/exit-menu"
import { type Read } from "@/components/page"
import { Quiet, RatingMark, TONE_TEXT } from "@/components/status"
import { dismiss, say } from "@/components/toast"
import { showTile } from "@/components/nav"
import { TILE_BODY, TILE_CARD, TileHeader } from "@/components/slot-board"
import { actions, api, GATEWAY_RESTART, signIn } from "@/lib/api"
import { focusBack, focusLost } from "@/lib/focus"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { keys } from "@/lib/keys"
import type { Exit, GatewayInput, GatewayOn, GatewayScope, ServerView, View } from "@/lib/schema"
import { appWords, GATEWAY_APPS, GATEWAY_ID, gatewayOn, listedApps, NO_APPS, osWaits, sameExit, turnOffConflict, type GatewayApp } from "@/lib/slots"
import { ending, unsure } from "@/lib/use-update"
import { isPending, noAnswer, useControl, useControlOwningNoAnswer, useUnsaved } from "@/lib/use-write"
import type { Conflicted, ReadData } from "@/lib/write"
import { cn } from "@/lib/utils"

/** The Exit the Gateway services exit never takes: bare Block, since its traffic fails open and never drops. */
export const isBlock = (exit: Exit): boolean => exit.kind === "block"

// ───── Turn off ─────

/** Turn off, asked first: the tile's ghost power icon beside its settings, where a client's tile has Delete. Its write is the exit's PUT of off,
 * over the version shown; the dialog stays busy until the view drops the exit, and a refusal closes it with its toast. */
export function TurnOffGateway({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  const write = useControl(actions.gateway, "off")
  const [asked, setAsked] = useState<{ landings: number } | "open" | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const busy = isPending(write.phase)
  const turning = typeof asked === "object" && asked !== null && (busy || write.landings > asked.landings)
  if (typeof asked === "object" && asked !== null && !turning) setAsked(null)
  const turnOff = () => {
    setAsked({ landings: write.landings })
    write.press({ enabled: false }, {
      what: t("gateway.title"),
      precondition: { kind: "replace", revision: gateway.version },
      conflict: turnOffConflict,
    })
  }
  return (
    <>
      <Tip lines={[{ words: t("gateway.turnOff") }]}>
        <Button ref={trigger} size="icon" variant="ghost" aria-label={t("gateway.turnOff")} aria-haspopup="dialog" aria-disabled={busy || undefined}
          className={cn("text-muted-foreground hover:text-foreground shrink-0", className)} onClick={() => { if (!busy) setAsked("open") }}>
          <PowerIcon />
        </Button>
      </Tip>
      <AlertDialog open={asked !== null} onOpenChange={(open) => { if (!turning) setAsked(open ? "open" : null) }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("gateway.turnOffTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("gateway.turnOffDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={turning}>{t("commit.cancel")}</AlertDialogCancel>
            <BusyButton variant="destructive" busy={turning} onClick={turnOff}>{t("gateway.turnOff")}</BusyButton>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

// ───── UniFi OS ─────

const RESTART = ["gateway", "restart-os"]
/** How long Restart stays busy after its press while the view still asks for the restart: unifi-core is back in 15–30 s. */
const RESTARTING_MS = 90_000

/** Waits until the view asks for UniFi OS's restart no more, or `ms` have gone by. */
function restarted(qc: QueryClient, ms: number): Promise<void> {
  const done = () => (qc.getQueryData<View>(keys.state)?.gateway.osStatus ?? "restartRequired") !== "restartRequired"
  return new Promise((resolve) => {
    if (done()) return resolve()
    const end = () => {
      clearTimeout(timer)
      stop()
      resolve()
    }
    const timer = setTimeout(end, ms)
    const stop = qc.getQueryCache().subscribe(() => { if (done()) end() })
  })
}

/** Restart UniFi OS, once, as a bare press: its answer is only that the restart was asked, so its toast says it is restarting and
 * the press stays busy until the view, read again, says unifi-core is back, or for RESTARTING_MS. No answer is what a restart that
 * began looks like, so it says so, and only a refusal is its failure toast. */
function useRestartOs(): { readonly out: boolean; readonly press: () => void } {
  const qc = useQueryClient()
  const out = useIsMutating({ mutationKey: RESTART }) > 0
  const { mutate } = useMutation({
    mutationKey: RESTART, networkMode: "always",
    mutationFn: async () => {
      dismiss(GATEWAY_RESTART)
      const restarting = (mark: "ok" | "warning", why: string) => say({ id: GATEWAY_RESTART, mark, what: t("gateway.restartOs"), why, muted: null, button: null, stays: false }, () => {})
      try {
        await api.restartGatewayOs()
        restarting("ok", t("gateway.restarting"))
      } catch (error) {
        if (!unsure(error)) {
          say(ending(GATEWAY_RESTART, t("gateway.restartOs"), error), signIn)
          await qc.invalidateQueries({ queryKey: keys.state })
          return
        }
        restarting("warning", t("gateway.restartUnheard"))
      }
      void qc.invalidateQueries({ queryKey: keys.state })
      await restarted(qc, RESTARTING_MS)
    },
  })
  return { out, press: () => { if (!out) mutate() } }
}

/** Restart, asked first, since the gateway's console and this page drop for a while. */
function RestartOs({ className }: { className?: string }) {
  const restart = useRestartOs()
  const [open, setOpen] = useState(false)
  return (
    <>
      <BusyButton size="sm" variant="outline" busy={restart.out} className={className} onClick={() => setOpen(true)}>{t("gateway.restart")}</BusyButton>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("gateway.restartTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("gateway.restartDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("commit.cancel")}</AlertDialogCancel>
            <Button variant="destructive" onClick={() => { setOpen(false); restart.press() }}>{t("gateway.restart")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** Re-apply: the exit's PUT of on alone, which keeps its Exit and apps and puts unifi-core's drop-in back. */
function Reapply({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  const write = useControl(actions.gateway, "reapply")
  const busy = isPending(write.phase)
  return (
    <BusyButton size="sm" variant="outline" busy={busy} spinning={busy && write.way === "reapply"} className={className}
      onClick={() => write.press({ enabled: true }, { what: t("gateway.title"), precondition: { kind: "replace", revision: gateway.version } })}>
      {t("gateway.reapply")}
    </BusyButton>
  )
}

/** What fixes unifi-core while it waits: Restart into its group, or Re-apply for its drop-in; nothing otherwise. */
export function OsFix({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  if (gateway.osStatus === "restartRequired") return <RestartOs className={className} />
  if (gateway.osStatus === "missing") return <Reapply gateway={gateway} className={className} />
  return null
}

/** How unifi-core stands, in words: Active, or what it waits on in the warning's ink; nothing while the exit doesn't take it. */
export function OsWords({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  if (gateway.osStatus === "inactive") return null
  const words = { active: t("gateway.os.active"), restartRequired: t("gateway.os.restartRequired"), missing: t("gateway.os.missing") }[gateway.osStatus]
  return <span data-slot="os-status" className={cn("whitespace-nowrap", gateway.osStatus === "active" ? "text-success" : TONE_TEXT.warn, className)}>{words}</span>
}

// ───── settings ─────

/** An app's box's conflict, read at the version past the one it was pressed over: the app already as asked is agreed; otherwise the
 * box asks again over what is stored now, the rest of its apps as they stand there. */
const appConflict = (app: GatewayApp, ticked: boolean) => (data: ReadData): Conflicted<GatewayInput> | null => {
  const now = gatewayOn((data as View).gateway)
  if (!now) return null
  if (now.scope[app] === ticked) return { kind: "agreed" }
  const words = (on: boolean) => `${appWords(app)}: ${on ? t("gateway.on") : t("gateway.off")}`
  return { kind: "control", theirs: words(now.scope[app]), mine: words(ticked), again: { pressed: { enabled: true, scope: { ...now.scope, [app]: ticked } }, precondition: { kind: "replace", revision: now.version } } }
}

/** The tile's settings: its icon, and the popover it opens with UniFi OS & Network, always taken, and how unifi-core stands with its
 * fix, then each app installed or still taken, a box that saves at once without the Exit. */
export function GatewaySettings({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  return (
    <Popover>
      <Tip lines={[{ words: t("gateway.settings") }]}>
        <PopoverTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={t("gateway.settings")} className={className}><Settings2Icon /></Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="end" aria-label={t("gateway.settings")} className="gap-2.5 p-3" data-slot="gateway-settings">
        <GatewaySettingsBody gateway={gateway} />
      </PopoverContent>
    </Popover>
  )
}

/** The popover's body, mounted only while it is open: it owns an app box's no answer, and hands it to the toast once it closes. */
function GatewaySettingsBody({ gateway }: { gateway: GatewayOn }) {
  const write = useControlOwningNoAnswer(actions.gateway, "scope")
  const out = isPending(write.phase)
  const sent = out && write.sent?.enabled && write.sent.scope ? write.sent.scope : null
  const shown: GatewayScope = sent ?? gateway.scope
  const waits = out ? (write.slow ? "slow" : "quick") : null
  const apps = listedApps(gateway)
  const toggle = (app: GatewayApp) => {
    const ticked = !gateway.scope[app]
    write.press({ enabled: true, scope: { ...gateway.scope, [app]: ticked } }, {
      what: appWords(app), precondition: { kind: "replace", revision: gateway.version }, conflict: appConflict(app, ticked),
    })
  }
  const id = useId()
  return (
    <>
      <div className="flex flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="flex size-4 shrink-0 opacity-50"><BoxMark ticked /></span>
          <span className="min-w-0 flex-1 font-medium">{t("gateway.core")}</span>
          <OsWords gateway={gateway} className="shrink-0" />
        </div>
        <Quiet className="pl-6">{t("gateway.core.desc")}</Quiet>
        {osWaits(gateway) && <OsFix gateway={gateway} className="mt-1 ml-6 self-start" />}
      </div>
      {apps.length > 0 && (
        <div role="group" aria-label={t("gateway.apps")} className="flex flex-col gap-2 border-t pt-2.5">
          {apps.map((app) => (
            <div key={app} className="flex min-h-6 items-center gap-2 pointer-coarse:min-h-tap">
              <TickBox id={`${id}-${app}`} ticked={shown[app]} waits={waits} data-control={actions.gateway.control} onToggle={() => toggle(app)} />
              <Label htmlFor={`${id}-${app}`} className="font-normal">{appWords(app)}</Label>
            </div>
          ))}
        </div>
      )}
      {/* Unanswered, the write is out under whichever way pressed it; lost, it is this way's own and names none. */}
      {noAnswer(write.phase) && (write.way ?? "scope") === "scope" && <NoAnswerRetry status={write.failedWith} onRetry={write.retry} />}
    </>
  )
}

// ───── the card that turns it on ─────

/** The Exit the card offers first: the first source with a server that works now, else the first source or group there is. Never
 * Block; with nothing to offer, none, and Create waits for a pick. */
function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit | null {
  const all = [...servers.values()]
  const working = view.sources.find((source) => all.some((s) => s.source === source.id && serverStanding(s) === "usable" && rate(s).rating !== "bad"))
  const source = working ?? view.sources[0]
  if (source) return { kind: "source", source: source.id }
  return view.groups[0] ? { kind: "group", group: view.groups[0].id } : null
}

/** A held Enter presses nothing again: one held on Cancel would open the card anew. */
const heldEnter = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** The card that turns the exit on, in the Add box's place and a tile's shape: its hatched header, its Exit, the apps installed
 * as boxes beside UniFi OS, which it always takes, and Cancel and Create. Create sends the Exit and the apps ticked; the card goes
 * with the tile that lands in its place, with Cancel and with Escape. While its create is out it takes no edit and stays. */
export function NewGatewayCard({ view, servers, list, onClose }: { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onClose: () => void }) {
  const write = useControlOwningNoAnswer(actions.gateway, "create")
  const creating = isPending(write.phase)
  const [start] = useState(() => startExit(view, servers))
  const [exit, setExit] = useState(start)
  const [scope, setScope] = useState<GatewayScope>(NO_APPS)
  const moved = exit === null || start === null ? exit !== start : !sameExit(exit, start)
  useUnsaved(moved || GATEWAY_APPS.some((app) => scope[app]))
  const installed = GATEWAY_APPS.filter((app) => view.gateway.available[app])
  const id = useId()
  /* The card takes the keys from the press that opened it, which is gone, so its Escape is heard. */
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => card.current?.focus(), [])
  /* The tile that lands in the card's place takes the keys, unless something else has them. */
  const pressedAt = useRef<number | null>(null)
  const landed = useRef(false)
  useLayoutEffect(() => { landed.current = pressedAt.current !== null && write.landings > pressedAt.current })
  useLayoutEffect(() => () => { if (landed.current) requestAnimationFrame(() => { if (focusLost()) showTile(GATEWAY_ID) }) }, [])
  const create = () => {
    if (creating || exit === null) return
    pressedAt.current = write.landings
    write.press({ enabled: true, exit, scope }, { what: t("gateway.title"), precondition: { kind: "create" } })
  }
  /* The Exit menu is the card's by React's tree alone, so its keys come here too: its Escape closes the menu. */
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!(e.target instanceof Node && e.currentTarget.contains(e.target))) return
    heldEnter(e)
    if (e.key === "Escape" && !creating) onClose()
  }
  return (
    <Card ref={card} size="sm" tabIndex={-1} className={cn(TILE_CARD, "min-w-0 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring")} role="group" aria-label={t("gateway.new")} data-control={actions.gateway.control} onKeyDown={onKeyDown}>
      <TileHeader band="hatched">
        <RatingMark rating="none" />
        <EntityMark kind="gateway" />
        <span className="min-w-0 truncate font-medium">{t("gateway.title")}</span>
      </TileHeader>
      <div className={TILE_BODY}>
        <ExitMenu value={exit} onChange={setExit} allowRoute exclude={isBlock} routes={view.routes} lists={view.lists} slots={view.slots} busy={creating}
          groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={t("delete.exitOf", { name: t("gateway.title") })} className="w-full" />
        {installed.length > 0 && (
          <div role="group" aria-label={t("gateway.apps")} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="flex items-center gap-1.5 text-muted-foreground"><span className="flex opacity-50"><BoxMark ticked /></span>{t("gateway.os")}</span>
            {installed.map((app) => (
              <span key={app} className="flex items-center gap-1.5">
                <Checkbox id={`${id}-${app}`} checked={scope[app]} disabled={creating} onCheckedChange={(on) => setScope({ ...scope, [app]: on === true })} />
                <Label htmlFor={`${id}-${app}`} className="font-normal">{appWords(app)}</Label>
              </span>
            ))}
          </div>
        )}
        {noAnswer(write.phase) && <NoAnswerRetry status={write.failedWith} onRetry={write.retry} />}
        <DraftActions size="sm" busy={creating} slow={creating && write.slow} canSave={exit !== null} discardLabel={t("commit.cancel")} saveLabel={t("commit.create")}
          onDiscard={onClose} onSave={create} className="mt-auto min-h-6 self-end" />
      </div>
    </Card>
  )
}
