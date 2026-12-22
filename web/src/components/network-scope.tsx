/* Who a Network connection takes: every LAN network the gateway has as a card of its own, whose bar and box of chips say and change
 * what the connection has there. A network is in the connection while its card holds something.
 *
 * Slots: `ScopeField` is [network cards, then a line for each network others have all of] over [chips no card holds 0..1], [its error |
 * its notes] and [the IPv6 note 0..1]. A card is [dot, name, subnet, status] over [bar][scale][whose is whose 0..1][box of chips][why
 * not 0..1]. The status gives way to what is pointed at or typed. The box's popover is one list: [the whole network | everyone else]
 * [what is typed][clients][what others have].
 * Variant predicate: a network no other connection has a part of is taken whole by a press on its bar; on a shared one a press takes
 * the stretch between the others' ranges, their single devices left out. A part too narrow for the bar is a tick 3px wide. In
 * Settings the connection's own networks come first.
 * Worst-case fit: the cards scroll by themselves, so the dialog's fields and buttons stay; on a phone the status goes under the name;
 * the keys wrap; the chips scroll past four lines. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useQuery } from "@tanstack/react-query"
import { PlusIcon } from "lucide-react"
import { CommandGroup } from "@/components/ui/command"
import { FieldError } from "@/components/ui/field"
import { PopoverAnchor } from "@/components/ui/popover"
import { Chip, ChipBox } from "@/components/chip-box"
import { ClientGroups, ClientWords, described, Labelled, readsClients, type RuntimeNote } from "@/components/connection-form"
import { NoMatch, failureOf, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, usePicker } from "@/components/pickers"
import { Pending, Quiet, ToneNote } from "@/components/status"
import { comesBack, focusBack, focusLost } from "@/lib/focus"
import { count, listed } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import {
  asStored, coverOf, drop, dropEntry, dropWhole, fullRange, isChosen, isWhole, leave, outsideOf, ownShare, partsOf, readTyped, refusedAt, shareWords, shortAddress, shortRange, spansIn,
  take, takeBatch, takeOutside, takesNoOne, takeWhole, unassigned, type Network, type Part, type Scope, type Typed,
} from "@/lib/network-scope"
import { unifiClientsRead } from "@/lib/queries"
import type { UniFiClient, View } from "@/lib/schema"
import { allowChoices, bridgeLabel } from "@/lib/slots"
import { has, minus, sizeOf, spanAt, within, type Span } from "@/lib/spans"
import { requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import { ipv4Bits, ipv4Network, ipv4Prefix, ipv4Text } from "../../shared/ipv4.ts"

/** The draft of the field, which its cards change. `change` says why a draft can't be taken, or takes it. `letGo` takes one with less
 * in it, which always can be. */
type Draft = {
  scope: Scope; stored: Scope | undefined; nets: readonly Network[]
  trouble: View["unifiTrouble"]; names: ReadonlyMap<number, string>; busy: boolean
  change: (next: Scope) => string | null; letGo: (next: Scope) => void
}

