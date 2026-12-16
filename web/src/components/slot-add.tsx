/* Add connection opens one dialog at a time. A missing UniFi key takes the VPN Client item to Settings. */
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react"
import { Link } from "react-router"
import { ChevronDownIcon, PlusIcon } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FieldGroup } from "@/components/ui/field"
import { ConnectionActions, ConnectionFields, ConnectionMedia, connectionNameError, type ConnectionDialogProps } from "@/components/connection-form"
import { NAME_REFUSALS } from "@/components/name-edit"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { FormDialog } from "@/components/form-dialog"
import { UNIFI_PART } from "@/components/app-shell"
import { EntityIcon } from "@/components/entity"
import type { ListenerKind } from "@/components/listener-form"
import { refusedExit } from "@/components/slot-write"
import { heldEnter } from "@/components/tile"
import { actions } from "@/lib/api"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { MAX_LISTENERS, type Exit, type ServerView, type View } from "@/lib/schema"
import { isPending, noAnswer, useControl, useControlOwningNoAnswer, useUnsaved } from "@/lib/use-write"
import { refusalWords, UNIFI_TROUBLES } from "@/lib/troubles"
import { boardBoxes, freeBridges, gatewayOf, isFeatureUnsupported, lanBridges, listenerBoard, nextSlotName, sameExit } from "@/lib/slots"

export type Adding = "client" | "gateway" | "smartDns" | ListenerKind

/** One kind in the menu: its mark and name, and at its end its room or why it has none, which a screen reader hears after the name.
 * A disabled kind dims its mark and name, never its reason. */
function Kind({ add, mark, name, about, disabled = false, to, onSelect }: {
  add: Adding; mark: ReactNode; name: string; about: ReactNode; disabled?: boolean; to?: { pathname: string; hash: string }; onSelect?: () => void
}) {
  const id = useId()
  const body = (
    <>
      <span className="flex items-center gap-2 group-data-disabled/dropdown-menu-item:opacity-50">{mark}<span>{name}</span></span>
      {about !== null && <span id={id} className="text-muted-foreground ml-auto max-w-40 min-w-0 text-right">{about}</span>}
    </>
  )
  const item = { "data-add": add, "aria-label": name, "aria-describedby": about !== null ? id : undefined, disabled, className: "data-disabled:opacity-100" }
  if (to) return <DropdownMenuItem asChild {...item}><Link to={to}>{body}</Link></DropdownMenuItem>
  return <DropdownMenuItem {...item} onSelect={onSelect}>{body}</DropdownMenuItem>
}

/** Beside the Connections heading, keep the full action name for assistive technology even on a narrow row. */
export function AddConnectionLabel() {
  return (
    <>
      <span className="@max-row/main:sr-only">{t("connections.add")}</span>
      <span aria-hidden className="@row/main:hidden">{t("commit.add")}</span>
      <ChevronDownIcon />
    </>
  )
}

