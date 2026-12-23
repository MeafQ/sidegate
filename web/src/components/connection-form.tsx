/* The fields and action row shared by Add connection's dialogs, and the LAN fields a listener and Network routing share. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { InfoIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Chip, chipBack, ChipBox, ChipEditor } from "@/components/chip-box"
import { ipv4Network, type IPv4Prefix } from "../../shared/ipv4.ts"
import { Fact, type Lines } from "@/components/card"
import { DraftActions } from "@/components/commit"
import { CONNECTION_BADGE, EntityIcon } from "@/components/entity"
import { ExitMenu } from "@/components/exit-menu"
import { NAME_REFUSALS } from "@/components/name-edit"
import { EXIT_REFUSALS } from "@/components/slot-write"
import { NoMatch, failureOf, useRead, type Read } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { Pending, Quiet, ToneNote } from "@/components/status"
import { unifiClientsRead } from "@/lib/queries"
import { comesBack } from "@/lib/focus"
import { rate, serverStanding } from "@/lib/health"
import { t } from "@/lib/i18n"
import { nameTooLong } from "@/lib/lists"
import { MAX_NAME_LENGTH, type Exit, type HostInterface, type ServerView, type SlotView, type UniFiClient, type View } from "@/lib/schema"
import { allowBatch, allowChoices, allowLabel, allowNetworks, bridgeChoices, bridgeLabel, isNameTaken, MAX_ALLOW, MAX_BRIDGES, networksLabel, sortedAllow, type ConnectionKind, type LanBridge } from "@/lib/slots"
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
export function storedConnection<S extends SlotView, D>(slot: SlotView, accepts: (now: SlotView) => now is S, draft: (now: S) => D) {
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
      : reason === "allowOverlap" ? "allow" : reason === "portBusy" ? "port" : reason === "interfaceDown" || reason === "bridgeBusy" ? "interfaces"
        : changed.size === 1 ? [...changed][0] : undefined
    return typeof field === "string" && visible.has(field) ? field as keyof D : undefined
  }
  return {
    blank, fieldOf, ownsNoAnswer: true,
    shows: ({ field }: { field: string | null }) => field !== null && visible.has(field),
    print: (field: keyof D, value: D[keyof D]) =>
      field === "exit" || field === "password" ? null : Array.isArray(value) ? (field === "allow" ? value.map(allowLabel) : value).join(", ") : String(value),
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

/** Tinted 32px icon tile for a connection dialog's header, matching AlertDialog's DialogMedia. */
export function ConnectionMedia({ kind }: { kind: ConnectionKind }) {
  return (
    <span data-slot="dialog-media" data-kind={kind} className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-lg *:[svg:not([class*='size-'])]:size-4", CONNECTION_BADGE[kind])}>
      <EntityIcon kind={kind} />
    </span>
  )
}

export type RuntimeNote = { tone: "bad" | "warn" | "quiet"; words: string }
type FieldNote = RuntimeNote | RuntimeNote[]

