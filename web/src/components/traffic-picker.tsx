/* Filter adds a connection or a client. A chip edits its own selection. Only the connection belongs in the URL.
 * The selected device survives Clear and remains available even if it leaves the inventory. */
import { useState, type ReactNode } from "react"
import { MonitorSmartphoneIcon } from "lucide-react"
import { ipv4Bits } from "../../shared/ipv4.ts"
import { failureOf, NoMatch, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, usePicker } from "@/components/pickers"
import { FilterTabs, FilterToolbar } from "@/components/filter-chips"
import { EntityMark } from "@/components/entity"
import { Pending, Quiet, SlotDot } from "@/components/status"
import { PopoverTrigger } from "@/components/ui/popover"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { t } from "@/lib/i18n"
import { unifiClientsRead } from "@/lib/queries"
import type { RecordingItem, ServerView, SlotView, View } from "@/lib/schema"
import { isSmartDns, slotName, smartDnsState } from "@/lib/slots"

type Servers = Map<ServerView["id"], ServerView>

type Client = { readonly ip: string; readonly name: string }
export type TrafficPick = { readonly slot: string | null; readonly client: Client | null }

/** A LAN client the recording heard from: the name UniFi gave any of its rows, and its distinct destinations, in all and on each
 * connection it used. */
type TrafficClient = Client & { readonly destinations: number; readonly slots: ReadonlyMap<string, number> }

/** What the recording holds, each count its distinct destinations: every row's; each client's, the most first; and each
 * connection's. */
export type Census = {
  readonly total: number
  readonly clients: readonly TrafficClient[]
  readonly bySlot: ReadonlyMap<string, number>
}

export const clientLabel = (client: Client) => client.name || client.ip

/** The distinct destinations seen on each connection and device. */
export function censusOf(items: readonly RecordingItem[]): Census {
  const all = new Set<string>()
  const bySlot = new Map<string, Set<string>>()
  const clients = new Map<string, { name: string; all: Set<string>; slots: Map<string, Set<string>> }>()
  const add = <K,>(map: Map<K, Set<string>>, key: K, destination: string) => {
    let set = map.get(key)
    if (!set) map.set(key, set = new Set())
    set.add(destination)
  }
  for (const item of items) {
    all.add(item.destination)
    add(bySlot, item.slot, item.destination)
    if (item.clientIP === "") continue
    let client = clients.get(item.clientIP)
    if (!client) clients.set(item.clientIP, client = { name: "", all: new Set(), slots: new Map() })
    if (!client.name && item.clientName) client.name = item.clientName
    client.all.add(item.destination)
    add(client.slots, item.slot, item.destination)
  }
  const sizes = <K,>(map: Map<K, Set<string>>) => new Map([...map].map(([key, set]) => [key, set.size]))
  return {
    total: all.size,
    clients: [...clients].map(([ip, c]): TrafficClient => ({ ip, name: c.name, destinations: c.all.size, slots: sizes(c.slots) }))
      .toSorted((a, b) => b.destinations - a.destinations || clientLabel(a).localeCompare(clientLabel(b)) || a.ip.localeCompare(b.ip)),
    bySlot: sizes(bySlot),
  }
}

const DEVICE = <MonitorSmartphoneIcon aria-hidden className="text-muted-foreground size-3.5" />

const SlotMark = ({ slot, servers, surface }: { slot: SlotView; servers: Servers; surface: "popover" | "page" }) =>
  isSmartDns(slot) ? <EntityMark kind="smartDns" tone={smartDnsState(slot).tone} surface={surface} /> : <SlotDot slot={slot} servers={servers} decorative />

type Choice = { id: string; label: string; lead: ReactNode; count: number; current: boolean; pick: () => void; address?: string }

function Option({ id, label, lead, count, current, pick, address }: Choice) {
  const { setOpen } = usePicker()
  return (
    <PickerItem value={id} keywords={[label, address ?? ""]} current={current} lead={lead} data-pick={id}
      onSelect={() => { setOpen(false); pick() }}
      aside={count > 0 ? <Quiet className="ml-auto shrink-0 tabular-nums">{count}</Quiet> : undefined}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {address && <Quiet className="truncate"><bdi dir="ltr" className="tabular-nums">{address}</bdi></Quiet>}
      </span>
    </PickerItem>
  )
}

const empty = <CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>
const holds = (_value: string, search: string, keywords?: string[]) =>
  (keywords ?? []).some((word) => word.toLowerCase().includes(search.trim().toLowerCase())) ? 1 : 0

type Filters = {
  pick: TrafficPick; census: Census; servers: Servers; onPick: (pick: TrafficPick) => void
  slots: readonly SlotView[]; recording: boolean; trouble: View["unifiTrouble"]
}

function Connections({ pick, census, slots, servers, onPick }: Filters) {
  const counts = pick.client ? census.clients.find((c) => c.ip === pick.client?.ip)?.slots : census.bySlot
  return (
    <PickerList label={t("traffic.pick.connections")} filter={holds} empty={empty}>
      <CommandGroup>
        {slots.map((s) => (
          <Option key={s.id} id={`slot:${s.id}`} label={slotName(s)} lead={<SlotMark slot={s} servers={servers} surface="popover" />}
            current={s.id === pick.slot} count={counts?.get(s.id) ?? 0} pick={() => onPick({ ...pick, slot: s.id })} />
        ))}
      </CommandGroup>
    </PickerList>
  )
}

