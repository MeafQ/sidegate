/* The fields and action row shared by Add connection's dialogs, and the LAN fields a listener and Network routing share. */
import { useEffect, useId, useRef, type ReactNode } from "react"
import { InfoIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Fact, type Lines } from "@/components/card"
import { DraftActions } from "@/components/commit"
import { EntityIcon } from "@/components/entity"
import { ExitMenu } from "@/components/exit-menu"
import { NAME_REFUSALS } from "@/components/name-edit"
import { EXIT_REFUSALS } from "@/components/slot-write"
import { NoMatch, failureOf, useRead, type Read } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { Pending, Quiet } from "@/components/status"
import { unifiClientsRead } from "@/lib/queries"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type Exit, type HostInterface, type Ingress, type ServerView, type SlotView, type UniFiClientsView, type View } from "@/lib/schema"
import { allowChoices, allowSelection, bridgeChoices, bridgeLabel, isNameTaken, MAX_ALLOW, MAX_BRIDGES, networksLabel, readAllow, type LanBridge } from "@/lib/slots"
import { nameInUse, nameTooLongWords, requiredWords } from "@/lib/troubles"
import type { ReadData } from "@/lib/write"
import { cn } from "@/lib/utils"

/** The first source with a usable server, in the order shown in the picker. */
export function workingSource(view: View, servers: Map<ServerView["id"], ServerView>) {
  const usable = new Set([...servers.values()].filter((s) => serverStanding(s) === "usable" && rate(s).rating !== "bad").map((s) => s.source))
  return view.sources.find((source) => usable.has(source.id))
}

/** New clients and listeners start on Block until a source works. */
export function startExit(view: View, servers: Map<ServerView["id"], ServerView>): Exit {
  const source = workingSource(view, servers)
  return source ? { kind: "source", source: source.id } : { kind: "block" }
}

/** Settings belong to a specific ingress kind, even if the slot id is reused. */
export function storedConnection<S extends SlotView, D>(slot: S, accepts: (now: SlotView) => now is S, draft: (now: S) => D) {
  return (data: ReadData | undefined) => {
    const now = data && "slots" in data ? data.slots.find((s) => s.id === slot.id) : null
    return now && now.ingress.kind === slot.ingress.kind && accepts(now) ? { value: draft(now), revision: now.version } : null
  }
}

/** Route a refusal only to a field this dialog renders. Settings leave Name and Exit to the tile. */
export function connectionForm<D extends object>(blank: D, fields: readonly (keyof D)[]) {
  const visible = new Set<string>(fields.map(String))
  function fieldOf(reason: string, changed: ReadonlySet<keyof D>) {
    const field = NAME_REFUSALS.has(reason) ? "name" : EXIT_REFUSALS.has(reason) ? "exit"
      : reason === "portBusy" ? "port" : reason === "interfaceDown" || reason === "bridgeBusy" ? "interfaces"
        : changed.size === 1 ? [...changed][0] : undefined
    return typeof field === "string" && visible.has(field) ? field as keyof D : undefined
  }
  return {
    blank, fieldOf, ownsNoAnswer: true,
    shows: ({ field }: { field: string | null }) => field !== null && visible.has(field),
    print: (field: keyof D, value: D[keyof D]) =>
      field === "exit" || field === "password" ? null : Array.isArray(value) ? value.join(", ") : String(value),
  }
}

/** Retry can land an earlier draft. Consume that landing once, leaving later edits in the dialog. */
export function useCloseOnSave(landings: number, form: { dirty: boolean; discard: () => void }, onClose: () => void) {
  const seen = useRef(landings)
  useEffect(() => {
    if (seen.current === landings) return
    seen.current = landings
    if (form.dirty) return
    form.discard()
    onClose()
  }, [landings, form, onClose])
}

/** Tinted icon badge classes per connection kind, shared by Dashboard panels and connection dialog headers. */
export const CONNECTION_BADGE: Record<Ingress["kind"], string> = {
  gateway: "bg-kind-gateway/15 text-kind-gateway",
  smartDns: "bg-kind-smartdns/15 text-kind-smartdns",
  vpnClient: "bg-kind-vpn/15 text-kind-vpn",
  proxy: "bg-kind-proxy/15 text-kind-proxy",
  forward: "bg-kind-forward/15 text-kind-forward",
}

