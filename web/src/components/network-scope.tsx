/* Who a Network connection takes: one box of its networks and clients, whose popover picks them network by network over a map of the
 * subnet.
 *
 * Slots: `ScopeField` is [a box of chips] over [its error | its notes] and [the IPv6 note 0..1]. A chip is a whole network, a range, a
 * client or an entry on none of the networks, each named by its network where the gateway has more than one. The popover is [network
 * tabs 0..1][subnet map] over [search][why not][clients]; the map is [name, subnet, what is pointed at][bar][scale][whose is whose, and
 * what is free as pills].
 * Variant predicate: the tabs go where there is one network. Whole network stands on a network no other connection has a part of; a
 * shared one offers what is left of it. A part too narrow for the bar is a tick 3px wide.
 * Worst-case fit: the tabs scroll sideways; owners and pills wrap; on a short screen the map scrolls over a list that keeps 7rem; the
 * chips scroll past four lines. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { CheckIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandGroup } from "@/components/ui/command"
import { FieldError } from "@/components/ui/field"
import { Toggle } from "@/components/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Chip, ChipBox } from "@/components/chip-box"
import { ClientGroups, ClientWords, described, Labelled, readsClients, type RuntimeNote } from "@/components/connection-form"
import { NoMatch, failureOf, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, usePicker } from "@/components/pickers"
import { Pending, Quiet, ToneNote } from "@/components/status"
import { comesBack } from "@/lib/focus"
import { count, listed } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import {
  asStored, coverOf, drop, dropEntry, entriesOn, freeStretches, fullRange, isChosen, isWhole, leave, outsideOf, ownersWords, ownShare, partsOf, readTyped, refusedAt, shareWords, shortAddress, shortRange, spansIn,
  statusWords, take, takeBatch, takeOutside, takeWhole, type Network, type Part, type Scope, type Share, type Typed,
} from "@/lib/network-scope"
import { unifiClientsRead } from "@/lib/queries"
import type { UniFiClient, View } from "@/lib/schema"
import { allowChoices, bridgeLabel } from "@/lib/slots"
import { has, sizeOf, spanAt, spanOf, within, type Span } from "@/lib/spans"
import { requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import { ipv4Bits, ipv4Network, ipv4Prefix, ipv4Text } from "../../shared/ipv4.ts"

/** The draft of the field, which its chips and its popover change. `change` says why a draft can't be taken, or takes it. */
type Draft = {
  scope: Scope; stored: Scope | undefined; nets: readonly Network[]
  trouble: View["unifiTrouble"]; names: ReadonlyMap<number, string>
  change: (next: Scope) => string | null
}

export function ScopeField({ id, view, scope, stored, nets, error, missing, note, ipv6, tried, busy, onScope }: {
  id: string; view: View; scope: Scope
  /** What a stored connection takes, which a draft that takes the same is written as. */
  stored: Scope | undefined
  /** Every network the gateway has, as its other connections share it. */
  nets: readonly Network[]
  error: string | null; missing: boolean; note?: RuntimeNote[]
  /** The networks whose IPv6 traffic the list lets past. */
  ipv6: readonly string[]
  tried: boolean; busy: boolean; onScope: (scope: Scope) => void
}) {
  const label = t("scope.label")
  const names = useClientNames(readsClients(view.unifiTrouble) && nets.some((net) => net.holes.length > 0 || ownShare(scope, net).lone.length > 0))
  /* An empty box says so once it was emptied or left empty, or Create was pressed over it. */
  const [asked, setAsked] = useState(false)
  const [tab, setTab] = useState<string | null>(null)
  const open = (net: Network) => !net.full || isChosen(scope, net)
  const at = nets.find((net) => net.bridge.name === tab && open(net)) ?? nets.find((net) => isChosen(scope, net)) ?? nets.find(open) ?? nets.at(0)
  const draft: Draft = {
    scope, stored, nets, trouble: view.unifiTrouble, names,
    change: (next) => {
      const written = asStored(next, stored, nets)
      const words = refusedAt(written, scope, nets)
      if (words === null) onScope(written)
      return words
    },
  }
  const words = missing && (tried || asked) ? requiredWords() : error
  const about = nets.length === 0 ? t("networks.none") : undefined
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Labelled id={id} label={label} error={words} note={note} about={about}>
        <Picker modal busy={busy || !at} onOpenChange={(on) => { if (on) setTab(at?.bridge.name ?? null); else setAsked(true) }}>
          <ScopeBox label={label} field={{ id, ...described(id, words, about !== undefined, note) }} draft={draft} onRemove={(next) => { onScope(asStored(next, stored, nets)); setAsked(true) }}>
            {at && <ScopeMenu net={at} draft={draft} isOpen={open} onTab={setTab} />}
          </ScopeBox>
        </Picker>
      </Labelled>
      {ipv6.length > 0 && <ToneNote id={`${id}-ipv6`} data-slot="field-note" tone="warn" role="status"><span>{t("scope.ipv6", { names: listed(ipv6) })}</span></ToneNote>}
    </div>
  )
}

