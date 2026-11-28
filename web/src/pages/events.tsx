import { useRef, useState } from "react"
import { ActivityIcon } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { Quiet } from "@/components/status"
import { ReasonMark, SwitchTimeline, TimelineWaiting } from "@/components/switch-timeline"
import { useKeptInAddress, useOpenedWith } from "@/lib/address"
import { REASON_WORDS } from "@/lib/format"
import { serversRead, switchesRead, useReplaced, useServerIndex, useSwitches, useView } from "@/lib/queries"
import type { SwitchReason } from "@/lib/schema"

const ALL = "all"
/** A filter's select: 36px tall under a finger, as a search field is. */
const FILTER = "min-w-28 pointer-coarse:data-[size=default]:h-9"
/** The search params the filters are kept in. */
const CLIENT = "client"
const REASON = "reason"

export function EventsPage() {
  const switches = useSwitches()
  const replaced = useReplaced().data ?? []
  const view = useView()
  const servers = useServerIndex()
  /* Once the server list's read has failed, each server a move names is its failed mark, never "Unknown server". */
  const list = useRead(serversRead)
  /* The filters are kept in the address. A reason it names that is none, or a client the view no longer has, is all. */
  const opened = useOpenedWith()
  const [slot, setSlot] = useState(() => opened(CLIENT) ?? ALL)
  const [reason, setReason] = useState(() => { const r = opened(REASON); return r !== null && Object.hasOwn(REASON_WORDS, r) ? r : ALL })
  useKeptInAddress({ [CLIENT]: slot === ALL ? null : slot, [REASON]: reason === ALL ? null : reason })
  /* Clear goes with the empty result it clears, so it hands the keys to the first filter. */
  const slotFilter = useRef<HTMLButtonElement>(null)
  const slots = view.data?.slots ?? []
  if (slot !== ALL && view.data && !slots.some((s) => s.id === slot)) setSlot(ALL)
  /* With nothing to filter the selects leave. */
  const none = switches.data?.length === 0 && replaced.length === 0
  return (
    <>
      {!none && (
        <Toolbar>
          <Select value={slot} onValueChange={setSlot}>
            <SelectTrigger ref={slotFilter} aria-label="Client" className={FILTER}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Client: all</SelectItem>
              {slots.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={reason} onValueChange={setReason}>
            <SelectTrigger aria-label="Reason" className={FILTER}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Reason: all</SelectItem>
              {(Object.entries(REASON_WORDS) as [SwitchReason, string][]).map(([k, words]) => <SelectItem key={k} value={k}><ReasonMark reason={k} />{words}</SelectItem>)}
            </SelectContent>
          </Select>
        </Toolbar>
      )}
      <Loaded query={switchesRead} skeleton={<Card><CardContent><TimelineWaiting /></CardContent></Card>}>
        {(events) => {
          if (none) return <EmptyState icon={<ActivityIcon />} title="No events yet"><Quiet>Failovers and server switches appear here.</Quiet></EmptyState>
          const shown = events.filter((e) => (slot === ALL || e.slots.some((id) => id === slot)) && (reason === ALL || e.reason === reason))
          /* A replaced server has no slot and no reason, so any filter hides it. */
          const shownReplaced = slot === ALL && reason === ALL ? replaced : []
          return (
            <Card>
              <CardContent>
                {shown.length + shownReplaced.length
                  ? <SwitchTimeline key={`${slot}/${reason}`} events={shown} replaced={shownReplaced} names={{ servers, sources: view.data?.sources ?? [], list }} slots={slots} ruleLists={view.data?.ruleLists ?? []} limit={25} />
                  : <NoMatch onClear={() => { slotFilter.current?.focus(); setSlot(ALL); setReason(ALL) }} />}
              </CardContent>
            </Card>
          )
        }}
      </Loaded>
    </>
  )
}
