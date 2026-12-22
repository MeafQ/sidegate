/* Who a Network connection takes, network by network: the Networks field as one card, whose picker says who already has what.
 *
 * Slots: `ScopeField` is [Networks picker] over one block per network, then [entries on none of them 0..1]. A block is [name, subnet
 * and Whole network | Selected] over [chips][bar][Taken][Free]. The name and subnet stand only beside another network's, since the
 * picker over a lone block says them; the toggle only on a network no other connection has a part of, which is all a whole one shows.
 * Variant predicate: the bar is drawn once a range is wide enough on it to see. Ranges are borders and single clients holes, so
 * scattered clients leave one Everyone else.
 * Worst-case fit: a chip, an owner's part or a pill wraps to its own line; the chips scroll past four lines. */
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandGroup } from "@/components/ui/command"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Fact, type Line } from "@/components/card"
import { Chip, ChipBox } from "@/components/chip-box"
import { ClientGroups, ClientWords, NetworksLabelled, NetworksPicker, readsClients, type RuntimeNote } from "@/components/connection-form"
import { NoMatch, failureOf, useRead } from "@/components/page"
import { FailedList, Picker, PickerContent, PickerItem, PickerList, usePicker } from "@/components/pickers"
import { Pending, Quiet, ToneNote } from "@/components/status"
import { comesBack, focusBack } from "@/lib/focus"
import { count, listed } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import {
  drop, entriesOn, freeStretches, fullRange, isPicked, networkOn, outsideOf, ownersWords, ownShare, readTyped, refusedAt, shareWords, shortAddress, shortRange, spansIn, statusWords, stretchRows,
  take, takeBatch, takeOutside, type Network, type Scope, type Share,
} from "@/lib/network-scope"
import { unifiClientsRead } from "@/lib/queries"
import type { HostInterface, SlotId, UniFiClient, View } from "@/lib/schema"
import { allowChoices, bridgeChoices, bridgeLabel, sortedAllow, type LanBridge } from "@/lib/slots"
import { has, minus, sizeOf, spanAt, typedAddress, typedRange, within, type Span } from "@/lib/spans"
import { requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"
import { ipv4Bits, ipv4Network, ipv4Prefix, ipv4Text } from "../../shared/ipv4.ts"

/** The draft of a whole field, which every block and list in it changes. `change` says why a draft can't be taken, or takes it. */
type Draft = {
  scope: Scope; nets: readonly Network[]; limit: number; host: readonly HostInterface[]
  trouble: View["unifiTrouble"]; names: ReadonlyMap<number, string>; busy: boolean
  change: (next: Scope) => string | null
}

export function ScopeField({ id, view, except, stored, interfaces, scope, nets, limit, networksError, networksNote, error, ipv6, tried, busy, onNetworks, onScope }: {
  id: string; view: View; except?: SlotId; stored: readonly string[]
  interfaces: readonly string[]; scope: Scope; nets: readonly Network[]; limit: number
  networksError: string | null; networksNote?: RuntimeNote[]
  /** Why the whole list can't be sent. An empty network says so in its own block. */
  error: string | null
  /** The networks whose IPv6 traffic the list lets past. */
  ipv6: readonly string[]
  tried: boolean; busy: boolean; onNetworks: (interfaces: string[], scope: Scope) => void; onScope: (scope: Scope) => void
}) {
  const host = view.host.interfaces
  const names = useClientNames(readsClients(view.unifiTrouble) && nets.some((net) => net.holes.length > 0 || ownShare(scope, net).lone.length > 0))
  /** What each network had when it was let go or set whole, which a second thought gets back. */
  const kept = useRef(new Map<string, readonly string[]>())
  const without = (now: Scope, net: Network): Scope => {
    const own = entriesOn(now.entries, net)
    if (isPicked(net, now)) kept.current.set(net.bridge.name, own)
    return { picked: now.picked.filter((name) => name !== net.bridge.name), entries: now.entries.filter((cidr) => !own.includes(cidr)) }
  }
  const picking = (now: Scope, bridge: string): Scope =>
    ({ picked: [...new Set([...now.picked, bridge])].toSorted(), entries: sortedAllow([...now.entries, ...(kept.current.get(bridge) ?? [])]) })
  const pickNetworks = (next: string[]) => {
    let now = nets.filter((net) => !next.includes(net.bridge.name)).reduce(without, scope)
    now = { ...now, picked: now.picked.filter((name) => next.includes(name)) }
    onNetworks(next, next.filter((name) => !interfaces.includes(name) && kept.current.has(name)).reduce(picking, now))
  }
  const draft: Draft = {
    scope, nets, limit, host, trouble: view.unifiTrouble, names, busy,
    change: (next) => {
      const words = refusedAt(next, scope, nets, limit)
      if (words === null) onScope(next)
      return words
    },
  }
  const at = new Map(bridgeChoices(host, [...stored, ...interfaces]).map((bridge) => [bridge.name, networkOn(view.slots, bridge, except)]))
  const outside = outsideOf(scope.entries, nets)
  const field = { id: `${id}-networks`, host, stored, value: interfaces, error: networksError, note: networksNote }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <NetworksLabelled {...field}>
        <div data-slot="scope-card" className={cn("bg-input/20 dark:bg-input/10 border-input flex min-w-0 flex-col rounded-md border *:not-first:border-t", networksError !== null && "border-destructive/60")}>
          <NetworksPicker {...field} flush busy={busy} onChange={pickNetworks} closed={[...at.values()].filter((net) => net.full).map((net) => net.bridge.name)}
            filter={(_, search, keywords) => (keywords?.some((word) => word.toLowerCase().includes(search.trim().toLowerCase())) ? 1 : 0)}
            row={(bridge, tick) => <NetworkRow key={bridge.name} bridge={bridge} net={at.get(bridge.name)!} draft={draft} {...tick} />} />
          {nets.filter((net) => net.holder === null).map((net) => (
            <Block key={net.bridge.name} id={`${id}-${net.bridge.name}-allow`} net={net} draft={draft} alone={interfaces.length === 1} tried={tried}
              onWhole={(whole) => onScope(whole ? without(scope, net) : picking(scope, net.bridge.name))} />
          ))}
          {outside.length > 0 && (
            <div data-slot="scope-outside" role="group" aria-label={t("scope.outside")} className="flex min-w-0 flex-wrap items-center gap-1.5 p-2.5">
              <Quiet>{t("scope.outside")}</Quiet>
              {outside.map((cidr) => (
                <Chip key={cidr} manual={false} label={cidr} locked={busy} onRemove={() => draft.change({ ...scope, entries: scope.entries.filter((entry) => entry !== cidr) })}><span className="truncate tabular-nums">{cidr}</span></Chip>
              ))}
            </div>
          )}
        </div>
      </NetworksLabelled>
      {error !== null && <FieldError id={`${id}-allow-error`}>{error}</FieldError>}
      {ipv6.length > 0 && <ToneNote id={`${id}-allow-note`} data-slot="field-note" tone="warn" role="status"><span>{t("scope.ipv6", { names: listed(ipv6) })}</span></ToneNote>}
    </div>
  )
}

