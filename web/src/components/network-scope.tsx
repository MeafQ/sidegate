/* Who a Network connection takes: a row for each of its networks, the first of them blank until one is picked.
 *
 * Slots: `ScopeField` is [rows 1..] [chips no row holds 0..1] [Add another network 0..1] [an error of no one row | its notes] and
 * [the IPv6 note 0..1]. A row is [network picker][Remove 0..1] over, once it has a network, [bar 0..1][box of chips][its error 0..1],
 * the bar being [others' colours 0..1, status][parts][scale], whose status gives way to what is pointed at or typed. The network
 * picker lists every network: [name, subnet][who has what, how much is left | why it can't be picked]. The box's list is [all clients |
 * everyone else][what is typed][clients][what others have].
 * Variant predicate: a network to itself is taken whole while its box is empty, and has a bar only while chips narrow it. On one
 * others share the box starts empty and must be filled, beside the bar. Remove stands where there are two rows, and Add another
 * network while no row is blank and a network is left. A blank row takes nothing and is left out of what is sent.
 * Worst-case fit: an edit under a bar never changes its row's height: its status is one line, only others' colours are named, and on a
 * phone the box is two lines of chips tall and scrolls. The bar comes and goes while the box's list is closed, so no client moves
 * from under a press. A part too narrow for the bar is a tick 3px wide. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from "react"
import { useQuery } from "@tanstack/react-query"
import { CheckIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { FieldError } from "@/components/ui/field"
import { Chip, ChipBox } from "@/components/chip-box"
import { ClientGroups, ClientWords, described, Labelled, readsClients, type RuntimeNote } from "@/components/connection-form"
import { RemoveButton } from "@/components/delete-dialog"
import { NoMatch, failureOf, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { Pending, Quiet, ToneNote } from "@/components/status"
import { comesBack, focusBack, focusLost } from "@/lib/focus"
import { count, listed } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import {
  asStored, coverOf, dropEntry, fullRange, isChosen, isWhole, leave, NO_ONE, outsideOf, ownShare, partsOf, pick, readTyped, refusedAt, release, shareWords, shortAddress, shortRange, spansIn,
  take, takeBatch, takeOutside, takeWhole, unassigned, untake, type Network, type Part, type Scope, type Typed,
} from "@/lib/network-scope"
import { unifiClientsRead } from "@/lib/queries"
import type { UniFiClient, View } from "@/lib/schema"
import { allowChoices, bridgeLabel } from "@/lib/slots"
import { has, minus, sizeOf, spanAt, within, type Span } from "@/lib/spans"
import { requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import { ipv4Bits, ipv4Network, ipv4Prefix, ipv4Text } from "../../shared/ipv4.ts"

/** The draft of the field, which its rows change. `change` says why a draft can't be taken, or takes it. `letGo` takes one with less
 * in it, which always can be. */
type Draft = {
  scope: Scope; stored: Scope | undefined; nets: readonly Network[]
  trouble: View["unifiTrouble"]; names: ReadonlyMap<number, string>; busy: boolean
  change: (next: Scope) => string | null; letGo: (next: Scope) => void
}

/** What is wrong with one row, and which of its two controls puts it right. */
export type RowTrouble = { at: "network" | "clients"; words: string }
/** A row of the field: the network it is on, or none yet. `key` stays with it as its network changes. */
type Row = { readonly key: string; readonly bridge: string | null }