/** Tinted 32px icon tile for a connection dialog's header, matching AlertDialog's DialogMedia. */
export function ConnectionMedia({ kind }: { kind: Ingress["kind"] }) {
  return (
    <span data-slot="dialog-media" data-kind={kind} className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-lg *:[svg:not([class*='size-'])]:size-4", CONNECTION_BADGE[kind])}>
      <EntityIcon kind={kind} />
    </span>
  )
}

/** One labelled field of the dialog, with its error under it. */
export function Labelled({ id, label, action, error, about, children }: { id: string; label: string; action?: ReactNode; error: string | null; about?: string; children: ReactNode }) {
  const title = <FieldLabel htmlFor={id}>{label}</FieldLabel>
  return (
    <Field className="gap-1.5">
      {action ? <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">{title}{action}</div> : title}
      {children}
      {about !== undefined && error === null && <FieldDescription id={`${id}-about`}>{about}</FieldDescription>}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** The fields' wiring to their errors, for a screen reader. */
export const described = (id: string, error: string | null, about = false) => ({
  "aria-invalid": error !== null || undefined,
  "aria-describedby": error !== null ? `${id}-error` : about ? `${id}-about` : undefined,
})

export type ConnectionDialogProps = { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onClose: () => void }

type ExitProps = Omit<ConnectionDialogProps, "onClose"> & {
  exit: Exit | null
  onExit: (exit: Exit) => void
  busy: boolean
  /** A refusal of the Exit, under it. */
  exitError?: string | null
}

export function ConnectionExit({ view, servers, list, exit, onExit, busy, exclude, exitError = null }: ExitProps & { exclude?: (exit: Exit) => boolean }) {
  const label = t("listener.exit")
  return (
    <Field className="gap-1.5">
      <FieldLabel asChild><span>{label}</span></FieldLabel>
      <ExitMenu value={exit} onChange={onExit} allowRoute exclude={exclude} routes={view.routes} lists={view.lists} slots={view.slots} busy={busy}
        groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={label} className="w-full" />
      {exitError !== null && <FieldError>{exitError}</FieldError>}
    </Field>
  )
}

export function connectionNameError(name: string, view: View): string | null {
  if (!name.trim()) return requiredWords()
  if (name.length > MAX_NAME_LENGTH) return nameTooLongWords()
  return isNameTaken(name, view) ? nameInUse() : null
}

export function ConnectionFields({ name, error, onName, ...exit }: ExitProps & {
  name: string; error: string | null; onName: (name: string) => void
}) {
  const id = useId()
  return (
    <div className="grid grid-cols-1 gap-3 @min-[34rem]/field-group:grid-cols-2">
      <Labelled id={id} label={t("server.col.name")} error={error}>
        <Input id={id} maxLength={MAX_NAME_LENGTH} value={name} readOnly={exit.busy} {...described(id, error)}
          onFocus={(e) => e.target.select()} onChange={(e) => onName(e.target.value)} />
      </Labelled>
      <ConnectionExit {...exit} />
    </div>
  )
}

/** Why a choice of networks can't be sent: none, too many, or one the host no longer has, which is kept only where it is stored. */
export function networksTrouble(chosen: readonly string[], stored: readonly string[], host: readonly HostInterface[]): string | null {
  if (chosen.length === 0) return requiredWords()
  if (chosen.length > MAX_BRIDGES) return t("listener.allowTooMany", { limit: MAX_BRIDGES })
  const gone = chosen.find((bridge) => !stored.includes(bridge) && !host.some((at) => at.name === bridge))
  return gone === undefined ? null : t("networks.goneNew", { network: gone })
}

/** The LAN networks a slot is on, ticked one by one or all at once: "Default · br0" with its subnets, one row to a bridge however
 * many addresses it has. A tick is of the bridges there are now, so one added in UniFi later joins only by its own. Those `stored`
 * that the host no longer has stay listed, to be let go. `taken` says what holds one that can't be ticked; one held though ticked,
 * as when another slot took it since, can still be let go. */
export function NetworksField({ id, host, stored, value, error, busy, taken, onChange }: {
  id: string; host: readonly HostInterface[]; stored: readonly string[]; value: readonly string[]; error: string | null; busy: boolean
  taken?: (bridge: string) => string | null; onChange: (bridges: string[]) => void
}) {
  const label = t("networks.label")
  const rows = bridgeChoices(host, [...stored, ...value]).map((bridge) => ({ ...bridge, on: value.includes(bridge.name), gone: bridge.addresses.length === 0, holder: taken?.(bridge.name) ?? null }))
  const none = rows.length === 0
  const free = rows.filter((row) => !row.gone && row.holder === null)
  const all = [...new Set([...value, ...free.map((row) => row.name)])].toSorted()
  const one = value.length === 1 ? rows.find((row) => row.on) : undefined
  const pick = (bridge: string, on: boolean) => onChange(on ? value.filter((name) => name !== bridge) : [...value, bridge].toSorted())
  return (
    <Labelled id={id} label={label} error={error} about={none ? t("networks.none") : undefined}>
      <Picker busy={busy || none}>
        <PickerTrigger id={id} className="min-h-fit w-full py-0.5" {...described(id, error, none)}>
          <span data-slot="networks-value" className={cn("min-w-0 text-left wrap-anywhere whitespace-normal", value.length === 0 && "text-muted-foreground")}>
            {value.length === 0 ? t("networks.pick") : [networksLabel(host, value), ...(one?.prefixes ?? [])].join(" · ")}
          </span>
        </PickerTrigger>
        <PickerContent floor="20rem">
          <PickerList label={label} empty={<CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}
            header={
              <div data-slot="networks-all" className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b p-1">
                <Button type="button" size="sm" variant="ghost" disabled={all.length === value.length} onClick={() => onChange(all)}>
                  {t(rows.some((row) => row.holder !== null) ? "networks.selectAvailable" : "networks.selectAll")}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={value.length === 0} onClick={() => onChange([])}>{t("commit.clear")}</Button>
              </div>
            }>
            <CommandGroup>
              {rows.map(({ name, network, prefixes, addresses, on, gone, holder }) => (
                <PickerItem key={name} value={name} keywords={[network ?? "", ...addresses, ...prefixes]} checked={on} disabled={holder !== null && !on} onSelect={() => pick(name, on)}>
                  <span className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3 wrap-anywhere">
                    <span>{bridgeLabel({ name, network })}</span>
                    <span className={cn("text-muted-foreground", holder === null && !gone && "font-mono")}>{holder ?? (gone ? t("networks.gone") : prefixes.join(" "))}</span>
                  </span>
                </PickerItem>
              ))}
            </CommandGroup>
          </PickerList>
        </PickerContent>
      </Picker>
    </Labelled>
  )
}

/** Why an allow list as typed can't be sent, with the network an address would be. */
export function allowTrouble(typed: string): string | null {
  const allow = readAllow(typed)
  if (allow.bad !== null) return allow.fix !== null ? t("listener.allowFix", { entry: allow.bad, fix: allow.fix }) : t("listener.badAllow", { entry: allow.bad })
  return allow.tooMany ? t("listener.allowTooMany", { limit: MAX_ALLOW }) : null
}

type AllowDraft = { bridges: readonly LanBridge[]; value: string; onChange: (value: string) => void }

function AllowPicker({ busy, ...draft }: AllowDraft & { busy: boolean }) {
  const read = useRead(unifiClientsRead)
  return (
    <Picker busy={busy}>
      <PickerTrigger variant="ghost" label={t("allow.pick")}>{t("allow.pick")}</PickerTrigger>
      <PickerContent floor="20rem" align="end">
        <AllowList {...draft} read={read} />
      </PickerContent>
    </Picker>
  )
}

function AllowList({ bridges, value, onChange, read }: AllowDraft & { read: Read<UniFiClientsView> }) {
  const { search } = usePicker()
  const failed = failureOf(read)
  const { networks, fixed, dynamic } = allowChoices(bridges, read.state === "read" && !failed ? read.data.clients : [])
  const { checked, toggle } = allowSelection(value)
  const label = t("traffic.pick.clients")
  const hint = networks.length === 0 ? t("networks.pick") : read.state === "read" && fixed.length + dynamic.length === 0 ? t("allow.empty") : null
  const row = (name: string, address: string, offline = false) => (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 wrap-anywhere">
      {name && <bdi>{name}</bdi>}
      <span className="font-mono">{address}</span>
      {offline && <Quiet>{t("rating.bad")}</Quiet>}
    </span>
  )
  return (
    <PickerList label={label}
      failed={failed && <FailedList what={label} read={failed} />}
      empty={search && <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}>
      {networks.length > 0 && (
        <CommandGroup heading={t("allow.network")}>
          {networks.map(({ bridge, label, network }) => (
            <PickerItem key={bridge + network} value={bridge + ":" + network} keywords={[label, network]} checked={checked(network)} onSelect={() => onChange(toggle(network))}>
              {row(label, network)}
            </PickerItem>
          ))}
        </CommandGroup>
      )}
      {fixed.length > 0 && (
        <CommandGroup heading={t("allow.fixed")}>
          {fixed.map(({ ip, name, online }) => (
            <PickerItem key={ip} value={ip} keywords={[name]} checked={checked(ip + "/32")} onSelect={() => onChange(toggle(ip + "/32"))}>
              {row(name, ip, !online)}
            </PickerItem>
          ))}
        </CommandGroup>
      )}
      {dynamic.length > 0 && (
        <CommandGroup heading={<>{t("allow.dynamic")}<span className="block font-normal">{t("allow.setFixed")}</span></>}>
          {dynamic.map(({ ip, name }) => (
            <PickerItem key={ip} value={ip} keywords={[name]} disabled>{row(name, ip)}</PickerItem>
          ))}
        </CommandGroup>
      )}
      {read.state === "waiting" && <Pending className="px-2.5" words={t("common.loading")} />}
      {!failed && !search && hint && <Quiet className="block px-2.5 py-1.5">{hint}</Quiet>}
    </PickerList>
  )
}

/** The IPv4 networks a LAN slot takes, one per line. */
export function AllowField({ id, label, value, error, about, placeholder, busy, onChange, bridges, hasKey }: AllowDraft & {
  id: string; label: string; error: string | null; about: string; placeholder: string; busy: boolean; hasKey: boolean
}) {
  const picker = hasKey && <AllowPicker bridges={bridges} value={value} busy={busy} onChange={onChange} />
  return (
    <Labelled id={id} label={label} error={error} about={about} action={picker}>
      <InputGroup>
        <InputGroupTextarea id={id} className="read-only:text-muted-foreground field-sizing-fixed h-16 min-h-0 font-mono" spellCheck={false} value={value} readOnly={busy}
          placeholder={placeholder} {...described(id, error, true)} onChange={(e) => onChange(e.target.value)} />
      </InputGroup>
    </Labelled>
  )
}

export function ConnectionActions({ busy, slow, canSave, onSave, editing = false, notes }: {
  busy: boolean; slow: boolean; canSave: boolean; onSave: () => void; editing?: boolean; notes?: Lines
}) {
  const actions = (
    <DraftActions closes busy={busy} slow={slow} canSave={canSave} onSave={onSave}
      discardLabel={t("commit.cancel")} saveLabel={editing ? undefined : t("commit.create")}
      className={notes ? "ml-auto" : "bg-popover sticky -bottom-4 z-10 -mx-4 -mb-4 flex-wrap justify-end border-t px-4 py-3"} />
  )
  if (!notes) return actions
  return (
    <div className="bg-popover sticky -bottom-4 z-10 -mx-4 -mb-4 flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
      <Fact lines={notes} side="top" align="start" className="text-muted-foreground w-fit justify-center text-xs">
        <span data-slot="connection-details" className="inline-flex items-center gap-1.5">
          <InfoIcon aria-hidden className="size-3.5 shrink-0" />
          <span>{t("connections.details")}</span>
        </span>
      </Fact>
      {actions}
    </div>
  )
}
