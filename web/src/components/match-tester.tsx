import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { CrosshairIcon } from "lucide-react"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { BusyButton, RetryButton } from "@/components/commit"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { api, ApiError, errorWords } from "@/lib/api"
import { focusLost } from "@/lib/focus"
import type { RuleListId, RuleListMatch, RuleListView } from "@/lib/schema"
import { cn } from "@/lib/utils"

export type Protocol = "tcp" | "udp"

/** A test that failed: why, whether a Retry may fix it, and the answer before it, which a refusal drops. */
type Failed = { readonly kind: "failed"; readonly words: string; readonly retries: boolean; readonly previous: RuleListMatch | null }

/** One test of a destination: none asked, one out, its answer, or why it failed, with whether a Retry may fix it. One out keeps the
 * answer before it, so what it marked stays while it is read again; one out by Retry keeps the failure it is out for, whose line
 * stays up with its Retry spinning. */
export type MatchTest =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly failed: Failed | null; readonly previous: RuleListMatch | null }
  | { readonly kind: "read"; readonly found: RuleListMatch }
  | Failed

/** The answer a test shows: its own, or while it is read again or failed to be, the one before it. */
export const shownMatch = (test: MatchTest): RuleListMatch | null =>
  test.kind === "read" ? test.found : test.kind === "running" || test.kind === "failed" ? test.previous : null

/** The lists an answer names that still stand: one deleted since it was read matches nothing. */
export const liveMatches = (found: RuleListMatch, lists: readonly Pick<RuleListView, "id">[]): RuleListId[] =>
  found.lists.filter((id) => lists.some((l) => l.id === id))

/** What a test reads again when it changes: each list's id, revision and entries, so an edit or a refresh of any is tested anew. */
export const listsWatch = (lists: readonly RuleListView[]): string =>
  lists.map((l) => `${l.id}:${l.revision}:${l.domainCount}:${l.ipCount}:${l.state?.updatedAt ?? ""}`).join(",")

/** A rule as the tester reads it: its list, and its Exit's name and whether that Exit carries traffic now. */
export type TestedRule = { readonly list: RuleListId | null; readonly listName: string; readonly exit: string | null; readonly offline: boolean }

/** Where the tested destination goes through the draft as it is now: the first rule whose list matches, the lower ones it shadows,
 * and the line that says it. A domain on UDP matches no rule, since domains match TCP only. */
export type Verdict = { readonly winner: number | null; readonly shadowed: readonly number[]; readonly words: string; readonly tone: "warn" | "bad" | null }

export function verdictOf(found: RuleListMatch, protocol: Protocol, rules: readonly TestedRule[], everythingElse: string | null): Verdict {
  const rest = everythingElse ?? "no exit selected"
  if (found.kind === "domain" && protocol === "udp") {
    return { winner: null, shadowed: [], tone: null, words: `Domains match TCP only (UDP 443 is blocked; other UDP ports go to Everything else: ${rest}).` }
  }
  const matched = rules.flatMap((r, i) => (r.list !== null && found.lists.includes(r.list) ? [i] : []))
  const [winner, ...shadowed] = matched
  if (winner === undefined) return { winner: null, shadowed: [], tone: null, words: `No rule matched → Everything else (${rest}).` }
  const rule = rules[winner]
  const named = `Rule ${winner + 1} (${rule.listName})`
  if (rule.exit === null) return { winner, shadowed, tone: "warn", words: `Matches ${named} → pick an exit for this rule.` }
  if (rule.offline) return { winner, shadowed, tone: "bad", words: `Matches ${named} → ${rule.exit} is offline; matching traffic is blocked.` }
  const also = shadowed.length === 0 ? "" : ` · also in ${shadowed.length === 1 ? "Rule" : "Rules"} ${shadowed.map((i) => i + 1).join(", ")} (shadowed)`
  return { winner, shadowed, tone: null, words: `Matches ${named} → ${rule.exit}${also}.` }
}

/** The tester's state and its presses: a query typed, TCP or UDP, and the last answer, read again on Test or Retry, and of itself
 * as `watch` changes, as the lists it tested are edited or refreshed. The answer names lists, so it stands as the draft's rules
 * move, and the verdict follows them. `sent` is the query last sent, which a read again sends. */