export function AddConnection({ view, ref, onDialog }: { view: View; ref?: Ref<HTMLButtonElement>; onDialog: (kind: Adding) => void }) {
  const creating = isPending(useControl(actions.newSlot).phase)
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
  const usedDns = bridges - freeDns
  const lanFull = lan.free === 0
  const noLan = bridges === 0
  const fullLan = t("slots.limitReached", { used: lan.used, limit: MAX_LISTENERS })
  const count = (used: number, of: number) => t("connections.count", { used, limit: of })
  const networkUnsupported = isFeatureUnsupported(caps.network)
  /* Every kind on the LAN needs one of its networks. */
  const aboutLan = lanFull ? fullLan : noLan ? t("smartDns.noBridges") : null
  const aboutSmartDns = networkUnsupported ? unsupported
    : aboutLan !== null ? aboutLan
    : freeDns === 0 ? t("slots.limitReached", { used: usedDns, limit: bridges })
    : usedDns > 0 ? count(usedDns, bridges) : null
  const clientUnsupported = isFeatureUnsupported(caps.vpnClient)
  const noKey = !clientUnsupported && trouble === "noKey"
  const aboutClient = clientUnsupported ? unsupported
    : noKey ? t("slots.addApiKey")
    : trouble !== null ? t("shell.unifiLabel", { words: UNIFI_TROUBLES[trouble].words })
    : known && board.free === 0 ? t("slots.limitReached", { used: board.used, limit })
    : known ? count(board.used, limit) : null
  const on = gatewayOf(view) !== null
  const gatewayUnsupported = !on && isFeatureUnsupported(caps.gateway)
  return (
    <DropdownMenu open={open} onOpenChange={(next) => setOpen(next && !creating)}>
      <DropdownMenuTrigger asChild>
        <BusyButton ref={ref} icon={<PlusIcon />} busy={creating} onKeyDown={heldEnter} data-slot="add-connection" data-control={`${actions.newSlot.control} ${actions.gateway.control}`}><AddConnectionLabel /></BusyButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onKeyDownCapture={heldEnter}
        onCloseAutoFocus={(e) => {
          if (dialog.current) e.preventDefault()
          dialog.current = false
        }}>
        <Kind add="smartDns" mark={<EntityIcon kind="smartDns" />} name={t("connections.smartDns")}
          about={aboutSmartDns}
          disabled={networkUnsupported || lanFull || creating || freeDns === 0} onSelect={() => openDialog("smartDns")} />
        <Kind add="client" mark={<EntityIcon kind="vpnClient" />} name={t("connections.vpnClient")} about={aboutClient}
          disabled={clientUnsupported || (!noKey && (trouble !== null || (known && board.free === 0)))} to={noKey ? { pathname: "/settings", hash: UNIFI_PART } : undefined}
          onSelect={() => openDialog("client")} />
        {(["proxy", "forward"] as const).map((kind) => (
          <Kind key={kind} add={kind} mark={<EntityIcon kind={kind} />} name={t(kind === "proxy" ? "connections.proxy" : "connections.forward")} about={aboutLan}
            disabled={lanFull || noLan || creating} onSelect={() => openDialog(kind)} />
        ))}
        <DropdownMenuSeparator />
        <Kind add="gateway" mark={<EntityIcon kind="gateway" />} name={t("gateway.title")}
          about={on ? t("gateway.on") : gatewayUnsupported ? unsupported : null}
          disabled={on || gatewayUnsupported} onSelect={() => openDialog("gateway")} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A slot being made, which the dialog alone holds until Create: its name and Exit, the name it opened with, and, once Create was
 * pressed, how many creates of the board had landed by then. An edit takes the press back: the create that lands then is another's. */
type AddingSlot = { readonly offered: string; readonly name: string; readonly start: Exit; readonly exit: Exit; readonly pressedAt: number | null }

/** The Exit a new slot starts on: the first source with a server that works now, so a first client or listener carries traffic as
 * made, or Block while none has one. */
export function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit {
  const all = [...servers.values()]
  const working = view.sources.find((source) => all.some((s) => s.source === source.id && serverStanding(s) === "usable" && rate(s).rating !== "bad"))
  return working ? { kind: "source", source: working.id } : { kind: "block" }
}

export function NewClientDialog({ view, servers, list, onClose }: ConnectionDialogProps) {
  /* Each Create makes a slot at an id of its own, the store's, so one after a create that landed is a second slot, never a 412. */
  const add = useControlOwningNoAnswer(actions.newSlot)
  const creating = isPending(add.phase)
  const [adding, setAdding] = useState<AddingSlot>(() => {
    const offered = nextSlotName(view.slots, view.vpnClients)
    const start = startExit(view, servers)
    return { offered, name: offered, start, exit: start, pressedAt: null }
  })
  /* A listener uses this same create control. Its landing must keep a refused client draft intact. */
  const landed = adding.pressedAt !== null && add.landings > adding.pressedAt &&
    view.slots.some((slot) => slot.id === add.made && slot.ingress.kind === "vpnClient")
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
    const name = adding.name.trim()
    const { exit } = adding
    if (creating || invalid !== null) return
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
      <div data-control={actions.newSlot.control} onKeyDown={heldEnter} className="flex min-w-0 flex-col gap-4">
        <FieldGroup>
          <ConnectionFields view={view} servers={servers} list={list} busy={creating} name={adding.name} error={error}
            onName={(name) => setAdding({ ...adding, name, pressedAt: null })} exit={adding.exit} onExit={(exit) => setAdding({ ...adding, exit, pressedAt: null })} />
        </FieldGroup>
        {unheard !== null && <NoAnswerRetry status={unheard.status} onRetry={unheard.retry} />}
        <ConnectionActions busy={creating} slow={add.slow} canSave={invalid === null} onSave={create} notes={() => [
          { name: t("connections.note.ipv4"), words: t("slots.note.ipv4") },
          { name: t("connections.note.policyTable"), words: t("slots.note.policyTable") },
          { name: t("connections.note.quicPing"), words: t("slots.note.quicPing") },
        ]} />
      </div>
    </FormDialog>
  )
}
