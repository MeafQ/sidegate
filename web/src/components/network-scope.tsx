/* Who a Network connection takes: a row for each of its networks, the first of them blank until one is picked.
 *
 * Slots: `ScopeField` is [Network | Clients, the columns' heads][rows 1..] [chips no row holds 0..1] [Add another network 0..1] [an
 * error of no one row | its notes] and [the IPv6 note 0..1]. A row is [network picker][box of chips, once it has a network][Remove
 * 0..1], each of the first two over [its error 0..1]. The network picker lists every network: [name, subnet][who has what, how much is
 * left | why it can't be picked]. The box's list is [bar] over [search][all clients | everyone else][what is typed][clients][what
 * others have], the bar being [name, subnet][status][others' colours 0..1][parts][scale], whose status gives way to the part pointed
 * at, else what is typed, else the row pointed at or reached by the keys, the last two hatched on the bar too. A range's chip, or an
 * address's with no name, opens its editor in the list's place: [bar] over [its text][Save] over [why it can't take that 0..1]. A
 * named client's chip is only removed.
 * Variant predicate: a network to itself is taken whole while its box is empty. On one others share the box starts empty and must be
 * filled. Remove stands where there are two rows, and Add another network while no row is blank and a network is left. A blank row
 * takes nothing and is left out of what is sent.
 * Worst-case fit: under 29rem a row's box goes under its picker, beside which Remove stays, and the field's one label stands for the
 * heads. The box's column starts at the form's middle, as Exit does, with or without Remove. An edit never changes the bar's height:
 * its status is one line and only others' colours are named. A part too narrow for the bar is a tick 3px wide. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useQuery } from "@tanstack/react-query"
import { CheckIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CommandEmpty, CommandGroup } from "@/components/ui/command"
import { FieldError, FieldLabel, FieldTitle } from "@/components/ui/field"
import { Chip, CHIP_LINE, chipBack, ChipBox, ChipEditor } from "@/components/chip-box"
import { ClientGroups, ClientWords, described, Labelled, readsClients, type RuntimeNote } from "@/components/connection-form"
import { RemoveButton } from "@/components/delete-dialog"
import { Em, listedEm, rich } from "@/components/manifest"
import { NoMatch, failureOf, useRead } from "@/components/page"
import { FailedList, moves, Picker, PickerContent, PickerItem, PickerList, PickerTrigger, usePicker } from "@/components/pickers"
import { Pending, Quiet } from "@/components/status"
import { comesBack, focusBack, focusLost } from "@/lib/focus"
import { count, listed } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import {
  asStored, coverOf, drop, dropEntry, editText, fullRange, isChosen, isWhole, leave, NO_ONE, outsideOf, ownShare, partsOf, pick, readTyped, refusedAt, release, shareWords, shortAddress, shortRange, spansIn,
  take, takeBatch, takeOutside, takeWhole, unassigned, untake, type Network, type Part, type Scope, type Typed,
} from "@/lib/network-scope"
import { unifiClientsRead } from "@/lib/queries"
import type { UniFiClient, View } from "@/lib/schema"
import { allowChoices, bridgeLabel } from "@/lib/slots"
import { has, minus, sizeOf, spanAt, within, type Run, type Span } from "@/lib/spans"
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
  const names = useClientNames(readsClients(view.unifiTrouble) && nets.some((net) => ownShare(scope, net).lone.length > 0))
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
      const words = refusedAt(written, scope)
      if (words === null) onScope(written)
      return words
    },
    letGo: (next) => onScope(asStored(next, stored, nets)),
  }
  const netOf = (bridge: string | null) => nets.find((net) => net.bridge.name === bridge) ?? null
  /** Puts a row on another network, with none of what it took on the one before. */
  const put = (row: Row, net: Network) => {
    const was = netOf(row.bridge)
    draft.letGo(pick(was ? untake(scope, was) : scope, net))
    setKept(rows.map((at) => (at === row ? { ...row, bridge: net.bridge.name } : at)))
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
      <Labelled id={id} label={label} labelClass={nets.length > 0 ? "@min-[29rem]/field-group:hidden" : undefined} error={error} note={note} about={about}>
        {nets.length > 0 && (
          <div data-slot="network-heads" className={cn(COLUMNS, "hidden @min-[29rem]/field-group:grid")}>
            <FieldLabel htmlFor={id}>{t("scope.network")}</FieldLabel>
            <FieldTitle className="leading-snug">{t("scope.clients")}</FieldTitle>
          </div>
        )}
        {nets.length > 0 && (
          <div role="group" aria-label={label} {...described(id, error, about !== undefined, note)} data-slot="network-rows" className="flex min-w-0 flex-col gap-4 @min-[29rem]/field-group:gap-2">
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
          <Button variant="outline" data-slot="network-add" disabled={busy} onClick={add} className="w-fit! self-start">
            <PlusIcon aria-hidden data-icon="inline-start" />{t("scope.another")}
          </Button>
        )}
      </Labelled>
      {ipv6.length > 0 && <Quiet id={`${id}-ipv6`} data-slot="field-note" role="status" className="wrap-anywhere">{t("scope.ipv6", { names: listed(ipv6) })}</Quiet>}
    </div>
  )
}