export function useMatchTest({ watch = "" }: { watch?: string } = {}) {
  const [query, setQuery] = useState("")
  const [protocol, setProtocol] = useState<Protocol>("tcp")
  const [test, setTest] = useState<MatchTest>({ kind: "idle" })
  const [sent, setSent] = useState<string | null>(null)
  const asked = useRef<AbortController | null>(null)
  /** The destination a test is out for, until it is answered. */
  const out = useRef<string | null>(null)
  /** Sends `q`, a test before it called off: what it answers, or why it failed, replaces the test as it comes. */
  const send = (q: string) => {
    asked.current?.abort()
    const controller = new AbortController()
    asked.current = controller
    out.current = q
    api.matchRuleLists(q, controller.signal).then(
      (found) => {
        if (controller.signal.aborted) return
        out.current = null
        setTest({ kind: "read", found })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        out.current = null
        const known = error instanceof ApiError
        /* An answer the daemon gave no reason for says what failed, and its status. */
        const words = !known ? "Test failed" : error.kind === "network" ? "Gateway not answering"
          : error.kind !== "validation" && error.reason === null ? `Couldn't test destination (HTTP ${error.status})` : errorWords(error)
        const retries = !known || error.kind !== "validation"
        setTest((was) => ({ kind: "failed", words, retries, previous: retries ? shownMatch(was) : null }))
      },
    )
  }
  /* Gone, the test out is called off; mounted again, as a strict render does, it goes out again. */
  useEffect(() => {
    if (out.current !== null) send(out.current)
    return () => asked.current?.abort()
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- as the tester mounts, once
  }, [])
  const run = (asking: string = query) => {
    const q = asking.trim()
    if (q === "") {
      asked.current?.abort()
      out.current = null
      setSent(null)
      return setTest({ kind: "idle" })
    }
    setSent(q)
    setTest((was) => ({ kind: "running", failed: was.kind === "failed" ? was : was.kind === "running" ? was.failed : null, previous: shownMatch(was) }))
    send(q)
  }
  /* The lists tested changed: what was asked is read again quietly, its answer standing until the new one replaces it. A refusal
   * stands as it is. */
  const watched = useRef(watch)
  useEffect(() => {
    if (watched.current === watch) return
    watched.current = watch
    if (sent !== null && test.kind !== "idle" && !(test.kind === "failed" && !test.retries)) send(shownMatch(test)?.normalized ?? sent)
  })
  const clear = () => { asked.current?.abort(); out.current = null; setQuery(""); setSent(null); setTest({ kind: "idle" }) }
  return { query, setQuery, protocol, setProtocol, test, sent, run: () => run(), ask: (q: string) => { setQuery(q); run(q) }, clear }
}
export type MatchTester = ReturnType<typeof useMatchTest>

/** The tester's bar: the destination, TCP or UDP where the verdict depends on it, Test, and the one line its answer comes to, with
 * what acts on it (`aside`). At the top of a split route's pipeline it tests the draft's rules; on Rule lists, every list, its
 * answer drawn by the page (`verdict` null). `onClear` is what × and Escape do, the test cleared, where the page says more of it. */
export function MatchBar({ tester, verdict, protocols = true, aside, onClear, className }: {
  tester: MatchTester; verdict: Verdict | null; protocols?: boolean; aside?: ReactNode; onClear?: () => void; className?: string
}) {
  const { query, setQuery, protocol, setProtocol, test, run, clear } = tester
  const failure = test.kind === "failed" ? test : test.kind === "running" ? test.failed : null
  const running = test.kind === "running"
  const retrying = running && failure !== null
  /* Test and Retry both send the test: the one pressed spins, the other waits. */
  const [pressed, setPressed] = useState<"test" | "retry">("test")
  const press = (by: "test" | "retry") => { setPressed(by); run() }
  const field = useRef<HTMLElement>(null)
  const failureLine = useRef<HTMLSpanElement>(null)
  /* A Retry that reads an answer takes its line away: the keys go back to the destination's field, before anything that keeps
   * the keys where they were lost takes them. */
  const was = useRef(test.kind)
  useLayoutEffect(() => {
    const from = was.current
    was.current = test.kind
    if (from === "running" && test.kind === "read" && (focusLost() || failureLine.current?.contains(document.activeElement))) field.current?.focus({ preventScroll: true })
  }, [test.kind])
  return (
    <div data-slot="match-tester" className={cn("bg-muted/25 flex flex-col gap-1.5 border-b px-2.5 py-2", className)}>
      <form role="search" aria-label="Test a destination" className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (!running) press("test") }}>
        <SearchField ref={field} value={query} onValueChange={setQuery} onClear={onClear ?? clear} hasValue={query !== "" || test.kind !== "idle"} icon={<CrosshairIcon />}
          label="Test a domain or IPv4" placeholder="Domain or IPv4…" clearLabel="Clear test" inputMode="url"
          className="min-w-0 flex-1 basis-48 @max-row/main:basis-full" />
        {protocols && (
          <ToggleGroup type="single" variant="outline" size="sm" spacing={0} aria-label="Protocol" value={protocol} onValueChange={(v) => { if (v) setProtocol(v as Protocol) }} className="shrink-0">
            <ToggleGroupItem value="tcp" className="px-2.5">TCP</ToggleGroupItem>
            <ToggleGroupItem value="udp" className="px-2.5">UDP</ToggleGroupItem>
          </ToggleGroup>
        )}
        {/* Out, Test takes no press but keeps the keys, as Retry does. */}
        <BusyButton type="submit" size="sm" variant="outline" className="shrink-0" busy={running} spinning={running && (!retrying || pressed === "test")} disabled={query.trim() === ""}>Test</BusyButton>
      </form>
      {failure && (
        <span ref={failureLine} role="alert" className="flex min-h-6 items-center gap-2 text-xs">
          <Toned tone={failure.retries ? "bad" : "warn"} className="min-w-0 whitespace-normal">{failure.words}</Toned>
          {failure.retries && (
            <RetryButton size="xs" busy={running} spinning={retrying && pressed === "retry"} onClick={() => press("retry")} />
          )}
        </span>
      )}
      {test.kind === "read" && verdict && (
        <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <p role="status" data-slot="match-verdict" className={cn("min-w-0 text-xs/relaxed [overflow-wrap:anywhere]", verdict.tone === "bad" ? "text-destructive" : verdict.tone === "warn" ? "text-warning" : "text-foreground")}>
            <Quiet>{test.found.normalized}{protocols ? ` · ${protocol.toUpperCase()}:` : ""} </Quiet>{verdict.words}
          </p>
          {aside}
        </div>
      )}
    </div>
  )
}
