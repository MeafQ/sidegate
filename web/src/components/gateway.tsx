/* UniFi OS settings save the selected apps together. Only creation sets the Exit. */
import { useId, useRef, useState } from "react"
import { useIsMutating, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { RotateCcwIcon, Settings2Icon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { DialogClose } from "@/components/ui/dialog"
import { DeleteButton } from "@/components/delete-dialog"
import { Tip } from "@/components/card"
import { DialogMedia, Em, rich } from "@/components/manifest"
import { useView } from "@/lib/queries"
import { BoxMark, BusyButton, NoAnswerRetry, useTried } from "@/components/commit"
import { ConnectionActions, ConnectionExit, ConnectionMedia, storedConnection, useCloseOnSave, workingSource, type ConnectionDialogProps } from "@/components/connection-form"
import { FormDialog } from "@/components/form-dialog"
import { Quiet, TONE_TEXT } from "@/components/status"
import { dismiss, say } from "@/components/toast"
import { actions, api, GATEWAY_RESTART, signIn, type GatewayWay } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { keys } from "@/lib/keys"
import type { Exit, GatewayInput, GatewayScope, GatewayView, ServerView, View } from "@/lib/schema"
import { appWords, GATEWAY_APPS, isBlock, isGateway, listedApps, NO_APPS, osWaits, sameExit, siteName, turnOffConflict, type GatewayOn } from "@/lib/slots"
import { requiredWords } from "@/lib/troubles"
import { ending, unsure } from "@/lib/use-update"
import { isPending, noAnswer, useControl, useControlOwningNoAnswer, useForm, useUnsaved } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

// ───── Turn off ─────

/** Turn off, asked first: the tile's ghost power icon beside its settings, where a client's tile has Delete. Its write is the exit's PUT of off,
 * over the version shown; the dialog stays busy until the view drops the exit, and a refusal closes it with its toast. */
export function TurnOffGateway({ gateway, className }: { gateway: GatewayOn; className?: string }) {
  const site = siteName(useView().data)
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
      <DeleteButton ref={trigger} name={t("gateway.title")} label={t("gateway.turnOff")} tip={t("gateway.turnOff")}
        surface="tile" disabled={busy} className={className} onDelete={() => setAsked("open")} />
      <AlertDialog open={asked !== null} onOpenChange={(open) => { if (!turning) setAsked(open ? "open" : null) }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <DialogMedia tone="bad"><Trash2Icon aria-hidden /></DialogMedia>
            <AlertDialogTitle>{t("gateway.turnOffTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{rich("gateway.turnOffDesc", { site: <Em>{site}</Em> })}</AlertDialogDescription>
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
  const done = () => (qc.getQueryData<View>(keys.state)?.host.osStatus ?? "restartRequired") !== "restartRequired"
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
  const site = siteName(useView().data)
  const restart = useRestartOs()
  const [open, setOpen] = useState(false)
  return (
    <>
      <BusyButton size="sm" variant="outline" busy={restart.out} className={className} onClick={() => setOpen(true)}>{t("gateway.restart")}</BusyButton>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <DialogMedia tone="bad"><RotateCcwIcon aria-hidden /></DialogMedia>
            <AlertDialogTitle>{t("gateway.restartTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{rich("gateway.restartDesc", { site: <Em>{site}</Em> })}</AlertDialogDescription>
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
  const [open, setOpen] = useState(false)
  return (
    <>
      <BusyButton size="sm" variant="outline" busy={busy} spinning={busy && write.way === "reapply"} className={className}
        onClick={() => setOpen(true)}>{t("gateway.reapply")}</BusyButton>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <DialogMedia tone="warn"><RotateCcwIcon aria-hidden /></DialogMedia>
            <AlertDialogTitle>{t("gateway.reapplyTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("gateway.reapplyDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("commit.cancel")}</AlertDialogCancel>
            <Button disabled={busy} onClick={() => {
              setOpen(false)
              write.press({ enabled: true }, { what: t("gateway.title"), precondition: { kind: "replace", revision: gateway.version } })
            }}>{t("gateway.reapply")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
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

const settingsForm = (gateway: GatewayOn): Form<GatewayScope, GatewayInput, GatewayView, GatewayWay> => ({
  action: actions.gateway, way: "scope", what: t("gateway.settings"), blank: gateway.scope,
  stored: storedConnection(gateway, isGateway, (slot) => slot.ingress.scope),
  pinRevision: gateway.version,
  body: (scope) => ({ enabled: true, scope }),
  print: (app, on) => `${appWords(app)} · ${t(on ? "gateway.on" : "gateway.off")}`,
  shows: () => false, ownsNoAnswer: true,
})

export function GatewaySettings({ gateway, disabled = false, className }: { gateway: GatewayOn; disabled?: boolean; className?: string }) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null)
  return (
    <>
      {(listedApps(gateway).length > 0 || osWaits(gateway)) && (
        <Tip lines={[{ words: t("gateway.settings") }]}>
          <Button size="icon" variant="ghost" aria-haspopup="dialog" aria-label={t("gateway.settings")} disabled={disabled}
            className={className} onClick={(event) => setOpener(event.currentTarget)}><Settings2Icon /></Button>
        </Tip>
      )}
      {opener && <GatewaySettingsBody gateway={gateway} from={opener} onClose={() => setOpener(null)} />}
    </>
  )
}

/** Repairs use the saved configuration. Only Save submits the draft or closes its dialog. */
function GatewaySettingsBody({ gateway, from, onClose }: { gateway: GatewayOn; from: HTMLElement | null; onClose: () => void }) {
  const form = useForm(settingsForm(gateway))
  const write = useControl(actions.gateway, "scope")
  useCloseOnSave(write.saved, form, onClose)
  const out = form.phase === "out"
  const id = useId()
  const apps = GATEWAY_APPS.filter((app) => gateway.available[app] || gateway.scope[app] || form.touched.has(app))
  return (
    <FormDialog from={from} media={<ConnectionMedia kind="gateway" />} title={t("gateway.settings")} description={t("gateway.apps")}
      held={out && form.sending} dirty={form.dirty} kept={out || form.unheard} onClose={() => { form.discard(); onClose() }}>
      <div data-slot="gateway-settings" data-control={actions.gateway.control} className="flex min-w-0 flex-col gap-4">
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
              <div key={app} className="flex min-h-6 items-center gap-2">
                <Checkbox id={`${id}-${app}`} checked={form.shown[app]} disabled={out} onCheckedChange={(on) => form.edit({ [app]: on === true })} />
                <Label htmlFor={`${id}-${app}`} className="font-normal">{appWords(app)}</Label>
              </div>
            ))}
          </div>
        )}
        {form.unheard && <NoAnswerRetry status={form.failedWith} onRetry={form.retry} />}
        {apps.length > 0
          ? <ConnectionActions editing busy={out} slow={form.slow} canSave={form.dirty && !out && (!form.refusal || form.retries)} onSave={form.retries ? form.retry : form.press} />
          : <DialogClose asChild><Button variant="outline" className="self-end">{t("commit.close")}</Button></DialogClose>}
      </div>
    </FormDialog>
  )
}

// ───── the card that turns it on ─────

/** The Exit the card offers first: the first source with a server that works now, else the first source or group there is. Never
 * Block; with nothing to offer, none, for the reader to pick. */
function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit | null {
  const source = workingSource(view, servers) ?? view.sources[0]
  if (source) return { kind: "source", source: source.id }
  return view.groups[0] ? { kind: "group", group: view.groups[0].id } : null
}

export function NewGatewayDialog({ view, servers, list, onClose }: ConnectionDialogProps) {
  const write = useControlOwningNoAnswer(actions.gateway, "create")
  const creating = isPending(write.phase)
  const [start] = useState(() => startExit(view, servers))
  const [exit, setExit] = useState(start)
  const [scope, setScope] = useState<GatewayScope>(NO_APPS)
  const moved = exit === null || start === null ? exit !== start : !sameExit(exit, start)
  const dirty = moved || GATEWAY_APPS.some((app) => scope[app])
  useUnsaved(dirty)
  const installed = GATEWAY_APPS.filter((app) => view.host.available[app])
  const id = useId()
  const [tried, mark] = useTried(exit === null)
  const create = () => {
    if (exit === null) return mark()
    write.press({ enabled: true, exit, scope }, { what: t("gateway.title"), precondition: { kind: "create" } })
  }
  return (
    <FormDialog givesBack={false} media={<ConnectionMedia kind="gateway" />} title={t("gateway.new")} description={`${siteName(view)} · ${t("gateway.core.desc")}`} described className="scroll-pb-20"
      held={creating} dirty={dirty} kept={creating || noAnswer(write.phase)} onClose={onClose}>
      <div data-control={actions.gateway.control} className="flex min-w-0 flex-col gap-4">
        <ConnectionExit view={view} servers={servers} list={list} busy={creating} exit={exit} exitError={tried ? requiredWords() : null} onExit={setExit} exclude={isBlock} />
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
        <ConnectionActions busy={creating} slow={creating && write.slow} canSave onSave={create} />
      </div>
    </FormDialog>
  )
}