/** UniFi's names for the single clients a field shows, read once for it. Without them each is its address. */
function useClientNames(wanted: boolean): ReadonlyMap<number, string> {
  const { data } = useQuery({ ...unifiClientsRead, enabled: wanted })
  return useMemo(() => new Map(data?.clients.flatMap((c) => (c.name ? [[ipv4Bits(c.ip)!, c.name] as const] : []))), [data])
}

/* ---------------------------------------------------------------- the Networks picker's rows */

/** A network in the list: who has what of it under its name, and once it is ticked and shared, what is free as ticks of its own. */
function NetworkRow({ bridge, net, draft, checked, disabled, onSelect }: {
  bridge: LanBridge; net: Network; draft: Draft; checked: boolean; disabled: boolean; onSelect: () => void
}) {
  const gone = bridge.addresses.length === 0
  const words = [bridge.name, bridgeLabel(bridge), ...bridge.addresses, ...bridge.prefixes, ...net.owners.map((owner) => owner.name), ...(net.holder === null ? [] : [net.holder])]
  const names = net.shared && !(net.full && net.owners.length === 1) ? ownersWords(net) : null
  return (
    <>
      <PickerItem value={bridge.name} keywords={words} checked={checked} disabled={disabled} onSelect={onSelect} className="items-start data-[disabled=true]:opacity-100 *:data-[slot=checkbox]:mt-0.5">
        <span className={cn("flex min-w-0 flex-1 flex-col", disabled && "text-muted-foreground")}>
          <span className="flex min-w-0 items-baseline justify-between gap-x-3">
            <span className="min-w-0 wrap-anywhere">{bridgeLabel(bridge)} <Quiet className="whitespace-nowrap tabular-nums">{bridge.prefixes.join(" ")}</Quiet></span>
            <span data-slot="network-status" className={cn("max-w-1/2 shrink-0 text-right wrap-anywhere", (gone || net.full || net.shared) && "text-muted-foreground")}>{gone ? t("networks.gone") : statusWords(net)}</span>
          </span>
          {names !== null && <Quiet className="wrap-anywhere tabular-nums">{names}</Quiet>}
        </span>
      </PickerItem>
      {checked && net.shared && !net.full && stretchRows(net).map(({ span, stretches }) => {
        const free = minus(stretches, net.taken)
        const on = minus(free, spansIn(ownShare(draft.scope, net))).length === 0
        return <StretchRow key={span?.from ?? "rest"} value={`${bridge.name}:${span?.from ?? "rest"}`} keywords={words} on={on} words={span ? shortRange(span, net) : t("scope.rest")} free={sizeOf(free)}
          onSelect={() => draft.change(on ? drop(draft.scope, net, stretches) : take(draft.scope, net, stretches))} />
      })}
    </>
  )
}

