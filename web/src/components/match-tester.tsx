import { useEffect, useRef, useState, type ReactNode } from "react"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { BusyButton, RetryButton } from "@/components/commit"
import { SearchField } from "@/components/search-field"
import { Quiet, Toned } from "@/components/status"
import { api, ApiError, errorWords } from "@/lib/api"
import { focusLost } from "@/lib/focus"
import type { RuleListId, RuleListMatch } from "@/lib/schema"
import { cn } from "@/lib/utils"

export type Protocol = "tcp" | "udp"

type Failed = { readonly kind: "failed"; readonly words: string; readonly retries: boolean }

/** One test of a destination: none asked, one out, its answer, or why it failed, with whether a Retry may fix it. One out by Retry
 * keeps the failure it is out for, whose line stays up with its Retry spinning. */
export type MatchTest =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly failed: Failed | null }
  | { readonly kind: "read"; readonly found: RuleListMatch }
  | Failed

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

/** The tester's state and its presses: a query typed, TCP or UDP, and the last answer, read again on Test or Retry. The answer
 * names lists, so it stands as the draft's rules move, and the verdict follows them. */
export function useMatchTest() {
  const [query, setQuery] = useState("")
  const [protocol, setProtocol] = useState<Protocol>("tcp")
  const [test, setTest] = useState<MatchTest>({ kind: "idle" })
  const asked = useRef<AbortController | null>(null)
  useEffect(() => () => asked.current?.abort(), [])
  const run = () => {
    const q = query.trim()
    asked.current?.abort()
    if (q === "") return setTest({ kind: "idle" })
    const controller = new AbortController()
    asked.current = controller
    setTest((was) => ({ kind: "running", failed: was.kind === "failed" ? was : was.kind === "running" ? was.failed : null }))
    api.matchRuleLists(q, controller.signal).then(
      (found) => { if (!controller.signal.aborted) setTest({ kind: "read", found }) },
      (error: unknown) => {
        if (controller.signal.aborted) return
        const known = error instanceof ApiError
        /* An answer the daemon gave no reason for says what failed, and its status. */
        const words = !known ? "Test failed" : error.kind === "network" ? "Gateway not answering"
          : error.kind !== "validation" && error.reason === null ? `Couldn't test destination (HTTP ${error.status})` : errorWords(error)
        setTest({ kind: "failed", words, retries: !known || error.kind !== "validation" })
      },
    )
  }
  const clear = () => { asked.current?.abort(); setQuery(""); setTest({ kind: "idle" }) }
  return { query, setQuery, protocol, setProtocol, test, run, clear }
}
export type MatchTester = ReturnType<typeof useMatchTest>

/** The tester's bar: the destination, TCP or UDP where the verdict depends on it, Test, and the one line its answer comes to, with
 * what acts on it (`aside`). At the top of a split route's pipeline it tests the draft's rules; on Rule lists, every list. */
export function MatchBar({ tester, verdict, protocols = true, aside, className }: { tester: MatchTester; verdict: Verdict | null; protocols?: boolean; aside?: ReactNode; className?: string }) {
  const { query, setQuery, protocol, setProtocol, test, run, clear } = tester
  const failure = test.kind === "failed" ? test : test.kind === "running" ? test.failed : null
  const running = test.kind === "running"
  const retrying = running && failure !== null
  /* Test and Retry both send the test: the one pressed spins, the other waits. */
  const [pressed, setPressed] = useState<"test" | "retry">("test")
  const press = (by: "test" | "retry") => { setPressed(by); run() }
  const field = useRef<HTMLElement>(null)
  const failureLine = useRef<HTMLSpanElement>(null)
  /* A Retry that reads an answer takes its line away: the keys go back to the destination's field. */
  const was = useRef(test.kind)
  useEffect(() => {
    const from = was.current
    was.current = test.kind
    if (from === "running" && test.kind === "read" && (focusLost() || failureLine.current?.contains(document.activeElement))) field.current?.focus({ preventScroll: true })
  }, [test.kind])
  return (
    <div data-slot="match-tester" className={cn("bg-muted/25 flex flex-col gap-1.5 border-b px-2.5 py-2", className)}>
      <form role="search" aria-label="Test a destination" className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (!running) press("test") }}>
        <SearchField ref={field} value={query} onValueChange={setQuery} onClear={clear} label="Test a domain or IPv4" placeholder="Domain or IPv4…" clearLabel="Clear test" inputMode="url"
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
