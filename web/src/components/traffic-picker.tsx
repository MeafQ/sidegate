/* Independent Traffic filters. Only the connection belongs in the URL. The selected
 * device survives Clear and remains available even if it leaves the inventory. */
import { useState, type ReactNode } from "react"
import { ActivityIcon, MonitorSmartphoneIcon } from "lucide-react"
import { ipv4Bits } from "../../shared/ipv4.ts"
import { failureOf, NoMatch, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { EntityMark } from "@/components/entity"
import { Pending, Quiet, SlotDot } from "@/components/status"
import { CommandEmpty } from "@/components/ui/command"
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
const EVERY = <ActivityIcon aria-hidden className="text-muted-foreground size-3.5" />

const SlotMark = ({ slot, servers, surface }: { slot: SlotView; servers: Servers; surface: "popover" | "page" }) =>
  isSmartDns(slot) ? <EntityMark kind="smartDns" tone={smartDnsState(slot).tone} surface={surface} /> : <SlotDot slot={slot} servers={servers} decorative />

function Filter({ label, mark, words, children }: { label: string; mark: ReactNode; words: string; children: ReactNode }) {
  return (
    <Picker>
      <PickerTrigger label={label} className="min-w-0 flex-[1_1_10rem]">
        <span className="flex min-w-0 items-center gap-1.5">
          {mark}
          <span className="truncate">{words}</span>
        </span>
      </PickerTrigger>
      <PickerContent floor="20rem">{children}</PickerContent>
    </Picker>
  )
}

type Choice = { id: string; label: string; lead: ReactNode; count: number; current: boolean; pick: () => void; address?: string }

function Option({ id, label, lead, count, current, pick, address }: Choice) {
  const { setOpen } = usePicker()
  return (
    <PickerItem value={id} keywords={[label, address ?? ""]} current={current} data-pick={id} lead={lead}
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

type Filters = { pick: TrafficPick; census: Census; onPick: (pick: TrafficPick) => void }

function ClientList({ pick, census, lookup, onPick }: Filters & { lookup: boolean }) {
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
      failed={failed && <FailedList what={t("traffic.pick.clients")} read={failed} />} empty={!failed && !loading && empty}>
      <Option id="all" label={t("traffic.pick.everyClient")} lead={DEVICE} current={!pick.client}
        count={pick.slot === null ? census.total : census.bySlot.get(pick.slot) ?? 0} pick={() => onPick({ ...pick, client: null })} />
      {manual && option(clients.get(query) ?? { ip: query, name: "" })}
      {[...order].map((ip) => {
        const client = clients.get(ip)
        return client && (!manual || ip !== query) && option(client)
      })}
      {loading && <Pending className="px-2.5" words={t("common.loading")} />}
    </PickerList>
  )
}

export function TrafficPickers({ slots, servers, trouble, ...filters }: Filters & {
  slots: readonly SlotView[]; servers: Servers; trouble: View["unifiTrouble"]
}) {
  const { pick, census, onPick } = filters
  const slot = slots.find((s) => s.id === pick.slot)
  const active = census.clients.find((c) => c.ip === pick.client?.ip)
  const all = t("traffic.pick.everyConnection")
  return (
    <div className="flex min-w-0 flex-[1_1_21rem] flex-wrap gap-2 @dock/main:max-w-sm">
      <Filter label={t("traffic.connection")} mark={slot ? <SlotMark slot={slot} servers={servers} surface="page" /> : EVERY} words={slot ? slotName(slot) : all}>
        <PickerList label={t("traffic.pick.connections")} filter={holds} empty={empty}>
          <Option id="all" label={all} lead={EVERY} current={!slot} count={pick.client ? active?.destinations ?? 0 : census.total}
            pick={() => onPick({ ...pick, slot: null })} />
          {slots.map((s) => (
            <Option key={s.id} id={`slot:${s.id}`} label={slotName(s)} lead={<SlotMark slot={s} servers={servers} surface="popover" />}
              current={s.id === pick.slot} count={(pick.client ? active?.slots : census.bySlot)?.get(s.id) ?? 0}
              pick={() => onPick({ ...pick, slot: s.id })} />
          ))}
        </PickerList>
      </Filter>
      <Filter label={t("traffic.client")} mark={DEVICE} words={pick.client ? active?.name || clientLabel(pick.client) : t("traffic.pick.everyClient")}>
        <ClientList {...filters} lookup={trouble !== "noKey" && trouble !== "keyRefused"} />
      </Filter>
    </div>
  )
}
