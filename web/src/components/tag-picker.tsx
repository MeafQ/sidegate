import { useEffect, useMemo, useRef, useState } from "react"
import { XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { FieldLabel } from "@/components/ui/field"
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { Spinner } from "@/components/ui/spinner"
import { RetryButton } from "@/components/commit"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { api, ApiError, errorWords } from "@/lib/api"
import { filterTags, pickedEntries, shownFit, tagEntries, tagKey, tagUnit, toggled, withShown } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type ProfileInspection, type RuleListBundle, type RuleSourceId, type RuleSourceInspection, type RuleSourceRead } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What an inspection reads: a URL the owner typed, or a stored source's, whose URL the page never sends. */
export type InspectTarget = { url: string } | { sourceId: RuleSourceId }

/** An inspection as the dialog shows it: none asked, one out, its failure in words, or what the URL holds. A run that is a Retry of
 * a failure keeps that failure's words, `retrying`, so the failure stays on screen, its Retry spinning, until the run lands. */
export type Inspection =
  | { kind: "idle" }
  | { kind: "running"; retrying: string | null }
  | { kind: "failed"; words: string }
  | { kind: "read"; found: RuleSourceInspection }

const IDLE: Inspection = { kind: "idle" }
/** A typed URL is read once the typing stops for this long, and a URL typed on cancels the read out. */
const SETTLE_MS = 400

/** What `target` holds, read once per run: a run begins with each new target and each Retry, and shows nothing of an earlier run's,
 * even one of the same target, but a failure's words while its Retry runs. A new run aborts the read of the last. `onRead` hears what
 * each run read, once, as it lands. */
export function useInspection(target: InspectTarget | null, onRead?: (found: RuleSourceInspection) => void): { inspection: Inspection; retry: () => void } {
  const key = target === null ? null : JSON.stringify(target)
  const [run, setRun] = useState(0)
  const [ranFor, setRanFor] = useState(key)
  if (ranFor !== key) {
    setRanFor(key)
    setRun((n) => n + 1)
  }
  const [result, setResult] = useState<{ run: number; inspection: Inspection } | null>(null)
  /* The failure a Retry's run is for, which a new target's run is not. */
  const [retried, setRetried] = useState<{ run: number; words: string } | null>(null)
  const heard = useRef(onRead)
  useEffect(() => { heard.current = onRead })
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    const asked = JSON.parse(key) as InspectTarget
    const timer = setTimeout(() => {
      api.inspectRuleSource(asked, controller.signal).then(
        (found) => {
          if (controller.signal.aborted) return
          setResult({ run, inspection: { kind: "read", found } })
          heard.current?.(found)
        },
        (error: unknown) => {
          if (controller.signal.aborted) return
          setResult({ run, inspection: { kind: "failed", words: error instanceof ApiError ? errorWords(error) : "Inspect failed" } })
        },
      )
    }, "url" in asked ? SETTLE_MS : 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, run])
  const inspection: Inspection = key === null ? IDLE : result?.run === run ? result.inspection : { kind: "running", retrying: retried?.run === run ? retried.words : null }
  const retry = () => {
    setRetried(inspection.kind === "failed" ? { run: run + 1, words: inspection.words } : null)
    setRun(run + 1)
  }
  return { inspection, retry }
}

/** What an inspection read of the URL, or null while none is read, or the URL is a stored source's already. */
export const readOf = (inspection: Inspection): RuleSourceRead | null => (inspection.kind === "read" && inspection.found.kind === "inspection" ? inspection.found : null)

/** The stored source that reads the URL already, or null. */
export const existingOf = (inspection: Inspection) => (inspection.kind === "read" && inspection.found.kind === "existing" ? inspection.found : null)

/** The bundle an inspection found, or null for one list, a profile or none read. */
export const bundleOf = (inspection: Inspection): RuleListBundle | null => {
  const read = readOf(inspection)
  return read !== null && (read.format === "geosite" || read.format === "geoip") ? read : null
}

/** The routing profile an inspection found, or null. */
export const profileOf = (inspection: Inspection): ProfileInspection | null => {
  const read = readOf(inspection)
  return read?.format === "profile" ? read.profile : null
}

/** The failure an inspection shows: its own, or the one its Retry is out for. */
export const inspectFailure = (inspection: Inspection): string | null =>
  inspection.kind === "failed" ? inspection.words : inspection.kind === "running" ? inspection.retrying : null

/** An inspection out with no failure to keep on screen: its spinner and Inspecting…. */
export const Inspecting = ({ className }: { className?: string }) => (
  <span role="status" className={cn("text-muted-foreground inline-flex items-center gap-1.5 text-xs", className)}>
    <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />Inspecting…
  </span>
)

