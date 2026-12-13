/* A LAN listener's settings, in a `FormDialog`: a new proxy's or forward's, with its name and Exit, or a stored one's, whose name and
 * Exit its tile holds. A proxy is one TCP port speaking HTTP and SOCKS5, with SOCKS5's UDP while on; a forward sends a port on to a
 * target over TCP, UDP or both. Either takes connections on one of the gateway's real LAN interfaces, from its subnet or from the
 * IPv4 ranges listed, and a proxy may ask for a sign-in.
 *
 * Slots: [Name][Exit] on a new one; [Interface][Port], a proxy's UDP toggle joined to its port, then its [Username][Password]; a
 * forward's [Target][Target port · TCP · UDP]; [Allowed from]; the Save's no answer; [Cancel][Create | Save].
 * Variant predicate: a stored password is never read back, and left empty under the same username it stays. A stored listener keeps
 * the address it has, even once the host no longer reads it there.
 * Worst-case fit: the dialog's fields pair up two to a row when 29rem fits, one under another on a phone. On a narrow form the port
 * group gives back its horizontal padding so a five-digit port and both protocol toggles fit together. */
import { useEffect, useId, useState } from "react"
import { ButtonGroup } from "@/components/ui/button-group"
import { FieldGroup } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Toggle } from "@/components/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tip } from "@/components/card"
import { NoAnswerRetry } from "@/components/commit"
import { ConnectionActions, ConnectionFields, connectionNameError, described, Labelled, type ConnectionDialogProps } from "@/components/connection-form"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS } from "@/components/name-edit"
import { startExit } from "@/components/slot-add"
import { actions, type SlotWay } from "@/lib/api"
import { t } from "@/lib/i18n"
import { ForwardNetwork, type Exit, type ListenerInput, type SlotEdit, type SlotInput, type SlotView, type View } from "@/lib/schema"
import { byteLength, interfaceChoices, interfaceCidr, interfaceKey, LISTEN_PORTS, listenerEndpoint, MAX_ALLOW, MAX_SIGN_IN_BYTES, networkWords, nextSlotName, portOf, readAllow, TARGET_PORTS, usernameTrouble, type Listener } from "@/lib/slots"
import { refusalWords, requiredWords } from "@/lib/troubles"
import { useControl, useForm } from "@/lib/use-write"
import type { Form, FormView } from "@/lib/write"

/** A listener's kind. */
export type ListenerKind = ListenerInput["kind"]

/** A listener's draft, its numbers as typed. A new one's name and Exit are its own; a stored one's are its tile's. Its interface is
 * one bridge at one of its addresses. A password left null keeps what is stored. */
type ListenerDraft = {
  name: string; exit: Exit
  interface: string; address: string; port: string; allow: string
  udp: boolean; username: string; password: string | null
  target: string; targetPort: string; network: ForwardNetwork
}

/** Suggest the first unassigned proxy port on the selected address. A forward needs the owner's port. */
function initialPort(kind: ListenerKind, view: View): string {
  if (kind === "forward") return ""
  const address = view.host.interfaces[0]?.address
  const used = new Set(view.slots.flatMap(({ ingress }) =>
    (ingress.kind === "proxy" || ingress.kind === "forward") && ingress.address === address ? [ingress.port] : []))
  let port = 1080
  while (used.has(port)) port++
  return String(port)
}

/** A stored listener as its draft holds it. */
function storedDraft(slot: Listener): ListenerDraft {
  const { ingress } = slot
  const common = { name: slot.name, exit: slot.exit, interface: ingress.interface, address: ingress.address, port: String(ingress.port), allow: ingress.allow.join("\n"), password: null }
  return ingress.kind === "proxy"
    ? { ...common, udp: ingress.udp, username: ingress.username, target: "", targetPort: "", network: "tcp" }
    : { ...common, udp: true, username: "", target: ingress.target, targetPort: String(ingress.targetPort), network: ingress.network }
}

/** The ingress a draft sends, at the interface and address it chose. A password goes only where one was typed. */
function ingressOf(kind: ListenerKind, d: ListenerDraft): ListenerInput {
  const common = { interface: d.interface, address: d.address, port: portOf(d.port, LISTEN_PORTS) ?? 0, allow: readAllow(d.allow).entries }
  if (kind === "forward") return { kind, ...common, target: d.target.trim(), targetPort: portOf(d.targetPort, TARGET_PORTS) ?? 0, network: d.network }
  const username = d.username.trim()
  return { kind, ...common, udp: d.udp, username, ...(username !== "" && d.password !== null ? { password: d.password } : {}) }
}

