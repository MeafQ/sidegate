/* Rule lists' destination test, in the inspector beside the outline: which rule lists a domain or an IPv4 matches, and where each
 * stored split route sends it.
 *
 * Slots: the heading and what it does; the tester's field, Test, and a failure under them; then its answer: the line it comes to,
 * New rule list with it where nothing matches, the lists it matches, the split routes and where each sends it, and which protocols
 * a match holds for.
 * Variant predicate: a refused destination is amber with no Retry; a test that failed for want of an answer is red with its Retry,
 * the answer before it standing dimmed under it, as it does while the test is out again. With no split route, no routes block.
 * Worst-case fit: what is left of 40rem beside a 15rem outline; a list's name truncates before its count, a route's verdict wraps. */
import { useEffect, useRef } from "react"
import { Link, useNavigate } from "react-router"
import { ChevronRightIcon, ListPlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item"
import { LinkWords, TextLink } from "@/components/card"
import { Section } from "@/components/inspector"
import { liveMatches, MatchBar, shownMatch, verdictOf, type MatchTester, type TestedRule } from "@/components/match-tester"
import { listKind, opensHere } from "@/components/rule-library-nav"
import { Quiet, Toned } from "@/components/status"
import { compact, counted } from "@/lib/format"
import { docked, inspecting } from "@/lib/inspect"
import { listTrouble, sourceOf } from "@/lib/rule-sources"
import type { RuleListId, RuleListMatch, RuleListView, ServerView, SplitRouteView, View } from "@/lib/schema"
import { exitWords, listName, ownerOf, splitRouteAt } from "@/lib/slots"
import { cn } from "@/lib/utils"

type Servers = Map<ServerView["id"], ServerView>

/** Which protocols a match holds for, as a list's Matches says. */
const PROTOCOL_NOTE = {
  domain: "Domains match TCP only (UDP 443 is blocked; other UDP ports go to Everything else)",
  ipv4: "IPv4 matches TCP & UDP",
} as const

/** A split route's rules as the tester reads them: a rule's Exit offline where a VPN Client on the route says its route failed, or
 * where the pool it names has no server, as the sidebar says. */
function testedRules(sr: SplitRouteView, view: View, servers: Servers): TestedRule[] {
  const on = view.slots.filter((s) => s.exit.kind === "split" && s.exit.split === sr.id)
  return sr.rules.map((rule) => ({
    list: rule.list,
    listName: listName(rule.list, view.ruleLists),
    exit: exitWords(rule.exit, view.groups, view.sources, servers),
    offline: on.some((s) => s.rules.some((r) => r.id === rule.id && r.status === "failed")) || ownerOf(rule.exit, view)?.view.resolved.length === 0,
  }))
}

/** Where a split route sends the destination: its name, which opens it on the rule that wins, and its verdict. */
function RouteVerdict({ sr, found, view, servers }: { sr: SplitRouteView; found: RuleListMatch; view: View; servers: Servers }) {
  const navigate = useNavigate()
  const verdict = verdictOf(found, "tcp", testedRules(sr, view, servers), exitWords(sr.default, view.groups, view.sources, servers))
  const winner = verdict.winner === null ? null : sr.rules[verdict.winner].list
  const to = winner === null ? splitRouteAt(sr.id) : inspecting(splitRouteAt(sr.id), winner)
  /* Where the route's inspector would be pushed over it, the route opens as it is, its rules in sight. */
  const open = () => void navigate(winner !== null && docked("dock") ? to : splitRouteAt(sr.id), { state: { inApp: true } })
  return (
    <li data-slot="route-verdict" className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-xs/relaxed">
      <TextLink asChild className="font-medium">
        <Link to={to} state={{ inApp: true }} onClick={(e) => opensHere(e, open)}><LinkWords>{sr.name}</LinkWords></Link>
      </TextLink>
      <span className={cn("min-w-0 [overflow-wrap:anywhere]", verdict.tone === "bad" ? "text-destructive" : verdict.tone === "warn" ? "text-warning" : "text-muted-foreground")}>
        {verdict.words}
      </span>
    </li>
  )
}

/** Where a matching list comes from, quietly: pasted, a URL's one list, or its bundle's or profile's name and kind. */
const originOf = (list: RuleListView, view: View) => {
  const source = sourceOf(list, view.ruleSources)
  return source === null ? "Manual" : source.holds.kind === "single" ? "Single URL" : `${source.name} · ${listKind(source).word}`
}

/** A list the destination matches: its kind, name, where it comes from and its trouble, and its entries. A press opens it. */
function MatchedList({ list, view, to, onOpen }: { list: RuleListView; view: View; to: string; onOpen: () => void }) {
  const source = sourceOf(list, view.ruleSources)
  const trouble = listTrouble(list, source)
  return (
    <li data-list={list.id}>
      <Item asChild size="xs" className="gap-2 px-2">
        <Link to={to} onClick={(e) => opensHere(e, onOpen)}>
          <ItemMedia className="text-muted-foreground h-[1.625em] self-start [&_svg:not([class*='size-'])]:size-3.5">{listKind(source).mark}</ItemMedia>
          <ItemContent className="gap-0.5">
            <ItemTitle className="gap-1.5 font-normal">
              <span className="truncate" title={list.name}>{list.name}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1">
                <Quiet className="text-[11px] tabular-nums">{compact(list.domainCount + list.ipCount)}</Quiet>
                <ChevronRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
              </span>
            </ItemTitle>
            <ItemDescription>
              {originOf(list, view)}
              {trouble && <> · <Toned tone={trouble.tone} className="whitespace-normal">{trouble.words}</Toned></>}
            </ItemDescription>
          </ItemContent>
        </Link>
      </Item>
    </li>
  )
}

/** The destination test: the tester, then what its answer comes to. `listTo` is a matching list's address, which `onOpen` moves the
 * inspector to; `onAddSeed` opens Add rule list on the destination; `onClear` clears the test, the address too. Where it stands
 * beside the outline, it opens with the keys in its field. */
export function DestinationTest({ tester, view, servers, listTo, onOpen, onAddSeed, onClear }: {
  tester: MatchTester; view: View; servers: Servers; listTo: (id: RuleListId) => string
  onOpen: (id: RuleListId) => void; onAddSeed: (text: string) => void; onClear: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (docked("row")) box.current?.querySelector<HTMLElement>("[data-slot=match-tester] input")?.focus({ preventScroll: true })
  }, [])
  const found = shownMatch(tester.test)
  const stale = tester.test.kind !== "read"
  const matched = found === null ? [] : liveMatches(found, view.ruleLists).flatMap((id) => view.ruleLists.filter((l) => l.id === id))
  return (
    <div ref={box} className="flex min-w-0 flex-col">
      <div className="flex min-w-0 flex-col gap-0.5 px-3 pt-3 pb-1">
        <h2 className="text-sm font-semibold">Test a destination</h2>
        <Quiet className="text-[11px] leading-snug">Which rule lists match a domain or IPv4, and where each split route sends it.</Quiet>
      </div>
      <MatchBar tester={tester} verdict={null} protocols={false} onClear={onClear} className="border-b-0 bg-transparent px-3" />
      {found !== null && (
        <div data-slot="test-answer" data-stale={stale || undefined} className={cn("flex min-w-0 flex-col transition-opacity", stale && "opacity-60")}>
          <div className="flex min-w-0 flex-col items-start gap-2 px-3 pt-1 pb-3">
            <p role="status" data-slot="match-verdict" className="min-w-0 text-xs/relaxed [overflow-wrap:anywhere]">
              <span className="font-medium">{found.normalized}</span>
              <Quiet> · {found.kind === "domain" ? "Domain" : "IPv4"} — </Quiet>
              {matched.length === 0 ? "Matches no rule list" : `Matches ${matched.length} of ${counted(view.ruleLists.length, "rule list")}`}
            </p>
            {matched.length === 0 && !stale && (
              <Button size="sm" variant="outline" className="max-w-full" onClick={() => onAddSeed(found.normalized)}>
                <ListPlusIcon /><span className="truncate">New rule list with {found.normalized}</span>
              </Button>
            )}
          </div>
          {matched.length > 0 && (
            <Section title="Matching lists">
              <ul className="-mx-2 flex flex-col gap-0.5">
                {matched.map((l) => <MatchedList key={l.id} list={l} view={view} to={listTo(l.id)} onOpen={() => onOpen(l.id)} />)}
              </ul>
            </Section>
          )}
          {view.splitRoutes.length > 0 && (
            <Section title="In split routes">
              <ul className="flex flex-col gap-1.5">
                {view.splitRoutes.map((sr) => <RouteVerdict key={sr.id} sr={sr} found={found} view={view} servers={servers} />)}
              </ul>
            </Section>
          )}
          <Quiet className="block border-t px-3 py-2.5 text-[11px] leading-snug">{PROTOCOL_NOTE[found.kind]}</Quiet>
        </div>
      )}
    </div>
  )
}
