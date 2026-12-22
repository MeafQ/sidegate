/* Network routing settings keep runtime diagnostics beside the fields that can resolve them.
 * Only a stored route that matches domains offers a DNS check, run on demand from this device. */
import { useEffect, useId, useRef, useState } from "react"
import { FieldGroup } from "@/components/ui/field"
import { Fact } from "@/components/card"
import { BusyButton, NoAnswerRetry, useTried } from "@/components/commit"
import { AllowField, ConnectionActions, ConnectionFields, ConnectionMedia, connectionForm, connectionNameError, NetworksField, networksTrouble, storedConnection, useCloseOnSave, type ConnectionDialogProps, type RuntimeNote } from "@/components/connection-form"
import { FormDialog } from "@/components/form-dialog"
import { Quiet, ToneNote } from "@/components/status"
import { actions, api, ApiError, errorWords, unanswered, type SlotWay } from "@/lib/api"
import { t } from "@/lib/i18n"
import { nameTooLong } from "@/lib/lists"
import { type Exit, type HostInterface, type SlotEdit, type SlotInput, type SlotView, type SmartDNSProbeResult, type View } from "@/lib/schema"
import { allowLimit, applyingIngress, bridgeChoices, bridgeHolder, bridgeName, clientClaims, networkPeers, failedReason, freeBridges, isInert, isNameTaken, isSmartDns, listenerFaultWords, networksTitle, nextSlotName, sortedAllow, slotDefaultExit, smartDnsBridgeFault, smartDnsBridgeWarnings, smartDnsFault, smartDnsState, type SmartDns } from "@/lib/slots"
import { refusalWords, requiredWords } from "@/lib/troubles"
import { useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"

/** A draft of Network routing. A new one's name and Exit are its own; a stored one's are its tile's. */
type SmartDnsDraft = { name: string; exit: Exit; interfaces: string[]; allow: string[] }

const storedDraft = ({ name, exit, ingress }: SmartDns): SmartDnsDraft =>
  ({ name, exit, interfaces: ingress.interfaces, allow: sortedAllow(ingress.allow) })

const ingressOf = (d: SmartDnsDraft) => ({ kind: "smartDns" as const, interfaces: d.interfaces, allow: d.allow })

/** A new one's form, on the Network Add control. */
const newForm = (blank: SmartDnsDraft): Form<SmartDnsDraft, SlotInput, SlotView> => ({
  ...connectionForm(blank, ["name", "exit", "interfaces", "allow"]),
  action: actions.newSlot.smartDns,
  what: blank.name,
  stored: () => null,
  body: (d) => ({ name: d.name.trim(), exit: d.exit, ingress: ingressOf(d) }),
})

/** A stored one's settings, on its slot's one control as a way of its own. */
const settingsForm = (slot: SmartDns): Form<SmartDnsDraft, SlotEdit, SlotView, SlotWay> => ({
  ...connectionForm(storedDraft(slot), ["interfaces", "allow"]),
  action: actions.slot(slot.id),
  way: "settings",
  pinRevision: slot.version,
  what: slot.name,
  stored: storedConnection(slot, isSmartDns, storedDraft),
  body: (d) => ({ kind: "setIngress", ingress: ingressOf(d) }),
})

/** The name a new one is offered: UniFi's for its one network, or the next free "Network N". */
function offeredName(view: View, bridges: readonly string[]): string {
  const network = bridges.length === 1 ? view.host.interfaces.find((at) => at.name === bridges[0] && at.network)?.network?.trim() : undefined
  return network && !nameTooLong(network) && !isNameTaken(network, view) ? network : nextSlotName(view.slots, view.vpnClients, "smartDns")
}

/** A new one's dialog, on Direct until an Exit is picked, so a Create alone moves no traffic. It closes as its create lands. */
export function NewSmartDnsDialog(dialog: ConnectionDialogProps) {
  const { view } = dialog
  const [blank] = useState<SmartDnsDraft>(() => {
    const eligible = freeBridges(view.slots, view.host.interfaces)
    const interfaces = eligible.length === 1 ? [eligible[0].name] : []
    return { name: offeredName(view, interfaces), exit: { kind: "direct" }, interfaces, allow: [] }
  })
  const form = useForm(newForm(blank))
  const control = useControl(actions.newSlot.smartDns)
  return <SmartDnsFields slot={null} form={form} landings={control.landings} {...dialog} />
}

/** A stored one's settings, with the live check. It closes as its Save lands. */
export function SmartDnsSettingsDialog({ slot, ...dialog }: ConnectionDialogProps & { slot: SmartDns }) {
  const form = useForm(settingsForm(slot))
  const control = useControl(actions.slot(slot.id), "settings")
  return <SmartDnsFields slot={slot} form={form} landings={control.saved} {...dialog} />
}

/** The dialog's fields over either form. */
function SmartDnsFields({ slot, form, landings, view, servers, list, onClose }: ConnectionDialogProps & {
  slot: SmartDns | null; landings: number
  form: FormView<SmartDnsDraft> & { edit: (patch: Partial<SmartDnsDraft>) => void; discard: () => void; press: () => void; retry: () => void }
}) {
  const out = form.phase === "out"
  const d = form.shown
  const typedName = useRef(false)
  const f = `smartdns-${useId()}`
  const stored = slot?.ingress.interfaces ?? []
  const chosen = bridgeChoices(view.host.interfaces, d.interfaces).filter((bridge) => d.interfaces.includes(bridge.name))

  useCloseOnSave(landings, form, onClose)

  const refused = (field: keyof SmartDnsDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const held = d.interfaces.flatMap((bridge) => { const holder = bridgeHolder(view.slots, bridge, slot?.id); return holder ? [{ bridge, holder }] : [] })[0]
  const { exit } = d
  const route = exit.kind === "route" ? view.routes.find((r) => r.id === exit.route) : undefined

  const claimedBy = clientClaims(networkPeers(view.slots, d.interfaces, slot?.id))
  const needsClients = !!claimedBy && !d.allow.length
  const missing = d.interfaces.length === 0 || needsClients
  const [tried, mark] = useTried(missing)
  /* An empty field says so once it was edited, or Create was pressed over it. */
  const asked = (field: keyof SmartDnsDraft) => tried || form.touched.has(field)

  const nameError = slot !== null ? null : connectionNameError(d.name, view) ?? refused("name")
  const networksError = held ? t("smartDns.bridgeHeld", { name: held.holder.name, network: bridgeName(view.host.interfaces, held.bridge) })
    : networksTrouble(d.interfaces, stored, view.host.interfaces, asked("interfaces")) ?? refused("interfaces")
  const capacity = allowLimit(d.interfaces.length)
  const allowError = d.allow.length > capacity.limit ? capacity.words
    : claimedBy && d.allow.some(claimedBy) ? t("refusal.allowOverlap")
    : needsClients && asked("allow") ? requiredWords() : refused("allow")
  const exitError = slot !== null ? null : refused("exit")
  const canSave = (slot === null || form.dirty) && (form.refusal === null || form.retries)
  const press = () => {
    if (missing || [nameError, networksError, allowError, exitError].some((e) => e !== null)) mark()
    else if (form.retries) form.retry()
    else form.press()
  }
  const pickNetworks = (interfaces: string[]) => form.edit({
    interfaces,
    /* The name follows the networks until it is the reader's own. */
    ...(slot === null && !typedName.current ? { name: offeredName(view, interfaces) } : {}),
  })
  const ipv6 = chosen.some((bridge) => bridge.ipv6) || slot?.smartDns.bridges.some((row) => row.ipv6Bridge && d.interfaces.includes(row.bridge))
  /* An allow list names no IPv6 client, so IPv6 gets past what would answer its DNS or take its default. */
  const notes = slot && !applyingIngress(slot) ? runtimeNotes(slot, view.host.interfaces, d.interfaces) : {}
  const passesIpv6 = slotDefaultExit({ exit }, view.routes).kind !== "direct" || (route?.rules.some((r) => r.domains > 0) ?? false)

  return (
    <FormDialog givesBack={slot !== null} className="scroll-pb-20" media={<ConnectionMedia kind="smartDns" />} title={slot ? t("listener.settingsOf", { name: slot.name }) : t("smartDns.new")}
      description={slot ? networksTitle(view.host.interfaces, slot.ingress.interfaces) : t("smartDns.about")} described={slot === null} held={out && form.sending} dirty={form.dirty} kept={out || form.unheard}
      onClose={() => { form.discard(); onClose() }}>
      <div data-slot="smartdns-form" data-control={(slot ? actions.slot(slot.id) : actions.newSlot.smartDns).control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="gap-3">
          {slot === null && (
            <ConnectionFields view={view} servers={servers} list={list} busy={out} name={d.name} error={nameError} onName={(name) => { typedName.current = true; form.edit({ name }) }}
              exit={exit} onExit={(next) => form.edit({ exit: next })} exitError={exitError} />
          )}
          <NetworksField id={`${f}-networks`} host={view.host.interfaces} stored={stored} value={d.interfaces} error={networksError} note={notes.networks} busy={out} onChange={pickNetworks}
            shared={(bridge) => {
              const peers = networkPeers(view.slots, [bridge], slot?.id)
              return peers.length ? t("smartDns.bridgeShared", { names: peers.map((peer) => peer.name).join(", ") }) : null
            }}
            taken={(bridge) => { const holder = bridgeHolder(view.slots, bridge, slot?.id); return holder ? t("smartDns.bridgeTaken", { name: holder.name }) : null }} />
          <AllowField id={`${f}-allow`} bridges={chosen} claimedBy={claimedBy} trouble={view.unifiTrouble} capacity={capacity} value={d.allow} error={allowError}
            note={passesIpv6 && ipv6 && d.allow.length > 0 ? { tone: "warn", words: t("smartDns.note.ipv6Allow") } : undefined}
            busy={out} onChange={(allow) => form.edit({ allow })} />
        </FieldGroup>
        {notes.system && <ToneNote data-slot="smartdns-status" tone={notes.system.tone} role="status"><span>{notes.system.words}</span></ToneNote>}
        {slot?.smartDns.dnsEnabled && <DnsCheck key={JSON.stringify([slot.smartDns.dnsEnabled, slot.ingress.interfaces, slot.ingress.allow])} slot={slot} host={view.host.interfaces} edited={form.dirty} />}
        {form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <ConnectionActions busy={out} slow={form.slow} canSave={canSave} editing={slot !== null} onSave={press} notes={slot === null ? () => [
          { name: t("connections.note.local"), words: t("smartDns.note.local") },
          { name: t("connections.note.unifiRules"), words: t("smartDns.note.unifiRules") },
          { name: t("connections.note.quic"), words: t("smartDns.note.quic") },
        ] : undefined} />
      </div>
    </FormDialog>
  )
}

/** Only networks still selected can carry a field diagnostic. A failed redirect or internal listener has no editable port here. */
function runtimeNotes(slot: SmartDns, host: readonly HostInterface[], selected: string[]): {
  networks?: RuntimeNote[]; system?: { tone: "bad" | "warn"; words: string }
} {
  const dns = slot.smartDns
  const fault = smartDnsFault(slot)
  const networks: RuntimeNote[] = []
  const rows = dns.bridges.filter((row) => selected.includes(row.bridge))
  const named = (names: string[], words: string) => t("networks.named", { network: names.map((name) => bridgeName(host, name)).join(", "), words })
  const down = dns.bridges.filter((row) => row.errorCode === "interface_down").map((row) => row.bridge)
  const missing = (fault === "interface_down" && !down.length ? slot.ingress.interfaces : down).filter((name) => selected.includes(name))
  if (missing.length) networks.push({ tone: "bad", words: named(missing, listenerFaultWords("interface_down")) })
  for (const warning of ["contentFiltering", "ipv6Nat", "ipv6IpOnly"] as const) {
    const affected = rows.filter((row) => smartDnsBridgeWarnings(slot, row).includes(warning))
    if (!affected.length) continue
    const words = t(`smartDns.note.${warning}`)
    networks.push({ tone: warning === "ipv6IpOnly" ? "quiet" : "warn", words: affected.length === selected.length ? words : named(affected.map((row) => row.bridge), words) })
  }
  const state = smartDnsState(slot, host)
  const failures = dns.bridges.filter((row) => row.errorCode !== "interface_down" && smartDnsBridgeFault(row) !== null)
  if (state.tone === "bad" && fault !== "interface_down" && (fault || !down.length || failures.length)) {
    return { networks, system: { tone: "bad", words: state.words } }
  }
  if (failures.length) {
    const words = failures.map((row) => named([row.bridge], smartDnsBridgeFault(row) ?? "")).join(" · ")
    return { networks, system: { tone: dns.dnsReady ? "warn" : "bad", words } }
  }
  if (slot.status === "failed") return { networks, system: { tone: "bad", words: failedReason(slot) } }
  if (!isInert(slot) && dns.dnsReady && !dns.proxyReady) return { networks, system: { tone: "warn", words: t("smartDns.state.proxyWaiting") } }
  return { networks }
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
      // The two address families can reach the gateway on different networks.
      const ipv6 = dns.bridges.some((row) => row.ipv6Redirect)
      const until = Date.now() + CHECK_MS
      for (;;) {
        await later(POLL_MS)
        signal.throwIfAborted()
        const result = await api.readDnsProbe(id, nonce, signal)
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

function DnsCheck({ slot, host, edited }: { slot: SmartDns; host: readonly HostInterface[]; edited: boolean }) {
  const { check, verify } = useDnsCheck(slot)
  const title = useId()
  return (
    <section data-slot="smartdns-live" aria-labelledby={title} className="flex min-w-0 flex-col gap-1.5 border-t pt-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h3 id={title} className="font-medium">{t("smartDns.dnsCheck")}</h3>
        <BusyButton size="sm" variant="outline" data-slot="smartdns-verify" busy={check.phase === "out"} disabled={edited} onClick={verify}>{t("smartDns.verify")}</BusyButton>
      </div>
      {edited ? <Quiet>{t("smartDns.saveFirst")}</Quiet> : check.phase === "done" ? <DnsResult result={check.result} host={host} />
        : check.phase === "failed" && (unanswered(check.error)
          ? <NoAnswerRetry status={check.error instanceof ApiError && check.error.status >= 500 ? check.error.status : null} onRetry={verify} />
          : <ToneNote tone="bad" role="status"><span>{errorWords(check.error as ApiError)}</span></ToneNote>)}
    </section>
  )
}

/** Keep addresses and network names in the result's detail card, including when each family used a different network. */
function DnsResult({ result, host }: { result: SmartDNSProbeResult; host: readonly HostInterface[] }) {
  const seen = (["ipv4", "ipv6"] as const).flatMap((family) => {
    const { observed, bridge, clientIP } = result[family]
    return observed ? [{ name: family === "ipv4" ? "IPv4" : "IPv6", words: bridge ? `${bridgeName(host, bridge)} · ${clientIP}` : clientIP }] : []
  })
  const state = seen.length ? "verified" : result.contentFiltering ? "elsewhere" : "missed"
  return (
    <div role="status" data-slot="dns-result" data-state={state} className="flex min-w-0">
      {seen.length ? (
        <Fact lines={seen} className="text-success">{t("smartDns.check.verified")} · {seen.map((line) => line.name).join(" + ")}</Fact>
      ) : (
        <ToneNote tone="warn">
          <Fact lines={[{ words: t(result.contentFiltering ? "smartDns.check.elsewhereAbout" : "smartDns.check.missedAbout") }]}>
            {t(result.contentFiltering ? "smartDns.check.elsewhere" : "smartDns.check.missed")}
          </Fact>
        </ToneNote>
      )}
    </div>
  )
}
