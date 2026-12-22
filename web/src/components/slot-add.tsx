/* Add connection opens one dialog at a time. A missing or refused UniFi key takes the VPN Client item to Settings. */
import { useId, useLayoutEffect, useRef, useState, type Ref } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, PlusIcon } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FieldGroup } from "@/components/ui/field"
import { ConnectionActions, ConnectionFields, ConnectionMedia, connectionNameError, startExit, type ConnectionDialogProps } from "@/components/connection-form"
import { NAME_REFUSALS } from "@/components/name-edit"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { FormDialog } from "@/components/form-dialog"
import { UNIFI_PART } from "@/components/app-shell"
import { CONNECTION_BADGE, EntityIcon } from "@/components/entity"
import type { ListenerKind } from "@/components/listener-form"
import { refusedExit } from "@/components/slot-write"
import { actions } from "@/lib/api"
import { heldEnter } from "@/lib/focus"
import { t } from "@/lib/i18n"
import { MAX_LISTENERS, type Exit, type View } from "@/lib/schema"
import { isPending, noAnswer, useControlOwningNoAnswer, useUnsaved } from "@/lib/use-write"
import { refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import { freeBridges } from "@/lib/network-scope"
import { boardBoxes, gatewayOf, isFeatureUnsupported, lanBridges, listenerBoard, nextSlotName, sameExit } from "@/lib/slots"

export type Adding = "client" | "gateway" | "smartDns" | ListenerKind

function Kind({ add, name, about, disabled = false, to, onSelect }: {
  add: Adding; name: string; about: string | null; disabled?: boolean; to?: { pathname: string; hash: string }; onSelect?: () => void
}) {
  const connectionKind = add === "client" ? "vpnClient" : add
  const hint = useId()
  const status = useId()
  const body = (
    <>
      <span className={cn("mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md group-data-disabled/dropdown-menu-item:opacity-50", CONNECTION_BADGE[connectionKind])}>
        <EntityIcon kind={connectionKind} className="size-3.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex w-full items-baseline gap-2">
          <span className="font-medium group-data-disabled/dropdown-menu-item:opacity-50">{name}</span>
          {about && <span id={status} className="text-muted-foreground ml-auto shrink-0 text-right">{about}</span>}
        </span>
        <span id={hint} className="text-muted-foreground text-xs leading-snug pointer-coarse:text-2xs">{t(`connections.hint.${add}`)}</span>
      </span>
    </>
  )
  const item = { textValue: name, "data-add": add, "aria-label": name, "aria-describedby": about ? `${hint} ${status}` : hint, disabled, className: "items-start gap-2.5 px-2.5 py-2 data-disabled:opacity-100" }
  if (to) return <DropdownMenuItem asChild {...item}><Link to={to}>{body}</Link></DropdownMenuItem>
  return <DropdownMenuItem {...item} onSelect={onSelect}>{body}</DropdownMenuItem>
}

/** Beside the Connections heading, keep the full action name for assistive technology even on a narrow row. */
export function AddConnectionLabel({ full = false }: { full?: boolean }) {
  if (full) return <>{t("connections.add")}<ChevronDownIcon /></>
  return (
    <>
      <span className="@max-dock/main:sr-only">{t("connections.add")}</span>
      <span aria-hidden className="@dock/main:hidden">{t("commit.add")}</span>
      <ChevronDownIcon />
    </>
  )
}

const addControls = [...Object.values(actions.newSlot), actions.gateway].map((action) => action.control).join(" ")

export function AddConnection({ view, creating, ref, onDialog, variant, onboarding }: {
  view: View; creating: boolean; ref?: Ref<HTMLButtonElement>; onDialog: (kind: Adding) => void; variant: "default" | "outline"; onboarding: boolean
}) {
  const [open, setOpen] = useState(false)
  const dialog = useRef(false)
  const openDialog = (kind: Adding) => {
    dialog.current = true
    onDialog(kind)
  }
  const caps = view.host.capabilities
  const unsupported = t("connections.notSupported")
  const board = boardBoxes(view.slots, view.vpnClients)
  const { known, limit } = view.vpnClients
  const trouble = view.unifiTrouble
  const lan = listenerBoard(view.slots)
  const bridges = lanBridges(view.host.interfaces).length
  const freeDns = freeBridges(view.slots, view.host.interfaces).length
  const exclusive = bridges - freeDns
  const lanFull = lan.free === 0
  const noLan = bridges === 0
  const fullLan = t("slots.limitReached", { used: lan.used, limit: MAX_LISTENERS })
  const count = (used: number, of: number) => t("connections.count", { used, limit: of })
  const networkUnsupported = isFeatureUnsupported(caps.network)
  /* Every kind on the LAN needs one of its networks. */
  const aboutLan = lanFull ? fullLan : noLan ? t("smartDns.noBridges") : null
  const aboutSmartDns = networkUnsupported ? unsupported
    : aboutLan !== null ? aboutLan
    : freeDns === 0 ? t("slots.limitReached", { used: exclusive, limit: bridges })
    : exclusive > 0 ? count(exclusive, bridges) : null
  const clientUnsupported = isFeatureUnsupported(caps.vpnClient)
  const wantsKey = !clientUnsupported && (trouble === "noKey" || trouble === "keyRefused")
  const aboutClient = clientUnsupported ? unsupported
    : wantsKey ? t(trouble === "noKey" ? "slots.addApiKey" : "slots.replaceApiKey")
    : trouble !== null ? t("shell.unifiLabel", { words: UNIFI_TROUBLES[trouble].words })
    : known && board.free === 0 ? t("slots.limitReached", { used: board.used, limit })
    : known ? count(board.used, limit) : null
  const on = gatewayOf(view) !== null
  const gatewayUnsupported = !on && isFeatureUnsupported(caps.gateway)
  return (
    <DropdownMenu open={open} onOpenChange={(next) => setOpen(next && !creating)}>
      <DropdownMenuTrigger asChild>
        <BusyButton ref={ref} icon={<PlusIcon />} busy={creating} onKeyDown={heldEnter} data-slot="add-connection" data-control={addControls}
          variant={variant} className={onboarding ? "@max-[30rem]/main:w-full" : undefined}>
          <AddConnectionLabel full={onboarding} />
        </BusyButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onKeyDownCapture={heldEnter}
        onCloseAutoFocus={(e) => {
          if (dialog.current) e.preventDefault()
          dialog.current = false
        }}>
        <Kind add="smartDns" name={t("connections.smartDns")}
          about={aboutSmartDns}
          disabled={networkUnsupported || lanFull || creating || freeDns === 0} onSelect={() => openDialog("smartDns")} />
        <Kind add="client" name={t("connections.vpnClient")} about={aboutClient}
          disabled={clientUnsupported || (!wantsKey && (trouble !== null || (known && board.free === 0)))} to={wantsKey ? { pathname: "/settings", hash: UNIFI_PART } : undefined}
          onSelect={() => openDialog("client")} />
        <DropdownMenuSeparator />
        {(["proxy", "forward"] as const).map((kind) => (
          <Kind key={kind} add={kind} name={t(kind === "proxy" ? "connections.proxy" : "connections.forward")} about={aboutLan}
            disabled={lanFull || noLan || creating} onSelect={() => openDialog(kind)} />
        ))}
        <DropdownMenuSeparator />
        <Kind add="gateway" name={t("gateway.title")}
          about={on ? t("gateway.on") : gatewayUnsupported ? unsupported : null}
          disabled={on || gatewayUnsupported} onSelect={() => openDialog("gateway")} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A slot being made, which the dialog alone holds until Create: its name and Exit, the name it opened with, and, once Create was
 * pressed, how many client creates had landed by then. An edit takes the press back: the create that lands then is another's. */
type AddingSlot = { readonly offered: string; readonly name: string; readonly start: Exit; readonly exit: Exit; readonly pressedAt: number | null }

export function NewClientDialog({ view, servers, list, onClose }: ConnectionDialogProps) {
  /* Each Create makes a slot at an id of its own, the store's, so one after a create that landed is a second slot, never a 412. */
  const add = useControlOwningNoAnswer(actions.newSlot.client)
  const creating = isPending(add.phase)
  const [adding, setAdding] = useState<AddingSlot>(() => {
    const offered = nextSlotName(view.slots, view.vpnClients, "vpnClient")
    const start = startExit(view, servers)
    return { offered, name: offered, start, exit: start, pressedAt: null }
  })
  const landed = adding.pressedAt !== null && add.landings > adding.pressedAt
  useLayoutEffect(() => { if (landed) onClose() }, [landed, onClose])
  /* A refused name is the dialog's to draw while it holds what Create sent; gone, its toast says it. */
  const held = useRef(false)
  useLayoutEffect(() => {
    held.current = adding.pressedAt !== null
    return () => { held.current = false }
  }, [adding])
  /* The create that lands lists the slot under the name the dialog still holds, which then is its own. */
  const invalid = creating ? null : connectionNameError(adding.name, view)
  const refused = creating || adding.pressedAt === null ? null : add.refusal
  const create = () => {
    if (invalid !== null) return
    const name = adding.name.trim()
    const { exit } = adding
    setAdding({ ...adding, pressedAt: add.landings })
    add.press({ name, exit, ingress: { kind: "vpnClient" } }, {
      what: name, precondition: { kind: "create" }, refused: (refusal) => refusedExit(refusal.reason, exit, view, servers),
      shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && held.current,
    })
  }
  const untouched = adding.name === adding.offered && sameExit(adding.exit, adding.start)
  /* Retry sends the create kept again under its key. Its landing closes the dialog while the dialog holds what it sent, or nothing
   * typed, as a dialog opened again over a kept create; an edit since stays for a Create of its own. */
  const retry = () => {
    if (adding.pressedAt === null && untouched) setAdding({ ...adding, pressedAt: add.landings })
    add.retry()
  }
  const unheard = noAnswer(add.phase) ? { status: add.failedWith, retry } : null
  /* A create out, or kept for its Retry with the dialog still as sent, is the write store's: its toast takes it over once the dialog goes. */
  const kept = creating || (unheard !== null && adding.pressedAt !== null)
  useUnsaved(!untouched)
  if (landed) return null
  const error = invalid ?? (refused && refusalWords(refused))
  return (
    <FormDialog givesBack={false} media={<ConnectionMedia kind="vpnClient" />} title={t("slots.newClient")} description={t("slots.clientAbout")} described className="scroll-pb-20"
      held={creating} dirty={!untouched} kept={kept} onClose={onClose}>
      <div data-control={actions.newSlot.client.control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup>
          <ConnectionFields view={view} servers={servers} list={list} busy={creating} name={adding.name} error={error}
            onName={(name) => setAdding({ ...adding, name, pressedAt: null })} exit={adding.exit} onExit={(exit) => setAdding({ ...adding, exit, pressedAt: null })} />
        </FieldGroup>
        {unheard !== null && <NoAnswerRetry status={unheard.status} onRetry={unheard.retry} />}
        <ConnectionActions busy={creating} slow={add.slow} canSave onSave={create} notes={() => [
          { name: t("connections.note.ipv4"), words: t("slots.note.ipv4") },
          { name: t("connections.note.policyTable"), words: t("slots.note.policyTable") },
          { name: t("connections.note.quicPing"), words: t("slots.note.quicPing") },
        ]} />
      </div>
    </FormDialog>
  )
}
