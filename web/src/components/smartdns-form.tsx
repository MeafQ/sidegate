/* Network routing's dialogs, in a `FormDialog`: a new one's, with its name and Exit, or a stored one's settings, whose name and Exit its
 * tile holds, with how it stands and, where its route matches domains, a check of its DNS from the device the page is open on.
 *
 * Slots: [Name][Exit] on a new one; [Networks]; [Allowed clients]; a stored one's Live status [status · Verify][warnings 0..n]
 * [IPv4 DNS][IPv6 DNS], or what it takes where it leaves DNS alone, then [a row to each network] where it is on several; a new one's
 * limits; the Save's no answer; [Cancel][Create | Save].
 * Variant predicate: a bridge takes one Network routing, so a bridge another holds can't be chosen. Allowed clients are of one network:
 * on several the field gives way to a line that says so, unless it holds words, which it keeps and refuses. A check is of what is
 * stored, so it waits while the draft holds an edit. On several networks their rows say the queries and the last check of each, so the
 * two families stand only for a check made here.
 * Worst-case fit: the fields and the two checks pair up where the dialog has room, one under another on a phone. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { FieldGroup } from "@/components/ui/field"
import { Item, ItemContent, ItemTitle } from "@/components/ui/item"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { AllowField, allowTrouble, ConnectionActions, ConnectionFields, ConnectionMedia, connectionNameError, NetworksField, networksTrouble, type ConnectionDialogProps } from "@/components/connection-form"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS } from "@/components/name-edit"
import { EXIT_REFUSALS } from "@/components/slot-write"
import { DotMark, Pending, Quiet, ToneNote } from "@/components/status"
import { actions, api, ApiError, errorWords, unanswered, type SlotWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, count } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type Exit, type HostInterface, type SlotEdit, type SlotInput, type SlotView, type SmartDNSBridge, type SmartDNSObservation, type SmartDNSProbeResult, type View } from "@/lib/schema"
import { bridgeChoices, bridgeHolder, bridgeLabel, bridgeName, failedReason, formatAllow, freeBridges, isExposure, isInert, isNameTaken, isSmartDns, MAX_SMART_DNS_ALLOW_PAIRS, networksTitle, nextSlotName, readAllow, slotDefaultExit, smartDnsBridgeFault, smartDnsBridgeWarnings, smartDnsExposureWords, smartDnsFailedBridges, smartDnsState, smartDnsWarnings, warnedNetworks, type LanBridge, type SmartDns, type SmartDnsWarning } from "@/lib/slots"
import { refusalWords } from "@/lib/troubles"
import { useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"

/** A draft of Network routing. A new one's name and Exit are its own; a stored one's are its tile's. */
type SmartDnsDraft = { name: string; exit: Exit; interfaces: string[]; allow: string }

const storedDraft = ({ name, exit, ingress }: SmartDns): SmartDnsDraft =>
  ({ name, exit, interfaces: ingress.interfaces, allow: formatAllow(ingress.allow) })

const ingressOf = (d: SmartDnsDraft) => ({ kind: "smartDns" as const, interfaces: d.interfaces, allow: readAllow(d.allow).entries })

/** The field a refusal stands under. Any other stands under the one field the write changed, or is a toast. */
const FIELD_OF: Record<string, keyof SmartDnsDraft> = {
  nameTaken: "name", nameMissing: "name", nameTooLong: "name", bridgeBusy: "interfaces", interfaceDown: "interfaces",
  ...Object.fromEntries([...EXIT_REFUSALS].map((reason) => [reason, "exit" as const])),
}
const fieldOf = (reason: string, changed: ReadonlySet<keyof SmartDnsDraft>): keyof SmartDnsDraft | undefined =>
  FIELD_OF[reason] ?? (changed.size === 1 ? [...changed][0] : undefined)

/** What both forms share: their draft's words and where a refusal stands. Each draws its no answer with its own Retry. */
const formCommon = (blank: SmartDnsDraft) => ({
  blank,
  print: (field: keyof SmartDnsDraft, value: SmartDnsDraft[keyof SmartDnsDraft]): string | null => (field === "exit" ? null : Array.isArray(value) ? value.join(", ") : String(value)),
  shows: (refusal: { reason: string }, changed: ReadonlySet<keyof SmartDnsDraft>) => NAME_REFUSALS.has(refusal.reason) || refusal.reason in FIELD_OF || changed.size === 1,
  fieldOf,
  ownsNoAnswer: true,
})