function Clients({ pick, census, recording, trouble, onPick }: Filters) {
  const lookup = trouble !== "noKey" && trouble !== "keyRefused"
  const { open, search } = usePicker()
  const read = useRead({ ...unifiClientsRead, enabled: lookup && open, staleTime: 0, refetchOnMount: "always" })
  const failed = lookup && failureOf(read)
  const loading = lookup && read.state === "waiting"
  const query = search.trim()
  const clients = new Map<string, Client>()
  const counts = new Map<string, number>()
  for (const c of census.clients) {
    clients.set(c.ip, c)
    counts.set(c.ip, pick.slot === null ? c.destinations : c.slots.get(pick.slot) ?? 0)
  }
  if (lookup && read.state === "read" && !failed) {
    for (const c of read.data.clients) {
      if (!clients.get(c.ip)?.name) clients.set(c.ip, c)
    }
  }
  const hint = !loading && !failed && !clients.size && !query
  if (pick.client && !clients.has(pick.client.ip)) clients.set(pick.client.ip, pick.client)

  // Hold the order while open. Inventory and new peers join at the end.
  const [order, setOrder] = useState<ReadonlySet<string>>(() => new Set())
  const added = [...clients.keys()].filter((ip) => !order.has(ip))
  if (!open && order.size) setOrder(new Set())
  if (open && added.length) setOrder(new Set([...order, ...added]))
  const manual = ipv4Bits(query) !== null
  const option = ({ ip, name }: Client) => (
    <Option key={ip} id={`client:${ip}`} label={name || ip} address={name ? ip : undefined} lead={DEVICE} count={counts.get(ip) ?? 0}
      current={pick.client?.ip === ip} pick={() => onPick({ ...pick, client: { ip, name } })} />
  )
  return (
    <PickerList label={t("traffic.pick.clients")} placeholder={t("traffic.pick.searchClient")} filter={holds}
      failed={failed && <FailedList what={t("traffic.pick.clients")} read={failed} />}
      empty={!failed && !loading && !hint && empty}>
      <CommandGroup forceMount={hint}>
        {manual && option(clients.get(query) ?? { ip: query, name: "" })}
        {[...order].map((ip) => {
          const client = clients.get(ip)
          return client && (!manual || ip !== query) && option(client)
        })}
        {loading && <Pending className="px-2.5" words={t("common.loading")} />}
        {hint && (
          <Quiet data-slot="clients-hint" className="flex items-center gap-2 px-2.5 py-4 text-xs/relaxed pointer-coarse:text-sm/relaxed">
            <span className="flex w-4 shrink-0 justify-center opacity-50">{DEVICE}</span>
            <span>{t(recording ? "traffic.pick.clientsWaiting" : "traffic.pick.clientsIdle")}</span>
          </Quiet>
        )}
      </CommandGroup>
    </PickerList>
  )
}

type Field = keyof TrafficPick

function AddFilter({ field, setField, ...props }: Filters & { field: Field; setField: (field: Field) => void }) {
  const { pick } = props
  const { setSearch, setHighlighted } = usePicker()
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 pt-2.5">
      <FilterTabs<Field> value={field} tabs={[
        { key: "slot", label: t("traffic.connection"), active: !!pick.slot },
        { key: "client", label: t("traffic.client"), active: !!pick.client },
      ]} onChange={(next) => { setField(next); setSearch(""); setHighlighted("") }}>
        {field === "slot" ? <Connections {...props} /> : <Clients {...props} />}
      </FilterTabs>
    </div>
  )
}

export function TrafficToolbar({ search, children, ...props }: Filters & { search: ReactNode; children: ReactNode }) {
  const [field, setField] = useState<Field>("slot")
  const { pick, slots, servers, onPick } = props
  const slot = slots.find((s) => s.id === pick.slot)
  const client = pick.client
  const menu = (name: string, trigger: ReactNode, list: ReactNode, onOpenChange?: (open: boolean) => void) => (
    <Picker onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PickerContent label={name} floor="20rem">{list}</PickerContent>
    </Picker>
  )
  const chip = (id: Field, value: string, mark: ReactNode) => {
    const label = t(id === "slot" ? "traffic.connection" : "traffic.client")
    return {
      id, label, value,
      editor: (trigger: ReactNode) => menu(t("filter.chipLabel", { label }), trigger, id === "slot" ? <Connections {...props} /> : <Clients {...props} />),
      onRemove: () => onPick({ ...pick, [id]: null }),
      children: <>{mark}<span className="truncate">{value}</span></>,
    }
  }
  const chips = []
  if (slot) chips.push(chip("slot", slotName(slot), <SlotMark slot={slot} servers={servers} surface="page" />))
  if (client) chips.push(chip("client", clientLabel(client), DEVICE))
  // A quick reopen may reuse the fading popover. Choose the missing filter on every open.
  const add = (trigger: ReactNode) => menu(t("filter.title"), trigger, <AddFilter {...props} field={field} setField={setField} />, (open) => {
    if (open) setField(pick.slot && !pick.client ? "client" : "slot")
  })
  return <FilterToolbar before={search} add={add} chips={chips}>{children}</FilterToolbar>
}