/** UniFi's names for the single clients a field shows, read once for it. Without them each is its address. */
function useClientNames(wanted: boolean): ReadonlyMap<number, string> {
  const { data } = useQuery({ ...unifiClientsRead, enabled: wanted })
  return useMemo(() => new Map(data?.clients.flatMap((c) => (c.name ? [[ipv4Bits(c.ip)!, c.name] as const] : []))), [data])
}

/* ---------------------------------------------------------------- a network's row */

/** The columns of the rows and their heads. The second starts at the middle, whatever follows it. */
const COLUMNS = "@min-[29rem]/field-group:grid-cols-[calc(50%-0.375rem)_minmax(0,1fr)_auto] @min-[29rem]/field-group:gap-x-3"

/** What the last press came to, until the next: why it was refused, or what stayed with another connection. */
type Said = { words: string; bad: boolean } | null

const SaidWords = ({ said, className }: { said: Said; className?: string }) => said && (said.bad
  ? <FieldError className={cn("wrap-anywhere", className)}>{said.words}</FieldError>
  : <Quiet role="status" className={cn("wrap-anywhere", className)}>{said.words}</Quiet>)

const NetworkWords = ({ net }: { net: Network }) => {
  const subnets = net.bridge.prefixes.join(" ")
  return <>
    <span className="max-w-full truncate font-medium" title={net.name}>{net.name}</span>
    <Quiet className="max-w-full truncate tabular-nums" title={subnets}>{subnets}</Quiet>
  </>
}

