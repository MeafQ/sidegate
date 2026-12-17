/* Close connections: the Traffic page's button beside Clear, and the ask before live connections close. What closes is what the
 * page's pick shows, and nothing in the ask changes it: every connection but UniFi OS, one connection, or one LAN client's
 * traffic on a selected connection or the ones it used. Each press sends once, since a retry could close a new connection.
 *
 * Slots: [Close connections], its card saying why while nothing it shows can close. The ask is [header: DialogMedia + title +
 * natural description using inline ● Connection marks] [ToneNote 0..1 when a kernel skips VPN TCP] [failure 0..1] [Cancel] [Close all | Close].
 * Worst-case fit: the ask is a dialog's width, descriptions wrap naturally; its buttons stack on a phone. */
import { useRef, useState, type ReactNode, type RefObject } from "react"
import { MonitorSmartphoneIcon, UnplugIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { BusyButton, NoAnswer } from "@/components/commit"
import { DialogMedia, Em, listedEm, listedNodes, rich } from "@/components/manifest"
import { SlotDot, ToneNote } from "@/components/status"
import { say } from "@/components/toast"
import { clientLabel, type Census, type TrafficPick } from "@/components/traffic-picker"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { ApiError, api, errorWords, unanswered, type CloseFlowsView, type ServerView, type SlotView } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { listed } from "@/lib/format"
import { t, tp, type MessageKey } from "@/lib/i18n"
import { canCloseClient, isListener, isSmartDns, slotName } from "@/lib/slots"
import type { ControlKey } from "@/lib/write"

const CONTROL = "close-connections" as ControlKey

type Servers = Map<ServerView["id"], ServerView>
type Client = { readonly ip: string; readonly name: string }

/** What a press closes: every connection but UniFi OS, `spared` where it stands; one connection; or one client's traffic on the
 * connections it can close it on, `kept` those a kernel without single-socket close leaves open. */
type Target =
  | { readonly kind: "all"; readonly slots: readonly SlotView[]; readonly spared: SlotView | undefined }
  | { readonly kind: "slot"; readonly slot: SlotView }
  | { readonly kind: "client"; readonly client: Client; readonly slots: readonly SlotView[]; readonly kept: readonly SlotView[] }

const isLan = (slot: SlotView) => isListener(slot) || isSmartDns(slot)
const isVpn = (slot: SlotView) => slot.ingress.kind === "vpnClient"
const isGateway = (slot: SlotView) => slot.ingress.kind === "gateway"

/** What the pick closes, or why nothing it shows can close. */
type CloseTarget = Target | { readonly why: MessageKey }

export function closeTarget(pick: TrafficPick, census: Census, slots: readonly SlotView[], tcpDestroy: boolean): CloseTarget {
  const selected = slots.find((s) => s.id === pick.slot)
  if (selected && isSmartDns(selected) && selected.exit.kind === "direct") return { why: "traffic.close.directOnly" }
  if (!pick.client) {
    if (selected) return { kind: "slot", slot: selected }
    const lan = slots.filter((s) => !isGateway(s))
    return lan.length > 0 ? { kind: "all", slots: lan, spared: slots.find(isGateway) } : { why: "traffic.close.allBlocked" }
  }
  const { ip, name } = pick.client
  if (!canCloseClient(ip)) return { why: "traffic.close.ipv4Only" }
  if (selected && isGateway(selected)) return { why: "traffic.gatewayClient" }
  const active = census.clients.find((c) => c.ip === ip)
  // A specific connection permits a client close even before its first new
  // flow. Across connections keep the scope to those seen in this recording.
  const applicable = selected ? [selected] : slots.filter((s) => !isGateway(s) && active?.slots.has(s.id))
    .toSorted((a, b) => (active?.slots.get(b.id) ?? 0) - (active?.slots.get(a.id) ?? 0))
  if (applicable.length === 0) return { why: "traffic.close.pickConnection" }
  const kept = tcpDestroy ? [] : applicable.filter(isVpn)
  const closable = applicable.filter((s) => !kept.includes(s))
  if (closable.length === 0) return { why: "traffic.close.clientBlocked" }
  return { kind: "client", client: { ip, name: active?.name || name }, slots: closable, kept }
}

/** Connections by name in a plain toast run: "EU and Laptop proxy". */
const named = (slots: readonly SlotView[]) => listed(slots.map((s) => t("traffic.close.named", { name: slotName(s) })))

/** An inline connection mention matching Sidegate's established ● Connection style. */
function InlineSlot({ slot, servers }: { slot: SlotView; servers: Servers }) {
  return (
    <span data-slot="inline-slot" className="text-foreground inline-flex items-center gap-1.5 font-medium whitespace-nowrap">
      <SlotDot slot={slot} servers={servers} decorative />
      <span>{slotName(slot)}</span>
    </span>
  )
}

/** Human summary of a group of connections by type, with each count emphasized: "**9 VPN Clients**, **1 proxy** and **1 port forward**". */
function summarizeSlots(slots: readonly SlotView[]): ReactNode {
  const vpn = slots.filter(isVpn).length
  const proxies = slots.filter((s) => s.ingress.kind === "proxy").length
  const forwards = slots.filter((s) => s.ingress.kind === "forward").length
  const dns = slots.filter(isSmartDns).length
  return listedEm([
    vpn > 0 ? tp("traffic.close.vpnClients", vpn) : null,
    proxies > 0 ? tp("traffic.close.proxies", proxies) : null,
    forwards > 0 ? tp("traffic.close.forwards", forwards) : null,
    dns > 0 ? tp("traffic.close.smartDns", dns) : null,
  ].filter((part): part is string => part !== null))
}

const slotsOf = (target: Target): readonly SlotView[] => (target.kind === "slot" ? [target.slot] : target.slots)

/** What the closes did, in a line: connections closed, TCP ones where only VPN Clients answered, those skipped, and a UDP reset. */
function outcome(results: readonly { slot: SlotView; result: CloseFlowsView }[]): string {
  const closed = results.reduce((n, { result }) => n + result.tcpClosed + result.lanClosed, 0)
  const skipped = results.reduce((n, { result }) => n + result.tcpSkipped, 0)
  const tcpOnly = results.every(({ slot }) => !isLan(slot))
  const parts = [
    closed > 0 && tp(tcpOnly ? "traffic.close.closedTcp" : "traffic.close.closed", closed),
    skipped > 0 && tp("traffic.close.skipped", skipped),
    results.some(({ result }) => result.udpReset) && t("traffic.close.udpReset"),
  ].filter((part): part is string => typeof part === "string")
  return parts.length > 0 ? parts.join(" · ") : t("traffic.close.nothing")
}

/** The ask's copy and tone: plain natural prose scaling with blast radius, with established inline entity marks. */
function askCopy(target: Target, servers: Servers, tcpDestroy: boolean): {
  title: string; description: ReactNode; tone: "bad" | "warn" | "calm"; confirm: string; note: ReactNode | null
} {
  if (target.kind === "all") {
    const vpnCount = target.slots.filter(isVpn).length
    const lanSlots = target.slots.filter(isLan)
    const unifi = target.spared ? ` ${t("traffic.close.unifiUnaffected")}` : null
    if (!tcpDestroy && vpnCount > 0) {
      const vpn = <Em>{tp("traffic.close.vpnClients", vpnCount)}</Em>
      const main = lanSlots.length > 0
        ? rich("traffic.close.allUdpAndLan", { vpn, lan: summarizeSlots(lanSlots) })
        : rich("traffic.close.allUdpOnly", { vpn })
      return {
        title: t("traffic.close.allTitle"),
        description: <>{main}{unifi}</>,
        tone: "bad",
        confirm: t("traffic.close.closeAll"),
        note: null,
      }
    }
    return {
      title: t("traffic.close.allTitle"),
      description: <>{rich("traffic.close.allDesc", { scope: summarizeSlots(target.slots) })}{unifi}</>,
      tone: "bad",
      confirm: t("traffic.close.closeAll"),
      note: null,
    }
  }
  if (target.kind === "slot") {
    const name = slotName(target.slot)
    if (isGateway(target.slot)) {
      return {
        title: t("traffic.close.gatewayTitle"),
        description: t(tcpDestroy ? "traffic.close.gatewayDesc" : "traffic.close.gatewayUdpOnly"),
        tone: "bad",
        confirm: t("traffic.close.confirm"),
        note: null,
      }
    }
    const udpOnly = !isLan(target.slot) && !tcpDestroy
    const descKey = isSmartDns(target.slot) ? "traffic.close.smartDnsDesc" : udpOnly ? "traffic.close.slotUdpOnly" : "traffic.close.slotDesc"
    return {
      title: t("traffic.close.slotTitle", { name }),
      description: rich(descKey, { name: <InlineSlot slot={target.slot} servers={servers} /> }),
      tone: "warn",
      confirm: t("traffic.close.confirm"),
      note: null,
    }
  }
  const { client, slots, kept } = target
  const clientNode = client.name
    ? <><Em>{client.name}</Em> (<bdi dir="ltr" className="tabular-nums">{client.ip}</bdi>)</>
    : <Em ltr>{client.ip}</Em>
  const where = listedNodes(slots.map((slot) => (
    isLan(slot)
      ? <InlineSlot key={slot.id} slot={slot} servers={servers} />
      : rich("traffic.close.namedTcp", { name: <InlineSlot key={slot.id} slot={slot} servers={servers} /> })
  )))
  return {
    title: t("traffic.close.clientTitle"),
    description: rich("traffic.close.clientDesc", { client: clientNode, where }),
    tone: "calm",
    confirm: t("traffic.close.confirm"),
    note: kept.length > 0 ? rich("traffic.close.clientKept", { names: listedNodes(kept.map((s) => <InlineSlot key={s.id} slot={s} servers={servers} />)) }) : null,
  }
}

/** The toast's subject: every connection, one, or a client. */
function whatOf(target: Target): string {
  if (target.kind === "all") return t("traffic.pick.everyConnection")
  if (target.kind === "slot") return slotName(target.slot)
  return clientLabel(target.client)
}

/** Close connections beside Clear, which asks before it closes what the pick shows, and while nothing it shows can close, says why. */
export function CloseConnections({ target, servers, tcpDestroy }: {
  target: CloseTarget; servers: Servers; tcpDestroy: boolean
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [ask, setAsk] = useState<Target | null>(null)
  const blocked = "why" in target
  const button = (
    <Button ref={trigger} type="button" variant="outline" data-control={CONTROL} aria-haspopup="dialog" aria-disabled={blocked || undefined}
      className="shrink-0 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent dark:aria-disabled:hover:bg-input/30"
      onClick={(e) => { if (blocked) e.preventDefault(); else setAsk(target) }}>
      <UnplugIcon aria-hidden className="size-3.5" />{t("traffic.closeConnections")}
    </Button>
  )
  return (
    <>
      {blocked ? <Tip lines={[{ words: t(target.why) }]}>{button}</Tip> : button}
      {ask && <CloseAsk target={ask} servers={servers} tcpDestroy={tcpDestroy} onDone={() => setAsk(null)} trigger={trigger} />}
    </>
  )
}

/** The ask: what the press closes on this gateway, and the one press that sends it. */
function CloseAsk({ target, servers, tcpDestroy, onDone, trigger }: {
  target: Target; servers: Servers; tcpDestroy: boolean; onDone: () => void; trigger: RefObject<HTMLButtonElement | null>
}) {
  const [open, setOpen] = useState(true)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<unknown>(null)
  const copy = askCopy(target, servers, tcpDestroy)
  const finish = () => {
    setOpen(false)
    onDone()
  }
  const send = async () => {
    if (sending) return
    setSending(true)
    setFailed(null)
    const slots = slotsOf(target)
    const ip = target.kind === "client" ? target.client.ip : undefined
    const settled = await Promise.allSettled(slots.map((slot) => api.closeSlotFlows(slot.id, ip)))
    setSending(false)
    const done = settled.flatMap((r, i) => (r.status === "fulfilled" ? [{ slot: slots[i] as SlotView, result: r.value }] : []))
    const lost = settled.flatMap((r, i) => (r.status === "rejected" ? [{ slot: slots[i] as SlotView, error: r.reason as unknown }] : []))
    /* Nothing answered: the ask stays, saying so. Some did: the toast says what closed and where it couldn't. */
    if (done.length === 0) {
      setFailed((lost.find((l) => unanswered(l.error)) ?? lost[0])?.error ?? null)
      return
    }
    finish()
    const why = [outcome(done), lost.length > 0 ? t("traffic.close.failedOn", { names: named(lost.map((l) => l.slot)) }) : null].filter(Boolean).join(" · ")
    say({ id: CONTROL, mark: lost.length > 0 ? "warning" : "ok", what: whatOf(target), why, muted: null, button: null, stays: lost.length > 0 }, () => {})
  }
  /* No answer may have closed some: it says so where Close was pressed. A refusal closed nothing: it says why. */
  const noAnswer = failed !== null && unanswered(failed)
  const refusal = failed instanceof ApiError && !noAnswer ? (failed.kind === "mismatch" ? t("page.pageOutOfDate") : errorWords(failed)) : null
  return (
    <AlertDialog open={open} onOpenChange={(on) => { if (!on && !sending) finish() }}>
      <AlertDialogContent data-slot="close-connections" data-target={target.kind}
        onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
        <AlertDialogHeader>
          <DialogMedia tone={copy.tone}>
            {copy.tone === "calm" ? <MonitorSmartphoneIcon aria-hidden /> : <UnplugIcon aria-hidden />}
          </DialogMedia>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {copy.note !== null && <ToneNote tone="warn" data-slot="close-kept">{copy.note}</ToneNote>}
        {noAnswer && <NoAnswer status={failed instanceof ApiError && failed.status >= 500 ? failed.status : null} />}
        {refusal !== null && <ToneNote tone="bad" role="status" data-slot="close-refused">{refusal}</ToneNote>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>{t("commit.cancel")}</AlertDialogCancel>
          <BusyButton variant="destructive" busy={sending} onClick={() => void send()}>{copy.confirm}</BusyButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