export function ScopeField({ id, view, scope, stored, nets, error, troubles, required, note, ipv6, busy, onScope }: {
  id: string; view: View; scope: Scope
  /** What a stored connection takes, which a draft that takes the same is written as. */
  stored: Scope | undefined
  /** Every network the gateway has, as its other connections share it. */
  nets: readonly Network[]
  /** What is wrong with no one row, and with each row by its network. */
  error: string | null; troubles: ReadonlyMap<string, RowTrouble>
  /** Create was pressed with no network picked. */
  required: boolean; note?: RuntimeNote[]
  /** The networks whose IPv6 traffic the list lets past. */
  ipv6: readonly string[]
  busy: boolean; onScope: (scope: Scope) => void
}) {
  const label = t("scope.label")
  const names = useClientNames(readsClients(view.unifiTrouble) && nets.some((net) => net.holes.length > 0 || ownShare(scope, net).lone.length > 0))
  const chosen = nets.filter((net) => isChosen(scope, net))
  /* The rows keep the order they were added in, so none moves from under a press. The draft decides which of them stand. */
  const made = useRef(0)
  const [kept, setKept] = useState<readonly Row[]>([])
  const standing = kept.filter(({ bridge }) => bridge === null || chosen.some((net) => net.bridge.name === bridge))
  const joined = [...standing, ...chosen.filter((net) => !standing.some(({ bridge }) => bridge === net.bridge.name)).map(({ bridge: { name } }) => ({ key: standing.some(({ key }) => key === name) ? `${name}-again` : name, bridge: name }))]
  const rows: readonly Row[] = joined.length > 0 ? joined : [{ key: "first", bridge: null }]
  const root = useRef<HTMLDivElement>(null)
  /* A row added or removed gives the keys to its network picker, or that of the row now in its place. */
  const toRow = useRef<number | null>(null)
  /* A chip that goes with the keys on it hands them to the next chip out here, else to the first row. */
  const gone = useRef(false)
  useLayoutEffect(() => {
    const [at, lost] = [toRow.current, gone.current]
    toRow.current = null
    gone.current = false
    const pickers = [...root.current?.querySelectorAll<HTMLElement>("[data-slot=network-row] [role=combobox]") ?? []]
    if (at !== null) return pickers.at(Math.min(at, pickers.length - 1))?.focus()
    if (!lost || !focusLost()) return
    const to = root.current?.querySelector<HTMLElement>("[data-slot=scope-rest] [data-part=remove-match]") ?? pickers[0]
    if (to) focusBack(to, { preventScroll: true })
  })
  const draft: Draft = {
    scope, stored, nets, trouble: view.unifiTrouble, names, busy,
    change: (next) => {
      const written = asStored(next, stored, nets)
      const words = refusedAt(written, scope, nets)
      if (words === null) onScope(written)
      return words
    },
    letGo: (next) => onScope(asStored(next, stored, nets)),
  }
  const netOf = (bridge: string | null) => nets.find((net) => net.bridge.name === bridge) ?? null
  /** Puts a row on another network, with none of what it took on the one before. */
  const put = (row: Row, net: Network) => {
    const was = netOf(row.bridge)
    const refused = draft.change(pick(was ? untake(scope, was) : scope, net))
    if (refused === null) setKept(rows.map((at) => (at === row ? { ...row, bridge: net.bridge.name } : at)))
    return refused
  }
  const add = () => {
    toRow.current = rows.length
    made.current += 1
    setKept([...rows, { key: `added-${made.current}`, bridge: null }])
  }
  const remove = (row: Row) => {
    const net = netOf(row.bridge)
    toRow.current = rows.indexOf(row)
    setKept(rows.filter((at) => at !== row))
    if (net) draft.letGo(untake(scope, net))
  }
  const more = rows.every(({ bridge }) => bridge !== null) && nets.some((net) => !net.full && !isChosen(scope, net))
  const about = nets.length === 0 ? t("networks.none") : undefined
  const lost = scope.interfaces.filter((bridge) => netOf(bridge) === null)
  const rest = [
    ...lost.map((bridge) => ({ key: bridge, words: `${bridge} · ${t("networks.gone")}`, next: () => leave(scope, bridge) })),
    ...outsideOf(scope.entries, chosen).map((cidr) => ({ key: cidr, words: cidr, next: () => dropEntry(scope, cidr, nets) })),
  ]
  return (
    <div ref={root} className="flex min-w-0 flex-col gap-1.5">
      <Labelled id={id} label={label} error={error} note={note} about={about}>
        {nets.length > 0 && (
          <div role="group" aria-label={label} {...described(id, error, about !== undefined, note)} data-slot="network-rows" className="flex min-w-0 flex-col gap-4">
            {rows.map((row, i) => {
              const net = netOf(row.bridge)
              return (
                <NetworkRow key={row.key} id={i === 0 ? id : `${id}-${row.key}`} net={net} draft={draft} removable={rows.length > 1} onPick={(next) => put(row, next)} onRemove={() => remove(row)}
                  wrong={net ? troubles.get(net.bridge.name) : required && rows.length === 1 ? { at: "network", words: requiredWords() } : undefined} />
              )
            })}
          </div>
        )}
        {rest.length > 0 && (
          <div data-slot="scope-rest" role="group" aria-label={t("scope.outside")} className="flex min-w-0 flex-wrap gap-2">
            {rest.map(({ key, words: said, next }) => (
              <Chip key={key} manual={false} label={said} locked={busy} onRemove={() => { gone.current = true; draft.letGo(next()) }}><Quiet className="truncate tabular-nums">{said}</Quiet></Chip>
            ))}
          </div>
        )}
        {more && (
          <Button variant="ghost" data-slot="network-add" disabled={busy} onClick={add} className="text-muted-foreground hover:text-foreground w-fit! self-start">
            <PlusIcon aria-hidden data-icon="inline-start" />{t("scope.another")}
          </Button>
        )}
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

/* ---------------------------------------------------------------- a network's row */

/** What the last press came to, until the next: why it was refused, or what stayed with another connection. */
type Said = { words: string; bad: boolean } | null
type RowProps = { net: Network; draft: Draft; said: Said; setSaid: (said: Said) => void }

const SaidWords = ({ said, className }: { said: Said; className?: string }) => said && (said.bad
  ? <FieldError className={cn("wrap-anywhere", className)}>{said.words}</FieldError>
  : <Quiet role="status" className={cn("wrap-anywhere", className)}>{said.words}</Quiet>)

const subnetsOf = ({ bridge }: Network) => bridge.prefixes.join(" ")

function NetworkRow({ id, net, draft, removable, wrong, onPick, onRemove }: {
  id: string; net: Network | null; draft: Draft; removable: boolean; wrong: RowTrouble | undefined
  onPick: (net: Network) => string | null; onRemove: () => void
}) {
  const [said, setSaid] = useState<Said>(null)
  const clients = `${id}-clients`
  const field = (at: RowTrouble["at"]) => (wrong?.at === at ? { "aria-invalid": true, "aria-describedby": `${id}-wrong` } : {})
  const name = net?.name ?? t("scope.network").toLowerCase()
  return (
    <div role="group" aria-label={name} data-slot="network-row" data-bridge={net?.bridge.name} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-1.5 pointer-coarse:gap-2.5">
        <Picker modal busy={draft.busy} onOpenChange={() => setSaid(null)}>
          <PickerTrigger id={id} label={t("scope.network")} className="flex-1" {...field("network")}>
            {net ? (
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-medium" title={net.name}>{net.name}</span>
                <Quiet className="truncate tabular-nums" title={subnetsOf(net)}>{subnetsOf(net)}</Quiet>
              </span>
            ) : <Quiet className="truncate">{t("scope.select")}</Quiet>}
          </PickerTrigger>
          <PickerContent label={t("networks.label")} floor="20rem">
            <NetworkMenu net={net} draft={draft} onPick={(next) => { const refused = onPick(next); if (refused !== null) setSaid({ words: refused, bad: true }) }} />
          </PickerContent>
        </Picker>
        {removable && <RemoveButton name={name} part="remove-network" disabled={draft.busy} onRemove={onRemove} className="pointer-coarse:mr-1" />}
      </div>
      {net === null ? <SaidWords said={said} /> : (
        <Picker key={net.bridge.name} modal busy={draft.busy} onOpenChange={() => setSaid(null)}>
          <Clients id={clients} field={field("clients")} net={net} draft={draft} said={said} setSaid={setSaid} />
        </Picker>
      )}
      {wrong && <FieldError id={`${id}-wrong`}>{wrong.words}</FieldError>}
    </div>
  )
}

/** Every network the gateway has, with who has what of it. One others have all of, or another row is on, says so and can't be picked. */
function NetworkMenu({ net: current, draft: { scope, nets }, onPick }: { net: Network | null; draft: Draft; onPick: (net: Network) => void }) {
  const { setOpen } = usePicker()
  return (
    <PickerList label={t("networks.label")} empty={<CommandEmpty className="px-2.5 py-1.5 text-left"><NoMatch compact /></CommandEmpty>}>
      <CommandGroup>
        {nets.map((net) => {
          const here = net === current
          const why = here ? null : isChosen(scope, net) ? t("scope.already") : net.full ? t("scope.usedBy", { name: net.holder ?? listed(net.owners.map((owner) => owner.name)) }) : null
          return (
            <PickerItem key={net.bridge.name} value={net.bridge.name} keywords={[net.name, ...net.bridge.prefixes]} current={here} disabled={why !== null}
              className="data-[disabled=true]:text-muted-foreground gap-3 data-[disabled=true]:opacity-100" onSelect={() => { setOpen(false); if (!here) onPick(net) }}
              aside={why === null ? <Occupancy net={net} /> : <span className="ml-auto max-w-1/2 min-w-0 truncate text-right" title={why}>{why}</span>}>
              <span className="flex min-w-0 items-baseline gap-x-2 @max-[28rem]/menu:flex-col">
                <span className="max-w-full truncate font-medium" title={net.name}>{net.name}</span>
                <Quiet className="max-w-full truncate tabular-nums" title={subnetsOf(net)}>{subnetsOf(net)}</Quiet>
              </span>
            </PickerItem>
          )
        })}
      </CommandGroup>
    </PickerList>
  )
}

/** Who has what of a network, and how much is left. */
function Occupancy({ net }: { net: Network }) {
  if (net.boxes.length === 0) return null
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2 @max-[28rem]/menu:flex-col-reverse @max-[28rem]/menu:items-end @max-[28rem]/menu:gap-1">
      <span aria-hidden data-slot="network-occupancy" className="flex h-1.5 w-13 shrink-0 gap-px">
        {net.boxes.map((box) => (
          <span key={box.from} className="bg-foreground/10 relative min-w-1 basis-0 overflow-hidden rounded-full" style={{ flexGrow: sizeOf([box]) }}>
            {net.owners.flatMap((owner, i) => within(spansIn(owner), [box]).map((s) => (
              <span key={s.from} className={cn("absolute inset-y-0 min-w-px", ownerTone(i))} style={{ left: `${((s.from - box.from) / sizeOf([box])) * 100}%`, width: `${(sizeOf([s]) / sizeOf([box])) * 100}%` }} />
            )))}
          </span>
        ))}
      </span>
      <Quiet className="min-w-17 text-right whitespace-nowrap tabular-nums">{net.shared ? t("scope.free", { n: count(sizeOf(unassigned(net, NO_ONE).free)) }) : ips(sizeOf(net.boxes))}</Quiet>
    </span>
  )
}

/** Who of a row's network the connection takes: the box of chips, under the bar where there is something to tell on one. */
function Clients({ id, field, ...row }: RowProps & { id: string; field: { "aria-invalid"?: boolean; "aria-describedby"?: string } }) {
  const { net, draft, said } = row
  const { open, setOpen, search } = usePicker()
  const map = useRef<HTMLDivElement>(null)
  const typed = readTyped(open ? search.trim().toLowerCase() : "", net, draft.scope, draft.nets)
  const label = t("scope.clientsOn", { network: net.name })
  const chips = chipsOf(net, draft)
  const told = net.boxes.length > 0 && (net.shared || chips.length > 0)
  const [barred, setBarred] = useState(told)
  if (!open && barred !== told) setBarred(told)
  /* A bar that goes with the press on it leaves the keys to the box. */
  const had = useRef(barred)
  useLayoutEffect(() => {
    const went = had.current && !barred
    had.current = barred
    if (went && focusLost()) document.getElementById(id)?.focus({ preventScroll: true })
  }, [barred, id])
  return (
    <>
      {barred && <SubnetMap ref={map} {...row} typed={typed} />}
      <ChipBox slot="network-box" scroll steady field={{ id, ...field }} locked={draft.busy} open={open} onOpenChange={setOpen}
        empty={t(isWhole(draft.scope, net.bridge.name) ? "scope.narrow" : "scope.add")} context={net.name} label={label} add={t("scope.addTip")}>
        {chips}
      </ChipBox>
      {!open && <SaidWords said={said} />}
      {/* The bar shows what is typed. */}
      <PickerContent label={label} floor="20rem" keep={map} onCloseAutoFocus={() => {
        /* The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return. */
        const button = document.getElementById(id)
        if (button) comesBack(button)
      }}>
        <ClientMenu {...row} label={label} typed={typed} />
      </PickerContent>
    </>
  )
}

/** What the draft narrows a network to, a chip each. */
function chipsOf(net: Network, { scope, names, busy, letGo }: Draft) {
  const chip = (key: string, said: string, next: () => Scope, words: string, name?: string) => (
    <Chip key={key} manual={false} label={said} locked={busy} onRemove={() => letGo(next())}>
      <span className="flex min-w-0 items-baseline gap-1">
        {name && <bdi className="shrink-[99] truncate" title={name}>{name}</bdi>}
        <span className={cn("truncate tabular-nums", name && "text-muted-foreground")} title={name ? undefined : words}>{words}</span>
      </span>
    </Chip>
  )
  const { name: bridge } = net.bridge
  if (!isChosen(scope, net) || isWhole(scope, bridge)) return []
  const { runs, lone } = ownShare(scope, net)
  if (runs.length + lone.length > 0) return [
    ...runs.map((run) => chip(String(run.from), fullRange(run, net), () => release(scope, net, run.pieces), shortRange(run, net))),
    ...lone.map((ip) => {
      const client = names.get(ip)
      return chip(String(ip), client ? `${client} · ${ipv4Text(ip)}` : ipv4Text(ip), () => release(scope, net, [spanAt(ip)]), shortAddress(ip, net), client)
    }),
  ]
  /* What it has by a wider entry alone is let go here too, unless it is the only network and that entry's own chip does. */
  if (scope.interfaces.length === 1 || spansIn(coverOf(scope, net)).length === 0) return []
  const words = shareWords(coverOf(scope, net), net)
  return [chip(bridge, `${net.name} · ${words}`, () => release(scope, net, spansIn(coverOf(scope, net))), words)]
}

/* ---------------------------------------------------------------- the network to scale */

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

const ips = (n: number) => tp("count.ip", n, { count: count(n) })

/** What a press on a free part takes, and what it says: all of a network no one else is on, or the stretch around it. */
function claimAt(net: Network, scope: Scope, at: number): { key: string; words: string; next: () => Scope } {
  if (!net.shared) return { key: "whole", words: `${t("scope.allClients")} · ${ips(sizeOf(net.boxes))}`, next: () => takeWhole(scope, net) }
  const { rest, free } = unassigned(net, scope)
  const stretch = rest.find((s) => has([s], at))!
  const pieces = minus([stretch], net.taken)
  const n = sizeOf(within(free, [stretch]))
  const everyone = rest.length === 1 && pieces.length > 1
  return {
    key: String(stretch.from), next: () => take(scope, net, [stretch]),
    words: [everyone ? t("scope.rest") : shortRange({ ...stretch, pieces }, net), ...(stretch.to > stretch.from ? [ips(n)] : [])].join(" · "),
  }
}

/** The network's state over its bar, beside whose colour is whose. None of its parts is a field a dialog opens on (`firstField`), as an
 * Enter there would change the draft. A free part is pressed to take it and this connection's own to let it go; pointing at any says
 * whose it is and how much. The parts are one stop for the keys, and the arrows move between them. */
function SubnetMap({ ref, net, draft: { scope, names, busy, change, letGo }, typed, setSaid }: RowProps & { ref: Ref<HTMLDivElement>; typed: Typed }) {
  const [at, setAt] = useState<string | null>(null)
  const [stop, setStop] = useState<string | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const whole = isWhole(scope, net.bridge.name)
  const boxes = net.boxes.map((box) => ({
    box,
    parts: partsOf(net, scope, box).map((part) => ({
      part, key: `${part.whose === "taken" ? part.owner : ""}:${part.from}`, claim: part.whose === "free" ? claimAt(net, scope, part.from) : null,
    })),
  }))
  const all = boxes.flatMap(({ parts }) => parts)
  const pointed = all.find(({ key }) => key === at)
  const first = all.find(({ key }) => key === stop) ?? all.find(({ part }) => part.whose !== "taken") ?? all.at(0)
  /* A pressed part can join the one beside it, which then has the keys. */
  const pressed = useRef<number | null>(null)
  useLayoutEffect(() => {
    const ip = pressed.current
    if (ip === null) return
    pressed.current = null
    if (!focusLost()) return
    const to = [...bar.current?.querySelectorAll<HTMLElement>("button[data-span]") ?? []].find((el) => ip >= Number(el.dataset.from) && ip <= Number(el.dataset.to))
    if (to) focusBack(to, { preventScroll: true })
  })
  const range = (part: Exclude<Part, { whose: "free" }>) => {
    const { of } = part
    const name = of.from === of.to ? names.get(of.from) : undefined
    return [...(name ? [name] : []), shortRange(of, net), ...(of.to > of.from ? [ips(sizeOf(of.pieces ?? [of]))] : [])].join(" · ")
  }
  /** Whose a part is, which can be cut short, and what it is. */
  const says = ({ part, claim }: (typeof all)[number]): [string | null, string] =>
    (part.whose === "free" ? [null, claim!.words] : part.whose === "taken" ? [net.owners[part.owner].name, range(part)]
      : whole ? [null, `${t("scope.allClients")} · ${ips(sizeOf(net.boxes))}`] : [t("scope.yours"), range(part)])
  const press = ({ part, claim }: (typeof all)[number]) => {
    if (busy || (claim !== null && net.full)) return
    if (document.activeElement?.closest("[data-slot=subnet-bar]") === bar.current) pressed.current = part.from
    setSaid(null)
    if (part.whose === "mine") return letGo(release(scope, net, whole ? net.boxes : part.of.pieces ?? [part.of]))
    const refused = change(claim!.next())
    if (refused !== null) setSaid({ words: refused, bad: true })
  }
  const preview = typed.kind === "here" || typed.kind === "outside" ? typed.span : null
  const left = sizeOf(unassigned(net, scope).free)
  const status = net.holder !== null ? t("scope.usedBy", { name: net.holder }) : whole ? t("scope.allClients")
    : left === 0 ? "" : left === sizeOf(net.boxes) ? ips(left) : t("scope.unassigned", { n: count(left) })
  const [name, words] = preview && within([preview], net.boxes).length > 0 ? [null, `${typed.kind === "outside" ? typed.label : shortRange(preview, net)} · ${ips(sizeOf([preview]))}`]
    : pointed ? says(pointed) : [null, status]
  return (
    <div ref={ref} className="flex min-w-0 flex-col gap-1">
      {/* Neither half's width follows the other's words, so no reading wraps the names beside it. */}
      <div className="text-2xs grid min-w-0 gap-y-0.5 grid-cols-[minmax(0,1fr)_minmax(0,14rem)] gap-x-3 @max-[28rem]/field-group:grid-cols-1">
        <Legend net={net} />
        <Quiet data-slot="map-readout" className="col-start-2 flex h-[1lh] min-w-0 justify-end tabular-nums @max-[28rem]/field-group:col-start-1 @max-[28rem]/field-group:justify-start">
          {name !== null && <><bdi className="truncate">{name}</bdi><span className="whitespace-pre"> · </span></>}
          <span className={name === null ? "truncate" : "shrink-0"}>{words}</span>
        </Quiet>
      </div>
      {boxes.length > 0 && (
        <div ref={bar} data-slot="subnet-bar" role="group" aria-label={bridgeLabel(net.bridge)} className="flex flex-wrap gap-x-2 gap-y-1"
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
            const parts = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-span]")]
            const to = parts[parts.findIndex((el) => el === e.target) + (e.key === "ArrowRight" ? 1 : -1)]
            e.preventDefault()
            to?.focus()
          }}>
          {boxes.map(({ box, parts }) => (
            <div key={box.from} className="min-w-24 basis-0" style={{ flexGrow: sizeOf([box]) }}>
              <div className="relative h-3.5">
                {parts.map((each) => {
                  const { part, key, claim } = each
                  /* A free part is as wide as it is, so a press lands on what it says, and so is a piece of a range that can be seen. */
                  const tick = part.whose !== "free" && isTick(part.of, box)
                  const said = says(each).filter(Boolean).join(" · ")
                  const lit = claim !== null && !busy && !net.full && pointed?.claim?.key === claim.key
                  const props = {
                    "data-span": part.whose, "data-from": part.from, "data-to": part.to, "data-tick": tick || undefined, style: placed(part, box, tick), tabIndex: key === first?.key ? 0 : -1,
                    onPointerEnter: () => setAt(key), onPointerLeave: () => setAt(null), onFocus: () => { setAt(key); setStop(key) }, onBlur: () => setAt(null),
                    className: cn("tap focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 border-card absolute inset-y-0 outline-none focus-visible:z-20 focus-visible:ring-2",
                      part.from === box.from && "rounded-l-sm", part.to === box.to && "rounded-r-sm",
                      tick ? "z-10 rounded-none hover:scale-y-125" : part.to < box.to && "border-r bg-clip-padding",
                      part.whose === "taken" ? cn(ownerTone(part.owner), "cursor-default") : part.whose === "mine" ? cn("bg-primary", !busy && "hover:bg-primary/75") : lit ? "bg-primary/35" : "bg-foreground/10"),
                  }
                  if (part.whose === "taken") return <span key={key} role="img" aria-label={said} {...props} />
                  return (
                    <button key={key} type="button" aria-disabled={busy || (claim !== null && net.full) || undefined}
                      aria-label={part.whose === "mine" ? t("rule.removeMatch", { label: said }) : t("rule.addOne") + said} {...props} onClick={() => press(each)} />
                  )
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

/** Whose colour is whose, where others have a part. This connection's own part goes without: naming it would move the bar with each edit. */
function Legend({ net }: { net: Network }) {
  const keys = net.owners.flatMap((owner, i) => (owner.runs.length + owner.lone.length > 0 ? [{ id: owner.id, tone: ownerTone(i), name: owner.name, words: shareWords(owner, net) }] : []))
  if (keys.length === 0) return null
  return (
    <div data-slot="map-legend" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
      {keys.map(({ id, tone, name, words }) => (
        <span key={id} className="flex min-w-0 items-baseline gap-1.5">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", tone)} />
          <span className="min-w-0 wrap-anywhere">{name} <Quiet className="tabular-nums">{words}</Quiet></span>
        </span>
      ))}
    </div>
  )
}

/* ---------------------------------------------------------------- the network's clients */

/** All of the network, or of what is left of it, as one row, UniFi's clients on it, whatever is typed as addresses, and at the end what others have, which can only be
 * read. */
function ClientMenu({ net, draft, said, setSaid, label, typed }: RowProps & { label: string; typed: Typed }) {
  const { scope, stored, nets, trouble, change } = draft
  const lookup = readsClients(trouble)
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, highlighted, setHighlighted } = usePicker()
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
  const seen = typed.kind === "here" ? [typed.span] : null
  /* No client is ticked while all are taken, so a press narrows to the one pressed. */
  const whole = isWhole(scope, net.bridge.name)
  const mine = whole ? [] : spansIn(coverOf(scope, net))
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

  const type = (text: string) => {
    setSearch(text)
    setSaid(null)
    const { kind } = readTyped(text, net, scope, nets)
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
  const { rest, free } = unassigned(net, scope)
  /* Two ranges can be read at a glance. More of them, or ones with others' devices in them, are how many addresses they have. */
  const restWords = free.length <= 2 && free.length === rest.length ? free.map((s) => shortRange(s, net)).join(", ") : ips(sizeOf(free))
  const row = (client: UniFiClient) => {
    const at = spanAt(bits(client))
    const checked = has(mine, at.from)
    return (
      <PickerItem key={client.ip} value={client.ip} checked={checked}
        onSelect={() => press(checked ? release(scope, net, [at]) : take(scope, net, [at]))}>
        <ClientWords {...client} />
      </PickerItem>
    )
  }
  const problem = said ?? (typed.kind === "refused" ? { words: typed.words, bad: true } : null)
  const nothing = fixed.length + dynamic.length + owned.length === 0
  return (
    <PickerList label={label} placeholder={t(lookup ? "scope.search" : "scope.enter")} shouldFilter={false} onSearchChange={type}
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
      failed={<>
        <SaidWords said={problem} className="px-2.5 pt-1" />
        {failed && <FailedList what={label} read={failed} />}
      </>}>
      {/* It stays as the current row, so no client moves from under the press that narrows the network. */}
      {!query && !net.shared && (whole || !net.full) && (
        <CommandGroup>
          <PickerItem value="whole" current={whole} lead={whole ? <CheckIcon aria-hidden /> : <PlusIcon aria-hidden />} wraps onSelect={() => { if (!whole) press(takeWhole(scope, net)) }} aside={<Quiet className="font-mono tabular-nums">{net.prefixes.join(" ")}</Quiet>}>
            <span>{t("scope.allClients")}</span>
          </PickerItem>
        </CommandGroup>
      )}
      {!query && net.shared && rest.length > 0 && (
        <CommandGroup>
          <PickerItem value="rest" lead={<PlusIcon aria-hidden />} wraps onSelect={() => press(take(scope, net, rest))} aside={<Quiet className="tabular-nums">{restWords}</Quiet>}>
            <span>{t("scope.rest")}</span>
          </PickerItem>
        </CommandGroup>
      )}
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