function NetworkRow({ id, net, draft, removable, wrong, onPick, onRemove }: {
  id: string; net: Network | null; draft: Draft; removable: boolean; wrong: RowTrouble | undefined
  onPick: (net: Network) => void; onRemove: () => void
}) {
  const field = (at: RowTrouble["at"]) => (wrong?.at === at ? { "aria-invalid": true, "aria-describedby": `${id}-wrong` } : {})
  const trouble = (at: RowTrouble["at"]) => wrong?.at === at && <FieldError id={`${id}-wrong`} className="wrap-anywhere">{wrong.words}</FieldError>
  const name = net?.name ?? t("scope.network").toLowerCase()
  return (
    <div role="group" aria-label={name} data-slot="network-row" data-bridge={net?.bridge.name}
      className={cn(COLUMNS, "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-1.5 pointer-coarse:@max-[29rem]/field-group:gap-x-2.5")}>
      <div className={cn("flex min-w-0 flex-col gap-1.5", !removable && "col-span-2 @min-[29rem]/field-group:col-span-1")}>
        <Picker modal busy={draft.busy}>
          <PickerTrigger id={id} label={t("scope.network")} className={CHIP_LINE} {...field("network")}>
            {net ? <span className="flex min-w-0 items-baseline gap-2"><NetworkWords net={net} /></span> : <Quiet className="truncate">{t("scope.select")}</Quiet>}
          </PickerTrigger>
          <PickerContent label={t("networks.label")} floor="28rem">
            <NetworkMenu net={net} draft={draft} onPick={onPick} />
          </PickerContent>
        </Picker>
        {trouble("network")}
      </div>
      {removable && (
        <div className={cn("flex items-center @min-[29rem]/field-group:col-start-3 @min-[29rem]/field-group:row-start-1", CHIP_LINE)}>
          <RemoveButton name={name} part="remove-network" disabled={draft.busy} onRemove={onRemove} className="pointer-coarse:mr-1" />
        </div>
      )}
      <div className={cn("col-span-2 flex min-w-0 flex-col gap-1.5 @min-[29rem]/field-group:col-start-2 @min-[29rem]/field-group:row-start-1", removable && "@min-[29rem]/field-group:col-span-1", !net && "hidden @min-[29rem]/field-group:flex")}>
        {net ? <Clients key={net.bridge.name} id={`${id}-clients`} field={field("clients")} net={net} draft={draft} /> : (
          <button type="button" disabled data-slot="clients-empty"
            className={cn("border-border/80 bg-foreground/[0.025] text-muted-foreground/75 dark:bg-background/30 flex min-w-0 cursor-not-allowed items-center rounded-md border px-2.5 text-left text-xs select-none", CHIP_LINE)}>
            <span className="truncate">{t("scope.pickNetwork")}</span>
          </button>
        )}
        {trouble("clients")}
      </div>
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
          const chosen = !here && isChosen(scope, net)
          const users = here || chosen || !net.full ? [] : net.holder !== null ? [net.holder] : net.owners.map((owner) => owner.name)
          const why = chosen ? t("scope.already") : users.length > 0 ? t("scope.usedBy", { name: listed(users) }) : null
          return (
            <PickerItem key={net.bridge.name} value={net.bridge.name} keywords={[net.name, ...net.bridge.prefixes]} current={here} disabled={why !== null}
              className="data-[disabled=true]:text-foreground/80 gap-3 data-[disabled=true]:opacity-100" onSelect={() => { setOpen(false); if (!here) onPick(net) }}
              aside={chosen ? <Quiet className="ml-auto shrink-0">{why}</Quiet> : <Occupancy net={net} users={users} />}>
              <span className="flex min-w-0 items-baseline gap-x-2 @max-[28rem]/menu:flex-col">
                <NetworkWords net={net} />
              </span>
            </PickerItem>
          )
        })}
      </CommandGroup>
    </PickerList>
  )
}

/** How much of a network is left, by its bar of who has what, or who has all of it, `users`, by a full bar. A bar ends its row,
 * so they line up. */
function Occupancy({ net, users }: { net: Network; users: readonly string[] }) {
  if (net.boxes.length === 0 && users.length === 0) return null
  return (
    <span className="ml-auto flex max-w-3/5 min-w-0 shrink-0 items-center gap-2 @max-[28rem]/menu:flex-col @max-[28rem]/menu:items-end @max-[28rem]/menu:gap-1">
      {users.length > 0 ? <Quiet className="max-w-full min-w-0 truncate" title={t("scope.usedBy", { name: listed(users) })}>{rich("scope.usedBy", { name: listedEm(users) })}</Quiet>
        : <Quiet className="whitespace-nowrap tabular-nums">{net.shared ? t("scope.free", { n: count(sizeOf(unassigned(net, NO_ONE).free)) }) : ips(sizeOf(net.boxes))}</Quiet>}
      <span aria-hidden data-slot="network-occupancy" className="flex h-1.5 w-13 shrink-0 gap-px">
        {net.boxes.map((box) => (
          <span key={box.from} className={cn("relative min-w-1 basis-0 overflow-hidden rounded-full", users.length > 0 ? "bg-muted-foreground/60" : "bg-foreground/10")} style={{ flexGrow: sizeOf([box]) }}>
            {users.length === 0 && net.owners.flatMap((owner, i) => within(spansIn(owner), [box]).map((s) => (
              <span key={s.from} className={cn("absolute inset-y-0 min-w-px", ownerTone(i))} style={{ left: `${((s.from - box.from) / sizeOf([box])) * 100}%`, width: `${(sizeOf([s]) / sizeOf([box])) * 100}%` }} />
            )))}
          </span>
        ))}
      </span>
    </span>
  )
}

