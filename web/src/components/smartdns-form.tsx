/* Network routing's dialogs, in a `FormDialog`: a new one's, with its name and Route, or a stored one's settings, whose name and Route its
 * tile holds, with how it stands and, where its route matches domains, a check of its DNS from the device the page is open on.
 *
 * Slots: [Name][Route] on a new one; [LAN bridge]; [Allowed clients]; a stored one's Live status [status · Verify][warnings 0..n]
 * [IPv4 DNS][IPv6 DNS], or that an IP-only route leaves DNS alone; a new one's limits; the Save's no answer; [Cancel][Create | Save].
 * Variant predicate: a bridge takes one Network routing, so a bridge another holds can't be chosen. A check is of what is stored, so it
 * waits while the draft holds an edit.
 * Worst-case fit: the fields and the two checks pair up where the dialog has room, one under another on a phone. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { FieldDescription, FieldGroup } from "@/components/ui/field"
import { Item, ItemContent, ItemTitle } from "@/components/ui/item"
import { BusyButton, NoAnswerRetry } from "@/components/commit"
import { AllowField, allowTrouble, ConnectionActions, ConnectionFields, connectionNameError, InterfaceField, type ConnectionDialogProps } from "@/components/connection-form"
import { NoRoute } from "@/components/exit-menu"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS } from "@/components/name-edit"
import { DotMark, Pending, Quiet, ToneNote } from "@/components/status"
import { actions, api, ApiError, errorWords, unanswered, type SlotWay } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { ago, count } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type Exit, type HostInterface, type SlotEdit, type SlotInput, type SlotView, type SmartDNSProbeResult, type View } from "@/lib/schema"
import { bridgeHolder, freeBridges, ingressWords, interfaceChoices, interfaceKey, isExposure, isNameTaken, isSmartDns, isSmartDnsCompatibleRoute, nextSlotName, readAllow, routeHasMixedPrecedence, smartDnsState, smartDnsWarnings, type SmartDns, type SmartDnsWarning } from "@/lib/slots"
import { refusalWords, requiredWords } from "@/lib/troubles"
import { useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"

/** A draft of Network routing. A new one's name and Route are its own; a stored one's are its tile's. Its Route is null while no route
 * fits. */
type SmartDnsDraft = { name: string; exit: Exit | null; interface: string; address: string; allow: string }

const storedDraft = ({ name, exit, ingress }: SmartDns): SmartDnsDraft =>
  ({ name, exit, interface: ingress.interface, address: ingress.address, allow: ingress.allow.join("\n") })

const ingressOf = (d: SmartDnsDraft) => ({ kind: "smartDns" as const, interface: d.interface, address: d.address, allow: readAllow(d.allow).entries })

/** The field a refusal stands under. Any other stands under the one field the write changed, or is a toast. */
const FIELD_OF: Record<string, keyof SmartDnsDraft> = {
  nameTaken: "name", nameMissing: "name", nameTooLong: "name", bridgeBusy: "interface", interfaceDown: "interface", smartDnsRoute: "exit", routeGone: "exit",
}
const fieldsOf = (changed: ReadonlySet<keyof SmartDnsDraft>) => new Set([...changed].map((f) => (f === "address" ? "interface" : f)))
const fieldOf = (reason: string, changed: ReadonlySet<keyof SmartDnsDraft>): keyof SmartDnsDraft | undefined => {
  const fields = fieldsOf(changed)
  return FIELD_OF[reason] ?? (fields.size === 1 ? [...fields][0] : undefined)
}

/** What both forms share: their draft's words and where a refusal stands. Each draws its no answer with its own Retry. */
const formCommon = (blank: SmartDnsDraft) => ({
  blank,
  print: (field: keyof SmartDnsDraft, value: SmartDnsDraft[keyof SmartDnsDraft]): string | null => (field === "exit" ? null : String(value)),
  shows: (refusal: { reason: string }, changed: ReadonlySet<keyof SmartDnsDraft>) => NAME_REFUSALS.has(refusal.reason) || refusal.reason in FIELD_OF || fieldsOf(changed).size === 1,
  fieldOf,
  ownsNoAnswer: true,
})

