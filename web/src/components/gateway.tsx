/* The Gateway services exit's own controls: Settings' card, which turns it on with an Exit and the services it takes, saves its
 * services, and turns it off; and Turn off, Restart UniFi OS and Re-apply, which its Dashboard tile shares.
 *
 * Slots: the card's heading [mark · "Gateway services" · On | Off | fail-open words] [Turn off]; intro; Exit [ExitMenu]; Services
 * [switch · label · what it carries] × 3, UniFi OS's with its status line [words] [Restart UniFi OS | Re-apply]; [Discard] [Save |
 * Turn on]; the guidance under it all.
 * Variant predicate: off, the card is a draft the Exit and the services make, Turn on saving both; on, the Exit is saved at once, and
 * the services are a draft Save sends without the Exit, so a timed switch holds; with no service picked Save takes no press and a
 * hint says to pick one, or, on, to turn the exit off instead; Turn off ends the draft; a service the gateway lacks is a disabled
 * switch with its muted note, unless it is stored on.
 * Worst-case fit: each service's words wrap beside its switch; the status line's button goes under its words on a narrow card. */
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useLocation } from "react-router"
import { useIsMutating, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { PowerIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { Tip } from "@/components/card"
import { BusyButton, DraftActions, NoAnswerRetry, StillSaving } from "@/components/commit"
import { EntityMark } from "@/components/entity"
import { ExitMenu } from "@/components/exit-menu"
import { useRead, type Read } from "@/components/page"
import { Quiet, ToneNote, Toned } from "@/components/status"
import { dismiss, say } from "@/components/toast"
import { useGatewayWrite } from "@/components/slot-board"
import { actions, api, GATEWAY_RESTART, signIn } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { keys } from "@/lib/keys"
import { serversRead, useServerIndex } from "@/lib/queries"
import type { Exit, GatewayInput, GatewayOn, GatewayOsStatus, GatewayScope, GatewayView, ServerView, View } from "@/lib/schema"
import { failsOpen, GATEWAY_TIERS, gatewayInput, gatewayOn, offScope, tierWords, turnOffConflict, type GatewayTier } from "@/lib/slots"
import { ending, unsure } from "@/lib/use-update"
import { isPending, noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

/** Settings' card, which the tile's Configure and its UniFi OS cue open. */
export const GATEWAY_PART = "gateway"

/** The Exit the Gateway services exit never takes: bare Block, since its traffic fails open and never drops. */
export const isBlock = (exit: Exit): boolean => exit.kind === "block"

const OS_WORDS: Record<GatewayOsStatus, () => string> = {
  inactive: () => t("gateway.off"),
  missing: () => t("gateway.os.missing"),
  restartRequired: () => t("gateway.os.restartRequired"),
  active: () => t("gateway.os.active"),
}
/** How unifi-core stands with the UniFi OS service, in words. */
export const osStateWords = (status: GatewayOsStatus): string => OS_WORDS[status]()

/** The Exit the card offers first: the first source with a server that works now, else the first source or group there is. Never
 * Block; with nothing to offer, none, and Turn on waits for a pick. */
function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit | null {
  const all = [...servers.values()]
  const working = view.sources.find((source) => all.some((s) => s.source === source.id && serverStanding(s) === "usable" && rate(s).rating !== "bad"))
  const source = working ?? view.sources[0]
  if (source) return { kind: "source", source: source.id }
  return view.groups[0] ? { kind: "group", group: view.groups[0].id } : null
}

type GatewayDraft = { readonly exit: Exit | null } & GatewayScope

const scopeOf = ({ apps, protect, os }: GatewayDraft): GatewayScope => ({ apps, protect, os })
const anyTier = (scope: GatewayScope) => GATEWAY_TIERS.some((tier) => scope[tier])

/** The card as one form of the write path, over what is stored. Off, nothing is, so Turn on creates the exit with its Exit and
 * services; on, Save replaces its services alone, leaving out the Exit, whose own PATCH saves it and whose resend would end a timed
 * switch. */
const gatewayForm = (blank: GatewayDraft): Form<GatewayDraft, GatewayInput, GatewayView> => ({
  action: actions.gateway,
  way: "settings",
  get what() { return t("gateway.title") },
  blank,
  stored: (data) => {
    const on = data === undefined ? null : gatewayOn((data as View).gateway)
    return on ? { value: { exit: on.exit, ...on.scope }, revision: on.version } : null
  },
  body: (shown, stored) => gatewayInput(shown.exit, scopeOf(shown), stored !== null),
  print: (field, value) => (field === "exit" ? null : `${tierWords(field)}: ${value ? t("gateway.on") : t("gateway.off")}`),
  shows: () => false,
  ownsNoAnswer: true,
})

// ───── Turn off ─────

/** Turn off, asked first: the outlined button in Settings' heading, the ghost power icon on the tile. Its write is the exit's PUT
 * of off, over the version shown; the dialog stays busy until the view drops the exit, and a refusal closes it with its toast. */
export function TurnOffGateway({ gateway, surface, className }: { gateway: GatewayOn; surface: "tile" | "page"; className?: string }) {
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
  const button = surface === "tile"
    ? (
      <Tip lines={[{ words: t("gateway.turnOff") }]}>
        <Button ref={trigger} size="icon" variant="ghost" aria-label={t("gateway.turnOff")} aria-disabled={busy || undefined}
          className={cn("text-muted-foreground hover:text-foreground shrink-0", className)} onClick={() => { if (!busy) setAsked("open") }}>
          <PowerIcon />
        </Button>
      </Tip>
    )
    : <Button ref={trigger} size="sm" variant="outline" aria-disabled={busy || undefined} className={className} onClick={() => { if (!busy) setAsked("open") }}><PowerIcon />{t("gateway.turnOff")}</Button>
  return (
    <>
      {button}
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
/** How long Restart UniFi OS stays busy after its press while the view still asks for the restart: unifi-core is back in 15–30 s. */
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

/** Restart UniFi OS, asked first, since the gateway's console and this page drop for a while. */
function RestartOs() {
  const restart = useRestartOs()
  const [open, setOpen] = useState(false)
  return (
    <>
      <BusyButton size="sm" variant="outline" busy={restart.out} onClick={() => setOpen(true)}>{t("gateway.restartOs")}</BusyButton>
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

/** Re-apply: the exit's PUT of the services stored, without its Exit, which puts unifi-core's drop-in back. */
function Reapply({ gateway }: { gateway: GatewayOn }) {
  const write = useControl(actions.gateway, "reapply")
  const busy = isPending(write.phase)
  return (
    <BusyButton size="sm" variant="outline" busy={busy} spinning={busy && write.way === "reapply"}
      onClick={() => write.press({ enabled: true, scope: gateway.scope }, { what: t("gateway.tier.os"), precondition: { kind: "replace", revision: gateway.version } })}>
      {t("gateway.reapply")}
    </BusyButton>
  )
}

/** How unifi-core stands while the UniFi OS service is saved on: active, or its restart or drop-in with the press that fixes it. */
function OsStatus({ gateway }: { gateway: GatewayOn }) {
  switch (gateway.osStatus) {
    case "active": return <span data-slot="os-status" className="text-success">{t("gateway.os.active")}</span>
    case "inactive": return null
    case "restartRequired":
    case "missing": return (
      <div data-slot="os-status" className="flex flex-col items-start gap-2 @row/main:flex-row @row/main:items-center">
        <span className="flex min-w-0 flex-1 flex-col">
          <ToneNote tone="warn" role="status">{osStateWords(gateway.osStatus)}</ToneNote>
          <Quiet>{gateway.osStatus === "missing" ? t("gateway.os.missingDesc") : t("gateway.os.restartRequiredDesc")}</Quiet>
        </span>
        {gateway.osStatus === "missing" ? <Reapply gateway={gateway} /> : <RestartOs />}
      </div>
    )
  }
}

// ───── the card ─────

const TIER_DESC: Record<GatewayTier, () => string> = {
  apps: () => t("gateway.apps.desc"),
  protect: () => t("gateway.protect.desc"),
  os: () => t("gateway.os.desc"),
}

/** The card's heading: the exit's mark and title, whether it is on, its fail-open words where its Exit carries nothing, and Turn off.
 * Before the state read, or after it failed, whose failure stands once over the page, the title alone. */
function GatewayHeading({ gateway }: { gateway: GatewayView | null }) {
  const on = gateway && gatewayOn(gateway)
  return (
    <div className="flex min-h-6 flex-wrap items-center gap-2">
      <EntityMark kind="gateway" />
      <CardTitle>{t("gateway.title")}</CardTitle>
      {gateway && (on && failsOpen(on) ? <Toned tone="warn">{t("gateway.failOpen")}</Toned> : <Quiet>{on ? t("gateway.on") : t("gateway.off")}</Quiet>)}
      {on && <TurnOffGateway gateway={on} surface="page" className="-my-1 ml-auto" />}
    </div>
  )
}

/** The Exit while the exit is on: saved at once, as the tile's is, with Block left out. */
function LiveExit({ gateway, view, servers, list }: { gateway: GatewayOn; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useGatewayWrite(gateway, servers, "exit")
  return (
    <ExitMenu value={write.shown.exit} onChange={write.pick} allowRoute exclude={isBlock} routes={view.routes} lists={view.lists} slots={view.slots} busy={write.pending}
      groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={t("delete.exitOf", { name: t("gateway.title") })}
      quietTrouble={failsOpen(gateway)} className={EXIT_WIDTH} />
  )
}

const EXIT_WIDTH = "w-full min-w-0 @row/main:w-80"

/** The card's form, over the state read. */
function GatewayForm({ view, onDraft }: { view: View; onDraft: (discard: (() => void) | null) => void }) {
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const gateway = gatewayOn(view.gateway)
  const { available } = view.gateway
  const form = useForm(gatewayForm({ exit: startExit(view, servers), ...offScope(available) }))
  const out = form.phase === "out"
  const lost = noAnswer(form.phase)
  const leaves = form.dirty && !out && !lost
  const { discard } = form
  useEffect(() => {
    onDraft(leaves ? discard : null)
    return () => onDraft(null)
  })
  const save = useRef<HTMLButtonElement>(null)
  const scope = scopeOf(form.shown)
  const empty = !anyTier(scope)
  const canSave = !empty && form.shown.exit !== null && (gateway === null || form.dirty)
  return (
    <CardContent className="flex flex-col gap-6">
      <p className="text-muted-foreground">{t("gateway.intro")}</p>
      <Field>
        <FieldLabel>{t("gateway.exit")}</FieldLabel>
        {gateway
          ? <LiveExit gateway={gateway} view={view} servers={servers} list={list} />
          : <ExitMenu value={form.shown.exit} onChange={(exit) => form.edit({ exit })} allowRoute exclude={isBlock} routes={view.routes} lists={view.lists} slots={view.slots} busy={out}
              groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={t("gateway.exit")} className={EXIT_WIDTH} />}
        <FieldDescription>{t("gateway.exitHelp")}</FieldDescription>
      </Field>
      <FieldSet>
        <FieldLegend variant="label">{t("gateway.services")}</FieldLegend>
        <FieldGroup className="gap-4">
          {GATEWAY_TIERS.map((tier) => (
            <Tier key={tier} tier={tier} on={form.shown[tier]} available={available[tier]} disabled={out} onToggle={(on) => form.edit({ [tier]: on })}>
              {tier === "os" && gateway?.scope.os && <OsStatus gateway={gateway} />}
            </Tier>
          ))}
        </FieldGroup>
      </FieldSet>
      {(gateway === null || form.dirty || out || lost) && (
        <div className="flex flex-col items-start gap-2">
          {empty && <Toned tone="warn" className="whitespace-normal">{emptyWords(gateway !== null, available)}</Toned>}
          {lost && <NoAnswerRetry status={form.failedWith} onRetry={() => { save.current?.focus(); form.retry() }} />}
          <div className="flex flex-wrap items-center gap-2">
            <DraftActions label={t("gateway.changes")} saveRef={save} busy={out} slow={out && form.slow} canSave={canSave} control={actions.gateway.control}
              saveLabel={gateway === null ? t("gateway.turnOn") : t("commit.save")} onSave={form.press} onDiscard={form.dirty ? form.discard : undefined} />
            <StillSaving slow={out && form.slow} />
          </div>
        </div>
      )}
      <p className="text-muted-foreground">{t("gateway.guidance")}</p>
    </CardContent>
  )
}

/** Why a scope with no service takes no Save: on, it says Turn off is the way to none; off, to pick one, or that the gateway has none. */
const emptyWords = (on: boolean, available: GatewayScope): string =>
  on ? t("gateway.scopeEmptyHint") : anyTier(available) ? t("gateway.scopeChoose") : t("gateway.noneAvailable")

/** A service: its switch, what it carries, and under it what stands of it. One the gateway lacks is a disabled switch and its note;
 * one it lacks now but stored on stays on, so it can be switched off. */
function Tier({ tier, on, available, disabled, onToggle, children }: { tier: GatewayTier; on: boolean; available: boolean; disabled: boolean; onToggle: (on: boolean) => void; children?: ReactNode }) {
  const id = `gateway-${tier}`
  return (
    <Field orientation="horizontal" data-disabled={(!available && !on) || undefined} className="items-start">
      <Switch id={id} checked={on} disabled={!available && !on} aria-disabled={disabled || undefined} onCheckedChange={(next) => { if (!disabled) onToggle(next) }} className="mt-1" />
      <FieldContent>
        <FieldLabel htmlFor={id}>{tierWords(tier)}</FieldLabel>
        <FieldDescription>{TIER_DESC[tier]()}</FieldDescription>
        {!available && <Quiet>{t("gateway.unavailable")}</Quiet>}
        {children}
      </FieldContent>
    </Field>
  )
}

/** Settings' Gateway services card, over the state read: its heading while the read is on its way or failed, whose words the page's
 * own failure stands over. */
export function GatewayPart({ state, onDraft }: { state: Read<View>; onDraft: (discard: (() => void) | null) => void }) {
  /* The tile's Configure and its UniFi OS cue open Settings at the card, brought into view once it is drawn. */
  const { hash, key } = useLocation()
  const card = useRef<HTMLDivElement>(null)
  const read = state.state === "read"
  useEffect(() => {
    if (hash === `#${GATEWAY_PART}` && read) card.current?.scrollIntoView({ block: "start" })
  }, [hash, key, read])
  return (
    <Card ref={card} id={GATEWAY_PART} className="scroll-mt-4">
      <CardHeader><GatewayHeading gateway={state.state === "read" ? state.data.gateway : null} /></CardHeader>
      {state.state === "read" && <GatewayForm view={state.data} onDraft={onDraft} />}
    </Card>
  )
}
