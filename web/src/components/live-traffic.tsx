import { useRef, useState } from "react"
import { ActivityIcon, ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, InfoIcon } from "lucide-react"
import { Fact, Tip } from "@/components/card"
import { EmptyState, NoMatch, ReadFailed, useRead } from "@/components/page"
import { Pending } from "@/components/status"
import { SearchField } from "@/components/search-field"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Item, ItemContent, ItemTitle } from "@/components/ui/item"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ApiError } from "@/lib/api"
import { focusQuietly } from "@/lib/focus"
import { transferSize } from "@/lib/format"
import { t } from "@/lib/i18n"
import { activityMatch, activityRead, useServerIndex } from "@/lib/queries"
import type { ActivityItem, Exit, RouteView, SlotView, View } from "@/lib/schema"
import { exitWords, slotName } from "@/lib/slots"

/** The socket gives us its destination only. Test that address against today's rules on demand. */
function RouteTest({ host, route, view, words }: { host: string; route: RouteView; view: View; words: (exit: Exit) => string }) {
  const match = useRead(activityMatch(host, route.revision))
  if (match.state === "waiting") return <Skeleton className="h-5 w-32" />
  if (match.state === "failed") {
    if (match.error instanceof ApiError && match.error.status === 422) return t("traffic.unmatched")
    return <ReadFailed {...match} />
  }
  if (match.stale) return <ReadFailed {...match.stale} />
  const verdict = match.data.routes.find((r) => r.route === route.id)
  if (!verdict || verdict.revision !== route.revision) return t("traffic.changed")
  const { winner, matchedInline, matchedRefs } = verdict
  const rule = winner === null ? null : route.rules[winner]
  if (winner !== null && !rule) return t("traffic.changed")
  const inline = matchedInline.find((m) => m.ruleIndex === winner)
  const ref = matchedRefs.find((m) => m.ruleIndex === winner)
  const source = ref && view.lists.find((l) => l.id === ref.source)
  const reason = inline?.entry ?? (source && [source.name, ref?.slice].filter(Boolean).join(" · "))
  return (
    <>
      <p>{t("traffic.test")} · {route.name}</p>
      <p className="text-foreground font-medium">
        {winner === null ? t("source.default") : t("rule.numbered", { n: winner + 1 })}
        {reason && <span className="font-normal"> · {reason}</span>} → {words(rule?.exit ?? route.default)}
      </p>
      {match.data.kind === "ipv4" && verdict.earlierOtherKind.length > 0 && <p>{t("traffic.ip")}</p>}
    </>
  )
}

function Explanation({ view, slot, item }: { view: View; slot: SlotView; item: ActivityItem }) {
  const servers = useServerIndex()
  const words = (exit: Exit) => exitWords(exit, view.groups, view.sources, servers, view.routes)
  if (slot.pending || slot.rules.some((r) => r.pending || r.entriesPending)) return <Pending words={t("common.switchingEllipsis")} value={t("common.switchingEllipsis")} />
  const exit = slot.exit
  if (exit.kind === "route") {
    const route = view.routes.find((r) => r.id === exit.route)
    const host = item.destination.slice(0, item.destination.lastIndexOf(":"))
    return route ? <RouteTest host={host} route={route} view={view} words={words} /> : t("traffic.changed")
  }
  const server = slot.appliedServer && servers.get(slot.appliedServer)
  return <p>{t("traffic.current")} · <span className="text-foreground font-medium">{words(exit)}</span>{server && exit.kind !== "server" && <> → {server.label}</>}</p>
}

function Destination({ view, slot, item }: { view: View; slot: SlotView; item: ActivityItem }) {
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Item asChild size="xs" className="flex-nowrap gap-2 px-1.5">
          <button type="button" className="group/flow">
            <ItemContent>
              <ItemTitle><bdi className="truncate group-aria-expanded/flow:whitespace-normal group-aria-expanded/flow:wrap-anywhere" dir="ltr">{item.destination}</bdi></ItemTitle>
              <span className="text-muted-foreground truncate">{slotName(slot)} · {item.network.toUpperCase()}{item.flows > 1 && ` ×${item.flows}`}</span>
            </ItemContent>
            <ItemContent>
              <span className="inline-flex items-center gap-1"><span className="sr-only">{t("traffic.sent")}</span><ArrowUpIcon className="size-3" />{transferSize(item.up)}</span>
              <span className="inline-flex items-center gap-1"><span className="sr-only">{t("traffic.received")}</span><ArrowDownIcon className="size-3" />{transferSize(item.down)}</span>
            </ItemContent>
            <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0 group-aria-expanded/flow:rotate-180" />
          </button>
        </Item>
      </CollapsibleTrigger>
      <CollapsibleContent className="text-muted-foreground bg-muted/40 space-y-1 rounded-md px-2 py-2 wrap-anywhere">
        <Explanation view={view} slot={slot} item={item} />
      </CollapsibleContent>
    </Collapsible>
  )
}

