import { useRef, useState } from "react"
import { HistoryIcon } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { EmptyState, Loaded, NoMatch, Toolbar, useRead } from "@/components/page"
import { Quiet, SlotDot } from "@/components/status"
import { ReasonMark, SwitchTimeline, TimelineWaiting } from "@/components/switch-timeline"
import { useKeptInAddress, useOpenedWith } from "@/lib/address"
import { REASON_WORDS } from "@/lib/format"
import { t } from "@/lib/i18n"
import { serversRead, switchesRead, useReplaced, useServerIndex, useSwitches, useView } from "@/lib/queries"
import type { SwitchReason } from "@/lib/schema"
import { slotName } from "@/lib/slots"

// "all" is a valid group or connection ID. The star cannot be an ID or a reason.
const ALL = "*"
/** A filter's select, 32px tall under a finger as the toolbar's fields are. */
const FILTER = "min-w-28 max-w-full"
/** The search params the filters are kept in. */
const CLIENT = "client"
const GROUP = "group"
const REASON = "reason"

export function EventsPage() {
  const switches = useSwitches()
  const replaced = useReplaced().data ?? []
  const view = useView()
  const servers = useServerIndex()
  /* Once the server list's read has failed, each server a move names is its failed mark, never "Unknown server". */
  const list = useRead(serversRead)
  /* Drop a saved filter only after we know the item is gone. */
  const opened = useOpenedWith()
  const [slot, setSlot] = useState(() => opened(CLIENT) ?? ALL)
  const [group, setGroup] = useState(() => opened(GROUP) ?? ALL)
  const [reason, setReason] = useState(() => { const r = opened(REASON); return r !== null && Object.hasOwn(REASON_WORDS, r) ? r : ALL })
  useKeptInAddress({ [CLIENT]: slot === ALL ? null : slot, [GROUP]: group === ALL ? null : group, [REASON]: reason === ALL ? null : reason })
  /* Clear goes with the empty result it clears, so it hands the keys to the first filter. */
  const slotFilter = useRef<HTMLButtonElement>(null)
  const slots = view.data?.slots ?? []
  const groups = view.data?.groups ?? []
  if (group !== ALL && view.data && !groups.some((g) => g.id === group)) setGroup(ALL)
  if (slot !== ALL && view.data && !slots.some((s) => s.id === slot)) setSlot(ALL)
  /* With nothing to filter the selects leave. */
  const none = switches.data?.length === 0 && replaced.length === 0
  return (
    <>
      {!none && (
        <Toolbar>
          <Select value={slot} onValueChange={setSlot}>
            <SelectTrigger ref={slotFilter} aria-label={t("connections.title")} className={FILTER}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("connections.all")}</SelectItem>
              {slots.map((s) => <SelectItem key={s.id} value={s.id}><SlotDot slot={s} servers={servers} decorative />{slotName(s)}</SelectItem>)}
            </SelectContent>
          </Select>
          {groups.length > 0 && (
            <Select value={group} onValueChange={setGroup}>
              <SelectTrigger aria-label={t("nav.groups")} className={FILTER}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t("events.groupAll")}</SelectItem>
                {groups.map((g) => <SelectItem key={g.id} value={g.id}>{g.name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <Select value={reason} onValueChange={setReason}>
            <SelectTrigger aria-label={t("events.reason")} className={FILTER}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t("events.reasonAll")}</SelectItem>
              {(Object.entries(REASON_WORDS) as [SwitchReason, string][]).map(([k, words]) => <SelectItem key={k} value={k}><ReasonMark reason={k} />{words}</SelectItem>)}
            </SelectContent>
          </Select>
        </Toolbar>
      )}
      <Loaded query={switchesRead} skeleton={<Card><CardContent><TimelineWaiting /></CardContent></Card>}>
        {(events) => {
          if (none) return <EmptyState icon={<HistoryIcon />} title={t("events.noneTitle")}><Quiet>{t("events.noneDesc")}</Quiet></EmptyState>
          /* The owner at the time identifies a group's switch, even if the moved connections have since changed exits. */
          const shown = events.filter((e) =>
            (slot === ALL || e.slots.some((id) => id === slot)) &&
            (group === ALL || (e.owner.kind === "group" && e.owner.group === group)) &&
            (reason === ALL || e.reason === reason))

          /* A replaced server has no owner, connection or reason, so any filter hides it. */
          const shownReplaced = slot === ALL && group === ALL && reason === ALL ? replaced : []
          return (
            <Card>
              <CardContent>
                {shown.length + shownReplaced.length
                  ? <SwitchTimeline key={`${slot}/${group}/${reason}`} events={shown} replaced={shownReplaced} names={{ servers, sources: view.data?.sources ?? [], list }} view={view.data} limit={25} />
                  : <NoMatch onClear={() => { slotFilter.current?.focus(); setSlot(ALL); setGroup(ALL); setReason(ALL) }} />}
              </CardContent>
            </Card>
          )
        }}
      </Loaded>
    </>
  )
}