/** Who of a row's network the connection takes: the box of chips, whose list has the network's bar at its head. */
function Clients(row: RowProps) {
  const [said, setSaid] = useState<Said>(null)
  /* The chip the list was last opened on. It stays while the popover fades, so nothing else is drawn in it. */
  const [edit, setEdit] = useState<Run | null>(null)
  return (
    <Picker modal busy={row.draft.busy} onOpenChange={(open) => { setSaid(null); if (open) setEdit(null) }}>
      <ClientsBox {...row} edit={edit} setEdit={setEdit} said={said} setSaid={setSaid} />
    </Picker>
  )
}
type RowProps = { id: string; field: { "aria-invalid"?: boolean; "aria-describedby"?: string }; net: Network; draft: Draft }
type MenuProps = Pick<RowProps, "net" | "draft"> & { said: Said; setSaid: (said: Said) => void }

function ClientsBox({ id, field, edit, setEdit, ...menu }: RowProps & MenuProps & {
  /** The range or address being edited, as its chip was when pressed. */
  edit: Run | null; setEdit: (edit: Run) => void
}) {
  const { net, draft, setSaid } = menu
  const { open, setOpen } = usePicker()
  /* The address whose chip an edit gives the keys back to: the one it opened from, or what took its place. */
  const [landing, setLanding] = useState(0)
  const onEdit = (chip: Run) => {
    setLanding(chip.from)
    setOpen(true)
    setEdit(chip)
  }
  const label = t("scope.clientsOn", { network: net.name })
  return (
    <>
      <ChipBox slot="network-box" scroll field={{ id, ...field }} locked={draft.busy} open={open} onOpenChange={setOpen}
        empty={t(isWhole(draft.scope, net.bridge.name) ? "scope.allClients" : "scope.add")} context={net.name} label={label} add={t("scope.addTip")}>
        {chipsOf(net, draft, open ? edit : null, onEdit)}
      </ChipBox>
      <PickerContent label={label} floor="28rem" align="end" edits={edit !== null} onCloseAutoFocus={(e) => {
        const button = document.getElementById(id)
        if (edit && chipBack(e, button?.closest("[data-slot=network-box]"), ({ dataset: { from, to } }) => landing >= Number(from) && landing <= Number(to))) return
        /* The first chip replaces the empty trigger. Keep the new + tooltip closed over Save on return. */
        if (button) comesBack(button)
      }}>
        {edit === null ? <ClientMenu {...menu} label={label} />
          : <EditSpan key={`${edit.from}-${edit.to}`} net={net} draft={draft} edit={edit} setSaid={setSaid} onReplaced={setLanding} />}
      </PickerContent>
    </>
  )
}