function Results({ view, filter, search }: { view: View; filter: string; search: string }) {
  const read = useRead(activityRead(filter))
  if (read.state === "waiting") return <Skeleton className="h-14 w-full" />
  if (read.state === "failed") return <ReadFailed {...read} />
  if (read.stale) return <ReadFailed {...read.stale} />
  const { items, total, tcpAvailable } = read.data
  const slots = new Map(view.slots.map((s) => [s.id, s]))
  const unavailable = !tcpAvailable && view.slots.some((s) => (!filter || filter === s.id) && (s.ingress.kind === "vpnClient" || s.ingress.kind === "gateway"))
  const q = search.trim().toLowerCase()
  // The daemon keeps the busiest rows. Keep their positions steady as byte counts change.
  const ordered = items.toSorted((a, b) => a.slot.localeCompare(b.slot) || a.destination.localeCompare(b.destination) || a.network.localeCompare(b.network))
  const rows = ordered.flatMap((item) => {
    const slot = slots.get(item.slot)
    if (!slot || !`${item.destination} ${slotName(slot)} ${item.network}`.toLowerCase().includes(q)) return []
    return <Destination key={`${slot.id}/${item.network}/${item.destination}`} slot={slot} view={view} item={item} />
  })
  return (
    <>
      {unavailable && <p className="text-muted-foreground py-2">{t("traffic.partial")}</p>}
      {total > items.length && <p className="text-muted-foreground py-2">{t("traffic.limit", { count: items.length, total })}</p>}
      {rows.length ? <div className="divide-y">{rows}</div> : q ? <NoMatch compact /> : !unavailable && <EmptyState title={t("traffic.empty")} />}
    </>
  )
}

function Inspector({ view }: { view: View }) {
  const [selected, select] = useState("")
  const [search, setSearch] = useState("")
  const filter = view.slots.some((slot) => slot.id === selected) ? selected : ""
  return (
    <>
      <div className="flex min-w-0 flex-wrap gap-3">
        <SearchField className="min-w-0 flex-[2_1_11rem]" placeholder={t("traffic.search")} label={t("traffic.search")} value={search} onValueChange={setSearch} autoComplete="off" />
        {view.slots.length > 1 && (
          <Select value={filter || "*"} onValueChange={(id) => select(id === "*" ? "" : id)}>
            <SelectTrigger className="min-w-0 flex-[1_1_10rem]" aria-label={t("connections.title")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="*">{t("connections.all")}</SelectItem>
              {view.slots.map((s) => <SelectItem key={s.id} value={s.id}>{slotName(s)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      </div>
      <div className="min-w-0 overflow-y-auto overscroll-contain">
        <Results view={view} filter={filter} search={search} />
      </div>
    </>
  )
}

export function LiveTraffic({ view }: { view: View }) {
  const title = useRef<HTMLHeadingElement>(null)
  return (
    <Dialog>
      <Tip lines={[{ words: t("traffic.title") }]}>
        <DialogTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("traffic.title")}><ActivityIcon /></Button>
        </DialogTrigger>
      </Tip>
      <DialogContent onOpenAutoFocus={(event) => {
        // Starting on the info button opens it over the rows. Focusing search opens the phone keyboard.
        if (!title.current) return
        event.preventDefault()
        focusQuietly(title.current)
      }} className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)] gap-3 sm:max-w-xl">
        <DialogHeader className="pr-6">
          <div className="flex items-center gap-1">
            <DialogTitle ref={title} className="outline-none">{t("traffic.title")}</DialogTitle>
            <Fact label={t("traffic.coverage")} lines={[{ words: t("traffic.scope") }, { words: t("traffic.vpn") }]} cue="box" className="text-muted-foreground -my-1 size-7 items-center justify-center">
              <InfoIcon aria-hidden className="size-3.5" />
            </Fact>
          </div>
          <DialogDescription className="sr-only">{t("traffic.scope")}</DialogDescription>
        </DialogHeader>
        <Inspector view={view} />
      </DialogContent>
    </Dialog>
  )
}