/** A new one's form, on the board's one Add control. Create waits for a Route, so the body always has one. */
const newForm = (blank: SmartDnsDraft): Form<SmartDnsDraft, SlotInput, SlotView> => ({
  ...formCommon(blank),
  action: actions.newSlot,
  what: blank.name,
  stored: () => null,
  body: (d) => ({ name: d.name.trim(), exit: d.exit as Exit, ingress: ingressOf(d) }),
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

/** The name a new one is offered on a bridge: UniFi's for its network, or the next free "Network routing N". */
function offeredName(view: View, at: HostInterface | undefined): string {
  const network = at?.network?.trim()
  return network && network.length <= MAX_NAME_LENGTH && !isNameTaken(network, view) ? network : nextSlotName(view.slots, view.vpnClients, "Network routing")
}

/** A new one's dialog. It closes as its create lands. */
export function NewSmartDnsDialog(dialog: ConnectionDialogProps) {
  const { view } = dialog
  const [blank] = useState<SmartDnsDraft>(() => {
    const at = freeBridges(view.slots, view.host.interfaces)[0]
    const route = view.routes.find(isSmartDnsCompatibleRoute)
    return { name: offeredName(view, at), exit: route ? { kind: "route", route: route.id } : null, interface: at?.name ?? "", address: at?.address ?? "", allow: "" }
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
  const at = { name: d.interface, address: d.address }
  const interfaces = interfaceChoices(view.host.interfaces, at)
  const chosen = interfaces.find((i) => interfaceKey(i) === interfaceKey(at))

  /* Once this opening's write lands, the dialog closes onto the tile it made or changed. */
  const [landedBefore] = useState(landings)
  useEffect(() => {
    if (landings === landedBefore) return
    form.discard()
    onClose()
  })

  const refused = (field: keyof SmartDnsDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const holder = bridgeHolder(view.slots, d.interface, slot?.id)
  /* An address the host no longer reads is kept where it is stored, and refused anywhere else, as the daemon would. */
  const gone = chosen?.prefix === "" && (slot === null || slot.ingress.interface !== d.interface || slot.ingress.address !== d.address)
  const exit = d.exit
  const route = exit?.kind === "route" ? view.routes.find((r) => r.id === exit.route) : undefined

  const nameError = slot !== null ? null : connectionNameError(d.name, view) ?? refused("name")
  const interfaceError = d.interface === "" ? requiredWords() : holder ? t("smartDns.bridgeHeld", { name: holder.name }) : gone ? t("listener.addressGone") : refused("interface")
  const allowError = allowTrouble(d.allow) ?? refused("allow")
  const exitError = slot !== null ? null : refused("exit")
  const ready = [nameError, interfaceError, allowError, exitError].every((e) => e === null) && (slot === null ? d.exit !== null : form.dirty)
  const can = !out && ready && (form.refusal === null || form.retries)
  const press = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const pickBridge = (next: HostInterface) => form.edit({
    interface: next.name, address: next.address,
    /* The name follows the bridge until it is the reader's own. */
    ...(slot === null && d.name === offeredName(view, chosen) ? { name: offeredName(view, next) } : {}),
  })
  const ipv6 = chosen?.ipv6 || (slot?.smartDns.bridge === d.interface && slot.smartDns.ipv6Bridge)
  const answersDns = !route || route.rules.some((r) => r.domains > 0)

  return (
    <FormDialog givesBack={slot !== null} className="scroll-pb-20" title={slot ? t("listener.settingsOf", { name: slot.name }) : t("smartDns.new")}
      description={slot ? ingressWords(slot.ingress) : t("smartDns.about")} described held={out && form.sending} dirty={form.dirty} kept={out || form.unheard}
      onClose={() => { form.discard(); onClose() }}>
      <div data-slot="smartdns-form" data-control={(slot ? actions.slot(slot.id) : actions.newSlot).control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="gap-3">
          {slot === null && (
            <>
              <ConnectionFields view={view} servers={servers} list={list} busy={out} name={d.name} error={nameError} onName={(name) => form.edit({ name })}
                exit={exit} onExit={(next) => form.edit({ exit: next })} onlyRoutes={isSmartDnsCompatibleRoute} exitError={exitError} />
              {!view.routes.some(isSmartDnsCompatibleRoute) ? <ToneNote tone="warn"><NoRoute /></ToneNote>
                : route && routeHasMixedPrecedence(route) && <p data-slot="mixed-precedence-note" className="text-muted-foreground">{t("smartDns.note.mixedPrecedence")}</p>}
            </>
          )}
          <InterfaceField id={`${f}-interface`} label={t("smartDns.bridge")} interfaces={interfaces} at={at} error={interfaceError} busy={out} onPick={pickBridge}
            taken={(i) => { const held = bridgeHolder(view.slots, i.name, slot?.id); return held ? t("smartDns.bridgeTaken", { name: held.name }) : null }} />
          <AllowField id={`${f}-allow`} label={t("smartDns.allow")} value={d.allow} error={allowError} about={t("smartDns.allowAbout")}
            placeholder={chosen?.prefix || "192.168.1.0/24"} busy={out} onChange={(allow) => form.edit({ allow })} />
          {answersDns && ipv6 && d.allow.trim() !== "" && <ToneNote tone="warn" data-slot="ipv6-allow-note"><span>{t("smartDns.note.ipv6Allow")}</span></ToneNote>}
        </FieldGroup>
        {slot !== null ? <LiveStatus key={String(slot.smartDns.dnsEnabled)} slot={slot} edited={form.dirty} /> : <FieldDescription>{t("smartDns.limits")}</FieldDescription>}
        {form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <ConnectionActions busy={out} slow={form.slow} canSave={can} editing={slot !== null} onSave={press} />
      </div>
    </FormDialog>
  )
}

/** A warning in full, under Live status: what waits is its status, and the allow list's own stands under its field. */
const NOTES: Partial<Record<SmartDnsWarning, () => string>> = {
  contentFiltering: () => t("smartDns.note.contentFiltering"),
  ipv6Nat: () => t("smartDns.note.ipv6Nat"),
  ipv6IpOnly: () => t("smartDns.note.ipv6IpOnly"),
  mixedPrecedence: () => t("smartDns.note.mixedPrecedence"),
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
 * which address asked, over each family. The lookup's own answer means nothing. Closing the dialog stops it. */
function useDnsCheck({ id, smartDns: { ipv6Redirect } }: SmartDns): { check: Check; verify: () => void } {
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
      fetch(`https://${hostname}/`, { mode: "no-cors", cache: "no-store", signal }).catch(() => {})
      const until = Date.now() + CHECK_MS
      for (;;) {
        await later(POLL_MS)
        signal.throwIfAborted()
        const result = await api.readDnsProbe(id, nonce, signal)
        if ((result.ipv4.observed && (!ipv6Redirect || result.ipv6.observed)) || Date.now() >= until) {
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

/** How a stored one stands, what gets past it, and a check of its DNS from this device. A route of IPs alone has no DNS to check; one
 * that gains or loses its domains starts over, its running check stopped. */
function LiveStatus({ slot, edited }: { slot: SmartDns; edited: boolean }) {
  const { check, verify } = useDnsCheck(slot)
  const title = useId()
  const dns = slot.smartDns
  const state = smartDnsState(slot)
  const tone = state.tone === "bad" ? "bad" : dns.proxyReady ? null : "warn"
  const words = tone === "bad" ? state.words : t(dns.proxyReady ? "smartDns.state.ready" : "smartDns.state.proxyWaiting")
  const notes = smartDnsWarnings(slot).flatMap((warning) => { const note = NOTES[warning]; return note ? [{ warning, words: note() }] : [] })
  const lost = check.phase === "failed" && unanswered(check.error)
  return (
    <section data-slot="smartdns-live" aria-labelledby={title} className="@container/live flex min-w-0 flex-col gap-3 border-t pt-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 grow basis-56 flex-col gap-0.5">
          <h3 id={title} className="font-medium">{t("smartDns.live")}</h3>
          <span data-slot="smartdns-status" data-tone={tone ?? "good"} className="flex min-w-0 items-center gap-1.5">
            <DotMark decorative look={{ fill: tone === "bad" ? { kind: "status", status: "failed" } : { kind: "rated", rating: tone === "warn" ? "unstable" : "good" }, words, pulse: false }} />{words}
          </span>
        </div>
        {dns.dnsEnabled && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {edited && <Quiet>{t("smartDns.saveFirst")}</Quiet>}
          <BusyButton variant="outline" data-slot="smartdns-verify" busy={check.phase === "out"} disabled={edited} onClick={verify}>{t("smartDns.verify")}</BusyButton>
        </div>}
      </div>
      {notes.map(({ warning, words }) => isExposure(warning)
        ? <ToneNote key={warning} tone="warn" data-slot="smartdns-note"><span>{words}</span></ToneNote>
        : <p key={warning} data-slot="smartdns-note" className="text-muted-foreground">{words}</p>)}
      {check.phase === "failed" && (lost
        ? <NoAnswerRetry status={check.error instanceof ApiError && check.error.status >= 500 ? check.error.status : null} onRetry={verify} />
        : <ToneNote tone="bad" role="status"><span>{errorWords(check.error as ApiError)}</span></ToneNote>)}
      {dns.dnsEnabled ? (
        <div className="grid grid-cols-1 gap-2 @min-[26rem]/live:grid-cols-2">
          <FamilyCheck family="ipv4" slot={slot} check={check} />
          <FamilyCheck family="ipv6" slot={slot} check={check} />
        </div>
      ) : <p data-slot="smartdns-ip-only" className="text-muted-foreground">{t("smartDns.ipOnly")}</p>}
    </section>
  )
}

/** One family's DNS: what the check saw of it, or the last one that did, and the queries intercepted over it so far. */
function FamilyCheck({ family, slot: { smartDns: dns }, check }: { family: "ipv4" | "ipv6"; slot: SmartDns; check: Check }) {
  const now = useNow()
  const other = family === "ipv4" ? "ipv6" : "ipv4"
  const off = family === "ipv6" && !dns.ipv6Redirect
  const last = family === "ipv4" ? dns.ipv4Probe : dns.ipv6Probe
  const queries = family === "ipv4" ? dns.ipv4Packets : dns.ipv6Packets
  const by = (clientIP: string, at: string) => t("smartDns.check.by", { ip: clientIP, when: ago(at, now) })
  const said = (): { state: string; words: ReactNode; about: string | null } => {
    if (check.phase === "out" && !off) return { state: "out", words: <Pending words={t("common.checkingEllipsis")} />, about: null }
    const seen = check.phase === "done" ? check.result[family] : null
    if (seen?.observed) return { state: "verified", words: <span className="text-success font-medium">{t("smartDns.check.verified")}</span>, about: seen.at && by(seen.clientIP, seen.at) }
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
          <Quiet className="shrink-0 tabular-nums">{tp("smartDns.queries", queries, { count: count(queries) })}</Quiet>
        </span>
        <div role={check.phase === "out" || check.phase === "done" ? "status" : undefined}>{words}</div>
        {about && <Quiet className="wrap-anywhere tabular-nums">{about}</Quiet>}
      </ItemContent>
    </Item>
  )
}
