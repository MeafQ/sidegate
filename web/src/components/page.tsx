/* A page's frame: how it reads (`useRead`, `Loaded`, and a read that failed, `ReadFailed`, `RetryRead`, `Unread`, `Cross`), its
 * empty list (`EmptyState`, `NoMatch`), a Settings card's heading (`CardHeading`), its toolbar and its spacing.
 *
 * Slots: a failed read is [mark] [reason] [Retry] once, for its section; a one-fact slot of it a quiet `—`; a toolbar is [search]
 * [filters] [end action].
 * Variant predicate: a failed read's `place`, a page's own row, a table's `row` or a kept `frame`; a read that fails while older
 * data shows is `stale`, shown over what it dims.
 * Worst-case fit: a failure's reason wraps before its Retry; a toolbar wraps its controls, under a finger its own fields 32px tall. */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { hashKey, QueryCache, useQuery, useQueryClient, type QueryKey, type UseQueryOptions } from "@tanstack/react-query"
import { RotateCcwIcon, type LucideIcon } from "lucide-react"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { CardTitle } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ActionCard, Fact } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { FaultIcon, Quiet, TONE_TEXT } from "@/components/status"
import { ApiError, errorWords } from "@/lib/api"
import { httpStatus, timeoutWords } from "@/lib/format"
import { t } from "@/lib/i18n"
import { isLost } from "@/lib/page-code"
import type { Tone } from "@/lib/troubles"
import { focusLost, focusQuietly, usable, useHoldsKeys } from "@/lib/focus"
import { cn } from "@/lib/utils"

/** The space between blocks on every page, the shell's top inset (`--page-y`). Rows in a list and a toolbar above its table sit closer. */
export const BLOCK_GAP = "gap-(--page-y)"

/** A page heading's stack: its row, then what it says under it, as a group's routes or a route's facts. Under a finger the
 * heading's controls reach 8px past their line (`tap`), so what is under it stands that far below. */
export const HEADING_STACK = "flex min-w-0 flex-col gap-1 pointer-coarse:gap-2.5"

/** A Settings card's name, led by its icon: muted, or in the `tone` of what the card reports beside or under it in words. */
export function CardHeading({ icon: Icon, tone = "text-muted-foreground", children }: { icon: LucideIcon; tone?: string | undefined; children: ReactNode }) {
  return (
    <div className="flex min-h-6 min-w-0 items-center gap-2">
      <Icon aria-hidden className={cn("size-4 shrink-0", tone)} />
      <CardTitle>{children}</CardTitle>
    </div>
  )
}

/** A list page's first row: its filters, exactly as tall as their controls. */
export function Toolbar({ className, ...props }: ComponentProps<"div">) {
  return <div {...props} className={cn("flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 gap-y-rows", className)} />
}

/** A daemon refusal uses its localized reason. Other failures show Timeout, the HTTP status or the need
 * to reload an outdated page. Unexpected errors are logged by ReadFailed. */
export function failedWords(error: unknown): string {
  if (!(error instanceof ApiError)) return t("page.failedToLoad")
  if (error.kind === "mismatch") return t("page.pageOutOfDate")
  if (error.reason !== null) return errorWords(error)
  return error.kind === "network" ? timeoutWords() : httpStatus(error.status)
}

/** Which place's Retry was pressed for a failed read, by the error it answers, so one read's other Retries know it wasn't theirs. */
const pressedAt = new WeakMap<object, string>()

/** Retry for a read: neutral, and Pending while the retry is out. A read whose failure stands in more than one place has a Retry
 * in each; the one pressed spins and the others wait at half strength, all keeping the keys, so one press shows one spinner.
 * `place` names where it stands. An answer that doesn't fit the page's schema means the page is older or newer than the daemon, and
 * code that didn't load may be gone from it or, in WebKit, never asked for again, so the one fix of both is Reload, which fetches the
 * page the daemon serves. */
export function RetryRead({ error, retry, retrying, place }: { error: unknown; retry: () => void; retrying: boolean; place: string }) {
  const stale = isLost(error) || (error instanceof ApiError && error.kind === "mismatch")
  const key = typeof error === "object" && error !== null ? error : null
  const pressed = key && pressedAt.get(key)
  const spinning = retrying && (!pressed || pressed === place)
  const press = () => { if (key) pressedAt.set(key, place); retry() }
  return (
    <BusyButton size="sm" variant="outline" className="shrink-0" busy={retrying} spinning={spinning} icon={<RotateCcwIcon />} onClick={stale ? () => window.location.reload() : press}>
      {stale ? t("page.reload") : t("commit.retry")}
    </BusyButton>
  )
}

/** A read that failed, where its value would have stood: the muted mark, the reason muted, and Retry. No red, since red and amber
 * belong to dots, bars and the week. A page's read is a muted row of its own; in a `row` of something drawn, as a table's line,
 * Retry stands at the row's right end; inside a `frame` that is kept, as a chart's, the three stand on one centred line. `what`
 * leads the reason where the place doesn't say what was read. It is `data-read-failed`, which a page dimmed while the gateway is
 * unreachable leaves at full strength. */