/** A new one's form, on the board's one Add control. */
const newForm = (blank: SmartDnsDraft): Form<SmartDnsDraft, SlotInput, SlotView> => ({
  ...formCommon(blank),
  action: actions.newSlot,
  what: blank.name,
  stored: () => null,
  body: (d) => ({ name: d.name.trim(), exit: d.exit, ingress: ingressOf(d) }),
})

/** A stored one's settings, on its slot's one control as a way of its own. */
const settingsForm = (slot: SmartDns): Form<SmartDnsDraft, SlotEdit, SlotView, SlotWay> => ({
  ...formCommon(storedDraft(slot)),
  action: actions.slot(slot.id),
  way: "settings",
  what: slot.name,
  stored: (data) => {
    const now = (data as View | undefined)?.slots.find((s) => s.id === slot.id)
    return now && isSmartDns(now) ? { value: storedDraft(now), revision: now.version } : null
  },
  body: (d) => ({ kind: "setIngress", ingress: ingressOf(d) }),
})

/** The name a new one is offered: UniFi's for its one network, or the next free "Network N". */
function offeredName(view: View, bridges: readonly string[]): string {
  const network = bridges.length === 1 ? view.host.interfaces.find((at) => at.name === bridges[0] && at.network)?.network?.trim() : undefined
  return network && network.length <= MAX_NAME_LENGTH && !isNameTaken(network, view) ? network : nextSlotName(view.slots, view.vpnClients, "Network")
}

/** A new one's dialog, on Direct until an Exit is picked, so a Create alone moves no traffic. It closes as its create lands. */
export function NewSmartDnsDialog(dialog: ConnectionDialogProps) {
  const { view } = dialog
  const [blank] = useState<SmartDnsDraft>(() => {
    const interfaces = freeBridges(view.slots, view.host.interfaces).slice(0, 1).map((bridge) => bridge.name)
    return { name: offeredName(view, interfaces), exit: { kind: "direct" }, interfaces, allow: "" }
  })
  const form = useForm(newForm(blank))
  const control = useControl(actions.newSlot)
  return <SmartDnsFields slot={null} form={form} landings={control.landings} {...dialog} />
}

/** A stored one's settings, with the live check. It closes as its Save lands. */
export function SmartDnsSettingsDialog({ slot, ...dialog }: ConnectionDialogProps & { slot: SmartDns }) {
  const form = useForm(settingsForm(slot))
  const control = useControl(actions.slot(slot.id), "settings")
  return <SmartDnsFields slot={slot} form={form} landings={control.landings} {...dialog} />
}