/** A validation error takes precedence. Runtime notes describe the saved configuration and never invalidate a draft. */
export function Labelled({ id, label, labelClass, error, about, note, children }: {
  id: string; label: string; labelClass?: string; error: string | null; about?: string; note?: FieldNote; children: ReactNode
}) {
  const notes = error !== null || !note ? [] : Array.isArray(note) ? note : [note]
  const tint = notes.some((n) => n.tone === "bad") ? "[&_:is([data-slot=input],[role=combobox],[data-slot=allow-box])]:border-destructive/60"
    : notes.some((n) => n.tone === "warn") && "[&_:is([data-slot=input],[role=combobox],[data-slot=allow-box])]:border-warning/60"
  return (
    <Field className={cn("gap-1.5", tint)}>
      <FieldLabel htmlFor={id} className={labelClass}>{label}</FieldLabel>
      {children}
      {about !== undefined && error === null && <FieldDescription id={`${id}-about`}>{about}</FieldDescription>}
      {notes.length > 0 && (
        <div id={`${id}-note`} data-slot="field-note" role="status" className="flex min-w-0 flex-col gap-1 wrap-anywhere">
          {notes.map(({ words, tone }) => tone === "quiet" ? <Quiet key={words}>{words}</Quiet> : <ToneNote key={words} tone={tone}><span>{words}</span></ToneNote>)}
        </div>
      )}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

export const described = (id: string, error: string | null, about = false, note?: FieldNote) => ({
  "aria-invalid": error !== null || undefined,
  "aria-describedby": error !== null ? `${id}-error` : [
    about && `${id}-about`, (Array.isArray(note) ? note.length > 0 : !!note) && `${id}-note`,
  ].filter(Boolean).join(" ") || undefined,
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
  const id = useId()
  return (
    <Labelled id={id} label={t("listener.exit")} error={exitError}>
      <ExitMenu modal field={{ id, ...described(id, exitError) }} value={exit} onChange={onExit} allowRoute exclude={exclude} routes={view.routes} lists={view.lists} slots={view.slots} busy={busy}
        groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} className="w-full" />
    </Labelled>
  )
}

export function connectionNameError(name: string, view: View): string | null {
  if (!name.trim()) return requiredWords()
  if (nameTooLong(name)) return nameTooLongWords()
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
export function networksTrouble(chosen: readonly string[], stored: readonly string[], host: readonly HostInterface[], touched: boolean): string | null {
  if (chosen.length === 0) return touched ? requiredWords() : null
  if (chosen.length > MAX_BRIDGES) return t("networks.tooMany", { limit: MAX_BRIDGES })
  const gone = chosen.find((bridge) => !stored.includes(bridge) && !host.some((at) => at.name === bridge))
  return gone === undefined ? null : t("networks.goneNew", { network: gone })
}

/** The LAN networks a listener is on, one row to a bridge with its subnets, ticked one by one or all at once. A tick is of the bridges
 * there are now, so one added in UniFi later joins only by its own. Those `stored` that the host no longer has stay listed, to be let
 * go. */
export function NetworksField({ id, host, stored, value, error, note, busy, onChange }: {
  id: string; host: readonly HostInterface[]; stored: readonly string[]; value: readonly string[]; error: string | null; busy: boolean
  note?: FieldNote; onChange: (bridges: string[]) => void
}) {
  const label = t("networks.label")
  const rows = bridgeChoices(host, [...stored, ...value])
  const none = rows.length === 0
  const all = [...new Set([...value, ...rows.filter((bridge) => bridge.addresses.length > 0).map((bridge) => bridge.name)])].toSorted()
  const one = value.length === 1 ? rows.find((bridge) => bridge.name === value[0]) : undefined
  return (
    <Labelled id={id} label={label} error={error} note={note} about={none ? t("networks.none") : undefined}>
      <Picker modal busy={busy || none}>
        <PickerTrigger id={id} className="min-h-fit w-full py-0.5" {...described(id, error, none, note)}>
          <span data-slot="networks-value" className={cn("min-w-0 text-left wrap-anywhere whitespace-normal", value.length === 0 && "text-muted-foreground")}>
            {value.length === 0 ? t("networks.pick") : [networksLabel(host, value), ...(one?.prefixes ?? [])].join(" · ")}
          </span>
        </PickerTrigger>
        <PickerContent label={label} floor="20rem">
          <PickerList label={label} empty={<CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}
            header={
              <div data-slot="networks-all" className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b p-1">
                <Button type="button" size="sm" variant="ghost" disabled={all.length === value.length} onClick={() => onChange(all)}>{t("networks.selectAll")}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={value.length === 0} onClick={() => onChange([])}>{t("commit.clear")}</Button>
              </div>
            }>
            <CommandGroup>
              {rows.map((bridge) => {
                const checked = value.includes(bridge.name)
                return (
                  <PickerItem key={bridge.name} value={bridge.name} keywords={[bridge.network ?? "", ...bridge.addresses, ...bridge.prefixes]} checked={checked} wraps
                    onSelect={() => onChange(checked ? value.filter((name) => name !== bridge.name) : [...value, bridge.name].toSorted())}
                    aside={<span className={cn("text-muted-foreground", bridge.addresses.length > 0 && "font-mono")}>{bridge.addresses.length === 0 ? t("networks.gone") : bridge.prefixes.join(" ")}</span>}>
                    <span>{bridgeLabel(bridge)}</span>
                  </PickerItem>
                )
              })}
            </CommandGroup>
          </PickerList>
        </PickerContent>
      </Picker>
    </Labelled>
  )
}

type AllowDraft = { value: readonly string[]; onChange: (value: string[]) => void; trouble: View["unifiTrouble"] }

/** A saved UniFi key that works, which the client pickers read UniFi's clients with. */
export const readsClients = (trouble: View["unifiTrouble"]): boolean => trouble !== "noKey" && trouble !== "keyRefused"
export const allowTooMany = (): string => t("listener.allowTooMany", { limit: MAX_ALLOW })

/** The allow list is a set of explicit prefixes. The empty set takes each selected network's connected subnets. */
export function AllowField({ id, error, busy, bridges, ...draft }: AllowDraft & {
  id: string; error: string | null; busy: boolean; bridges: readonly LanBridge[]
}) {
  const { networks, missing } = allowNetworks(bridges, draft.value)
  /* The entry the list was last opened on. It stays while the popover fades, so nothing else is drawn in it. */
  const [editing, setEditing] = useState<string | null>(null)
  const about = missing.length ? t("allow.missing", { names: missing.join(", ") }) : undefined
  const empty = bridges.length === 0 ? t("allow.chooseNetworks") : bridges.length === 1 && networks.length === 1 ? t("allow.subnet", { subnet: networks[0].network }) : t("allow.subnets")
  return (
    <Labelled id={id} label={t("allow.label")} error={error} about={about}>
      <Picker modal busy={busy} onOpenChange={(open) => { if (open) setEditing(null) }}>
        <AllowBox {...draft} networks={networks} empty={empty} editing={editing} onEdit={setEditing} field={{ id, ...described(id, error, !!about) }} />
      </Picker>
    </Labelled>
  )
}

/** One allowed entry with what is typed in its place, all of it, or why not. A prefix is never widened unasked: one with host bits says
 * which it would be. */
function replacingAllowed(text: string, value: readonly string[], cidr: string): { add: readonly string[] } | { refused: string } {
  const batch = allowBatch(text, value.filter((entry) => entry !== cidr))
  const wider = batch.left.find((raw) => raw.includes("/") && ipv4Network(raw) !== null && ipv4Network(raw) !== raw)
  const problems = [batch.full && allowTooMany(), wider && t("allow.hostBits", { cidr: ipv4Network(wider)! }), batch.invalid && t("allow.invalid")].filter(Boolean)
  if (problems.length > 0) return { refused: problems.join(" · ") }
  if (batch.add.length === 0) return { refused: t(/[^\s,]/.test(text) ? "allow.already" : "allow.invalid") }
  return { add: batch.add }
}

function AllowBox({ networks, empty, field, editing, onEdit, ...draft }: AllowDraft & {
  editing: string | null; onEdit: (cidr: string) => void
  networks: IPv4Prefix[]; empty: string; field: { id: string } & ReturnType<typeof described>
}) {
  const { open, setOpen, busy } = usePicker()
  const { value, trouble, onChange } = draft
  const lookup = readsClients(trouble) && networks.length > 0
  /* The chip an edit gives the keys back to: the one it opened from, or what Save put in its place. */
  const [landing, setLanding] = useState<string | null>(null)
  const cached = useQuery({ ...unifiClientsRead, enabled: false })
  const names = useMemo(() => {
    const byCidr = new Map<string, string>()
    for (const c of cached.data?.clients ?? []) {
      if (c.name) byCidr.set(`${c.ip}/32`, c.name)
    }
    return byCidr
  }, [cached.data])
  return (
    <>
      <ChipBox slot="allow-box" scroll field={field} locked={busy} open={open} onOpenChange={setOpen}
        empty={empty} label={t("allow.label")} add={t("allow.add")}>
        {value.map((cidr) => {
          const address = allowLabel(cidr)
          const name = names.get(cidr)
          return (
            <Chip key={cidr} manual={!name} label={name ? `${name} · ${address}` : address} locked={busy} data-cidr={cidr} editing={open && editing === cidr}
              onEdit={name ? undefined : () => { setLanding(cidr); setOpen(true); onEdit(cidr) }} onRemove={() => onChange(value.filter((entry) => entry !== cidr))}>
              {name ? (
                <span className="flex min-w-0 items-baseline gap-1.5" title={`${name} · ${address}`}>
                  <bdi className="truncate">{name}</bdi>
                  <span className="text-muted-foreground shrink-0 font-mono tracking-tight">{address}</span>
                </span>
              ) : (
                <span className="truncate font-mono tracking-tight">{address}</span>
              )}
            </Chip>
          )
        })}
      </ChipBox>
      <PickerContent label={t("allow.label")} floor="20rem" focusSearch={!lookup} edits={editing !== null} onCloseAutoFocus={(e) => {
        if (editing !== null && chipBack(e, document.getElementById(field.id)?.closest("[data-slot=allow-box]"), (chip) => chip.dataset.cidr === landing)) return
        // The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return.
        const button = document.getElementById(field.id)
        if (button) comesBack(button)
      }}>
        {editing === null ? <AllowList {...draft} networks={networks} lookup={lookup} /> : (
          <ChipEditor key={editing} value={allowLabel(editing)} label={t("chip.edit", { label: allowLabel(editing) })} placeholder={t("allow.enter")} locked={busy}
            onSave={(text) => {
              const next = replacingAllowed(text, value, editing)
              if ("refused" in next) return next.refused
              if (next.add.length > 1 || next.add[0] !== editing) onChange(sortedAllow([...value.filter((entry) => entry !== editing), ...next.add]))
              setLanding(next.add[0])
              return null
            }}
            onDone={() => setOpen(false)} />
        )}
      </PickerContent>
    </>
  )
}

function AllowList({ networks, lookup, value, trouble, onChange }: AllowDraft & { networks: IPv4Prefix[]; lookup: boolean }) {
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, setHighlighted, highlighted, busy } = usePicker()
  const [refused, setRefused] = useState<string | null>(null)
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
  const clients = loaded ? read.data.clients.filter(({ ip, name }) => ip.includes(query) || name.toLowerCase().includes(query)) : []
  const { fixed, dynamic } = allowChoices(networks, clients)
  const label = t("traffic.pick.clients")
  const hint = trouble === "noKey" ? t("allow.noKey") : trouble === "keyRefused" ? t("unifiTrouble.keyRefused")
    : !lookup ? t("networks.pick") : loaded && !query && fixed.length + dynamic.length === 0 ? t("allow.empty") : null
  const cidr = ipv4Network(query)
  const duplicate = cidr !== null && value.includes(cidr)
  const full = value.length >= MAX_ALLOW
  const type = (text: string) => {
    setSearch(text)
    setRefused(null)
    setHighlighted(ipv4Network(text.trim()) ? "add" : "")
  }
  const add = (text: string) => {
    if (busy) return
    const batch = allowBatch(text, value)
    if (batch.add.length) onChange(sortedAllow([...value, ...batch.add]))
    if (!batch.add.length && !batch.left.length) { setRefused(t("allow.already")); return }
    type(batch.left.join(", "))
    const problems = [batch.full && allowTooMany(), batch.unmasked && t("allow.unmasked"), batch.invalid && t("allow.invalid")]
    setRefused(problems.filter(Boolean).join(" · ") || null)
  }
  const row = ({ ip, name, online }: UniFiClient) => {
    const entry = ip + "/32"
    const checked = value.includes(entry)
    return (
      <PickerItem key={ip} value={ip} checked={checked} disabled={busy || (full && !checked)}
        onSelect={() => onChange(checked ? value.filter((item) => item !== entry) : sortedAllow([...value, entry]))}>
        <ClientWords ip={ip} name={name} online={online} />
      </PickerItem>
    )
  }
  const problem = refused ?? (full && !duplicate ? allowTooMany() : null)
  return (
    <PickerList label={label} placeholder={t(lookup ? "allow.search" : "allow.enter")} shouldFilter={false} onSearchChange={type}
      onPaste={(e) => {
        const pasted = e.clipboardData.getData("text")
        if (pasted.split(/[\s,]+/).filter(Boolean).length < 2) return
        e.preventDefault()
        add(pasted)
      }}
      onKeyDownCapture={(e) => {
        if (e.key !== "Enter" || !query || !(e.target instanceof HTMLInputElement) || e.nativeEvent.isComposing) return
        if (highlighted !== "add" && highlighted !== "" && cidr === null) return
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat && !duplicate && !full) add(cidr ?? search)
      }}
      failed={<>
        {problem && <FieldError className="px-2.5 pt-1">{problem}</FieldError>}
        {failed && <FailedList what={label} read={failed} />}
      </>}
      footer={<Quiet className="px-1.5 pb-1">{t("allow.paste")}</Quiet>}>
      {cidr && (
        <PickerItem value="add" disabled={busy || duplicate || full} lead={<PlusIcon aria-hidden />} onSelect={() => add(cidr)}>
          {duplicate ? t("allow.already") : <span>{t("rule.addOne")}<span className="font-mono">{allowLabel(cidr)}</span></span>}
        </PickerItem>
      )}
      <ClientGroups fixed={fixed} dynamic={dynamic} row={row} />
      {lookup && read.state === "waiting" && <Pending className="px-2.5" words={t("common.loading")} />}
      {loaded && !cidr && !problem && fixed.length + dynamic.length === 0 && query && <div className="px-2.5"><NoMatch compact /></div>}
      {hint && <Quiet className="block px-2.5 py-1.5">{hint}</Quiet>}
    </PickerList>
  )
}

/** A client in a list: its name, that it is offline, and its address, under them where the list is narrow, in ink where it is all the
 * client goes by. */
export function ClientWords({ ip, name, online }: Pick<UniFiClient, "ip" | "name" | "online">) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-x-2 @max-[17rem]/menu:flex-wrap">
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 @max-[17rem]/menu:basis-full">
        {name ? <bdi className="truncate" title={name}>{name}</bdi> : <Quiet aria-hidden>—</Quiet>}
        {!online && <Quiet className="shrink-0">{t("rating.bad")}</Quiet>}
      </span>
      <span className={cn("ml-auto shrink-0 font-mono tabular-nums", name && "text-muted-foreground")}>{ip}</span>
    </span>
  )
}

/** Clients by whether their IP can change, which decides if an address is still theirs tomorrow. */
export function ClientGroups({ fixed, dynamic, row }: ReturnType<typeof allowChoices> & { row: (client: UniFiClient) => ReactNode }) {
  return (
    <>
      {fixed.length > 0 && <CommandGroup heading={t("allow.fixed")}>{fixed.map(row)}</CommandGroup>}
      {dynamic.length > 0 && (
        <CommandGroup heading={
          <span className="flex flex-wrap items-baseline gap-x-1.5">
            <span>{t("allow.dynamic")}</span>
            <Quiet className="font-normal">· {t("allow.ipMayChange")}</Quiet>
          </span>
        }>
          {dynamic.map(row)}
        </CommandGroup>
      )}
    </>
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
      <Fact lines={notes} align="start" className="text-muted-foreground w-fit justify-center text-xs">
        <span data-slot="connection-details" className="inline-flex items-center gap-1.5">
          <InfoIcon aria-hidden className="size-3.5 shrink-0" />
          <span>{t("connections.details")}</span>
        </span>
      </Fact>
      {actions}
    </div>
  )
}