/** A free part of a shared network, which says in its place why the list has no room for it. */
function StretchRow({ value, keywords, on, words, free, onSelect }: { value: string; keywords: string[]; on: boolean; words: string; free: number; onSelect: () => string | null }) {
  const [refused, setRefused] = useState<string | null>(null)
  return (
    <PickerItem value={value} keywords={keywords} checked={on} className="pl-8" wraps onSelect={() => setRefused(onSelect())}
      aside={<Quiet className="tabular-nums">{t("scope.freeCount", { n: count(free) })}</Quiet>}>
      <span className="tabular-nums">{words}</span>
      {refused !== null && !on && <FieldError className="order-last basis-full">{refused}</FieldError>}
    </PickerItem>
  )
}

/* ---------------------------------------------------------------- one network's block */

function Block({ id, net, draft, alone, tried, onWhole }: { id: string; net: Network; draft: Draft; alone: boolean; tried: boolean; onWhole: (whole: boolean) => void }) {
  const { scope, busy } = draft
  const picked = isPicked(net, scope)
  const share = ownShare(scope, net)
  const empty = share.runs.length + share.lone.length === 0
  const label = t("scope.clientsOn", { network: net.name })
  /* An empty box says so once it was emptied or left empty, or Create was pressed over it. */
  const [asked, setAsked] = useState(false)
  /* A refusal is of the press before the draft last changed. */
  const [refused, setRefused] = useState<{ words: string; of: Scope } | null>(null)
  const change = (next: Scope) => {
    const words = draft.change(next)
    setRefused(words === null ? null : { words, of: scope })
    if (words === null) setAsked(true)
  }
  const needs = empty && (tried || asked) && outsideOf(scope.entries, draft.nets).length === 0
  const error = needs ? requiredWords() : refused?.of === scope ? refused.words : null
  const toggle = !net.shared && (
    <ToggleGroup type="single" variant="outline" size={alone ? "default" : "sm"} spacing={0} aria-label={label} disabled={busy} value={picked ? "some" : "whole"} onValueChange={(v) => { if (v) { setAsked(false); onWhole(v === "whole") } }}>
      <ToggleGroupItem value="whole">{t("scope.whole")}</ToggleGroupItem>
      <ToggleGroupItem value="some">{t("scope.some")}</ToggleGroupItem>
    </ToggleGroup>
  )
  return (
    <div data-slot="scope-block" data-bridge={net.bridge.name} role="group" aria-label={bridgeLabel(net.bridge)} className="flex min-w-0 flex-col gap-2 p-2.5">
      {alone ? toggle : (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <span className="min-w-0 wrap-anywhere"><span className="font-medium">{net.name}</span> <Quiet className="tabular-nums">{net.bridge.prefixes.join(" ")}</Quiet></span>
          {toggle}
        </div>
      )}
      {picked && (
        <>
          <Picker modal busy={busy} onOpenChange={(open) => { if (!open) setAsked(true) }}>
            <ScopeBox id={id} label={label} net={net} share={share} draft={draft} change={change} errorId={error === null ? null : `${id}-error`} needs={needs} />
          </Picker>
          {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
          <SubnetBar net={net} share={share} />
          {net.shared && (
            <div data-slot="occupancy" className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
              <Quiet>{t("scope.taken")}</Quiet>
              <Taken net={net} names={draft.names} />
              <Quiet>{t("scope.left")}</Quiet>
              <Free net={net} share={share} busy={busy} onTake={(stretches) => change(take(scope, net, stretches))} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** The chips of one network and the list that adds to them. Ranges come first, each short beside the subnet over it. */
function ScopeBox({ id, label, net, share, draft, change, errorId, needs }: {
  id: string; label: string; net: Network; share: Share; draft: Draft; change: (next: Scope) => void; errorId: string | null; needs: boolean
}) {
  const { open, setOpen, busy } = usePicker()
  const { scope, names } = draft
  return (
    <>
      <label htmlFor={id} className="sr-only">{label}</label>
      <ChipBox slot="allow-box" scroll field={{ id, "aria-invalid": needs || undefined, "aria-describedby": errorId ?? undefined }} locked={busy} open={open} onOpenChange={setOpen} empty={t("scope.add")} label={label} add={t("scope.add")}>
        {[
          ...share.runs.map((run) => (
            <Chip key={`run${run.from}`} manual={false} label={fullRange(run, net)} locked={busy} onRemove={() => change(drop(scope, net, run.pieces))}><span className="truncate tabular-nums">{shortRange(run, net)}</span></Chip>
          )),
          ...share.lone.map((at) => {
            const name = names.get(at)
            return (
              <Chip key={at} manual={false} label={name ? `${name} · ${ipv4Text(at)}` : ipv4Text(at)} locked={busy} onRemove={() => change(drop(scope, net, [spanAt(at)]))}>
                <span className="flex min-w-0 items-baseline gap-1.5">
                  {name && <bdi className="truncate" title={name}>{name}</bdi>}
                  <span className={cn("shrink-0 tabular-nums", name && "text-muted-foreground")}>{shortAddress(at, net)}</span>
                </span>
              </Chip>
            )
          }),
        ]}
      </ChipBox>
      <PickerContent label={label} floor="20rem" focusSearch={!readsClients(draft.trouble)} onCloseAutoFocus={() => {
        /* The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return. */
        const button = document.getElementById(id)
        if (button) comesBack(button)
      }}>
        <ClientList label={label} net={net} draft={draft} />
      </PickerContent>
    </>
  )
}

/** Who else has what of the network, each with its addresses, and the names of its single clients, in a card. */
function Taken({ net, names }: { net: Network; names: ReadonlyMap<number, string> }) {
  return (
    <span data-slot="taken" className="flex min-w-0 flex-wrap gap-x-3">
      {net.owners.map((owner) => {
        const lines: Line[] = [...owner.runs.map((run) => ({ words: fullRange(run, net) })), ...owner.lone.map((at) => ({ name: names.get(at), words: ipv4Text(at) }))]
        const words = <span data-part="owner" className="wrap-anywhere"><span className="text-foreground">{owner.name}</span> <Quiet className="tabular-nums">{shareWords(owner, net)}</Quiet></span>
        return lines.length > 0 ? <Fact key={owner.id} lines={lines} className="min-w-0 justify-center">{words}</Fact> : <span key={owner.id}>{words}</span>
      })}
    </span>
  )
}

/** What is free, one press each. A pressed pill goes, so the keys go to the one in its place, or to the box. */
function Free({ net, share, busy, onTake }: { net: Network; share: Share; busy: boolean; onTake: (stretches: readonly Span[]) => void }) {
  const root = useRef<HTMLSpanElement>(null)
  const pressed = useRef<number | null>(null)
  useLayoutEffect(() => {
    const was = pressed.current
    if (was === null) return
    pressed.current = null
    const pills = [...(root.current?.querySelectorAll<HTMLElement>("[data-part=free]") ?? [])]
    if (pills.some((pill) => pill === document.activeElement)) return
    const to = pills[Math.min(was, pills.length - 1)] ?? root.current?.closest("[data-slot=scope-block]")?.querySelector<HTMLElement>("[data-part=matches]")
    if (to) focusBack(to, { preventScroll: true })
  })
  const { offered, rest, free } = freeStretches(net, share)
  const pill = (key: string, words: ReactNode, stretches: readonly Span[], label?: string) => (
    <Button key={key} type="button" size="sm" variant="outline" multiline data-part="free" aria-label={label} disabled={busy} className="max-w-full text-left font-normal tabular-nums"
      onClick={(e) => {
        const all = root.current?.querySelectorAll("[data-part=free]") ?? []
        pressed.current = e.currentTarget === document.activeElement ? [...all].indexOf(e.currentTarget) : null
        onTake(stretches)
      }}>
      <PlusIcon aria-hidden data-icon="inline-start" /><span>{words}</span>
    </Button>
  )
  return (
    <span ref={root} data-slot="free" className="flex min-w-0 flex-wrap gap-1.5">
      {rest.length === 0 ? <Quiet>{t("scope.none")}</Quiet> : <>
        {offered.map((span) => pill(String(span.from), shortRange(span, net), [span], t("rule.addOne") + fullRange(span, net)))}
        {pill("rest", <>{t("scope.rest")}{rest.length === 1 && <> <Quiet className="whitespace-nowrap">{free.length === 1 ? shortRange(free[0], net) : count(sizeOf(free))}</Quiet></>}</>, rest)}
      </>}
    </span>
  )
}

/** The least part of a subnet a range can be and still read as one on the bar. */
const SEEN = 0.02

/** The network to scale: others' share muted, this connection's solid, the rest its track. Its words are the lines around it. */
function SubnetBar({ net, share }: { net: Network; share: Share }) {
  const theirs = net.owners.flatMap(spansIn)
  const mine = spansIn(share)
  if (!net.boxes.some((box) => [...theirs, ...mine].some((s) => sizeOf(within([s], [box])) >= sizeOf([box]) * SEEN))) return null
  return (
    <div aria-hidden data-slot="subnet-bar" className="flex gap-1">
      {net.boxes.map((box) => {
        const size = sizeOf([box])
        const parts = (spans: readonly Span[], whose: string, tone: string) => within(spans, [box]).map((s) => (
          <span key={`${whose}${s.from}`} data-part={whose} className={cn("absolute inset-y-0 min-w-0.5", tone)} style={{ left: `${((s.from - box.from) / size) * 100}%`, width: `${(sizeOf([s]) / size) * 100}%` }} />
        ))
        return (
          <div key={box.from} className="bg-foreground/10 relative h-1.5 overflow-hidden rounded-full" style={{ flexGrow: size }}>
            {parts(theirs, "taken", "bg-muted-foreground/60")}
            {parts(mine, "mine", "bg-primary")}
          </div>
        )
      })}
    </div>
  )
}

/* ---------------------------------------------------------------- the list that adds to a network */

/** UniFi's clients on one network, whatever is typed as addresses, and at the end what others have, which can only be read. */
function ClientList({ label, net, draft }: { label: string; net: Network; draft: Draft }) {
  const { scope, nets, limit, host, trouble, change } = draft
  const lookup = readsClients(trouble)
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, highlighted, setHighlighted } = usePicker()
  /** What the last press came to, until the next: why it was refused, or what stayed with another connection. */
  const [said, setSaid] = useState<{ words: string; bad: boolean } | null>(null)
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
  const typed = readTyped(query, net, scope, host)
  const seen = typed.kind === "here" ? [typed.span] : null
  const mine = spansIn(ownShare(scope, net))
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
    const { kind } = readTyped(text, net, scope, host)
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
    else if (typed.kind === "outside" && !typed.have) commit(takeOutside(scope, typed.cidrs))
  }
  const batch = (text: string) => {
    const { scope: next, left, why } = takeBatch(text, scope, net, { nets, limit, host })
    if (next !== scope) change(next)
    type(left.join(", "))
    if (why !== null) setSaid({ words: why, bad: true })
  }
  const row = (client: UniFiClient) => {
    const at = spanAt(bits(client))
    const checked = has(mine, at.from)
    return (
      <PickerItem key={client.ip} value={client.ip} checked={checked}
        onSelect={() => { const refused = change(checked ? drop(scope, net, [at]) : take(scope, net, [at])); setSaid(refused === null ? null : { words: refused, bad: true }) }}>
        <ClientWords {...client} />
      </PickerItem>
    )
  }
  const problem = said ?? (typed.kind === "refused" ? { words: typed.words, bad: true } : null)
  const nothing = fixed.length + dynamic.length + owned.length === 0
  const range = (span: Span): string | null => {
    const here = readTyped(`${ipv4Text(span.from)}-${ipv4Text(span.to)}`, net, scope, host)
    if (here.kind === "refused") return here.words
    if (here.kind !== "here") return null
    if (here.have) return t("scope.already")
    return commit(take(scope, net, [span]), here.keeps) ? null : ""
  }
  return (
    <PickerList label={label} placeholder={t(lookup ? "scope.search" : "scope.enter")} shouldFilter={false} onSearchChange={type}
      onPaste={(e) => {
        const pasted = e.clipboardData.getData("text")
        if (!(e.target instanceof Element) || !e.target.matches("[cmdk-input]") || pasted.trim().split(/[\s,;]+/).length < 2 || readTyped(pasted, net, scope, host).kind !== "words") return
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
        {problem && (problem.bad ? <FieldError className="px-2.5 pt-1 wrap-anywhere">{problem.words}</FieldError> : <Quiet role="status" className="px-2.5 pt-1 wrap-anywhere">{problem.words}</Quiet>)}
        {failed && <FailedList what={label} read={failed} />}
      </>}
      footer={<RangeRow net={net} onAdd={range} />}>
      {(typed.kind === "here" || typed.kind === "outside") && (
        <CommandGroup>
          <PickerItem value="add" disabled={typed.have} lead={<PlusIcon aria-hidden />} wraps onSelect={add} aside={<Quiet className="tabular-nums">{addWords(typed)}</Quiet>}>
            <span>{t("rule.addOne")}<span className="font-mono">{typed.kind === "here" ? fullRange(typed.span, net) : typed.label}</span></span>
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

/** A range by its two ends, the list's last line. The octets the network fixes stand before them. `onAdd` says why it can't be
 * added, "" where the list says it, or null once it is. */
function RangeRow({ net, onAdd }: { net: Network; onAdd: (span: Span) => string | null }) {
  const id = useId()
  const first = useRef<HTMLInputElement>(null)
  const [ends, setEnds] = useState({ from: "", to: "" })
  const [bad, setBad] = useState<string | null>(null)
  const [low, high] = [net.boxes[0].from, net.boxes.at(-1)!.to]
  const tail = (address: number) => shortAddress(address, net).replace(/^\./, "")
  const hint = net.stretches.toSorted((a, b) => sizeOf([b]) - sizeOf([a])).at(0) ?? net.boxes[0]
  const add = () => {
    const [from, to] = [ends.from, ends.to].map((end) => end.trim().replaceAll(",", "."))
    if (!from && !to) return first.current?.focus()
    const span = typedAddress(from, low) === null ? null : typedRange(`${from}-${to}`, low)
    if (span === null || span.from < low || span.to > high) return setBad(t("scope.badEnds", { from: tail(low), to: tail(high) }))
    const why = onAdd(span)
    if (why !== null) return setBad(why || null)
    setEnds({ from: "", to: "" })
    setBad(null)
    first.current?.focus()
  }
  const end = (key: keyof typeof ends, label: string, placeholder: number) => (
    <Input ref={key === "from" ? first : undefined} value={ends[key]} aria-label={label} placeholder={tail(placeholder)} aria-invalid={bad !== null || undefined} aria-describedby={bad === null ? undefined : `${id}-bad`}
      inputMode={net.lead === 3 ? "numeric" : "decimal"} autoComplete="off" spellCheck={false} className={cn("flex-1 text-center tabular-nums", net.lead === 3 ? "max-w-14" : "max-w-28")}
      onChange={(e) => { setEnds({ ...ends, [key]: e.target.value }); setBad(null) }}
      onKeyDown={(e) => {
        if (e.key === "Home" || e.key === "End") e.stopPropagation()
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) add()
      }} />
  )
  return (
    <div role="group" aria-label={t("scope.range")} data-slot="range-row" className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 px-1.5 pb-1">
      <span aria-hidden className="@max-[22rem]/menu:hidden">{t("scope.range")}</span>
      {net.lead > 0 && <Quiet className="ml-auto tabular-nums @max-[22rem]/menu:mr-auto @max-[22rem]/menu:ml-0">{ipv4Text(low).split(".").slice(0, net.lead).join(".")}.</Quiet>}
      {end("from", t("scope.first"), hint.from)}
      <Quiet aria-hidden>–</Quiet>
      {end("to", t("scope.last"), hint.to)}
      <Button type="button" size="icon" variant="outline" aria-label={t("scope.addRange")} onClick={add}><PlusIcon aria-hidden /></Button>
      {bad !== null && <FieldError id={`${id}-bad`} className="basis-full">{bad}</FieldError>}
    </div>
  )
}