/** The dialog's fields over either form. */
function SmartDnsFields({ slot, form, landings, view, servers, list, onClose }: ConnectionDialogProps & {
  slot: SmartDns | null; landings: number
  form: FormView<SmartDnsDraft> & { edit: (patch: Partial<SmartDnsDraft>) => void; discard: () => void; press: () => void; retry: () => void }
}) {
  const out = form.phase === "out"
  const d = form.shown
  const f = `smartdns-${useId()}`
  const stored = slot?.ingress.interfaces ?? []
  const chosen = bridgeChoices(view.host.interfaces, d.interfaces).filter((bridge) => d.interfaces.includes(bridge.name))
  const several = d.interfaces.length > 1

  /* Once this opening's write lands, the dialog closes onto the tile it made or changed. */
  const [landedBefore] = useState(landings)
  useEffect(() => {
    if (landings === landedBefore) return
    form.discard()
    onClose()
  })

  const refused = (field: keyof SmartDnsDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const held = d.interfaces.flatMap((bridge) => { const holder = bridgeHolder(view.slots, bridge, slot?.id); return holder ? [{ bridge, holder }] : [] })[0]
  const { exit } = d
  const route = exit.kind === "route" ? view.routes.find((r) => r.id === exit.route) : undefined

  const nameError = slot !== null ? null : connectionNameError(d.name, view) ?? refused("name")
  const networksError = held ? t("smartDns.bridgeHeld", { name: held.holder.name, network: bridgeName(view.host.interfaces, held.bridge) })
    : networksTrouble(d.interfaces, stored, view.host.interfaces) ?? refused("interfaces")
  const typed = d.allow.trim() !== ""
  const uniqueAllow = new Set(readAllow(d.allow).entries).size
  const allowError = allowTrouble(d.allow)
    ?? (d.interfaces.length * uniqueAllow > MAX_SMART_DNS_ALLOW_PAIRS ? t("smartDns.allowTooManyPairs", { limit: MAX_SMART_DNS_ALLOW_PAIRS }) : refused("allow"))
  const exitError = slot !== null ? null : refused("exit")
  const ready = [nameError, networksError, allowError, exitError].every((e) => e === null) && (slot === null || form.dirty)
  const can = !out && ready && (form.refusal === null || form.retries)
  const press = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const pickNetworks = (interfaces: string[]) => form.edit({
    interfaces,
    /* The name follows the networks until it is the reader's own. */
    ...(slot === null && d.name === offeredName(view, d.interfaces) ? { name: offeredName(view, interfaces) } : {}),
  })
  const ipv6 = chosen.some((bridge) => bridge.ipv6) || slot?.smartDns.bridges.some((row) => row.ipv6Bridge && d.interfaces.includes(row.bridge))
  /* An allow list names no IPv6 client, so IPv6 gets past what would answer its DNS or take its default. */
  const passesIpv6 = slotDefaultExit({ exit }, view.routes).kind !== "direct" || (route?.rules.some((r) => r.domains > 0) ?? false)

  const subnets = chosen.flatMap((bridge) => bridge.prefixes)
  const allowAbout = several ? t("smartDns.allowSubnets") : subnets.length > 0 ? t("smartDns.allowSubnet", { subnet: subnets.join(", ") }) : t("smartDns.allowAbout")

  return (
    <FormDialog givesBack={slot !== null} className="scroll-pb-20" media={<ConnectionMedia kind="smartDns" />} title={slot ? t("listener.settingsOf", { name: slot.name }) : t("smartDns.new")}
      description={slot ? networksTitle(view.host.interfaces, slot.ingress.interfaces) : t("smartDns.about")} described={slot === null} held={out && form.sending} dirty={form.dirty} kept={out || form.unheard}
      onClose={() => { form.discard(); onClose() }}>
      <div data-slot="smartdns-form" data-control={(slot ? actions.slot(slot.id) : actions.newSlot).control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="gap-3">
          {slot === null && (
            <ConnectionFields view={view} servers={servers} list={list} busy={out} name={d.name} error={nameError} onName={(name) => form.edit({ name })}
              exit={exit} onExit={(next) => form.edit({ exit: next })} exitError={exitError} />
          )}
          <NetworksField id={`${f}-networks`} host={view.host.interfaces} stored={stored} value={d.interfaces} error={networksError} busy={out} onChange={pickNetworks}
            taken={(bridge) => { const holder = bridgeHolder(view.slots, bridge, slot?.id); return holder ? t("smartDns.bridgeTaken", { name: holder.name }) : null }} />
          <AllowField id={`${f}-allow`} label={t("smartDns.allow")} value={d.allow} error={allowError} about={allowAbout}
            placeholder={chosen[0]?.prefixes[0] ?? "192.168.1.0/24"} busy={out} onChange={(allow) => form.edit({ allow })} />
          {passesIpv6 && ipv6 && typed && <ToneNote tone="warn" data-slot="ipv6-allow-note"><span>{t("smartDns.note.ipv6Allow")}</span></ToneNote>}
        </FieldGroup>
        {slot !== null && <LiveStatus key={String(slot.smartDns.dnsEnabled)} slot={slot} host={view.host.interfaces} edited={form.dirty} />}
        {form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <ConnectionActions busy={out} slow={form.slow} canSave={can} editing={slot !== null} onSave={press} notes={slot === null ? () => [
          { name: t("connections.note.local"), words: t("smartDns.note.local") },
          { name: t("connections.note.unifiRules"), words: t("smartDns.note.unifiRules") },
          { name: t("connections.note.quic"), words: t("smartDns.note.quic") },
        ] : undefined} />
      </div>
    </FormDialog>
  )
}

/** A warning in full, under Live status: what waits is its status, and the allow list's own stands under its field. */
const NOTES: Partial<Record<SmartDnsWarning, () => string>> = {
  contentFiltering: () => t("smartDns.note.contentFiltering"),
  ipv6Nat: () => t("smartDns.note.ipv6Nat"),
  ipv6IpOnly: () => t("smartDns.note.ipv6IpOnly"),
}

/** How often a check reads what the gateway saw, and for how long. */
const POLL_MS = 350
const CHECK_MS = 2500

type Check =
  | { readonly phase: "idle" }
  | { readonly phase: "out" }
  | { readonly phase: "done"; readonly result: SmartDNSProbeResult }
  | { readonly phase: "failed"; readonly error: unknown }

const later = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** A check from this device: the gateway names a host only its own resolver knows, this browser looks it up, and the gateway says
 * which address asked, on which network, over each family. The lookup's own answer means nothing. Closing the dialog stops it. */
function useDnsCheck({ id, smartDns: dns }: SmartDns): { check: Check; verify: () => void } {
  const [check, setCheck] = useState<Check>({ phase: "idle" })
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => running.current?.abort(), [])
  const run = async () => {
    running.current?.abort()
    const stop = running.current = new AbortController()
    const { signal } = stop
    const settle = (next: Check) => { if (!signal.aborted) setCheck(next) }
    setCheck({ phase: "out" })
    try {
      const { nonce, hostname } = await api.startDnsProbe(id, signal)
      api.probeHost(hostname, signal)
      const until = Date.now() + CHECK_MS
      for (;;) {
        await later(POLL_MS)
        signal.throwIfAborted()
        const result = await api.readDnsProbe(id, nonce, signal)
        /* The network that asked over IPv4 is the one to ask over IPv6, if it can be heard there. */
        const ipv6 = dns.bridges.some((row) => row.ipv6Redirect && (row.bridge === result.ipv4.bridge || result.ipv4.bridge === undefined))
        if ((result.ipv4.observed && (!ipv6 || result.ipv6.observed)) || Date.now() >= until) {
          settle({ phase: "done", result })
          break
        }
      }
    } catch (error) {
      settle({ phase: "failed", error })
    }
    /* Nothing listens at that name, so the lookup's connection is dropped with the check. */
    stop.abort()
  }
  return { check, verify: () => void run() }
}

/** Actionable runtime diagnostics for a stored Network: DNS verification when domain rules are active, faults or warnings when
 * present, and per-network rows when several networks are selected. Hidden completely on a single healthy non-DNS network. */
function LiveStatus({ slot, host, edited }: { slot: SmartDns; host: readonly HostInterface[]; edited: boolean }) {
  const { check, verify } = useDnsCheck(slot)
  const title = useId()
  const dns = slot.smartDns
  const state = smartDnsState(slot, host)
  const several = dns.bridges.length > 1
  const failed = state.tone === "bad" || slot.status === "failed"
  const partly = !failed && smartDnsFailedBridges(slot).length > 0
  const waiting = !failed && !partly && !isInert(slot) && !dns.proxyReady
  const hasTrouble = failed || partly || waiting
  const tone = failed ? "bad" : partly || waiting ? "warn" : null
  const words = state.tone === "bad" ? state.words : slot.status === "failed" ? failedReason(slot) : partly ? state.words : t("smartDns.state.proxyWaiting")
  const notes = smartDnsWarnings(slot).flatMap((warning) => {
    const note = NOTES[warning]
    const network = warnedNetworks(slot, warning, host)
    return note ? [{ warning, words: network === null ? note() : t("networks.named", { network, words: note() }) }] : []
  })
  if (!dns.dnsEnabled && !hasTrouble && notes.length === 0 && !several) return null
  const checked = check.phase === "out" || check.phase === "done"
  const lost = check.phase === "failed" && unanswered(check.error)
  const heading = dns.dnsEnabled ? t("smartDns.dnsCheck") : hasTrouble ? t("smartDns.live") : several ? t("networks.label") : null
  return (
    <section data-slot="smartdns-live" aria-labelledby={heading !== null ? title : undefined} className="@container/live flex min-w-0 flex-col gap-3 border-t pt-4">
      {(heading !== null || hasTrouble || dns.dnsEnabled) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 grow basis-56 flex-col gap-0.5">
            {heading !== null && <h3 id={title} className="font-medium">{heading}</h3>}
            {hasTrouble && (
              <span data-slot="smartdns-status" data-tone={tone ?? "warn"} className="flex min-w-0 items-center gap-1.5">
                <DotMark decorative look={{ fill: tone === "bad" ? { kind: "status", status: "failed" } : { kind: "rated", rating: "unstable" }, words, pulse: false }} />{words}
              </span>
            )}
          </div>
          {dns.dnsEnabled && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {edited && <Quiet>{t("smartDns.saveFirst")}</Quiet>}
            <BusyButton variant="outline" data-slot="smartdns-verify" busy={check.phase === "out"} disabled={edited} onClick={verify}>{t("smartDns.verify")}</BusyButton>
          </div>}
        </div>
      )}
      {notes.map(({ warning, words }) => isExposure(warning)
        ? <ToneNote key={warning} tone="warn" data-slot="smartdns-note"><span>{words}</span></ToneNote>
        : <p key={warning} data-slot="smartdns-note" className="text-muted-foreground">{words}</p>)}
      {check.phase === "failed" && (lost
        ? <NoAnswerRetry status={check.error instanceof ApiError && check.error.status >= 500 ? check.error.status : null} onRetry={verify} />
        : <ToneNote tone="bad" role="status"><span>{errorWords(check.error as ApiError)}</span></ToneNote>)}
      {dns.dnsEnabled && (!several || checked) && (
        <div className="grid grid-cols-1 gap-2 @min-[26rem]/live:grid-cols-2">
          <FamilyCheck family="ipv4" slot={slot} host={host} check={check} />
          <FamilyCheck family="ipv6" slot={slot} host={host} check={check} />
        </div>
      )}
      {several && (
        <ul aria-label={t("networks.label")} className="flex min-w-0 flex-col gap-2">
          {dns.bridges.map((row) => <NetworkRow key={row.bridge} slot={slot} row={row} at={bridgeChoices(host, [row.bridge]).find((bridge) => bridge.name === row.bridge)} />)}
        </ul>
      )}
    </section>
  )
}

/** One of several networks: how it stands, its fault before its gravest warning, the queries intercepted on it over each family, and
 * the last check that was seen there. */
function NetworkRow({ slot, row, at }: { slot: SmartDns; row: SmartDNSBridge; at: LanBridge | undefined }) {
  const now = useNow()
  const { dnsEnabled } = slot.smartDns
  const fault = smartDnsBridgeFault(row)
  const warning = fault === null ? smartDnsBridgeWarnings(slot, row).find(isExposure) : undefined
  const trouble = fault ?? (warning && smartDnsExposureWords(warning))
  const tone = fault !== null ? "bad" : warning ? "warn" : null
  const families = [{ name: t("smartDns.ipv4"), packets: row.ipv4Packets, on: true }, { name: t("smartDns.ipv6"), packets: row.ipv6Packets, on: row.ipv6Redirect }].filter((family) => family.on)
  const last = [row.ipv4Probe, row.ipv6Probe].filter((probe) => probe !== null).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  const name = bridgeLabel(at ?? { name: row.bridge })
  return (
    <Item asChild variant="outline" size="sm" data-bridge={row.bridge} data-state={tone ?? "good"} className="items-start">
      <li>
        <ItemContent>
          <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
            <span className="flex min-w-0 items-center gap-1.5">
              <DotMark decorative look={{ fill: tone === "bad" ? { kind: "status", status: "failed" } : isInert(slot) ? { kind: "status", status: "direct" } : { kind: "rated", rating: tone === "warn" ? "unstable" : "good" }, words: name, pulse: false }} />
              <ItemTitle className="wrap-anywhere">{name}</ItemTitle>
            </span>
            {trouble !== undefined && <ToneNote tone={tone ?? "warn"} data-slot="smartdns-network-trouble"><span>{trouble}</span></ToneNote>}
          </span>
          {dnsEnabled && fault === null && families.map((family) => (
            <Quiet key={family.name} className="flex min-w-0 flex-wrap justify-between gap-x-3 tabular-nums"><span>{family.name}</span><span>{tp("smartDns.queries", family.packets, { count: count(family.packets) })}</span></Quiet>
          ))}
          {dnsEnabled && last !== undefined && (
            <Quiet className="flex min-w-0 flex-wrap justify-between gap-x-3 tabular-nums"><span>{t("smartDns.check.last")}</span><span className="wrap-anywhere">{t("smartDns.check.by", { ip: last.clientIP, when: ago(last.at, now) })}</span></Quiet>
          )}
        </ItemContent>
      </li>
    </Item>
  )
}

/** One family's DNS: what the check saw of it, on which of several networks, or the last one that did, and the queries intercepted
 * over it so far, which several networks say each for itself. */
function FamilyCheck({ family, slot: { smartDns: dns }, host, check }: { family: "ipv4" | "ipv6"; slot: SmartDns; host: readonly HostInterface[]; check: Check }) {
  const now = useNow()
  const other = family === "ipv4" ? "ipv6" : "ipv4"
  const off = family === "ipv6" && !dns.bridges.some((row) => row.ipv6Redirect)
  const several = dns.bridges.length > 1
  const last = several ? null : dns.bridges[0]?.[family === "ipv4" ? "ipv4Probe" : "ipv6Probe"] ?? null
  const queries = family === "ipv4" ? dns.ipv4Packets : dns.ipv6Packets
  const by = (clientIP: string, at: string) => t("smartDns.check.by", { ip: clientIP, when: ago(at, now) })
  const seenBy = ({ bridge, clientIP, at }: SmartDNSObservation) => at && (several && bridge !== undefined
    ? t("smartDns.check.on", { network: bridgeName(host, bridge), ip: clientIP, when: ago(at, now) }) : by(clientIP, at))
  const said = (): { state: string; words: ReactNode; about: string | null } => {
    if (check.phase === "out" && !off) return { state: "out", words: <Pending words={t("common.checkingEllipsis")} />, about: null }
    const seen = check.phase === "done" ? check.result[family] : null
    if (seen?.observed) return { state: "verified", words: <span className="text-success font-medium">{t("smartDns.check.verified")}</span>, about: seenBy(seen) }
    if (off) return { state: "off", words: <Quiet>{t(dns.ipv6Bridge ? "smartDns.check.off" : "smartDns.check.noIpv6")}</Quiet>, about: null }
    if (check.phase === "done") {
      if (check.result[other].observed) return { state: "unused", words: <Quiet>{t("smartDns.check.unused")}</Quiet>, about: t("smartDns.check.unusedAbout", { family: other === "ipv4" ? "IPv4" : "IPv6" }) }
      return check.result.contentFiltering
        ? { state: "elsewhere", words: <ToneNote tone="warn">{t("smartDns.check.elsewhere")}</ToneNote>, about: t("smartDns.check.elsewhereAbout") }
        : { state: "missed", words: <ToneNote tone="warn">{t("smartDns.check.missed")}</ToneNote>, about: t("smartDns.check.missedAbout") }
    }
    return last ? { state: "last", words: t("smartDns.check.last"), about: by(last.clientIP, last.at) } : { state: "idle", words: <Quiet>{t("smartDns.check.idle")}</Quiet>, about: null }
  }
  const { state, words, about } = said()
  return (
    <Item variant="outline" size="sm" data-family={family} data-state={state} className="items-start">
      <ItemContent>
        <span className="flex min-w-0 items-center justify-between gap-2">
          <ItemTitle>{t(family === "ipv4" ? "smartDns.ipv4" : "smartDns.ipv6")}</ItemTitle>
          {!several && <Quiet className="shrink-0 tabular-nums">{tp("smartDns.queries", queries, { count: count(queries) })}</Quiet>}
        </span>
        <div role={check.phase === "out" || check.phase === "done" ? "status" : undefined}>{words}</div>
        {about && <Quiet className="wrap-anywhere tabular-nums">{about}</Quiet>}
      </ItemContent>
    </Item>
  )
}