/** The keys of a card's box: its +, or all of it while it is empty. */
const ADD = "[data-part=matches]"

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
  /* An empty field says so once it was emptied or left empty, or Create was pressed over it. */
  const [asked, setAsked] = useState(false)
  /* Settings open on the connection's own networks. The order then stays, so no card moves from under a press. */
  const [own] = useState(() => new Set(stored?.interfaces))
  const cards = nets.filter((net) => !net.full || isChosen(scope, net)).toSorted((a, b) => Number(own.has(b.bridge.name)) - Number(own.has(a.bridge.name)))
  const root = useRef<HTMLDivElement>(null)
  /* A card or a chip that goes with the keys on it hands them to the next chip out here, else to the first card. */
  const gone = useRef(false)
  useLayoutEffect(() => {
    if (!gone.current) return
    gone.current = false
    const to = root.current?.querySelector<HTMLElement>("[data-slot=scope-rest] [data-part=remove-match]") ?? root.current?.querySelector<HTMLElement>(ADD)
    if (to && focusLost()) focusBack(to, { preventScroll: true })
  })
  const draft: Draft = {
    scope, stored, nets, trouble: view.unifiTrouble, names, busy,
    change: (next) => {
      gone.current = true
      const written = asStored(next, stored, nets)
      const words = refusedAt(written, scope, nets)
      if (words === null) onScope(written)
      return words
    },
    letGo: (next) => {
      gone.current = true
      onScope(asStored(next, stored, nets))
      if (takesNoOne(next)) setAsked(true)
    },
  }
  const words = missing && (tried || asked) ? requiredWords() : error
  const about = nets.length === 0 ? t("networks.none") : undefined
  /* The error is of the networks another connection has a part of too, or of all there are. */
  const chosen = cards.filter((net) => isChosen(scope, net))
  const clashing = chosen.filter((net) => net.holder !== null || (isWhole(scope, net.bridge.name) ? net.shared : within(spansIn(coverOf(scope, net)), net.taken).length > 0))
  const wrong = words === null ? [] : missing ? cards : clashing.length > 0 ? clashing : chosen
  const lost = scope.interfaces.filter((bridge) => !nets.some((net) => net.bridge.name === bridge))
  const rest = [
    ...lost.map((bridge) => ({ key: bridge, words: `${bridge} · ${t("networks.gone")}`, next: () => leave(scope, bridge) })),
    ...outsideOf(scope.entries, chosen).map((cidr) => ({ key: cidr, words: cidr, next: () => dropEntry(scope, cidr) })),
  ]
  return (
    <div ref={root} className="flex min-w-0 flex-col gap-1.5">
      <Labelled id={id} label={label} error={words} note={note} about={about}>
        <div id={id} role="group" aria-label={label} aria-describedby={described(id, words, about !== undefined, note)["aria-describedby"]} data-slot="network-cards"
          className="relative flex max-h-[max(15rem,calc(100svh-21rem))] min-w-0 flex-col gap-2 overflow-y-auto @max-[34rem]/field-group:max-h-[max(15rem,calc(100svh-26rem))]">
          {cards.map((net) => (
            <NetworkCard key={net.bridge.name} id={`${id}-${net.bridge.name}`} net={net} draft={draft} wrong={wrong.includes(net) ? `${id}-error` : undefined} onClose={() => setAsked(true)} />
          ))}
          {nets.filter((net) => !cards.includes(net)).map((net) => <FullNetwork key={net.bridge.name} net={net} />)}
        </div>
        {rest.length > 0 && (
          <div data-slot="scope-rest" role="group" aria-label={t("scope.outside")} className="flex min-w-0 flex-wrap gap-2">
            {rest.map(({ key, words: said, next }) => (
              <Chip key={key} manual={false} label={said} locked={busy} onRemove={() => draft.letGo(next())}><Quiet className="truncate tabular-nums">{said}</Quiet></Chip>
            ))}
          </div>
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

/** A network others have all of, which can't be taken: who has it. */
function FullNetwork({ net }: { net: Network }) {
  const words = t("scope.owner", { name: net.holder ?? listed(net.owners.map((owner) => owner.name)) })
  return (
    <Quiet data-slot="network-full" data-bridge={net.bridge.name} className="flex min-w-0 shrink-0 items-baseline gap-1.5 px-3">
      <span className="max-w-1/2 shrink-0 truncate" title={net.name}>{net.name}</span>
      <span className="shrink-0 tabular-nums">{net.prefixes.join(" ")}</span>
      <span className="ml-auto min-w-0 truncate" title={words}>{words}</span>
    </Quiet>
  )
}

/* ---------------------------------------------------------------- a network's card */

/** What the last press came to, until the next: why it was refused, or what stayed with another connection. */
type Said = { words: string; bad: boolean } | null
type CardProps = { net: Network; draft: Draft; said: Said; setSaid: (said: Said) => void }

const SaidWords = ({ said, className }: { said: Said; className?: string }) => said && (said.bad
  ? <FieldError className={cn("wrap-anywhere", className)}>{said.words}</FieldError>
  : <Quiet role="status" className={cn("wrap-anywhere", className)}>{said.words}</Quiet>)

function NetworkCard({ onClose, ...card }: Omit<CardProps, "said" | "setSaid"> & { id: string; wrong: string | undefined; onClose: () => void }) {
  const [said, setSaid] = useState<Said>(null)
  return (
    <Picker modal busy={card.draft.busy} onOpenChange={(on) => { setSaid(null); if (!on) onClose() }}>
      <CardBody {...card} said={said} setSaid={setSaid} />
    </Picker>
  )
}

function CardBody({ id, wrong, ...card }: CardProps & { id: string; wrong: string | undefined }) {
  const { net, draft, said } = card
  const { open, setOpen, search } = usePicker()
  const on = isChosen(draft.scope, net)
  const typed = readTyped(open ? search.trim().toLowerCase() : "", net, draft.scope, draft.nets)
  const label = t("scope.clientsOn", { network: net.name })
  /* The popover stands beside the whole card, so its bar shows what is typed. */
  return (
    <PopoverAnchor asChild>
      <div role="group" aria-label={net.name} data-slot="network-card" data-bridge={net.bridge.name} data-on={on || undefined}
        className={cn("flex min-w-0 shrink-0 flex-col gap-1.5 rounded-lg border px-3 py-2.5 transition-colors", on ? "border-primary/50 bg-card" : "bg-muted/40")}>
        <SubnetMap {...card} on={on} typed={typed} />
        <Legend net={net} scope={draft.scope} />
        <ChipBox slot="network-box" scroll steady field={{ id, "aria-invalid": wrong !== undefined || undefined, "aria-describedby": wrong }} locked={draft.busy} open={open} onOpenChange={setOpen}
          empty={t("scope.add")} context={net.name} label={label} add={t("scope.add")}>
          {chipsOf(net, draft)}
        </ChipBox>
        {!open && <SaidWords said={said} />}
        <PickerContent label={label} floor="20rem" onCloseAutoFocus={() => {
          /* The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return. */
          const button = document.getElementById(id)
          if (button) comesBack(button)
        }}>
          <ClientMenu {...card} label={label} typed={typed} />
        </PickerContent>
      </div>
    </PopoverAnchor>
  )
}

/** What the draft takes of a network, a chip each. */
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
  if (!isChosen(scope, net)) return []
  if (isWhole(scope, bridge)) return [chip(bridge, `${net.name} · ${t("scope.whole")}`, () => dropWhole(scope, net), t("scope.whole"))]
  const { runs, lone } = ownShare(scope, net)
  if (runs.length + lone.length > 0) return [
    ...runs.map((run) => chip(String(run.from), fullRange(run, net), () => drop(scope, net, run.pieces), shortRange(run, net))),
    ...lone.map((ip) => {
      const client = names.get(ip)
      return chip(String(ip), client ? `${client} · ${ipv4Text(ip)}` : ipv4Text(ip), () => drop(scope, net, [spanAt(ip)]), shortAddress(ip, net), client)
    }),
  ]
  /* Stored with no entry of its own here, it is let go by what it has. The only network goes with the entries it brings. */
  if (scope.interfaces.length === 1) return []
  const words = shareWords(coverOf(scope, net), net)
  return [chip(bridge, `${net.name} · ${words}`, () => leave(scope, bridge), words)]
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
  if (!net.shared) return { key: "whole", words: `${t("scope.whole")} · ${ips(sizeOf(net.boxes))}`, next: () => takeWhole(scope, net) }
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

/** The network's name and state over its bar. None of its parts is a field a dialog opens on (`firstField`), as an Enter there would
 * change the draft. A free part is pressed to take it and this connection's own to let it go; pointing at
 * any says whose it is and how much. The parts are one stop for the keys, and the arrows move between them. */
function SubnetMap({ net, draft: { scope, names, busy, change, letGo }, on, typed, setSaid }: CardProps & { on: boolean; typed: Typed }) {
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
      : whole ? [null, `${t("scope.whole")} · ${ips(sizeOf(net.boxes))}`] : [t("scope.yours"), range(part)])
  const press = ({ part, claim }: (typeof all)[number]) => {
    if (busy || (claim !== null && net.full)) return
    if (document.activeElement?.closest("[data-slot=subnet-bar]") === bar.current) pressed.current = part.from
    setSaid(null)
    if (part.whose === "mine") return letGo(whole ? dropWhole(scope, net) : drop(scope, net, part.of.pieces ?? [part.of]))
    const refused = change(claim!.next())
    if (refused !== null) setSaid({ words: refused, bad: true })
  }
  const preview = typed.kind === "here" || typed.kind === "outside" ? typed.span : null
  const left = sizeOf(unassigned(net, scope).free)
  const status = net.holder !== null ? t("scope.owner", { name: net.holder }) : whole ? t("scope.whole")
    : left === 0 ? "" : left === sizeOf(net.boxes) ? ips(left) : t("scope.unassigned", { n: count(left) })
  const [name, words] = preview && within([preview], net.boxes).length > 0 ? [null, `${typed.kind === "outside" ? typed.label : shortRange(preview, net)} · ${ips(sizeOf([preview]))}`]
    : pointed ? says(pointed) : [null, status]
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 justify-between gap-x-3 @max-[28rem]/field-group:flex-col">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span aria-hidden className={cn("size-1.5 shrink-0 self-center rounded-full transition-colors", on ? "bg-primary" : "bg-foreground/15")} />
            <span className="truncate font-medium" title={net.name}>{net.name}</span>
          </span>
          <Quiet className="tabular-nums">{net.bridge.prefixes.join(" ")}</Quiet>
        </span>
        <Quiet data-slot="map-readout" className="flex min-h-[1lh] min-w-0 tabular-nums">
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

/** Whose colour is whose, where a bar has more than one. */
function Legend({ net, scope }: { net: Network; scope: Scope }) {
  const mine = spansIn(coverOf(scope, net)).length > 0
  const keys = [
    ...net.owners.flatMap((owner, i) => (owner.runs.length + owner.lone.length > 0 ? [{ id: owner.id as string, tone: ownerTone(i), name: owner.name, words: shareWords(owner, net) }] : [])),
    ...(mine && (net.shared || !isWhole(scope, net.bridge.name)) ? [{ id: "yours", tone: "bg-primary", name: t("scope.yours"), words: null }] : []),
  ]
  if (keys.length === 0) return null
  return (
    <div data-slot="map-legend" className="text-2xs flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
      {keys.map(({ id, tone, name, words }) => (
        <span key={id} className="flex min-w-0 items-baseline gap-1.5">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-[2px]", tone)} />
          <span className="min-w-0 wrap-anywhere">{name}{words && <> <Quiet className="tabular-nums">{words}</Quiet></>}</span>
        </span>
      ))}
    </div>
  )
}

/* ---------------------------------------------------------------- the network's clients */

/** The network as one row, UniFi's clients on it, whatever is typed as addresses, and at the end what others have, which can only be
 * read. */
function ClientMenu({ net, draft, said, setSaid, label, typed }: CardProps & { label: string; typed: Typed }) {
  const { scope, stored, nets, trouble, change } = draft
  const lookup = readsClients(trouble)
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, highlighted, setHighlighted } = usePicker()
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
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
  const whole = isWhole(scope, net.bridge.name)
  const { rest, free } = unassigned(net, scope)
  /* Two ranges can be read at a glance. More of them, or ones with others' devices in them, are how many addresses they have. */
  const restWords = free.length <= 2 && free.length === rest.length ? free.map((s) => shortRange(s, net)).join(", ") : ips(sizeOf(free))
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
      {!query && !net.shared && (whole || !net.full) && (
        <CommandGroup>
          <PickerItem value="whole" checked={whole} wraps onSelect={() => press(whole ? dropWhole(scope, net) : takeWhole(scope, net))} aside={<Quiet className="font-mono tabular-nums">{net.prefixes.join(" ")}</Quiet>}>
            <span>{t("scope.whole")}</span>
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
