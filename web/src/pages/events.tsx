import { useRef, useState, type ReactNode } from "react"
import { HistoryIcon } from "lucide-react"
import { EntityMark } from "@/components/entity"
import type { FacetOption } from "@/components/facet"
import { clearFields, FilterLine, LineEnd, matchesAmong, NOT_SET } from "@/components/filter-chips"
import { Flag } from "@/components/flag"
import { EmptyState, failureOf, Loaded, NoMatch, ReadFailed, useRead, type Read } from "@/components/page"
import { FILTER_SEARCH, SearchField, searchMatcher } from "@/components/search-field"
import { MarkIcon, Quiet, SlotDot } from "@/components/status"
import { ReasonMark, SwitchTimeline, TimelineWaiting } from "@/components/switch-timeline"
import { Card, CardContent } from "@/components/ui/card"
import { amongOf, amongText, useKeptInAddress, useOpenedWith } from "@/lib/address"
import { REASON_WORDS, replacedWords } from "@/lib/format"
import { t, tp } from "@/lib/i18n"
import { replacedRead, serversRead, switchesRead, useServerIndex, useView } from "@/lib/queries"
import { SwitchReason, type LineageId, type ReplacedEvent, type SwitchEvent } from "@/lib/schema"
import { slotName } from "@/lib/slots"

// Keep existing Events links valid. Group IDs cannot contain a colon, so even a group named "all" is distinct from All servers.
const sourceKey = (id: string) => `source:${id}`
const ALL_SERVERS = "builtin:all"

/** A pool is the decision-maker at the time of a switch. A replacement names a source but moves no pool or connection. */
function valuesOf(event: SwitchEvent | ReplacedEvent) {
  if ("previousLabel" in event) return { client: [], server: [event.server], reason: ["replaced"], group: [] }
  const { owner, from, to } = event
  const group = owner.kind === "group" ? [owner.group] : owner.kind === "source" ? [sourceKey(owner.source)] : owner.kind === "builtin" ? [ALL_SERVERS] : []
  // The same server can appear on both sides of an update. Probed alternatives are only evidence.
  const server = [...new Set([from, to].flatMap((s) => s.kind === "up" ? [s.server] : []))]
  return { client: event.slots, server, reason: [event.reason], group }
}

type Values = ReturnType<typeof valuesOf>
type Key = keyof Values

function choice(value: string, words: string, mark?: ReactNode) {
  return { value, drawing: { words, mark } }
}