/** UniFi's names for the single clients a field shows, read once for it. Without them each is its address. */
function useClientNames(wanted: boolean): ReadonlyMap<number, string> {
  const { data } = useQuery({ ...unifiClientsRead, enabled: wanted })
  return useMemo(() => new Map(data?.clients.flatMap((c) => (c.name ? [[ipv4Bits(c.ip)!, c.name] as const] : []))), [data])
}

/* ---------------------------------------------------------------- the box and its chips */

/** Everything the draft takes, a chip each, in the networks' order, and the popover that adds to it. */
function ScopeBox({ label, field, draft: { scope, nets, names }, onRemove, children }: {
  label: string; field: { id: string } & ReturnType<typeof described>; draft: Draft; onRemove: (next: Scope) => void; children: ReactNode
}) {
  const { open, setOpen, busy } = usePicker()
  const lost = scope.interfaces.filter((bridge) => !nets.some((net) => net.bridge.name === bridge))
  const several = nets.length + lost.length > 1
  const chip = (key: string, said: string, next: () => Scope, { name, words }: { name?: string | false; words: string }) => (
    <Chip key={key} manual={false} label={said} locked={busy} onRemove={() => onRemove(next())}>
      <span className="flex min-w-0 items-baseline gap-1">
        {name && <bdi className="truncate" title={name}>{name}</bdi>}
        <span className={cn("shrink-0 tabular-nums", name && "text-muted-foreground")}>{words}</span>
      </span>
    </Chip>
  )
  const chips = nets.filter((net) => isChosen(scope, net)).flatMap((net) => {
    const { name, bridge } = net
    if (isWhole(scope, bridge.name)) return [chip(bridge.name, `${name} · ${t("scope.all")}`, () => leave(scope, bridge.name), { name, words: `· ${t("scope.all")}` })]
    const { runs, lone } = ownShare(scope, net)
    if (runs.length + lone.length === 0) return [chip(bridge.name, name, () => leave(scope, bridge.name), { name, words: spansIn(coverOf(scope, net)).length > 0 ? "" : `· ${tp("scope.devices", 0)}` })]
    return [
      ...runs.map((run) => chip(`${bridge.name}${run.from}`, fullRange(run, net), () => drop(scope, net, run.pieces), { name: several && name, words: shortRange(run, net) })),
      ...lone.map((ip) => {
        const client = names.get(ip)
        /* A client's name says which network it is on, unless the box is on several. */
        const on = several && (!client || scope.interfaces.length > 1) && name
        return chip(`${bridge.name}${ip}`, client ? `${client} · ${ipv4Text(ip)}` : ipv4Text(ip), () => drop(scope, net, [spanAt(ip)]), { name: [on, client].filter(Boolean).join(" · "), words: shortAddress(ip, net) })
      }),
    ]
  })
  return (
    <>
      <ChipBox slot="allow-box" scroll field={field} locked={busy} open={open} onOpenChange={setOpen} empty={t("scope.add")} label={label} add={t("scope.add")}>
        {[
          ...chips,
          ...lost.map((bridge) => chip(bridge, bridge, () => leave(scope, bridge), { name: bridge, words: `· ${t("networks.gone")}` })),
          ...outsideOf(scope.entries, nets).map((cidr) => chip(cidr, cidr, () => dropEntry(scope, cidr), { words: cidr })),
        ]}
      </ChipBox>
      <PickerContent label={label} floor="20rem" onCloseAutoFocus={() => {
        /* The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return. */
        const button = document.getElementById(field.id)
        if (button) comesBack(button)
      }}>
        {children}
      </PickerContent>
    </>
  )
}