/** Fields a refusal stands under: a name's, a port's and an interface's. Any other stands under the one field a write changed, else
 * it is a toast; an interface and its address are one field. */
const FIELD_OF: Record<string, keyof ListenerDraft> = { nameTaken: "name", nameMissing: "name", nameTooLong: "name", portBusy: "port", interfaceDown: "interface" }
const fieldsOf = (changed: ReadonlySet<keyof ListenerDraft>) => new Set([...changed].map((f) => (f === "address" ? "interface" : f)))
const fieldOf = (reason: string, changed: ReadonlySet<keyof ListenerDraft>): keyof ListenerDraft | undefined => {
  const fields = fieldsOf(changed)
  return FIELD_OF[reason] ?? (fields.size === 1 ? [...fields][0] : undefined)
}
const printDraft = (field: keyof ListenerDraft, value: ListenerDraft[keyof ListenerDraft]): string | null =>
  (field === "password" || field === "exit" ? null : Array.isArray(value) ? value.join(", ") : String(value))

/** What both forms share: their draft's words and where a refusal stands. Each draws its no answer with its own Retry. */
const formCommon = (blank: ListenerDraft) => ({
  blank,
  print: printDraft,
  shows: (refusal: { reason: string }, changed: ReadonlySet<keyof ListenerDraft>) => NAME_REFUSALS.has(refusal.reason) || refusal.reason in FIELD_OF || fieldsOf(changed).size === 1,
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
  const [blank] = useState<ListenerDraft>(() => ({
    name: nextSlotName(view.slots, view.vpnClients, kind === "proxy" ? "Proxy" : "Forward"), exit: startExit(view, servers),
    interface: view.host.interfaces[0]?.name ?? "", address: view.host.interfaces[0]?.address ?? "", port: initialPort(kind, view), allow: "",
    udp: true, username: "", password: null, target: "", targetPort: "", network: "tcp",
  }))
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
  const interfaces = interfaceChoices(view.host.interfaces, { name: d.interface, address: d.address })
  const f = `listener-${useId()}`

  /* Once this opening's write lands, the dialog closes onto the tile it made or changed. */
  const [landedBefore] = useState(landings)
  useEffect(() => {
    if (landings === landedBefore) return
    form.discard()
    onClose()
  })

  const refused = (field: keyof ListenerDraft) => (form.refusal?.field === field ? refusalWords(form.refusal) : null)
  const chosen = interfaces.find((i) => interfaceKey(i) === interfaceKey({ name: d.interface, address: d.address })) ?? null
  const subnet = chosen?.prefix || null
  /* An address the host no longer reads is kept where it is stored, and refused anywhere else, as the daemon would. */
  const gone = chosen !== null && chosen.prefix === "" && (slot === null || slot.ingress.interface !== d.interface || slot.ingress.address !== d.address)
  const others = view.slots.filter((s): s is Listener => (s.ingress.kind === "proxy" || s.ingress.kind === "forward") && s.id !== slot?.id)
  const port = portOf(d.port, LISTEN_PORTS)
  /* As the daemon allocates: two at one address and port clash unless both are forwards on networks apart. */
  const apart = (o: Listener["ingress"]) => kind === "forward" && o.kind === "forward" && d.network !== o.network && d.network !== "tcp,udp" && o.network !== "tcp,udp"
  const clash = port === null ? undefined : others.find((s) => s.ingress.address === d.address && s.ingress.port === port && !apart(s.ingress))
  const allow = readAllow(d.allow)
  const storedUser = slot?.ingress.kind === "proxy" ? slot.ingress.username : ""
  const username = d.username.trim()
  /* A new sign-in, or one under another name, needs its password: the stored one is kept only under the name it was set for. */
  const newUser = kind === "proxy" && username !== "" && (slot === null || username !== storedUser)
  const needsPassword = newUser && !d.password
  const usernameIssue = usernameTrouble(username)

  /* An untouched, empty field blocks Create without showing an error before the first edit. */
  const required = (field: keyof ListenerDraft) => form.touched.has(field) ? requiredWords() : null
  const nameError = slot !== null ? null : connectionNameError(d.name, view) ?? refused("name")
  const interfaceError = d.interface === "" ? requiredWords() : gone ? t("listener.addressGone") : refused("interface")
  const portError = d.port.trim() === "" ? required("port") : port === null ? t("listener.badPort", LISTEN_PORTS) : clash ? t("listener.portTaken", { name: clash.name }) : refused("port")
  const allowError = allow.bad !== null ? (allow.fix !== null ? t("listener.allowFix", { entry: allow.bad, fix: allow.fix }) : t("listener.badAllow", { entry: allow.bad }))
    : allow.tooMany ? t("listener.allowTooMany", { limit: MAX_ALLOW }) : refused("allow")
  const targetError = kind !== "forward" ? null : d.target.trim() === "" ? required("target") : refused("target")
  const targetPortError = kind !== "forward" ? null : d.targetPort.trim() === "" ? required("targetPort") : portOf(d.targetPort, TARGET_PORTS) === null ? t("listener.badPort", TARGET_PORTS) : refused("targetPort")
  const userError = usernameIssue === "tooLong" ? t("listener.tooLong", { limit: MAX_SIGN_IN_BYTES }) : usernameIssue === "bad" ? t("listener.badUsername") : refused("username")
  const passwordError = d.password !== null && byteLength(d.password) > MAX_SIGN_IN_BYTES ? t("listener.tooLong", { limit: MAX_SIGN_IN_BYTES })
    : needsPassword && form.touched.has("password") ? requiredWords() : refused("password")
  const errors = [nameError, interfaceError, portError, allowError, targetError, targetPortError, userError, passwordError]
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
    <FormDialog givesBack={slot !== null} className="scroll-pb-20" title={title} description={slot ? listenerEndpoint(slot.ingress) : about} described={slot !== null || kind === "forward"} held={out && form.sending} dirty={form.dirty} kept={out || form.unheard} onClose={close}>
      <div data-slot="listener-form" data-kind={kind} data-control={(slot ? actions.slot(slot.id) : actions.newSlot).control} className="flex min-w-0 flex-col gap-4">
        <FieldGroup className="gap-3">
          {slot === null && (
            <ConnectionFields view={view} servers={servers} list={list} busy={out} name={d.name} error={nameError}
              onName={(name) => form.edit({ name })} exit={d.exit} onExit={(exit) => form.edit({ exit })} />
          )}
          <div className="grid grid-cols-1 gap-3 @min-[29rem]/field-group:grid-cols-[minmax(0,1fr)_12rem]">
            <Labelled id={`${f}-interface`} label={t("listener.interface")} error={interfaceError} about={interfaces.length === 0 ? t("listener.noInterfaces") : undefined}>
              <Select value={d.interface === "" ? "" : interfaceKey({ name: d.interface, address: d.address })} disabled={out || interfaces.length === 0}
                onValueChange={(key) => { const at = interfaces.find((i) => interfaceKey(i) === key); if (at) form.edit({ interface: at.name, address: at.address }) }}>
                <SelectTrigger id={`${f}-interface`} className="min-h-fit w-full py-0.5" {...described(`${f}-interface`, interfaceError, interfaces.length === 0)}><SelectValue placeholder={t("listener.pickInterface")} /></SelectTrigger>
                <SelectContent>
                  {interfaces.map((i) => (
                    <SelectItem key={interfaceKey(i)} value={interfaceKey(i)}>
                      <span className="flex min-w-0 flex-wrap gap-x-1.5 text-left wrap-anywhere whitespace-normal @max-[11rem]/field-group:text-xs">
                        <span className="font-mono">{i.name}</span>
                        <span className="text-muted-foreground font-mono">{interfaceCidr(i) ?? i.address}</span>
                        {i.prefix === "" && <span className="text-muted-foreground">{t("listener.interfaceGone")}</span>}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Labelled>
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
          <Labelled id={`${f}-allow`} label={t("listener.allow")} error={allowError} about={subnet ? t("listener.allowSubnet", { subnet }) : t("listener.allowAbout")}>
            <InputGroup>
              <InputGroupTextarea id={`${f}-allow`} className="read-only:text-muted-foreground field-sizing-fixed h-16 min-h-0 font-mono" spellCheck={false} value={d.allow} readOnly={out}
                placeholder={subnet ?? "192.168.1.0/24"} {...described(`${f}-allow`, allowError, true)} onChange={(e) => form.edit({ allow: e.target.value })} />
            </InputGroup>
          </Labelled>
        </FieldGroup>
        {form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={form.retry} />}
        <ConnectionActions busy={out} slow={form.slow} canSave={can} editing={slot !== null} onSave={press} />
      </div>
    </FormDialog>
  )
}