/** An inspection that isn't a bundle's tags: its spinner, or its failure and Retry, which stays, its Retry spinning, while it runs. */
export function InspectStatus({ inspection, onRetry }: { inspection: Inspection; onRetry: () => void }) {
  const failed = inspectFailure(inspection)
  if (failed === null) return inspection.kind === "running" ? <Inspecting /> : null
  return (
    <span role="alert" className="flex flex-wrap items-center gap-2 text-xs">
      <Toned tone="bad" className="whitespace-normal">Couldn't read the URL: {failed}</Toned>
      <RetryButton busy={inspection.kind === "running"} onClick={onRetry} />
    </span>
  )
}

/** Rows drawn at once. A bundle holds over a thousand tags; past this many the filter finds the rest. */
const ROWS = 400

const figure = (n: number) => n.toLocaleString("en-US")

/** A bundle's tags to pick from: a filter over a list that scrolls, the picked ones above it as chips to take off, and what they add
 * up to. `picked` holds tag keys. At most MAX_SELECTED_TAGS are picked, and at that many the rest can't be ticked; Select all stands
 * only while every tag shown fits, so it never picks some of them cut off at the cap. */
export function TagPicker({ id, bundle, picked, disabled, onChange }: { id: string; bundle: RuleListBundle; picked: readonly string[]; disabled: boolean; onChange: (picked: string[]) => void }) {
  const [filter, setFilter] = useState("")
  const shown = useMemo(() => filterTags(bundle.tags, filter), [bundle.tags, filter])
  const unit = tagUnit(bundle.format)
  const full = picked.length >= MAX_SELECTED_TAGS
  const keys = new Set(picked)
  const canAddShown = !full && shown.some((t) => !keys.has(tagKey(t.name)))
  const total = pickedEntries(bundle, picked)
  return (
    <div className="flex flex-col gap-2" data-slot="tag-picker">
      <div className="flex items-baseline justify-between gap-2">
        <FieldLabel htmlFor={`${id}-filter`}>Tags</FieldLabel>
        <span aria-live="polite" className="text-muted-foreground text-xs tabular-nums">
          {picked.length === 0 ? "Pick at least one" : `${picked.length} selected → 1 list · ${figure(total)} ${total === 1 ? unit.one : unit.many}`}
        </span>
      </div>
      {picked.length > 0 && (
        <ul aria-label="Picked tags" className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
          {picked.map((tag) => (
            <li key={tag} className="bg-secondary text-secondary-foreground inline-flex h-6 max-w-full items-center gap-0.5 rounded-md pr-0.5 pl-2 font-mono text-xs">
              <span className="truncate">{tag}</span>
              <Button size="icon-xs" variant="ghost" aria-label={`Remove ${tag}`} disabled={disabled} onClick={() => onChange(toggled(picked, tag, false))}><XIcon /></Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SearchField id={`${id}-filter`} value={filter} onValueChange={setFilter} placeholder={`Filter ${figure(bundle.tags.length)} tags…`} clearLabel="Clear filter" className="min-w-48 flex-1" />
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {shownFit(picked, shown) && <Button size="sm" variant="ghost" disabled={disabled || !canAddShown} onClick={() => onChange(withShown(picked, shown))}>{filter.trim() === "" ? "Select all" : "Select shown"}</Button>}
          <Button size="sm" variant="ghost" disabled={disabled || picked.length === 0} onClick={() => onChange([])}>Clear</Button>
        </span>
      </div>
      <ItemGroup role="group" aria-label="Tags" className="max-h-60 overflow-y-auto rounded-md border">
        {shown.length === 0 ? <Quiet className="block px-3 py-2 text-xs">No tag matches</Quiet> : shown.slice(0, ROWS).map((tag) => {
          const key = tagKey(tag.name)
          const on = keys.has(key)
          const off = disabled || (full && !on)
          return (
            <Item key={tag.name} asChild size="xs" data-disabled={off || undefined} className="px-3 py-1.5">
              <label title={tag.skipped > 0 ? `${figure(tag.skipped)} skipped (keywords, regular expressions or IPv6)` : undefined}>
                <ItemMedia><Checkbox checked={on} disabled={off} onCheckedChange={(checked) => onChange(toggled(picked, tag.name, checked === true))} /></ItemMedia>
                <ItemContent><ItemTitle className="font-normal"><span className="truncate font-mono">{tag.name}</span></ItemTitle></ItemContent>
                <ItemContent><Quiet>{figure(tagEntries(bundle.format, tag))}</Quiet></ItemContent>
              </label>
            </Item>
          )
        })}
        {shown.length > ROWS && <Quiet className="block px-3 py-1.5 text-xs">{figure(shown.length - ROWS)} more · filter to find them</Quiet>}
      </ItemGroup>
      {full && <Toned tone="warn" className="text-xs">At most {MAX_SELECTED_TAGS} tags per list</Toned>}
    </div>
  )
}