export function ReadFailed({ what, error, retry, retrying, place = "page" }: { what?: string | undefined; error: unknown; retry: () => void; retrying: boolean; place?: "page" | "row" | "frame" | "empty" }) {
  const here = useId()
  const known = error instanceof ApiError
  useEffect(() => { if (!known) console.error(error) }, [error, known])
  const words = what === undefined ? failedWords(error) : `${what}: ${failedWords(error)}`
  const retryable = !(error instanceof ApiError && error.reason !== null && error.status < 500 && error.reason !== "catalogueChanged")
  if (place === "empty") {
    return (
      <Empty role="alert" data-read-failed className="flex-none gap-2.5 border-0 px-4 py-6">
        <EmptyHeader>
          <EmptyMedia className="text-muted-foreground mb-0"><FaultIcon tone="bad" muted /></EmptyMedia>
          <EmptyTitle className="text-muted-foreground text-xs/relaxed font-normal">{words}</EmptyTitle>
        </EmptyHeader>
        {retryable && (
          <EmptyContent>
            <RetryRead error={error} retry={retry} retrying={retrying} place={here} />
          </EmptyContent>
        )}
      </Empty>
    )
  }
  if (place !== "page") {
    return (
      <span role="alert" data-read-failed className={cn("text-muted-foreground flex items-center gap-2", place === "row" && "w-full")}>
        <FaultIcon tone="bad" muted /><span className={cn(place === "row" && "min-w-0 flex-1")}>{words}</span>{retryable && <RetryRead error={error} retry={retry} retrying={retrying} place={here} />}
      </span>
    )
  }
  return (
    <Alert data-read-failed className="bg-muted/50 text-muted-foreground flex min-h-10 items-center gap-2 py-1.5 pr-1.5 *:[svg]:translate-y-0">
      <FaultIcon tone="bad" muted />
      <span className="min-w-0 flex-1">{words}</span>
      {retryable && <RetryRead error={error} retry={retry} retrying={retrying} place={here} />}
    </Alert>
  )
}

/** What failed where its place is one fact wide: the muted cross there, a button whose card, opened on a click, is one line, the
 * reason muted, with its fix, `action`, on it. With no fix on the page it is a plain card, opened as any fact's. What names the place, as
 * the week's "7d", stands before the cross, and `markClassName` gives the cross the room its value would have taken, so nothing
 * moves. A failure that is a trouble of its own, as an interrupted update, takes its `tone`'s mark and colour instead. */
export function Cross({ what, words, tone, action, className, markClassName, children }: { what: string; words: string; tone?: Tone; action?: ReactNode; className?: string; markClassName?: string; children?: ReactNode }) {
  const heard = `${what}: ${words}`
  const shared = { lines: [{ words, drawn: <Quiet>{words}</Quiet> }], className: cn("text-muted-foreground min-w-7 items-center justify-center", tone && TONE_TEXT[tone], className) }
  const mark = <>{children}<span className={cn("flex items-center", markClassName)}><FaultIcon tone={tone ?? "bad"} muted={tone === undefined} /></span></>
  return action === undefined ? <Fact {...shared} heard={heard} cue="box">{mark}</Fact> : <ActionCard {...shared} label={heard} action={action}>{mark}</ActionCard>
}

/** A one-fact slot whose read failed: a quiet dash where its value would stand, and `words` for a screen reader. The failure's
 * reason and Retry stand once, in its section's `ReadFailed`, or the shell's banner while the gateway is unreachable. */
export function Unread({ words, className }: { words: string; className?: string }) {
  return <Quiet className={className}><span aria-hidden>—</span><span className="sr-only">{words}</span></Quiet>
}

/** A read that failed, with its reason, and whether its Retry is out. */
export type FailedRead = { error: unknown; retry: () => void; retrying: boolean }

/** A read as the page shows it: waiting for its first answer; failed with nothing to show, a retry of it included; or read, with
 * `stale` the failure of a later read while what it shows is older. */
export type Read<T> = { state: "waiting" } | ({ state: "failed" } & FailedRead) | { state: "read"; data: T; stale: FailedRead | null }

/** Each cached query's last failure, as the cache settles it, whoever reads it then or none. A retry puts a query with nothing to
 * show back to pending and drops its error, so the reason is kept here, with the query and not with one place that shows it: while
 * the retry is out every place shows the failed form, its Retry Pending, a place that mounts meanwhile too. A read that lands drops
 * it, and a new key is a new query. */
const lastFailure = new WeakMap<object, unknown>()

/** The page's query cache, which keeps each query's last failure. */
export const pageQueryCache = () => new QueryCache({
  onError: (error, query) => { lastFailure.set(query, error) },
  onSuccess: (_, query) => { lastFailure.delete(query) },
})

