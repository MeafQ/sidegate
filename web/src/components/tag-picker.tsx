import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ArrowRightIcon, BanIcon, ChevronDownIcon, GlobeIcon, InfoIcon, RotateCcwIcon, SearchIcon, ShieldIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { Rows } from "@/components/card"
import { Quiet, Toned } from "@/components/status"
import { api, ApiError, errorWords } from "@/lib/api"
import { counted } from "@/lib/format"
import { bucketCount, bucketLabel, leftOut, selectable, selectableBuckets } from "@/lib/rule-profile"
import { filterTags, pickedEntries, tagEntries, tagKey, tagUnit, toggled, withShown } from "@/lib/rule-tags"
import { MAX_SELECTED_TAGS, type ProfileAction, type ProfileBucket, type ProfileBucketInfo, type ProfileInspection, type RuleListBundle, type RuleListId, type RuleListInspection } from "@/lib/schema"
import { cn } from "@/lib/utils"

/** What an inspection reads: a URL the owner typed, or a stored list's, whose URL the page never sends. */
export type InspectTarget = { url: string } | { listId: RuleListId }

/** An inspection as the dialog shows it: none asked, one out, its failure in words, or what the URL holds. */
export type Inspection =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "failed"; words: string }
  | { kind: "read"; found: RuleListInspection }

const IDLE: Inspection = { kind: "idle" }
const RUNNING: Inspection = { kind: "running" }
/** A typed URL is read once the typing stops for this long, and a URL typed on cancels the read out. */
const SETTLE_MS = 400

/** What `target` holds, read once per run: a run begins with each new target and each Retry, and shows nothing of an earlier run's,
 * even one of the same target. A new run aborts the read of the last. `onRead` hears what each run read, once, as it lands. */
