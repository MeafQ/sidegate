/* A LAN listener's settings, in a `FormDialog`: a new proxy's or forward's, with its name and Exit, or a stored one's, whose name and
 * Exit its tile holds. A proxy is one TCP port speaking HTTP and SOCKS5, with SOCKS5's UDP while on; a forward sends a port on to a
 * target over TCP, UDP or both. Either takes connections on the LAN networks chosen, one port on them all, from their subnets or from
 * the IPv4 ranges listed, and a proxy may ask for a sign-in.
 *
 * Slots: [Name][Exit] on a new one; [Networks][Port], a proxy's UDP toggle joined to its port, then its [Username][Password]; a
 * forward's [Target][Target port · TCP · UDP]; [Allowed from]; a stored one's [Addresses] where
 * it has several; the Save's no answer; [Cancel][Create | Save].
 * Variant predicate: a stored password is never read back, and left empty under the same username it stays. A stored listener keeps
 * a network it has, even once the host no longer reads it.
 * Worst-case fit: the dialog's fields pair up two to a row when 29rem fits, one under another on a phone. On a narrow form the port
 * group gives back its horizontal padding so a five-digit port and both protocol toggles fit together. */
import { useEffect, useId, useState } from "react"
import { ButtonGroup } from "@/components/ui/button-group"
import { FieldGroup } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Toggle } from "@/components/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tip } from "@/components/card"
import { NoAnswerRetry } from "@/components/commit"
import { AllowField, allowTrouble, ConnectionActions, ConnectionFields, ConnectionMedia, connectionNameError, described, Labelled, NetworksField, networksTrouble, type ConnectionDialogProps } from "@/components/connection-form"
import { FormDialog } from "@/components/form-dialog"
import { ListenerEndpoints } from "@/components/listener-endpoints"
import { NAME_REFUSALS } from "@/components/name-edit"
import { startExit } from "@/components/slot-add"
import { actions, type SlotWay } from "@/lib/api"
import { t } from "@/lib/i18n"
import { ForwardNetwork, type Exit, type ListenerInput, type SlotEdit, type SlotInput, type SlotView, type View } from "@/lib/schema"
import { byteLength, formatAllow, isListener, isReservedPort, lanBridges, LISTEN_PORTS, listenerPlace, MAX_SIGN_IN_BYTES, networkWords, nextSlotName, portOf, readAllow, TARGET_PORTS, usernameTrouble, type Listener } from "@/lib/slots"
import { refusalWords, requiredWords } from "@/lib/troubles"
import { useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"

/** A listener's kind. */
export type ListenerKind = ListenerInput["kind"]

/** A listener's draft, its numbers as typed. A new one's name and Exit are its own; a stored one's are its tile's. A
 * password left null keeps what is stored. */
type ListenerDraft = {
  name: string; exit: Exit
  interfaces: string[]; port: string; allow: string
  udp: boolean; username: string; password: string | null
  target: string; targetPort: string; network: ForwardNetwork
}

const overlap = (a: readonly string[], b: readonly string[]) => a.some((bridge) => b.includes(bridge))

/** Suggest the first proxy port unassigned on every network chosen. A forward needs the owner's port. */
function offeredPort(kind: ListenerKind, view: View, bridges: readonly string[]): string {
  if (kind === "forward") return ""
  const used = new Set(view.slots.filter(isListener).filter(({ ingress }) => overlap(ingress.interfaces, bridges)).map(({ ingress }) => ingress.port))
  let port = 1080
  while (used.has(port)) port++
  return String(port)
}

/** A stored listener as its draft holds it. */
function storedDraft(slot: Listener): ListenerDraft {
  const { ingress } = slot
  const common = { name: slot.name, exit: slot.exit, interfaces: ingress.interfaces, port: String(ingress.port), allow: formatAllow(ingress.allow), password: null }
  return ingress.kind === "proxy"
    ? { ...common, udp: ingress.udp, username: ingress.username, target: "", targetPort: "", network: "tcp" }
    : { ...common, udp: true, username: "", target: ingress.target, targetPort: String(ingress.targetPort), network: ingress.network }
}

/** The ingress a draft sends, on the networks it chose. A password goes only where one was typed. */
function ingressOf(kind: ListenerKind, d: ListenerDraft): ListenerInput {
  const common = { interfaces: d.interfaces, port: portOf(d.port, LISTEN_PORTS) ?? 0, allow: readAllow(d.allow).entries }
  if (kind === "forward") return { kind, ...common, target: d.target.trim(), targetPort: portOf(d.targetPort, TARGET_PORTS) ?? 0, network: d.network }
  const username = d.username.trim()
  return { kind, ...common, udp: d.udp, username, ...(username !== "" && d.password !== null ? { password: d.password } : {}) }
}

/** Fields a refusal stands under: a name's, a port's and a network's. Any other stands under the one field a write changed, else it
 * is a toast. */
const FIELD_OF: Record<string, keyof ListenerDraft> = { nameTaken: "name", nameMissing: "name", nameTooLong: "name", portBusy: "port", interfaceDown: "interfaces" }
const fieldOf = (reason: string, changed: ReadonlySet<keyof ListenerDraft>): keyof ListenerDraft | undefined =>
  FIELD_OF[reason] ?? (changed.size === 1 ? [...changed][0] : undefined)
const printDraft = (field: keyof ListenerDraft, value: ListenerDraft[keyof ListenerDraft]): string | null =>
  (field === "password" || field === "exit" ? null : Array.isArray(value) ? value.join(", ") : String(value))

/** What both forms share: their draft's words and where a refusal stands. Each draws its no answer with its own Retry. */
const formCommon = (blank: ListenerDraft) => ({
  blank,
  print: printDraft,
  shows: (refusal: { reason: string }, changed: ReadonlySet<keyof ListenerDraft>) => NAME_REFUSALS.has(refusal.reason) || refusal.reason in FIELD_OF || changed.size === 1,
  fieldOf,
  ownsNoAnswer: true,
})

/** A new listener's form, on the board's one Add control: its name, Exit and ingress in one create. */
const newForm = (kind: ListenerKind, blank: ListenerDraft): Form<ListenerDraft, SlotInput, SlotView> => ({
  ...formCommon(blank),
  action: actions.newSlot,
  what: blank.name,
  stored: () => null,
  body: (d) => ({ name: d.name.trim(), exit: d.exit, ingress: ingressOf(kind, d) }),
})

/** A stored listener's settings, on its slot's one control as a way of its own: its ingress replaced whole, of the kind it is. */
const settingsForm = (slot: Listener): Form<ListenerDraft, SlotEdit, SlotView, SlotWay> => ({
  ...formCommon(storedDraft(slot)),
  action: actions.slot(slot.id),
  way: "settings",
  what: slot.name,
  stored: (data) => {
    const now = (data as View | undefined)?.slots.find((s) => s.id === slot.id)
    return now && now.ingress.kind === slot.ingress.kind ? { value: storedDraft(now as Listener), revision: now.version } : null
  },
  body: (d) => ({ kind: "setIngress", ingress: ingressOf(slot.ingress.kind, d) }),
})

/** A new proxy's or forward's dialog, `slot` null, or a stored listener's settings. It closes as its write lands. */
export function ListenerDialog({ kind, slot, ...dialog }: ConnectionDialogProps & { kind: ListenerKind; slot: Listener | null }) {
  return slot ? <SettingsDialog slot={slot} {...dialog} /> : <NewDialog kind={kind} {...dialog} />
}

function NewDialog({ kind, ...dialog }: ConnectionDialogProps & { kind: ListenerKind }) {
  const { view, servers } = dialog
  const [blank] = useState<ListenerDraft>(() => {
    const interfaces = lanBridges(view.host.interfaces).slice(0, 1).map((bridge) => bridge.name)
    return {
      name: nextSlotName(view.slots, view.vpnClients, kind === "proxy" ? "Proxy" : "Forward"), exit: startExit(view, servers),
      interfaces, port: offeredPort(kind, view, interfaces), allow: "",
      udp: true, username: "", password: null, target: "", targetPort: "", network: "tcp",
    }
  })
  const form = useForm(newForm(kind, blank))
  const control = useControl(actions.newSlot)
  return <ListenerFields kind={kind} slot={null} form={form} landings={control.landings} {...dialog} />
}

function SettingsDialog({ slot, ...dialog }: ConnectionDialogProps & { slot: Listener }) {
  const form = useForm(settingsForm(slot))
  const control = useControl(actions.slot(slot.id), "settings")
  return <ListenerFields kind={slot.ingress.kind} slot={slot} form={form} landings={control.landings} {...dialog} />
}

/** The dialog's fields over either form. */
function ListenerFields({ kind, slot, form, landings, view, servers, list, onClose }: ConnectionDialogProps & {
  kind: ListenerKind; slot: Listener | null; landings: number
  form: FormView<ListenerDraft> & { edit: (patch: Partial<ListenerDraft>) => void; discard: () => void; press: () => void; retry: () => void }
}) {
  const out = form.phase === "out"
  const d = form.shown
  const host = view.host.interfaces
  const f = `listener-${useId()}`

  /* Once this opening's write lands, the dialog closes onto the tile it made or changed. */
  const [landedBefore] = useState(landings)
  useEffect(() => {
    if (landings === landedBefore) return
    form.discard()
    onClose()
  })

  const refused = (field: keyof ListenerDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const subnets = lanBridges(host).filter((bridge) => d.interfaces.includes(bridge.name)).flatMap((bridge) => bridge.prefixes)
  const others = view.slots.filter(isListener).filter((s) => s.id !== slot?.id)
  const port = portOf(d.port, LISTEN_PORTS)
  /* As the daemon allocates: two on one network and port clash unless both are forwards on protocols apart. */
  const apart = (o: Listener["ingress"]) => kind === "forward" && o.kind === "forward" && d.network !== o.network && d.network !== "tcp,udp" && o.network !== "tcp,udp"
  const clash = port === null ? undefined : others.find((s) => overlap(s.ingress.interfaces, d.interfaces) && s.ingress.port === port && !apart(s.ingress))
  const storedUser = slot?.ingress.kind === "proxy" ? slot.ingress.username : ""
  const username = d.username.trim()
  /* A new sign-in, or one under another name, needs its password: the stored one is kept only under the name it was set for. */
  const newUser = kind === "proxy" && username !== "" && (slot === null || username !== storedUser)
  const needsPassword = newUser && !d.password
  const usernameIssue = usernameTrouble(username)

  /* An untouched, empty field blocks Create without showing an error before the first edit. */
  const required = (field: keyof ListenerDraft) => form.touched.has(field) ? requiredWords() : null
  const nameError = slot !== null ? null : connectionNameError(d.name, view) ?? refused("name")
  const networksError = networksTrouble(d.interfaces, slot?.ingress.interfaces ?? [], host) ?? refused("interfaces")
  const portError = d.port.trim() === "" ? required("port") : port === null ? t("listener.badPort", LISTEN_PORTS)
    : isReservedPort(port, kind === "proxy" ? "tcp,udp" : d.network) ? t("listener.portReserved") : clash ? t("listener.portTaken", { name: clash.name }) : refused("port")
  const allowError = allowTrouble(d.allow) ?? refused("allow")
  const targetError = kind !== "forward" ? null : d.target.trim() === "" ? required("target") : refused("target")
  const targetPortError = kind !== "forward" ? null : d.targetPort.trim() === "" ? required("targetPort") : portOf(d.targetPort, TARGET_PORTS) === null ? t("listener.badPort", TARGET_PORTS) : refused("targetPort")
  const userError = usernameIssue === "tooLong" ? t("listener.tooLong", { limit: MAX_SIGN_IN_BYTES }) : usernameIssue === "bad" ? t("listener.badUsername") : refused("username")
  const passwordError = d.password !== null && byteLength(d.password) > MAX_SIGN_IN_BYTES ? t("listener.tooLong", { limit: MAX_SIGN_IN_BYTES })
    : needsPassword && form.touched.has("password") ? requiredWords() : refused("password")
  const errors = [nameError, networksError, portError, allowError, targetError, targetPortError, userError, passwordError]
  const complete = port !== null && (kind !== "forward" || (d.target.trim() !== "" && portOf(d.targetPort, TARGET_PORTS) !== null))
  const ready = complete && errors.every((e) => e === null) && !needsPassword && (slot === null || form.dirty)
  const can = !out && ready && (form.refusal === null || form.retries)
  const press = () => {
    if (!can) return
    if (form.retries) form.retry()
    else form.press()
  }
  const close = () => { form.discard(); onClose() }
  const title = slot ? t("listener.settingsOf", { name: slot.name }) : kind === "proxy" ? t("listener.newProxy") : t("listener.newForward")
  const about = kind === "proxy" ? t("listener.proxyAbout") : t("listener.forwardAbout")

  const usernameAbout = storedUser !== "" && username === "" ? t("listener.signInRemoved") : undefined
  const portInput = (
    <Input id={`${f}-port`} inputMode="numeric" className="font-mono tabular-nums" value={d.port} readOnly={out} placeholder="1080"
      {...described(`${f}-port`, portError)} onChange={(e) => form.edit({ port: e.target.value })} />
  )

  return (
    <FormDialog givesBack={slot !== null} className="scroll-pb-20" media={<ConnectionMedia kind={kind} />} title={title} description={slot ? listenerPlace(slot, host) : about} described={slot === null} held={out && form.sending} dirty={form.dirty} kept={out || form.unheard} onClose={close}>
      <div data-slot="listener-form" data-kind={kind} data-control={(slot ? actions.slot(slot.id) : actions.newSlot).control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="gap-3">
          {slot === null && (
            <ConnectionFields view={view} servers={servers} list={list} busy={out} name={d.name} error={nameError}
              onName={(name) => form.edit({ name })} exit={d.exit} onExit={(exit) => form.edit({ exit })} />
          )}
          <div className="grid grid-cols-1 gap-3 @min-[29rem]/field-group:grid-cols-[minmax(0,1fr)_12rem]">
            <NetworksField id={`${f}-networks`} host={host} stored={slot?.ingress.interfaces ?? []} value={d.interfaces} error={networksError} busy={out}
              onChange={(interfaces) => form.edit({
                interfaces,
                /* The port follows the networks until it is the reader's own. */
                ...(slot === null && d.port !== "" && d.port === offeredPort(kind, view, d.interfaces) ? { port: offeredPort(kind, view, interfaces) } : {}),
              })} />
            <Labelled id={`${f}-port`} label={t("listener.port")} error={portError}>
              {kind === "proxy" ? (
                <>
                  <ButtonGroup className="w-full" aria-label={`${t("listener.port")} · ${t("listener.network")}`}>
                    {portInput}
                    <Tip lines={[{ words: t("listener.udpAbout") }]}>
                      <Toggle variant="outline" className="min-w-tap shrink-0" pressed={d.udp} disabled={out} aria-describedby={`${f}-udp-about`} onPressedChange={(udp) => form.edit({ udp })}>
                        {networkWords("udp")}
                      </Toggle>
                    </Tip>
                  </ButtonGroup>
                  <span id={`${f}-udp-about`} hidden>{t("listener.udpAbout")}</span>
                </>
              ) : portInput}
            </Labelled>
            {kind === "forward" && (
              <>
                <Labelled id={`${f}-target`} label={t("listener.target")} error={targetError}>
                  <Input id={`${f}-target`} className="font-mono" autoComplete="off" spellCheck={false} value={d.target} readOnly={out} placeholder="203.0.113.7" {...described(`${f}-target`, targetError)} onChange={(e) => form.edit({ target: e.target.value })} />
                </Labelled>
                <Labelled id={`${f}-target-port`} label={t("listener.targetPort")} error={targetPortError}>
                  <ButtonGroup className="w-full" aria-label={`${t("listener.targetPort")} · ${t("listener.network")}`}>
                    <Input id={`${f}-target-port`} inputMode="numeric" className="font-mono tabular-nums @max-[11rem]/field-group:px-1.5" value={d.targetPort} readOnly={out} placeholder="443" {...described(`${f}-target-port`, targetPortError)} onChange={(e) => form.edit({ targetPort: e.target.value })} />
                    <ToggleGroup type="multiple" variant="outline" spacing={0} aria-label={t("listener.network")} value={d.network.split(",")} disabled={out} className="shrink-0"
                      onValueChange={(values) => {
                        // Keep at least one protocol and the same wire order whichever button came first.
                        if (values.length) form.edit({ network: ForwardNetwork.parse(values.toSorted().join(",")) })
                      }}>
                      <ToggleGroupItem value="tcp" className="min-w-tap rounded-l-none! border-l-0! @max-[11rem]/field-group:px-1!">{networkWords("tcp")}</ToggleGroupItem>
                      <ToggleGroupItem value="udp" className="min-w-tap border-l! data-[state=on]:border-l-background/25 @max-[11rem]/field-group:px-1!">{networkWords("udp")}</ToggleGroupItem>
                    </ToggleGroup>
                  </ButtonGroup>
                </Labelled>
              </>
            )}
          </div>
          {kind === "proxy" && (
            <div className="grid grid-cols-1 gap-3 @min-[29rem]/field-group:grid-cols-2">
              <Labelled id={`${f}-username`} label={t("listener.username")} error={userError} about={usernameAbout}>
                <Input id={`${f}-username`} autoComplete="off" value={d.username} readOnly={out} placeholder={t("listener.noSignIn")} {...described(`${f}-username`, userError, usernameAbout !== undefined)}
                  onChange={(e) => {
                    // Only clear an actual draft password. Otherwise the form treats the untouched password as edited.
                    const username = e.target.value
                    form.edit(!username.trim() && d.password !== null ? { username, password: null } : { username })
                  }} />
              </Labelled>
              <Labelled id={`${f}-password`} label={t("listener.password")} error={passwordError} about={newUser && slot !== null && storedUser !== "" ? t("listener.passwordForNewUser") : undefined}>
                <Input id={`${f}-password`} type="password" autoComplete="new-password" value={d.password ?? ""} readOnly={out || username === ""}
                  placeholder={slot !== null && storedUser !== "" && username === storedUser ? t("listener.passwordKept") : ""} {...described(`${f}-password`, passwordError, newUser && slot !== null && storedUser !== "")}
                  onChange={(e) => form.edit({ password: e.target.value === "" ? null : e.target.value })} />
              </Labelled>
            </div>
          )}
          <AllowField id={`${f}-allow`} label={t("listener.allow")} value={d.allow} error={allowError}
            about={d.interfaces.length > 1 ? t("listener.allowSubnets") : subnets.length > 0 ? t("listener.allowSubnet", { subnet: subnets.join(", ") }) : t("listener.allowAbout")}
            placeholder={subnets[0] ?? "192.168.1.0/24"} busy={out} onChange={(allow) => form.edit({ allow })} />
        </FieldGroup>
        {slot !== null && (slot.ingress.interfaces.length > 1 || (slot.endpoints ?? []).flatMap((row) => row.addresses).length > 1) && (
          <section aria-labelledby={`${f}-addresses`} className="flex min-w-0 flex-col gap-2 border-t pt-4">
            <h3 id={`${f}-addresses`} className="font-medium">{t("listener.addresses")}</h3>
            <ListenerEndpoints slot={slot} host={host} />
          </section>
        )}
        {form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <ConnectionActions busy={out} slow={form.slow} canSave={can} editing={slot !== null} onSave={press} notes={slot === null ? () => (
          kind === "proxy"
            ? [
              { name: t("connections.note.protocols"), words: t("listener.note.proxyProtocols") },
              { name: t("connections.note.direct"), words: t("listener.note.direct") },
            ]
            : [
              { name: t("connections.note.access"), words: t("listener.note.forwardAccess") },
              { name: t("connections.note.direct"), words: t("listener.note.direct") },
            ]
        ) : undefined} />
      </div>
    </FormDialog>
  )
}
