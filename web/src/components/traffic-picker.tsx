/* What the Traffic page shows: one pick of every row, a LAN client across its connections, or a connection, made in one searchable
 * picker. A connection's rows with no client stand under every row and under that connection. Its rows keep their order while it
 * is open, so a count that arrives never moves a row under the pointer.
 *
 * Slots: the trigger is [mark 0..1] [what is picked, cut to its width] [chevrons]. The list is [All traffic] [Clients 0..1]
 * [Connections]; a row is [mark 0..1] [name, a named client's address under it] [count 0..1].
 * Worst-case fit: the trigger shrinks to its mark and a cut name beside the search; the popover is the picker's 20rem floor, the
 * screen's width on a phone. */
import { useState, type ReactNode } from "react"
import { ActivityIcon, MonitorSmartphoneIcon } from "lucide-react"
import { NoMatch } from "@/components/page"
import { Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { EntityMark } from "@/components/entity"
import { Quiet, SlotDot } from "@/components/status"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { t } from "@/lib/i18n"
import type { RecordingItem, ServerView, SlotView } from "@/lib/schema"
import { isSmartDns, slotName, smartDnsState } from "@/lib/slots"

type Servers = Map<ServerView["id"], ServerView>

/** What the table shows: every row, one LAN client's across its connections, or one connection's. UniFi OS's own traffic is a
 * connection of its own and never has a client. */
export type TrafficPick =
  | { readonly kind: "all" }
  | { readonly kind: "client"; readonly ip: string }
  | { readonly kind: "slot"; readonly slot: string }

export const EVERY_ROW: TrafficPick = { kind: "all" }

/** A pick in one word, for the order the rows were last ranked in. */
export const pickKey = (pick: TrafficPick): string =>
  pick.kind === "all" ? "all" : pick.kind === "client" ? `client:${pick.ip}` : `slot:${pick.slot}`

/** The connection a pick narrows to, or null for every one or a client. */
export const pickedSlot = (pick: TrafficPick): string | null => (pick.kind === "slot" ? pick.slot : null)

/** Whether a row is one the pick shows. */
export function inPick(pick: TrafficPick, item: RecordingItem): boolean {
  switch (pick.kind) {
    case "all": return true
    case "client": return item.clientIP === pick.ip
    case "slot": return item.slot === pick.slot
  }
}

/** A LAN client the recording heard from: the name UniFi gave any of its rows, and its distinct destinations, in all and on each
 * connection it used. */
export type TrafficClient = { readonly ip: string; readonly name: string; readonly destinations: number; readonly slots: ReadonlyMap<string, number> }

/** What the recording holds, each count its distinct destinations: every row's; each client's, the most first; and each
 * connection's. */
export type Census = {
  readonly total: number
  readonly clients: readonly TrafficClient[]
  readonly bySlot: ReadonlyMap<string, number>
}

export const clientLabel = (client: Pick<TrafficClient, "ip" | "name">) => client.name || client.ip

/** The census of `items`, rows of connections not in `slots` aside. */
export function censusOf(items: readonly RecordingItem[], slots: ReadonlyMap<string, SlotView>): Census {
  const all = new Set<string>()
  const bySlot = new Map<string, Set<string>>()
  const clients = new Map<string, { name: string; all: Set<string>; slots: Map<string, Set<string>> }>()
  const add = <K,>(map: Map<K, Set<string>>, key: K, destination: string) => {
    let set = map.get(key)
    if (!set) map.set(key, set = new Set())
    set.add(destination)
  }
  for (const item of items) {
    if (!slots.has(item.slot)) continue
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

/** The pick as it can stand: a connection gone, or a client no longer in the recording, as after Clear, returns to every row. */
export function standingPick(pick: TrafficPick, census: Census, slots: ReadonlyMap<string, SlotView>): TrafficPick {
  switch (pick.kind) {
    case "all": return pick
    case "slot": return slots.has(pick.slot) ? pick : EVERY_ROW
    case "client": return census.clients.some((c) => c.ip === pick.ip) ? pick : EVERY_ROW
  }
}

/** A row of the list: its cmdk value, the words a search finds it by, and what picking it shows. */
type Option = { readonly value: string; readonly keywords: readonly string[]; readonly pick: TrafficPick; readonly current: boolean; readonly lead: ReactNode; readonly label: string; readonly address: string; readonly count: number }
type Group = { readonly key: string; readonly heading?: string; readonly options: readonly Option[] }

/** A row matches a search that its words hold as typed, an address's digits in order: cmdk's own fuzzy score would find every
 * address in one. */
const holds = (_value: string, search: string, keywords?: string[]) =>
  (keywords ?? []).join("\n").toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0

const DEVICE = <MonitorSmartphoneIcon aria-hidden className="text-muted-foreground size-3.5" />
const EVERY = <ActivityIcon aria-hidden className="text-muted-foreground size-3.5" />
const same = (a: TrafficPick, b: TrafficPick) => pickKey(a) === pickKey(b)

/** A connection's mark: its dot, or Network routing's icon with its trouble, which its idle dot alone wouldn't tell from a listener's. */
const SlotMark = ({ slot, servers, surface }: { slot: SlotView; servers: Servers; surface: "popover" | "page" }) =>
  isSmartDns(slot) ? <EntityMark kind="smartDns" tone={smartDnsState(slot).tone} surface={surface} /> : <SlotDot slot={slot} servers={servers} decorative />

/** The list's groups as the recording and the connections stand. */
function groupsOf(pick: TrafficPick, census: Census, slots: readonly SlotView[], servers: Servers): Group[] {
  const dot = (slot: SlotView) => <SlotMark slot={slot} servers={servers} surface="popover" />
  const option = (value: string, of: TrafficPick, label: string, rest: Partial<Option> = {}): Option =>
    ({ value, keywords: [label], pick: of, current: same(of, pick), lead: null, label, address: "", count: 0, ...rest })
  const groups: Group[] = [
    { key: "all", options: [option("all", EVERY_ROW, t("traffic.allTraffic"), { lead: EVERY, count: census.total })] },
    { key: "clients", heading: t("traffic.pick.clients"), options: census.clients.map((c) =>
      option(`client:${c.ip}`, { kind: "client", ip: c.ip }, clientLabel(c), { lead: DEVICE, address: c.name ? c.ip : "", count: c.destinations, keywords: [c.name, c.ip].filter(Boolean) })) },
    { key: "slots", heading: t("traffic.pick.connections"), options: slots.map((slot) =>
      option(`slot:${slot.id}`, { kind: "slot", slot: slot.id }, slotName(slot), { lead: dot(slot), count: census.bySlot.get(slot.id) ?? 0 })) },
  ]
  return groups
}

/** The picked rows in the trigger: a client by its device mark and name; a connection by its dot. */
function Picked({ pick, census, slots, servers }: { pick: TrafficPick; census: Census; slots: ReadonlyMap<string, SlotView>; servers: Servers }) {
  let mark: ReactNode = null
  let words = t("traffic.allTraffic")
  if (pick.kind === "client") {
    const client = census.clients.find((c) => c.ip === pick.ip)
    mark = DEVICE
    words = client ? clientLabel(client) : pick.ip
  } else if (pick.kind === "slot") {
    const slot = slots.get(pick.slot)
    if (slot) {
      mark = <SlotMark slot={slot} servers={servers} surface="page" />
      words = slotName(slot)
    }
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {mark}
      <span className="truncate">{words}</span>
    </span>
  )
}

/** The one picker of what the table shows. While open, its rows keep the order they opened in; one that arrives meanwhile joins
 * its group's end. */
export function TrafficPicker({ pick, census, slots, servers, recording, onPick, className }: {
  pick: TrafficPick; census: Census; slots: readonly SlotView[]; servers: Servers; recording: boolean; onPick: (pick: TrafficPick) => void; className?: string
}) {
  const index: ReadonlyMap<string, SlotView> = new Map(slots.map((s) => [s.id, s]))
  const groups = groupsOf(pick, census, slots, servers)
  const [frozen, setFrozen] = useState<ReadonlyMap<string, number> | null>(null)
  const held = frozen === null ? groups : groups.map((group) => ({
    ...group,
    options: group.options.toSorted((a, b) => (frozen.get(a.value) ?? Infinity) - (frozen.get(b.value) ?? Infinity)),
  }))
  return (
    <Picker onOpenChange={(on) => setFrozen(on ? new Map(groups.flatMap((g) => g.options).map((o, i) => [o.value, i])) : null)}>
      <PickerTrigger label={t("traffic.pick.label")} className={className}>
        <Picked pick={pick} census={census} slots={index} servers={servers} />
      </PickerTrigger>
      <PickerContent floor="20rem">
        <PickList groups={held} recording={recording} onPick={onPick} />
      </PickerContent>
    </Picker>
  )
}

function PickList({ groups, recording, onPick }: { groups: readonly Group[]; recording: boolean; onPick: (pick: TrafficPick) => void }) {
  const { setOpen, search } = usePicker()
  const searching = search.trim() !== ""
  return (
    <PickerList label={t("traffic.pick.list")} placeholder={t("traffic.pick.search")} filter={holds}
      empty={<CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}>
      {groups.map((group) => {
        if (group.key === "clients" && group.options.length === 0) {
          if (searching) return null
          return (
            <CommandGroup key={group.key} heading={group.heading} data-group={group.key} forceMount>
              <p data-slot="clients-hint" className="text-muted-foreground/75 flex items-center gap-2 px-2.5 py-1.5 text-xs pointer-coarse:text-sm">
                <span aria-hidden className="flex h-[1.625em] w-4 shrink-0 items-center justify-center opacity-50">{DEVICE}</span>
                <span>{t(recording ? "traffic.pick.clientsWaiting" : "traffic.pick.clientsIdle")}</span>
              </p>
            </CommandGroup>
          )
        }
        return (
          <CommandGroup key={group.key} heading={group.heading} data-group={group.key}>
            {group.options.map((o) => (
              <PickerItem key={o.value} value={o.value} keywords={[...o.keywords]} current={o.current} data-pick={o.value} lead={o.lead}
                onSelect={() => { setOpen(false); onPick(o.pick) }}
                aside={o.count > 0 ? <Quiet className="ml-auto shrink-0 tabular-nums">{o.count}</Quiet> : undefined}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{o.label}</span>
                  {o.address && <Quiet className="truncate"><bdi dir="ltr" className="tabular-nums">{o.address}</bdi></Quiet>}
                </span>
              </PickerItem>
            ))}
          </CommandGroup>
        )
      })}
    </PickerList>
  )
}