export function useInspection(target: InspectTarget | null, onRead?: (found: RuleListInspection) => void): { inspection: Inspection; retry: () => void } {
  const key = target === null ? null : JSON.stringify(target)
  const [run, setRun] = useState(0)
  const [ranFor, setRanFor] = useState(key)
  if (ranFor !== key) {
    setRanFor(key)
    setRun((n) => n + 1)
  }
  const [result, setResult] = useState<{ run: number; inspection: Inspection } | null>(null)
  const heard = useRef(onRead)
  useEffect(() => { heard.current = onRead })
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    const asked = JSON.parse(key) as InspectTarget
    const timer = setTimeout(() => {
      api.inspectRuleList(asked, controller.signal).then(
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
  const inspection = key === null ? IDLE : result?.run === run ? result.inspection : RUNNING
  return { inspection, retry: () => setRun((n) => n + 1) }
}

/** The bundle an inspection found, or null for one list, a profile or none read. */
export const bundleOf = (inspection: Inspection): RuleListBundle | null =>
  (inspection.kind === "read" && (inspection.found.format === "geosite" || inspection.found.format === "geoip") ? inspection.found : null)

/** The routing profile an inspection found, or null. */
export const profileOf = (inspection: Inspection): ProfileInspection | null =>
  (inspection.kind === "read" && inspection.found.format === "profile" ? inspection.found.profile : null)

/** An inspection that isn't a bundle's tags: its spinner, or its failure and Retry. */
export function InspectStatus({ inspection, onRetry }: { inspection: Inspection; onRetry: () => void }) {
  if (inspection.kind === "running") {
    return (
      <span role="status" className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
        <Spinner role={undefined} aria-label={undefined} aria-hidden className="size-3.5" />Inspecting…
      </span>
    )
  }
  if (inspection.kind !== "failed") return null
  return (
    <span role="alert" className="flex flex-wrap items-center gap-2 text-xs">
      <Toned tone="bad" className="whitespace-normal">Couldn't read the URL: {inspection.words}</Toned>
      <Button size="sm" variant="outline" onClick={onRetry}><RotateCcwIcon />Retry</Button>
    </span>
  )
}

/** Rows drawn at once. A bundle holds over a thousand tags; past this many the filter finds the rest. */
const ROWS = 400

const figure = (n: number) => n.toLocaleString("en-US")

/** A bundle's tags to pick from: a filter over a list that scrolls, the picked ones above it as chips to take off, and what they add
 * up to. `picked` holds tag keys. At most MAX_SELECTED_TAGS are picked, and at that many the rest can't be ticked. */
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
      <div className="flex items-center gap-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon><SearchIcon /></InputGroupAddon>
          <InputGroupInput id={`${id}-filter`} placeholder={`Filter ${figure(bundle.tags.length)} tags…`} value={filter} autoComplete="off" spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
          {filter !== "" && <InputGroupAddon align="inline-end"><InputGroupButton size="icon-xs" aria-label="Clear filter" onClick={() => setFilter("")}><XIcon /></InputGroupButton></InputGroupAddon>}
        </InputGroup>
        <Button size="sm" variant="ghost" disabled={disabled || !canAddShown} onClick={() => onChange(withShown(picked, shown))}>{filter.trim() === "" ? "Select all" : "Select shown"}</Button>
        <Button size="sm" variant="ghost" disabled={disabled || picked.length === 0} onClick={() => onChange([])}>Clear</Button>
      </div>
      <div role="group" aria-label="Tags" className="max-h-60 overflow-y-auto rounded-md border">
        {shown.length === 0 ? <Quiet className="block px-3 py-2 text-xs">No tag matches</Quiet> : shown.slice(0, ROWS).map((tag) => {
          const key = tagKey(tag.name)
          const on = keys.has(key)
          const off = disabled || (full && !on)
          return (
            <label key={tag.name} className={cn("hover:bg-muted/60 flex w-full cursor-pointer items-center gap-2.5 px-3 py-1.5 text-xs/relaxed", off && "cursor-not-allowed opacity-60 hover:bg-transparent")}
              title={tag.skipped > 0 ? `${figure(tag.skipped)} skipped (keywords, regular expressions or IPv6)` : undefined}>
              <Checkbox checked={on} disabled={off} onCheckedChange={(checked) => onChange(toggled(picked, tag.name, checked === true))} />
              <span className="min-w-0 flex-1 truncate font-mono">{tag.name}</span>
              <Quiet className="shrink-0 tabular-nums">{figure(tagEntries(bundle.format, tag))}</Quiet>
            </label>
          )
        })}
        {shown.length > ROWS && <Quiet className="block border-t px-3 py-1.5 text-xs">{figure(shown.length - ROWS)} more · filter to find them</Quiet>}
      </div>
      {full && <Toned tone="warn" className="text-xs">At most {MAX_SELECTED_TAGS} tags per list</Toned>}
    </div>
  )
}

// ───── a routing profile's buckets ─────

/** Where a bucket's traffic goes: Block, Direct, or the Exit a proxied one is sent to, "Proxy" until one is picked. */
function ActionBadge({ action, proxy }: { action: ProfileAction; proxy: string | null }) {
  const [icon, words, tone] = action === "block" ? [<BanIcon key="i" />, "Block", "text-destructive border-destructive/30"]
    : action === "direct" ? [<GlobeIcon key="i" />, "Direct", "text-muted-foreground"]
    : [<ShieldIcon key="i" />, proxy ?? "Proxy", "text-foreground"]
  return (
    <span data-slot="bucket-action" className={cn("inline-flex h-5 max-w-36 min-w-0 items-center gap-1 justify-self-start rounded-md border px-1.5 text-[11px] font-medium [&>svg]:size-3 [&>svg]:shrink-0", tone)} title={words}>
      {icon}<span className="truncate">{words}</span>
    </span>
  )
}

/** The columns every bucket row shares, so its count, arrow and action line up whatever its words: a box, the bucket, its count, →,
 * and where it goes. */
const BUCKET_GRID = "grid grid-cols-[auto_minmax(0,1fr)_auto_auto_minmax(4.5rem,auto)] items-center"
const BUCKET_ROW = "col-span-full grid grid-cols-subgrid items-center gap-x-2.5 px-3 py-1.5 text-xs/relaxed"

/** One bucket: `control` ticks it, and a bucket whose bundle lacks a tag says which, and can't be picked. */
function BucketRow({ id, info, control, proxy, off }: { id: string; info: ProfileBucketInfo; control: ReactNode; proxy: string | null; off: boolean }) {
  return (
    <label data-bucket={info.bucket} className={cn(BUCKET_ROW, "hover:bg-muted/60 cursor-pointer", off && "cursor-not-allowed opacity-60 hover:bg-transparent")}>
      {control}
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{bucketLabel(info.bucket)}</span>
        {info.missing.length > 0 && <Toned tone="warn" className="text-[11px] whitespace-normal [overflow-wrap:anywhere]"><span id={`${id}-${info.bucket}-missing`}>Missing: {info.missing.join(", ")}</span></Toned>}
      </span>
      <Quiet className="text-right tabular-nums">{bucketCount(info)}</Quiet>
      <ArrowRightIcon aria-hidden data-slot="bucket-arrow" className="text-muted-foreground/60 size-3.5" />
      <ActionBadge action={info.action} proxy={proxy} />
    </label>
  )
}

/** A box that is checked, clear or, for some of a set, mixed: a bar in place of its tick. */
const MIXED = "data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:[&_svg]:hidden data-[state=indeterminate]:before:h-0.5 data-[state=indeterminate]:before:w-2 data-[state=indeterminate]:before:rounded-full data-[state=indeterminate]:before:bg-primary-foreground data-[state=indeterminate]:before:content-['']"

/** What an import leaves out of the picked buckets, a row that opens on each count: the entries no list can hold, and the profile's
 * fields never applied. Nothing, while it leaves nothing out. */
function LeftOut({ id, profile, picked }: { id: string; profile: ProfileInspection; picked: readonly ProfileBucket[] }) {
  const [open, setOpen] = useState(false)
  const { skipped, ignored, buckets } = leftOut(profile, picked)
  if (skipped === 0 && ignored.length === 0) return null
  const words = [skipped > 0 && `${figure(skipped)} ${skipped === 1 ? "entry" : "entries"} skipped`, ignored.length > 0 && `${counted(ignored.length, "setting")} ignored`].filter(Boolean).join(" · ")
  return (
    <div className="border-t">
      <button type="button" aria-expanded={open} aria-controls={`${id}-left-out`} onClick={() => setOpen((o) => !o)}
        className="text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-ring/50 flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs/relaxed outline-none focus-visible:ring-[3px] focus-visible:ring-inset">
        <InfoIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">{words}</span>
        <ChevronDownIcon aria-hidden className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div id={`${id}-left-out`} className="bg-muted/25 flex flex-col gap-1.5 border-t px-3 py-2 text-xs/relaxed">
          <Rows className="gap-x-4" lines={[
            ...buckets.map((b) => ({ name: bucketLabel(b.bucket), words: `${figure(b.skipped)} skipped` })),
            ...(ignored.length > 0 ? [{ name: "Ignored", words: ignored.join(", ") }] : []),
          ]} />
          <Quiet>{skipped > 0 && "Keywords, regular expressions, IPv6 and entries of the other kind aren't matched. "}{ignored.length > 0 && "Only the six lists and their order are applied."}</Quiet>
        </div>
      )}
    </div>
  )
}