/** Counts cover the whole history, as in Servers. Keep a deep link until the corresponding read can validate it. */
function useField(key: Key, label: string, options: Omit<FacetOption, "aside">[], rows: Values[], ready = true) {
  const opened = useOpenedWith()
  const [value, onChange] = useState(() => amongOf(opened(key), () => true))
  if (ready && value.values.length) {
    const known = new Set(options.map((o) => o.value))
    const values = value.values.filter((v) => known.has(v))
    if (values.length !== value.values.length) onChange(values.length ? { ...value, values } : NOT_SET)
  }
  const counts = new Map<string, number>()
  for (const row of rows) {
    for (const v of row[key]) counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  return {
    kind: "set" as const, key, label, value, onChange,
    options: options.map((o) => ({ ...o, aside: counts.get(o.value) ?? 0, other: !counts.has(o.value) })),
  }
}

const waiting = <Card><CardContent><TimelineWaiting /></CardContent></Card>

function History({ events, refreshes }: { events: SwitchEvent[]; refreshes: Read<ReplacedEvent[]> }) {
  const complete = refreshes.state === "read"
  const replaced = complete ? refreshes.data : []
  const filter = useRef<HTMLButtonElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const opened = useOpenedWith()
  const [search, setSearch] = useState(() => opened("q") ?? "")
  const view = useView().data
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const sources = view?.sources ?? []
  const switches = events.map(valuesOf)
  const replacements = replaced.map(valuesOf)
  const rows = [...switches, ...replacements]
  // Offer only servers that appear in history. Both labels of a replacement find the same server.
  const labels = new Map<LineageId, string[]>()
  for (const { server, label, previousLabel } of replaced) {
    const words = labels.get(server) ?? []
    words.push(label, previousLabel)
    labels.set(server, words)
  }
  const sourceNames = new Map(sources.map((s) => [s.id, s.name]))
  const missing = list.state === "waiting" ? t("server.loadingServers") : failureOf(list) ? t("server.unavailable") : t("slot.unknownServer")
  const ids = new Set(rows.flatMap((row) => row.server))
  const serverOptions = [...ids].map((id) => {
    const server = servers.get(id)
    const keywords = labels.get(id)
    const label = server?.label ?? keywords?.[0] ?? missing
    const source = server && sourceNames.get(server.source)
    return { ...choice(id, source ? `${label} · ${source}` : label, server && <Flag code={server.country.code} />), keywords }
  }).sort((a, b) => a.drawing.words.localeCompare(b.drawing.words))

  const fields = [
    useField("client", t("traffic.connection"), (view?.slots ?? []).map((s) =>
      choice(s.id, slotName(s), <SlotDot slot={s} servers={servers} decorative />)), rows, !!view),
    useField("server", t("server.label"), serverOptions, rows, complete),
    useField("reason", t("events.type"), [
      ...SwitchReason.options.map((r) => choice(r, REASON_WORDS[r], <ReasonMark reason={r} />)),
      choice("replaced", replacedWords(), <MarkIcon mark="warning" />),
    ], rows),
    useField("group", t("server.pool"), [
      ...(view?.groups ?? []).map((g) => choice(g.id, g.name, <EntityMark kind="group" />)),
      ...sources.map((s) => choice(sourceKey(s.id), s.name, <EntityMark kind={s.origin.kind} />)),
      choice(ALL_SERVERS, t("common.allServers"), <EntityMark kind="all" />),
    ], rows, !!view),
  ]
  const params = Object.fromEntries(fields.map((f) => [f.key, amongText(f.value)]))
  useKeptInAddress(params, { q: search || null })
  const passes = (row: Values) => fields.every((f) => matchesAmong(f.value, row[f.key]))
  const matches = searchMatcher(search)
  // Search the same names as the filters. Replacements carry their own historical labels and source.
  const names = matches ? fields.map(({ key, options }) => ({
    key, words: new Map(options.map((o) => [o.value, o.drawing.words])),
  })) : []
  const switchText = (row: Values) => names.flatMap(({ key, words }) => row[key].map((id) => words.get(id))).join(" ")
  const replacementText = (event: ReplacedEvent) => [replacedWords(), event.previousLabel, event.label, sourceNames.get(event.source)].join(" ")
  const shown = events.filter((_, i) => passes(switches[i]) && (!matches || matches(switchText(switches[i]))))
  const shownReplaced = replaced.filter((event, i) => passes(replacements[i]) && (!matches || matches(replacementText(event))))
  const count = shown.length + shownReplaced.length
  if (!rows.length && !complete) return refreshes.state === "waiting" ? waiting : null
  if (!rows.length) return (
    <EmptyState icon={<HistoryIcon />} title={t("events.noneTitle")}><Quiet>{t("events.noneDesc")}</Quiet></EmptyState>
  )
  // Keep a focused search mounted while the names and replacement history arrive.
  const pending = !count && (refreshes.state === "waiting" || (matches && list.state === "waiting"))
  const summary = count < rows.length ? tp("count.eventShownOf", rows.length, { shown: count }) : tp("count.event", count)
  const clearSearch = !count && matches && rows.some(passes)
  const clear = () => {
    setSearch("")
    if (clearSearch) searchField.current?.focus()
    else { filter.current?.focus(); clearFields(fields) }
  }
  return (
    <>
      <FilterLine fields={fields} filterRef={filter} initial={fields.find((f) => !params[f.key])?.key}
        search={<SearchField ref={searchField} value={search} onValueChange={setSearch} label={t("events.searchLabel")} placeholder={t("search.placeholder")} className={FILTER_SEARCH} />}
        end={<LineEnd count={pending ? null : <span role="status">{summary}</span>} />} />
      <Card>
        <CardContent>
          {count
            ? <SwitchTimeline key={JSON.stringify(fields.map((f) => f.value))} events={shown} replaced={shownReplaced} names={{ servers, sources, list }} view={view} limit={25} />
            : pending ? <TimelineWaiting />
            : <NoMatch label={clearSearch ? t("search.clear") : undefined} onClear={clear} />}
        </CardContent>
      </Card>
    </>
  )
}

export function EventsPage() {
  const replaced = useRead(replacedRead)
  const failure = failureOf(replaced)
  return (
    <Loaded query={switchesRead} skeleton={waiting}>
      {(events) => (
        <>
          {failure && <ReadFailed {...failure} />}
          <History events={events} refreshes={replaced} />
        </>
      )}
    </Loaded>
  )
}