/* ---------------------------------------------------------------- the popover: networks, the subnet, its clients */

/** What the last press came to, until the next: why it was refused, or what stayed with another connection. */
type Said = { words: string; bad: boolean } | null

const OWNER_TONES = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-4"]
const ownerTone = (i: number) => OWNER_TONES[i % OWNER_TONES.length]

/** The least part of a subnet a range can be and still read as one on a bar. */
const SEEN = 0.02
const isTick = (s: Span, box: Span) => s.from === s.to || sizeOf([s]) < sizeOf([box]) * SEEN
/** Where a part stands on its bar. A tick is centred on its address, inside the bar's ends. */
const placed = (s: Span, box: Span, tick = isTick(s, box)): CSSProperties => {
  const size = sizeOf([box])
  const left = ((s.from - box.from) / size) * 100
  return tick ? { left: `clamp(0px, calc(${left}% - 1.5px), calc(100% - 3px))`, width: 3 } : { left: `${left}%`, width: `${(sizeOf([s]) / size) * 100}%` }
}

/** One tab to a network, with how much of it is whose. One another connection has all of can't be opened. */
function NetworkTabs({ at, draft: { nets, scope }, isOpen, onTab }: { at: Network; draft: Draft; isOpen: (net: Network) => boolean; onTab: (bridge: string) => void }) {
  const root = useRef<HTMLDivElement>(null)
  const { name } = at.bridge
  useLayoutEffect(() => {
    const strip = root.current
    const tab = strip?.querySelector<HTMLElement>("[aria-selected=true]")
    if (!strip || !tab) return
    const [frame, box] = [strip.getBoundingClientRect(), tab.getBoundingClientRect()]
    if (box.left < frame.left || box.right > frame.right) strip.scrollLeft += box.left - frame.left - 24
  }, [name])
  return (
    <ToggleGroup ref={root} type="single" role="tablist" variant="outline" size="sm" spacing={1} aria-label={t("networks.label")} value={name}
      className="no-scrollbar -my-1 w-full shrink-0 overflow-x-auto overscroll-x-contain px-2.5 py-2"
      onWheel={(e) => { if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY }} onValueChange={(bridge) => { if (bridge) onTab(bridge) }}>
      {nets.map((net) => {
        const [bridge, active, opens] = [net.bridge.name, net === at, isOpen(net)]
        const said = [net.name, statusWords(net), ...(net.shared && !net.holder ? [ownersWords(net)] : [])].join(" · ")
        return (
          <ToggleGroupItem key={bridge} role="tab" value={bridge} data-bridge={bridge} disabled={!opens} aria-checked={undefined} aria-selected={active} aria-label={said} title={opens ? undefined : said} className="max-w-48">
            <span className="truncate">{net.name}</span>
            <TabStatus net={net} scope={scope} opens={opens} />
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}

function TabStatus({ net, scope, opens }: { net: Network; scope: Scope; opens: boolean }) {
  const cover = coverOf(scope, net)
  if (!opens) return <span className="min-w-0 truncate opacity-80">· {net.holder ?? (net.owners.length === 1 ? net.owners[0].name : t("scope.full"))}</span>
  if (isWhole(scope, net.bridge.name)) return <CheckIcon aria-hidden />
  if (net.taken.length + spansIn(cover).length === 0) return <span className="opacity-80">{t("scope.isFree")}</span>
  if (![...net.owners, cover].some(({ runs }) => runs.some((run) => net.boxes.some((box) => !isTick(run, box))))) {
    const mine = cover.runs.length + cover.lone.length
    return <span className="tabular-nums opacity-80">{net.taken.length > 0 ? t("scope.takenCount", { n: count(sizeOf(net.taken)) }) : tp("scope.devices", mine)}</span>
  }
  const [box] = net.boxes
  return (
    <span aria-hidden data-slot="mini-bar" className="relative h-[5px] w-6 shrink-0 overflow-hidden rounded-full bg-current/20">
      {partsOf(net, scope, box).map((part) => part.whose !== "free" && (
        <span key={`${part.whose}${part.from}`} className={cn("absolute inset-y-0 min-w-px", part.whose === "mine" ? "bg-current" : ownerTone(part.owner))} style={placed(part, box, false)} />
      ))}
    </span>
  )
}

/** The network to scale. A free part is pressed to take it and this connection's own to let it go; pointing at any says whose it is
 * and how much. The parts are one stop for the keys, and the arrows move between them. */
function SubnetMap({ net, draft: { scope, names }, query, typed, press }: { net: Network; draft: Draft; query: string; typed: Typed; press: (next: Scope) => void }) {
  /* A part pointed at gives way to what is typed after it. */
  const [at, point] = useState<{ key: string; query: string } | null>(null)
  const setAt = (key: string | null) => point(key === null ? null : { key, query })
  const [stop, setStop] = useState<string | null>(null)
  const boxes = net.boxes.map((box) => ({ box, parts: partsOf(net, scope, box).map((part) => ({ part, key: `${part.whose === "taken" ? part.owner : ""}:${part.from}` })) }))
  const all = boxes.flatMap(({ parts }) => parts)
  const pointed = at?.query === query ? all.find(({ key }) => key === at.key)?.part : undefined
  const first = all.find(({ key }) => key === stop) ?? all.find(({ part }) => part.whose !== "taken") ?? all.at(0)
  const range = (part: Part) => {
    const of = part.whose === "free" ? { from: part.from, to: part.to } : part.of
    const name = of.from === of.to ? names.get(of.from) : undefined
    const size = sizeOf("pieces" in of && of.pieces ? of.pieces : [of])
    return [...(name ? [name] : []), shortRange(of, net), ...(of.to > of.from ? [tp("count.ip", size, { count: count(size) })] : [])].join(" · ")
  }
  const whose = (part: Part) => (part.whose === "taken" ? net.owners[part.owner].name : t(part.whose === "mine" ? "scope.yours" : "scope.left"))
  const does = (part: Part) => (part.whose === "taken" ? null : t(part.whose === "mine" ? "scope.remove" : "scope.claim"))
  const preview = typed.kind === "here" || typed.kind === "outside" ? typed.span : null
  const free = sizeOf(freeStretches(net, coverOf(scope, net)).free)
  const line = (name: string | null, words: string, does: string | null) => (
    <span className="flex min-w-0 tabular-nums">
      {name !== null && <><bdi className="truncate">{name}</bdi><span className="whitespace-pre"> </span></>}
      <span className="shrink-0">{words}</span>
      {does && <span className="shrink-0 whitespace-pre @max-[27rem]/menu:hidden"> · {does}</span>}
    </span>
  )
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 justify-between gap-x-3 @max-[27rem]/menu:flex-col">
        <span className="min-w-0 truncate"><span className="font-medium">{net.name}</span> <Quiet className="tabular-nums">{net.bridge.prefixes.join(" ")}</Quiet></span>
        <Quiet data-slot="map-readout" className="min-w-0">
          {pointed ? line(whose(pointed), range(pointed), does(pointed)) : preview && within([preview], net.boxes).length > 0
            ? line(null, `${typed.kind === "outside" ? typed.label : shortRange(preview, net)} · ${tp("count.ip", sizeOf([preview]), { count: count(sizeOf([preview])) })}`, null)
            : line(null, isWhole(scope, net.bridge.name) ? t("scope.whole") : free > 0 ? t("scope.freeCount", { n: count(free) }) : t("scope.none"), null)}
        </Quiet>
      </div>
      {net.boxes.length > 0 && (
        <div data-slot="subnet-bar" role="group" aria-label={bridgeLabel(net.bridge)} className="flex flex-wrap gap-x-2 gap-y-1"
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
            const parts = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-part]")]
            const to = parts[parts.findIndex((el) => el === e.target) + (e.key === "ArrowRight" ? 1 : -1)]
            e.preventDefault()
            to?.focus()
          }}>
          {boxes.map(({ box, parts }) => (
            <div key={box.from} className="min-w-24 basis-0" style={{ flexGrow: sizeOf([box]) }}>
              <div className="relative h-3.5">
                {parts.map(({ part, key }) => {
                  /* A free part is as wide as it is, so a press lands on what it says. */
                  const tick = part.whose !== "free" && isTick(part, box)
                  const props = {
                    "data-part": part.whose, "data-tick": tick || undefined, style: placed(part, box, tick),
                    tabIndex: key === first?.key ? 0 : -1, "aria-label": [whose(part), range(part), does(part)].filter(Boolean).join(" · "),
                    onPointerEnter: () => setAt(key), onPointerLeave: () => setAt(null), onFocus: () => { setAt(key); setStop(key) }, onBlur: () => setAt(null),
                    className: cn("tap focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 border-popover absolute inset-y-0 outline-none focus-visible:z-20 focus-visible:ring-2",
                      part.from === box.from && "rounded-l-sm", part.to === box.to && "rounded-r-sm",
                      tick ? "z-10 rounded-none hover:scale-y-125" : part.to < box.to && "border-r bg-clip-padding",
                      part.whose === "taken" ? cn(ownerTone(part.owner), "cursor-default") : part.whose === "mine" ? "bg-primary hover:bg-primary/75" : "bg-foreground/10 hover:bg-primary/35"),
                  }
                  return part.whose === "taken" ? <span key={key} role="img" {...props} />
                    : <button key={key} type="button" {...props} onClick={() => press(part.whose === "free" ? take(scope, net, [part]) : drop(scope, net, part.of.pieces ?? [part.of]))} />
                })}
                {preview && within([preview], [box]).map((s) => <span key={s.from} aria-hidden data-slot="map-preview" className="hatch-primary border-primary pointer-events-none absolute -inset-y-0.5 z-10 rounded-sm border" style={placed(s, box)} />)}
              </div>
              <Scale net={net} box={box} alone={net.boxes.length === 1} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** The addresses under a bar: every quarter of a /24, else its two ends. */
function Scale({ net, box, alone }: { net: Network; box: Span; alone: boolean }) {
  const marks = alone && sizeOf([box]) === 256 ? [0, 64, 128, 192] : [0]
  return (
    <div aria-hidden className="text-muted-foreground text-2xs relative mt-0.5 h-[1.4em] leading-[1.4] tabular-nums">
      {marks.map((n) => <span key={n} className={cn("absolute", n > 0 && "-translate-x-1/2")} style={{ left: `${n / 2.56}%` }}>{shortAddress(box.from + n, net)}</span>)}
      <span className="absolute right-0">{shortAddress(box.to, net)}</span>
    </div>
  )
}

const NONE: Share = { runs: [], lone: [] }

/** Whose colour is whose, and what one press takes: all of a network no one else is on, or what is left of a shared one. */
function MapLegend({ net, scope, press, onWhole }: { net: Network; scope: Scope; press: (next: Scope) => void; onWhole: () => void }) {
  const whole = isWhole(scope, net.bridge.name)
  const cover = coverOf(scope, net)
  const key = (tone: string, name: string, words?: string) => (
    <span key={name} className="flex min-w-0 items-baseline gap-1.5">
      <span aria-hidden className={cn("size-2 shrink-0 rounded-[2px]", tone)} />
      <span className="min-w-0 wrap-anywhere">{name}{words && <> <Quiet className="tabular-nums">{words}</Quiet></>}</span>
    </span>
  )
  /* A network taken whole before another connection came to it has all of it to pick from again. */
  const { offered, rest, free } = freeStretches(net, whole ? NONE : cover)
  const pill = (id: string, words: string, stretches: readonly Span[], label?: string) => (
    <Button key={id} type="button" size="sm" variant="outline" data-part="free" aria-label={label} className="font-normal tabular-nums" onClick={() => press(take(scope, net, stretches))}>
      <PlusIcon aria-hidden data-icon="inline-start" />{words}
    </Button>
  )
  const range = (span: Span) => pill(String(span.from), shortRange(span, net), [span], t("rule.addOne") + fullRange(span, net))
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
      <span data-slot="map-legend" className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {net.owners.map((owner, i) => owner.runs.length + owner.lone.length > 0 && key(ownerTone(i), owner.name, shareWords(owner, net)))}
        {cover.runs.length + cover.lone.length > 0 && key("bg-primary", t("scope.yours"))}
      </span>
      <span data-slot="map-picks" className="ml-auto flex min-w-0 flex-wrap justify-end gap-1.5">
        {!net.shared
          ? <Toggle variant="outline" size="sm" pressed={whole} onPressedChange={onWhole}>{whole ? <CheckIcon aria-hidden data-icon="inline-start" /> : <PlusIcon aria-hidden data-icon="inline-start" />}{t("scope.whole")}</Toggle>
          : free.length === 1 ? range(free[0]) : rest.length > 0 && <>{offered.map(range)}{pill("rest", t("scope.rest", { n: count(sizeOf(free)) }), rest)}</>}
      </span>
    </div>
  )
}

/** One network at a time: its map, UniFi's clients on it, whatever is typed as addresses, and at the end what others have, which can
 * only be read. Another tab keeps what was typed, which may be its own. */
function ScopeMenu({ net, draft, isOpen, onTab }: { net: Network; draft: Draft; isOpen: (net: Network) => boolean; onTab: (bridge: string) => void }) {
  const { scope, stored, nets, trouble, change } = draft
  const label = t("scope.clientsOn", { network: net.name })
  const lookup = readsClients(trouble)
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, highlighted, setHighlighted } = usePicker()
  const [said, setSaid] = useState<Said>(null)
  /** What each network had before it was taken whole, which a second thought gets back. */
  const kept = useRef(new Map<string, readonly string[]>())
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
  const typed = readTyped(query, net, scope, nets)
  const seen = typed.kind === "here" ? [typed.span] : null
  const mine = spansIn(coverOf(scope, net))
  const bits = (client: UniFiClient) => ipv4Bits(client.ip)!
  /* A range finds the clients in it, as a name finds the clients called that. */
  const known = allowChoices(useMemo(() => net.prefixes.map((prefix) => ipv4Prefix(prefix)!), [net.prefixes]), loaded ? read.data.clients : [])
  const found = (client: UniFiClient) => (seen && seen[0].to > seen[0].from ? has(seen, bits(client)) : client.ip.includes(query) || client.name.toLowerCase().includes(query))
  const open = (clients: UniFiClient[]) => clients.filter((client) => !has(net.taken, bits(client)) && found(client))
  const [fixed, dynamic] = [open(known.fixed), open(known.dynamic)]
  const owned = net.owners.map((owner) => {
    const theirs = spansIn(owner)
    const clients = [...known.fixed, ...known.dynamic].filter((client) => has(theirs, bits(client)))
    const unnamed = owner.lone.filter((at) => !clients.some((client) => bits(client) === at))
    const matches = (span: Span, words: string) => (seen ? within([span], seen).length > 0 : words.includes(query))
    return {
      owner, clients: clients.filter(found),
      addresses: [...owner.runs, ...unnamed.map(spanAt)].filter((span) => matches(span, fullRange(span, net))),
    }
  }).filter(({ clients, addresses }) => clients.length + addresses.length > 0)

  const type = (text: string, on = net) => {
    setSearch(text)
    setSaid(null)
    const { kind } = readTyped(text, on, scope, nets)
    setHighlighted(kind === "here" || kind === "outside" ? "add" : "")
  }
  /** Takes a change to the draft, and clears the search it came from, or says why not. */
  const commit = (next: Scope, keeps: { name: string; n: number }[] = []): boolean => {
    const refused = change(next)
    if (refused !== null) setSaid({ words: refused, bad: true })
    else {
      type("")
      if (keeps.length > 0) setSaid({ words: keepsWords(keeps), bad: false })
    }
    return refused === null
  }
  const add = () => {
    if (typed.kind === "here" && !typed.have) commit(take(scope, net, [typed.span]), typed.keeps)
    else if (typed.kind === "outside" && !typed.have) commit(takeOutside(scope, net, typed.cidrs))
  }
  const batch = (text: string) => {
    const { scope: next, left, why } = takeBatch(text, scope, net, { nets, stored })
    if (next !== scope) change(next)
    type(left.join(", "))
    if (why !== null) setSaid({ words: why, bad: true })
  }
  const press = (next: Scope) => { const refused = change(next); setSaid(refused === null ? null : { words: refused, bad: true }) }
  const whole = () => {
    const { name } = net.bridge
    if (!isWhole(scope, name)) {
      kept.current.set(name, entriesOn(scope.entries, net))
      return press(takeWhole(scope, net))
    }
    const had = kept.current.get(name) ?? []
    press(had.length > 0 ? had.reduce((now, cidr) => take(now, net, [spanOf(cidr)!]), scope) : leave(scope, name))
  }
  const row = (client: UniFiClient) => {
    const at = spanAt(bits(client))
    const checked = has(mine, at.from)
    return (
      <PickerItem key={client.ip} value={client.ip} checked={checked}
        onSelect={() => press(checked ? drop(scope, net, [at]) : take(scope, net, [at]))}>
        <ClientWords {...client} />
      </PickerItem>
    )
  }
  const problem = said ?? (typed.kind === "refused" ? { words: typed.words, bad: true } : null)
  const nothing = fixed.length + dynamic.length + owned.length === 0
  return (
    <PickerList label={label} className="[&_[cmdk-list]]:min-h-28 [&_[cmdk-list]]:shrink-[999]" placeholder={t(lookup ? "scope.search" : "scope.enter")} shouldFilter={false} onSearchChange={type}
      onPaste={(e) => {
        const pasted = e.clipboardData.getData("text")
        if (!(e.target instanceof Element) || !e.target.matches("[cmdk-input]") || pasted.trim().split(/[\s,;]+/).length < 2 || readTyped(pasted, net, scope, nets).kind !== "words") return
        e.preventDefault()
        batch(pasted)
      }}
      onKeyDownCapture={(e) => {
        if (e.key !== "Enter" || !query || !(e.target instanceof Element) || !e.target.matches("[cmdk-input]") || e.nativeEvent.isComposing) return
        /* Enter is about what is typed, unless the reader moved on to a client a name or a range found. */
        const written = (typed.kind === "here" || typed.kind === "outside") && (typed.have || ipv4Network(query) !== null)
        const several = typed.kind === "words" && /\d[\s,;]+\d/.test(query)
        if (highlighted !== "add" && highlighted !== "" && !written && !several) return
        e.preventDefault()
        e.stopPropagation()
        if (e.repeat) return
        if (typed.kind === "words") batch(search)
        else add()
      }}
      header={
        <div data-slot="scope-map" data-bridge={net.bridge.name} className="no-scrollbar min-h-0 overflow-y-auto">
          {nets.length > 1 && <NetworkTabs at={net} draft={draft} isOpen={isOpen} onTab={(bridge) => { onTab(bridge); type(search, nets.find((to) => to.bridge.name === bridge)) }} />}
          <div className="flex min-w-0 flex-col gap-1.5 px-2.5 py-1.5">
            <SubnetMap key={net.bridge.name} net={net} draft={draft} query={query} typed={typed} press={press} />
            <MapLegend net={net} scope={scope} press={press} onWhole={whole} />
          </div>
        </div>
      }
      failed={<>
        {problem && (problem.bad ? <FieldError className="px-2.5 pt-1 wrap-anywhere">{problem.words}</FieldError> : <Quiet role="status" className="px-2.5 pt-1 wrap-anywhere">{problem.words}</Quiet>)}
        {failed && <FailedList what={label} read={failed} />}
      </>}>
      {(typed.kind === "here" || typed.kind === "outside") && (
        <CommandGroup>
          <PickerItem value="add" disabled={typed.have} lead={<PlusIcon aria-hidden />} wraps onSelect={add} aside={<Quiet className="tabular-nums">{addWords(typed)}</Quiet>}>
            <span>{t(typed.kind === "here" && typed.only ? "scope.only" : "rule.addOne")}<span className="font-mono">{typed.kind === "here" ? fullRange(typed.span, net) : typed.label}</span></span>
          </PickerItem>
        </CommandGroup>
      )}
      <ClientGroups fixed={fixed} dynamic={dynamic} row={row} />
      {owned.map(({ owner, clients, addresses }) => (
        <CommandGroup key={owner.id} heading={t("scope.owner", { name: owner.name })}>
          {addresses.map((span) => (
            <PickerItem key={span.from} value={`${owner.id}:${span.from}`} disabled className="data-[disabled=true]:opacity-100"><Quiet className="font-mono tabular-nums">{fullRange(span, net)}</Quiet></PickerItem>
          ))}
          {clients.map((client) => (
            <PickerItem key={client.ip} value={`${owner.id}:${client.ip}`} disabled className="text-muted-foreground data-[disabled=true]:opacity-100"><ClientWords {...client} /></PickerItem>
          ))}
        </CommandGroup>
      ))}
      {lookup && read.state === "waiting" && <Pending className="px-2.5" words={t("common.loading")} />}
      {typed.kind === "half" && <Quiet className="block px-2.5 py-1.5">{t("scope.half")}</Quiet>}
      {typed.kind === "words" && query && nothing && loaded && !problem && <div className="px-2.5"><NoMatch compact /></div>}
      {!lookup && <Quiet className="block px-2.5 py-1.5">{t(trouble === "keyRefused" ? "unifiTrouble.keyRefused" : "allow.noKey")}</Quiet>}
      {loaded && !query && nothing && <Quiet className="block px-2.5 py-1.5">{t("allow.empty")}</Quiet>}
    </PickerList>
  )
}

const keepsWords = (keeps: readonly { name: string; n: number }[]) => keeps.map(({ name, n }) => t("scope.keeps", { name, n: count(n) })).join(" · ")

/** What an Add row adds, at its end: that there is nothing to, how many addresses, and what stays with whom. */
function addWords(typed: Extract<ReturnType<typeof readTyped>, { kind: "here" | "outside" }>): string {
  if (typed.have) return t("scope.already")
  if (typed.kind === "outside") return t("scope.outside")
  const n = sizeOf(typed.free)
  return [...(typed.span.to > typed.span.from ? [tp("count.ip", n, { count: count(n) })] : []), ...(typed.keeps.length > 0 ? [keepsWords(typed.keeps)] : [])].join(" · ")
}