/** A routing profile's buckets to import, each a list: a box on each, a box for them all, and what the import leaves out. A bucket whose
 * bundle lacks a tag can't be ticked. `proxy` names the Exit proxied buckets go to, null until one is picked. */
export function ProfilePicker({ id, profile, title, picked, disabled, proxy, onChange }: {
  id: string; profile: ProfileInspection; title: string; picked: readonly ProfileBucket[]; disabled: boolean; proxy: string | null; onChange: (picked: ProfileBucket[]) => void
}) {
  const all = selectableBuckets(profile)
  const every = all.length > 0 && all.every((b) => picked.includes(b))
  const tick = (bucket: ProfileBucket, on: boolean) => onChange(all.filter((b) => (b === bucket ? on : picked.includes(b))))
  return (
    <div className="flex flex-col gap-2" data-slot="profile-picker">
      <div className="flex items-baseline justify-between gap-2">
        <span id={`${id}-label`} className="min-w-0 truncate text-sm font-medium">Found {counted(profile.buckets.length, "list")} in {title}</span>
        <span aria-live="polite" className="text-muted-foreground shrink-0 text-xs tabular-nums">{picked.length === 0 ? "Pick at least one" : `${picked.length} selected`}</span>
      </div>
      <div className="overflow-hidden rounded-md border">
        <div role="group" aria-labelledby={`${id}-label`} className={cn(BUCKET_GRID, "max-h-72 divide-y overflow-y-auto")}>
          <label className={cn(BUCKET_ROW, "bg-muted/30 hover:bg-muted/60 cursor-pointer font-medium", (disabled || all.length === 0) && "cursor-not-allowed opacity-60 hover:bg-transparent")}>
            <Checkbox aria-label="Select all" className={MIXED} checked={every ? true : picked.length > 0 ? "indeterminate" : false} disabled={disabled || all.length === 0}
              onCheckedChange={() => onChange(every ? [] : all)} />
            <span className="col-span-4">Select all</span>
          </label>
          {profile.buckets.map((info) => {
            const off = disabled || !selectable(info)
            return (
              <BucketRow key={info.bucket} id={id} info={info} proxy={proxy} off={off}
                control={<Checkbox aria-label={bucketLabel(info.bucket)} aria-describedby={info.missing.length > 0 ? `${id}-${info.bucket}-missing` : undefined} checked={picked.includes(info.bucket)} disabled={off}
                  onCheckedChange={(checked) => tick(info.bucket, checked === true)} />} />
            )
          })}
        </div>
        <LeftOut id={id} profile={profile} picked={picked} />
      </div>
    </div>
  )
}

/** The one bucket of a routing profile a stored list tracks, picked as a radio's. */
export function BucketPicker({ id, profile, picked, disabled, onChange }: { id: string; profile: ProfileInspection; picked: ProfileBucket | null; disabled: boolean; onChange: (bucket: ProfileBucket) => void }) {
  const title = profile.name.trim() || "this profile"
  return (
    <div className="flex flex-col gap-2" data-slot="bucket-picker">
      <div className="flex items-baseline justify-between gap-2">
        <span id={`${id}-label`} className="min-w-0 truncate text-sm font-medium">Bucket</span>
        <Quiet className="shrink-0 text-xs">{picked === null ? "Pick one" : `${counted(profile.buckets.length, "list")} in ${title}`}</Quiet>
      </div>
      <div role="radiogroup" aria-labelledby={`${id}-label`} className={cn(BUCKET_GRID, "max-h-60 divide-y overflow-y-auto rounded-md border")}>
        {profile.buckets.map((info) => {
          const off = disabled || !selectable(info)
          return (
            <BucketRow key={info.bucket} id={id} info={info} proxy={null} off={off}
              control={<input type="radio" name={`${id}-bucket`} aria-label={bucketLabel(info.bucket)} className="accent-primary size-4" checked={picked === info.bucket} disabled={off} onChange={() => onChange(info.bucket)} />} />
          )
        })}
      </div>
    </div>
  )
}