/** What the draft narrows a network to, a chip each. A range, or an address UniFi has no name for, is pressed to edit it. */
function chipsOf(net: Network, { scope, names, busy, letGo }: Draft, edit: Run | null, onEdit: (chip: Run) => void) {
  const chip = (key: string, said: string, next: () => Scope, words: string, run?: Run, name?: string) => {
    const typed = run !== undefined && !name
    return (
      <Chip key={key} manual={typed} label={said} locked={busy} onRemove={() => letGo(next())} onEdit={typed ? () => onEdit(run) : undefined}
        {...run && { "data-from": run.from, "data-to": run.to, editing: edit?.from === run.from && edit.to === run.to }}>
        <span className="flex min-w-0 items-baseline gap-1">
          {name && <bdi className="shrink-[99] truncate" title={name}>{name}</bdi>}
          <span className={cn("truncate tabular-nums", name && "text-muted-foreground")} title={run ? undefined : words}>{words}</span>
        </span>
      </Chip>
    )
  }
  const { name: bridge } = net.bridge
  if (!isChosen(scope, net) || isWhole(scope, bridge)) return []
  const { runs, lone } = ownShare(scope, net)
  if (runs.length + lone.length > 0) return [
    ...runs.map((run) => chip(String(run.from), fullRange(run, net), () => release(scope, net, run.pieces), shortRange(run, net), run)),
    ...lone.map((ip) => {
      const client = names.get(ip)
      return chip(String(ip), client ? `${client} · ${ipv4Text(ip)}` : ipv4Text(ip), () => release(scope, net, [spanAt(ip)]), shortAddress(ip, net), { ...spanAt(ip), pieces: [spanAt(ip)] }, client)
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

/** Addresses drawn over the bar, and what its readout says of them: whose they are, which can be cut short, and what they are. */
type Preview = { name: string | null; words: string; spans: readonly Span[] }

/** The head of the clients' list and of a chip's editor: the network and its state, whose colour is whose, and its bar. A free part is
 * pressed to take it and this connection's own to let it go, unless that is all of a network to itself; pointing at any says whose it
 * is and how much. The parts are one stop for the keys, and the arrows move between them. While a chip is edited `draft` is without it:
 * its place is dashed, what is typed is drawn over it, and a part only says whose it is. `row` is the list's row the reader is on,
 * drawn as what is typed is while nothing is typed. Over the list, neither is drawn while a part is pointed at. */
function SubnetMap({ net, draft: { scope, names, busy, change, letGo }, edit = null, typed, row = null, setSaid }: Omit<MenuProps, "said"> & { edit?: Run | null; typed: Typed; row?: Preview | null }) {
  const [at, setAt] = useState<string | null>(null)
  const [stop, setStop] = useState<string | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const whole = isWhole(scope, net.bridge.name)
  const settled = whole && !net.shared && !net.full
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
    const to = [...bar.current?.querySelectorAll<HTMLElement>("[data-span]") ?? []].find((el) => ip >= Number(el.dataset.from) && ip <= Number(el.dataset.to))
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
  const written: Preview | null = (typed.kind === "here" || typed.kind === "outside") && within([typed.span], net.boxes).length > 0
    ? { name: null, words: `${typed.kind === "outside" ? typed.label : shortRange(typed.span, net)} · ${ips(sizeOf([typed.span]))}`, spans: [typed.span] } : null
  /* The hatch is what the readout says, but in a chip's editor, where what is typed stays drawn beside the part pointed at. */
  const preview = pointed && !edit ? null : written ?? row
  const left = sizeOf(unassigned(net, scope).free)
  const status = net.holder !== null ? t("scope.usedBy", { name: net.holder }) : whole ? t("scope.allClients")
    : left === 0 ? "" : left === sizeOf(net.boxes) ? ips(left) : t("scope.unassigned", { n: count(left) })
  const [name, words] = pointed ? says(pointed) : preview ? [preview.name, preview.words] : [null, status]
  return (
    <div data-slot="subnet-map" className={cn("flex shrink-0 flex-col gap-1.5 border-b px-2.5 pt-1.5 pb-2", !edit && "mb-1")}>
      {/* Neither half's width follows the other's words. */}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,14rem)] items-center gap-x-3 @max-[28rem]/menu:grid-cols-1">
        <span className="flex min-w-0 items-baseline gap-2"><NetworkWords net={net} /></span>
        <Quiet data-slot="map-readout" className="text-2xs flex h-[1lh] min-w-0 items-center justify-end tabular-nums @max-[28rem]/menu:justify-start">
          {name !== null && <><bdi className="text-foreground truncate">{name}</bdi><span className="whitespace-pre"> · </span></>}
          <span className={name === null ? "truncate" : "shrink-0"}>{words || "\u00a0"}</span>
        </Quiet>
      </div>
      <Legend net={net} />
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
            <div className="relative h-3.5" onPointerLeave={() => setAt(null)}>
              {parts.map((each) => {
                const { part, key, claim } = each
                /* A free part is as wide as it is, so a press lands on what it says, and so is a piece of a range that can be seen. */
                const tick = part.whose !== "free" && isTick(part.of, box)
                const said = says(each).filter(Boolean).join(" · ")
                const lit = claim !== null && !edit && !busy && !net.full && pointed?.claim?.key === claim.key
                const props = {
                  "data-span": part.whose, "data-from": part.from, "data-to": part.to, "data-tick": tick || undefined, style: placed(part, box, tick), tabIndex: key === first?.key ? 0 : -1,
                  onPointerEnter: () => setAt(key), onFocus: () => { setAt(key); setStop(key) }, onBlur: () => setAt(null),
                  className: cn("tap focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 border-popover absolute inset-y-0 outline-none focus-visible:z-20 focus-visible:ring-2",
                    part.from === box.from && "rounded-l-sm", part.to === box.to && "rounded-r-sm",
                    tick ? "z-10 rounded-none" : part.to < box.to && "border-r bg-clip-padding",
                    part.whose === "taken" ? cn(ownerTone(part.owner), "cursor-default") : part.whose === "mine" ? cn("bg-primary", settled || edit ? "cursor-default" : !busy && "hover:bg-primary/75") : cn(lit ? "bg-primary/35" : "bg-foreground/10", edit && "cursor-default")),
                }
                if (part.whose === "taken" || settled || edit) return <span key={key} role="img" aria-label={said} {...props} />
                return (
                  <button key={key} type="button" aria-disabled={busy || (claim !== null && net.full) || undefined}
                    aria-label={part.whose === "mine" ? t("rule.removeMatch", { label: said }) : t("rule.addOne") + said} {...props} onClick={() => press(each)} />
                )
              })}
              {edit && within(edit.pieces, [box]).map((s) => <span key={s.from} aria-hidden data-slot="map-edited" className="border-primary/60 bg-primary/20 pointer-events-none absolute inset-y-0 z-10 rounded-sm border border-dashed" style={placed(s, box)} />)}
              {preview && within(preview.spans, [box]).map((s) => <span key={s.from} aria-hidden data-slot="map-preview" className="bg-popover hatch-primary border-primary pointer-events-none absolute -inset-y-0.5 z-10 rounded-sm border" style={placed(s, box)} />)}
            </div>
            <Scale net={net} box={box} alone={net.boxes.length === 1} />
          </div>
        ))}
      </div>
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

/** Whose colour is whose, where others have a part. This connection's own part goes without: naming it would move the list with each edit. */
function Legend({ net }: { net: Network }) {
  const keys = net.owners.flatMap((owner, i) => (owner.runs.length + owner.lone.length > 0 ? [{ id: owner.id, tone: ownerTone(i), name: owner.name, words: shareWords(owner, net) }] : []))
  if (keys.length === 0) return null
  return (
    <div data-slot="map-legend" className="text-2xs flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
      {keys.map(({ id, tone, name, words }) => (
        <span key={id} className="flex min-w-0 items-baseline gap-1.5">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", tone)} />
          <span className="min-w-0 wrap-anywhere">{name} <Quiet className="tabular-nums">{words}</Quiet></span>
        </span>
      ))}
    </div>
  )
}

/* ---------------------------------------------------------------- a chip's editor */

/** A range or an address edited under the network's bar. What is typed is read against the draft without its chip, which stays in the
 * draft until it is replaced. Without its last chip a network to itself is still not whole here. */
function EditSpan({ net, draft, edit, setSaid, onReplaced }: Omit<MenuProps, "said"> & { edit: Run; onReplaced: (at: number) => void }) {
  const { setOpen } = usePicker()
  const { nets, change, busy } = draft
  const scope = drop(draft.scope, net, edit.pieces)
  const read = (text: string) => readTyped(text, net, scope, nets)
  return (
    <ChipEditor value={editText(edit, net)} label={t("chip.edit", { label: fullRange(edit, net) })} placeholder={t("scope.enter")} locked={busy}
      header={(text) => net.boxes.length > 0 && <SubnetMap net={net} draft={{ ...draft, scope }} edit={edit} typed={read(text)} setSaid={setSaid} />}
      onSave={(text) => {
        const typed = read(text)
        if (typed.kind === "refused") return typed.words
        if (typed.kind === "half" || typed.kind === "words") return t(typed.kind === "half" ? "scope.half" : "allow.invalid")
        if (typed.span.from === edit.from && typed.span.to === edit.to) return null
        if (typed.have) return t("scope.already")
        const refused = change(typed.kind === "here" ? take(scope, net, [typed.span]) : takeOutside(scope, net, typed.cidrs))
        if (refused === null) onReplaced(typed.kind === "here" ? typed.free[0].from : typed.span.from)
        return refused
      }}
      onDone={() => setOpen(false)} />
  )
}

/* ---------------------------------------------------------------- the network's clients */

/** The network's bar, all of the network, or of what is left of it, as one row, UniFi's clients on it, whatever is typed as addresses, and at the end what others have, which can only be
 * read. */
function ClientMenu({ net, draft, said, setSaid, label }: MenuProps & { label: string }) {
  const { scope, stored, nets, trouble, change } = draft
  const lookup = readsClients(trouble)
  const read = useRead({ ...unifiClientsRead, enabled: lookup, staleTime: 0, refetchOnMount: "always" })
  const { search, setSearch, highlighted, setHighlighted } = usePicker()
  /* The row the reader is on, which the bar shows: the one under the mouse, or the highlight once the keys have moved it. The row
   * cmdk highlights by itself, as the first of a list, is neither. */
  const [hovered, setHovered] = useState<string | null>(null)
  const [byKeys, setByKeys] = useState(false)
  const mouse = useRef<{ x: number; y: number } | null>(null)
  const hover = (at: EventTarget | null) => setHovered(at instanceof Element ? at.closest("[cmdk-item]")?.getAttribute("data-value") ?? null : null)
  const failed = lookup && failureOf(read)
  const loaded = lookup && read.state === "read" && !failed
  const query = search.trim().toLowerCase()
  const typed = readTyped(query, net, scope, nets)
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
  const owned = net.owners.map((owner, i) => {
    const theirs = spansIn(owner)
    const clients = [...known.fixed, ...known.dynamic].filter((client) => has(theirs, bits(client)))
    const unnamed = owner.lone.filter((at) => !clients.some((client) => bits(client) === at))
    const matches = (span: Span, words: string) => (seen ? within([span], seen).length > 0 : words.includes(query))
    return {
      owner, tone: ownerTone(i), clients: clients.filter(found),
      addresses: [...owner.runs, ...unnamed.map((at) => ({ ...spanAt(at), pieces: [spanAt(at)] }))].filter((span) => matches(span, fullRange(span, net))),
    }
  }).filter(({ clients, addresses }) => clients.length + addresses.length > 0)

  const type = (text: string) => {
    setSearch(text)
    setSaid(null)
    setByKeys(false)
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
  const clientPreview = (client: UniFiClient): Preview => ({ name: client.name || null, words: shortAddress(bits(client), net), spans: [spanAt(bits(client))] })
  const all = (words: string, spans: readonly Span[]): Preview => ({ name: null, words: `${words} · ${ips(sizeOf(spans))}`, spans })
  const [showsWhole, showsRest] = [!query && !net.shared && (whole || !net.full), !query && net.shared && rest.length > 0]
  /** What a row in the list stands for, by its value. One just taken or searched away stands for nothing. */
  const previewOf = (value: string | null): Preview | null => {
    if (value === "whole") return showsWhole ? all(t("scope.allClients"), net.boxes) : null
    if (value === "rest") return showsRest ? all(t("scope.rest"), free) : null
    const client = [...fixed, ...dynamic].find(({ ip }) => ip === value)
    if (client) return clientPreview(client)
    for (const { owner, clients, addresses } of owned) {
      const theirs = clients.find(({ ip }) => `${owner.id}:${ip}` === value)
      if (theirs) return clientPreview(theirs)
      const span = addresses.find(({ from }) => `${owner.id}:${from}` === value)
      if (span) return { name: owner.name, words: [shortRange(span, net), ...(span.to > span.from ? [ips(sizeOf(span.pieces))] : [])].join(" · "), spans: span.pieces }
    }
    return null
  }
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
      header={net.boxes.length > 0 && <SubnetMap net={net} draft={draft} typed={typed} row={previewOf(byKeys ? highlighted : hovered)} setSaid={setSaid} />}
      onPointerMove={(e) => { mouse.current = { x: e.clientX, y: e.clientY }; setByKeys(false); hover(e.target) }}
      onPointerLeave={() => { mouse.current = null; setByKeys(false); setHovered(null) }}
      onWheel={(e) => { mouse.current = { x: e.clientX, y: e.clientY }; setByKeys(false); hover(document.elementFromPoint(e.clientX, e.clientY)) }}
      /* A scroll moves the rows under a still mouse, which tells of no move. */
      onScrollCapture={() => { if (mouse.current) hover(document.elementFromPoint(mouse.current.x, mouse.current.y)) }}
      onKeyDown={(e) => { if (moves(e)) setByKeys(true) }}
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
      {showsWhole && (
        <CommandGroup>
          <PickerItem value="whole" current={whole} lead={whole ? <CheckIcon aria-hidden /> : <PlusIcon aria-hidden />} wraps onSelect={() => { if (!whole) press(takeWhole(scope, net)) }} aside={<Quiet className="font-mono tabular-nums">{net.prefixes.join(" ")}</Quiet>}>
            <span>{t("scope.allClients")}</span>
          </PickerItem>
        </CommandGroup>
      )}
      {showsRest && (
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
      {owned.map(({ owner, tone, clients, addresses }) => (
        <CommandGroup key={owner.id} heading={
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", tone)} />
            <span className="min-w-0 wrap-anywhere">{rich("scope.owner", { name: <Em>{owner.name}</Em> })}</span>
          </span>
        }>
          {addresses.map((span) => (
            <PickerItem key={span.from} value={`${owner.id}:${span.from}`} disabled className={THEIRS}><Quiet className="font-mono tabular-nums">{fullRange(span, net)}</Quiet></PickerItem>
          ))}
          {clients.map((client) => (
            <PickerItem key={client.ip} value={`${owner.id}:${client.ip}`} disabled className={cn("text-foreground/80", THEIRS)}><ClientWords {...client} /></PickerItem>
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

/** Another connection's row takes no press, and is still pointed at to see it on the bar. */
const THEIRS = "cursor-default data-[disabled=true]:pointer-events-auto data-[disabled=true]:opacity-100"

const keepsWords = (keeps: readonly { name: string; n: number }[]) => keeps.map(({ name, n }) => t("scope.keeps", { name, n: count(n) })).join(" · ")

/** What an Add row adds, at its end, or an edited chip would take: that there is nothing to, how many addresses, and what stays with whom. */
function addWords(typed: Extract<ReturnType<typeof readTyped>, { kind: "here" | "outside" }>): string {
  if (typed.have) return t("scope.already")
  if (typed.kind === "outside") return t("scope.outside")
  const n = sizeOf(typed.free)
  return [...(typed.span.to > typed.span.from ? [tp("count.ip", n, { count: count(n) })] : []), ...(typed.keeps.length > 0 ? [keepsWords(typed.keeps)] : [])].join(" · ")
}