export function useRead<T, K extends QueryKey>(options: UseQueryOptions<T, Error, T, K>): Read<T> {
  const query = useQuery(options)
  const cached = useQueryClient().getQueryCache().get(hashKey(options.queryKey))
  const [retrying, setRetrying] = useState(false)
  const retry = () => {
    flushSync(() => setRetrying(true))
    void query.refetch().finally(() => setRetrying(false))
  }
  const busy = query.isFetching || retrying
  const failed = query.isError ? { error: query.error, retry, retrying: busy } : null
  if (query.data !== undefined) return { state: "read", data: query.data, stale: failed }
  if (failed) return { state: "failed", ...failed }
  const last = cached && lastFailure.get(cached)
  if (last !== undefined && busy) return { state: "failed", error: last, retry, retrying: true }
  return { state: "waiting" }
}

/** The failure a read shows: its own with nothing to show, or a later read's over what it shows. */
export const failureOf = (read: Read<unknown>): FailedRead | null => (read.state === "failed" ? read : read.state === "read" ? read.stale : null)

/** Where a failure stood as it left: the element that holds it, and the one before it. */
export type FailedSpot = { parent: Element | null; prev: Element | null }

/** A control that takes the keys: a picked choice first, then any. */
const CONTROL = "button, a[href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
/** The first control in `el` that can take the keys now, a picked choice before the rest. */
export const firstControl = (el: Element | null | undefined): HTMLElement | undefined =>
  [el?.querySelector<HTMLElement>("[role=radio][aria-checked=true]"), ...(el?.querySelectorAll<HTMLElement>(CONTROL) ?? [])].find(usable)

/** Hands the keys on when a failed read that held them recovers: its Retry, on the page or in its cross's card, leaves as the read
 * lands, so they go to what `to` finds where the failure stood, or to the page's heading, and never drop to the body. A read that
 * recovers while the keys are elsewhere moves nothing. Spread what it returns on what holds the failure. */
export function useRecovered(state: Read<unknown>["state"], to: (spot: FailedSpot) => HTMLElement | null | undefined) {
  const held = useRef(false)
  const keys = useHoldsKeys(held)
  const was = useRef(state)
  const spot = useRef<FailedSpot>({ parent: null, prev: null })
  useLayoutEffect(() => {
    const recovered = was.current === "failed" && state === "read"
    was.current = state
    if (state === "failed") return
    const had = held.current
    held.current = false
    if (!recovered || !had || !focusLost()) return
    const el = to(spot.current)
    if (usable(el)) return el.focus({ preventScroll: true })
    const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
    if (heading) focusQuietly(heading)
  })
  return {
    ref: (el: HTMLElement | null) => { if (el) spot.current = { parent: el.parentElement, prev: el.previousElementSibling } },
    ...keys,
  }
}

/** A query's three states: its waiting shape while it loads, the failed read where it would stand, then its content, whose first
 * control takes the keys when its Retry had them. */
export function Loaded<T, K extends QueryKey>({ query, skeleton, children }: { query: UseQueryOptions<T, Error, T, K>; skeleton: ReactNode; children: (data: T) => ReactNode }) {
  const read = useRead(query)
  const recovered = useRecovered(read.state, ({ parent, prev }) => firstControl(prev ? prev.nextElementSibling : parent?.firstElementChild))
  if (read.state === "read") return children(read.data)
  /* Its holder draws no box of its own, so it lays out as the failure alone does. */
  if (read.state === "failed") return <div className="contents" {...recovered}><ReadFailed {...read} /></div>
  return skeleton
}

/** An empty list, one compact block at the top of where its rows go: a mark, one word, and the one action that fills it. */
export function EmptyState({ icon, title, className, children }: { icon?: ReactNode; title?: string; className?: string; children?: ReactNode }) {
  return (
    <Empty className="flex-none gap-3 border border-dashed p-6">
      {(icon || title) && (
        <EmptyHeader>
          {icon && <EmptyMedia className="text-muted-foreground mb-0">{icon}</EmptyMedia>}
          {title && <EmptyTitle className="text-xs/relaxed font-normal">{title}</EmptyTitle>}
        </EmptyHeader>
      )}
      {children && <EmptyContent className={className}>{children}</EmptyContent>}
    </Empty>
  )
}

/** A list emptied by a search or filter: inside a popover (`compact`), muted "No match"; in a table or list, a centered shadcn
 * `Empty` block with its optional clear button directly beneath. */
export function NoMatch({ onClear, label = t("commit.clear"), title = t("page.noMatch"), compact = false }: { onClear?: () => void; label?: string; title?: string; compact?: boolean }) {
  if (compact) {
    return (
      <span className="flex min-h-7 w-full items-center justify-between gap-2">
        <Quiet>{title}</Quiet>
      </span>
    )
  }
  return (
    <Empty className="flex-none gap-2.5 border-0 px-4 py-6">
      <EmptyHeader>
        <EmptyTitle className="text-muted-foreground text-xs/relaxed font-normal">{title}</EmptyTitle>
      </EmptyHeader>
      {onClear && (
        <EmptyContent>
          <Button size="sm" variant="outline" onClick={onClear}>{label}</Button>
        </EmptyContent>
      )}
    </Empty>
  )
}
