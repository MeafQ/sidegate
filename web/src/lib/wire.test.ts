import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import type { z } from "zod"
import {
  AnalyticsReport, BuiltInExitView, CatalogView, ChangeEvent, CheckFailure, CloseFlowsView, CountrySource, ErrorBody, GatewayInput, GatewayView, HOLD_SECONDS, ListInspection, ListText, ListUrl, MatchInput, MatchResponse, MatchSourceInput, MatchSourceView, MAX_INLINE_BYTES, MAX_INLINE_ENTRIES, MAX_LISTENERS, MAX_NAME_LENGTH, MAX_REFS, MAX_RULES, MAX_TOTAL_ENTRIES, Settings, DiagnosticCode, DownReason, EntryFault, FailureCode, GroupInput, GroupPreview, GroupView, ProbeResult, RecordingView, ReplacedEvent, ResourcesView, RouteInput, RouteView, RuntimePhase, ServerPage, Session, SettingsView, SignalKind, SliceFailureCode, UDPState,
  SlotEdit, SlotHold, SlotInput, SlotUnifi, SlotView, StorageFault, SourceReport, SourceText, SourceView, SwitchEvent, SwitchReason, UpdatePreferences, UpdateOutcome, UpdateReason, UpdateView, Verdict, View, UniFiClientsView, VpnClients,
} from "./schema.ts"
import { DIAGNOSTIC_WORDS, FAILURE_WORDS, failureWords, SLICE_FAILURE_WORDS } from "./format.ts"
import { FAULT_WORDS } from "./lists.ts"
import { setLocale } from "./i18n.ts"
import { REFUSAL_WORDS, refusalWords, type Cause } from "./troubles.ts"
import { WIRE_ENUMS } from "./wire-enums.ts"

/* internal/daemon's TestWireSamples writes these from the real view functions, so a Go change without new samples fails
 * Go's test, and new samples without a schema change fail here. */
const dir = new URL("../../tests/wire/", import.meta.url)
const read = (name: string): unknown => JSON.parse(readFileSync(new URL(name, dir), "utf8"))
const samples = readdirSync(dir).filter((f) => f.endsWith(".json") && !["enums.json", "limits.json"].includes(f)).map((f) => f.replace(/\.json$/, ""))

const SCHEMAS: Record<string, z.ZodType> = {
  AnalyticsReport, BuiltInExitView, CatalogView, ChangeEvent, CloseFlowsView, ErrorBody, GatewayInput, GatewayView, GroupInput, GroupPreview, GroupView, ListInspection, ListText, ListURL: ListUrl, MatchInput, MatchResponse, MatchSourceInput, MatchSourceView, ProbeResult, RecordingView, ReplacedEvent, ResourcesView, RouteInput, RouteView, ServerPage, Session, SettingsView,
  SlotEdit, SlotInput, SlotUnifi, SlotView, SourceReport, SourceText, SourceView, SwitchEvent, UpdatePreferences, UpdateView, View, UniFiClientsView, VpnClients,
}

test("every sample parses with its schema and comes back whole", () => {
  for (const name of samples) {
    const schema = SCHEMAS[name.split(".")[0] ?? ""]
    assert.ok(schema, `${name} has no schema here`)
    const sample = read(`${name}.json`)
    const parsed = schema.safeParse(sample)
    assert.ok(parsed.success, `${name}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`)
    assert.deepEqual(parsed.data, sample, `${name} didn't round-trip`)
  }
})

test("every schema has a sample", () => {
  for (const name of Object.keys(SCHEMAS)) assert.ok(samples.some((s) => s === name || s.startsWith(`${name}.`)), `no sample of ${name}`)
})

test("a field the schema doesn't know fails it", () => {
  const sample = read("SlotView.serving.json") as Record<string, unknown>
  assert.equal(SlotView.safeParse({ ...sample, extra: 1 }).success, false)
  assert.equal(SlotView.safeParse({ ...sample, unifi: { ...(sample["unifi"] as object), extra: 1 } }).success, false)
})

function collect(value: unknown, into: Map<string, Set<string>>, key = ""): void {
  if (Array.isArray(value)) value.forEach((v) => collect(v, into, key))
  else if (value !== null && typeof value === "object") Object.entries(value).forEach(([k, v]) => collect(v, into, k))
  else if (typeof value === "string") into.set(key, (into.get(key) ?? new Set()).add(value))
}

const within = (prefix: string) => {
  const seen = new Map<string, Set<string>>()
  for (const name of samples) if (name.startsWith(prefix)) collect(read(`${name}.json`), seen)
  return seen
}

test("a network's outside DNS is there only where its DHCP hands some out", () => {
  const { smartDns } = SlotView.parse(read("SlotView.smartDnsMulti.json"))
  assert.deepEqual(smartDns?.bridges.map((row) => row.externalDns), [undefined, ["1.1.1.1", "8.8.8.8"]])
})

test("a route's write carries its rules, and a rule's id is its own to leave out", () => {
  assert.equal(RouteInput.safeParse({ name: "Home", default: { kind: "direct" } }).success, false, "rules are required")
  const rules = (read("RouteInput.rules.json") as { rules: { id?: string }[] }).rules
  assert.deepEqual(rules.map((r) => "id" in r), [true, false, false])
  const { exit } = read("SlotView.split.json") as { exit: unknown }
  assert.deepEqual(exit, { kind: "route", route: "sr-split" })
})

test("a route's default and rules never hold another route, though a slot's Exit can", () => {
  const nested = { kind: "route", route: "sr-other" }
  const input = read("RouteInput.rules.json") as { rules: object[] }
  const view = read("RouteView.sr-split.json") as { rules: object[] }
  for (const [name, schema, sample] of [["RouteInput", RouteInput, input], ["RouteView", RouteView, view]] as const) {
    assert.equal(schema.safeParse(sample).success, true, `${name} parses as sampled`)
    assert.equal(schema.safeParse({ ...sample, default: nested }).success, false, `${name} refuses a nested default`)
    assert.equal(schema.safeParse({ ...sample, rules: sample.rules.map((r) => ({ ...r, exit: nested })) }).success, false, `${name} refuses a nested rule`)
  }
  assert.equal(SlotInput.safeParse({ name: "TV", exit: nested, ingress: { kind: "vpnClient" } }).success, true)
})

test("every union arm has a sample", () => {
  const arms = (seen: Map<string, Set<string>>, key: string, want: string[]) => {
    for (const arm of want) assert.ok(seen.get(key)?.has(arm), `no sample has ${key} ${arm}`)
  }
  const slots = within("SlotView.")
  arms(slots, "kind", ["server", "group", "source", "route", "all", "direct", "block", "up", "down"])
  arms(slots, "status", ["serving", "checking", "failed", "direct", "block"])
  arms(slots, "client", ["present", "disabled", "deleted"])
  arms(within("SlotInput."), "kind", ["server", "group", "source", "route", "all", "direct", "block"])
  arms(within("RouteView."), "kind", ["all", "group", "server", "block"])
  arms(within("RouteInput."), "kind", ["direct", "group", "all", "block"])
  arms(within("GroupView."), "kind", ["slot", "slotRevert", "route", "gateway"])
  arms(within("RouteView."), "kind", ["slot", "slotRevert"])
  arms(within("SlotEdit."), "kind", ["rename", "setExit", "keep", "revertNow", "setIngress"])
  arms(within("SourceView."), "kind", ["remote", "manual"])
  arms(within("MatchSourceView."), "kind", ["manual", "feed", "single", "geodat", "profile", "route"])
  arms(within("MatchSourceView."), "outcome", ["ok", "unchanged", "failed"])
  arms(within("MatchSourceInput."), "kind", ["manual", "feed"])
  arms(within("ListInspection."), "kind", ["existing", "inspection"])
  arms(within("ListInspection."), "format", ["single", "geosite", "geoip", "profile"])
  arms(within("ListInspection."), "action", ["block", "proxy", "direct"])
  arms(within("MatchResponse."), "kind", ["domain", "ipv4"])
  arms(within("MatchResponse."), "fault", ["invalid", "private"])
  arms(within("SwitchEvent."), "kind", ["up", "down", "slot", "group", "source", "builtin", "rule"])
  assert.deepEqual([...new Set(samples.filter((n) => n.startsWith("GatewayView.")).map((n) => (read(`${n}.json`) as { enabled: boolean }).enabled))].toSorted(), [false, true])
  const unread = read("SourceView.unread.json") as { feed: unknown }
  assert.equal(unread.feed, null, "a source before its first parse has no feed")
  const unknown = read("SlotUnifi.unknown.json") as { known: boolean; client: unknown }
  assert.equal(unknown.known, false)
  assert.equal(unknown.client, "none")
  assert.equal((read("VpnClients.unknown.json") as { known: boolean }).known, false)
})

test("a slot's edit is one arm with exactly its fields, and a timed switch holds for 1, 4 or 24 hours", () => {
  const exit = { kind: "direct" }
  for (const edit of [{ kind: "rename", name: "TV", exit }, { kind: "keep", name: "TV" }, { kind: "revertNow", duration: "always" }, { kind: "setExit", exit }, { kind: "setExit", exit, duration: null }])
    assert.equal(SlotEdit.safeParse(edit).success, false, JSON.stringify(edit))
  for (const duration of ["Always", { seconds: 1800 }, { seconds: 3600, at: "2026-11-04T16:00:00Z" }, 3600])
    assert.equal(SlotEdit.safeParse({ kind: "setExit", exit, duration }).success, false, JSON.stringify(duration))
  for (const seconds of [3600, 14400, 86400]) assert.equal(SlotEdit.safeParse({ kind: "setExit", exit, duration: { seconds } }).success, true)
  const temporary = read("SlotView.temporary.json") as { revert: unknown }
  assert.deepEqual(temporary.revert, { exit: { kind: "group", group: "mine" }, at: "2026-11-04T16:00:00Z" })
  assert.equal((read("SlotView.serving.json") as { revert: unknown }).revert, null, "a switch for good has no way back")
})

test("every Go enum equals the schema's", () => {
  const enums = read("enums.json") as Record<string, string[]>
  const ours: Record<string, { options: readonly string[] }> = { DownReason, SwitchReason, SignalKind, Verdict, RuntimePhase, UDPState, CountrySource, FailureCode, SliceFailureCode, DiagnosticCode, EntryFault, StorageFault, UpdateOutcome, UpdateReason, CheckFailure }
  assert.deepEqual(Object.keys(enums).filter((name) => name !== "RefusalReason").toSorted(), Object.keys(ours).toSorted())
  for (const [name, schema] of Object.entries(ours)) {
    assert.deepEqual([...schema.options].toSorted(), enums[name], `${name} differs between Go and schema.ts`)
  }
  assert.deepEqual(
    SwitchReason.options,
    ["initialSelection", "failureMove", "slownessMove", "improvementMove", "exitChanged", "serverLeftFeed", "serverRefused", "revisionChanged", "recovery", "udpMove"],
    "SwitchReason keeps its UI display order for the Events filter",
  )
})

test("only api/update's enums, which an older open tab still reads, are typed by hand", () => {
  const generated = Object.keys(WIRE_ENUMS)
  assert.deepEqual(Object.keys(read("enums.json") as object).filter((name) => !generated.includes(name)), ["CheckFailure", "UpdateOutcome", "UpdateReason"])
})

test("the page's caps and their words are Go's", () => {
  const limits = read("limits.json") as Record<string, number> & { holdSeconds: number[] }
  assert.equal(MAX_LISTENERS, limits.maxListeners)
  assert.deepEqual([...HOLD_SECONDS], limits.holdSeconds, "a timed switch's lengths differ from Go's Holds")
  for (const seconds of limits.holdSeconds) assert.ok(SlotHold.safeParse({ seconds }).success, `a timed switch holds for ${seconds}s`)
  for (const hold of [{ seconds: "always" }, { seconds: 60 }, {}, { seconds: 3600, extra: 1 }]) assert.equal(SlotHold.safeParse(hold).success, false, `${JSON.stringify(hold)} is no timed switch`)
  assert.deepEqual([MAX_NAME_LENGTH, MAX_RULES, MAX_INLINE_ENTRIES, MAX_INLINE_BYTES, MAX_REFS, MAX_TOTAL_ENTRIES], [limits.maxNameLength, limits.maxRules, limits.maxInlineEntries, limits.maxInlineBytes, limits.maxRefs, limits.maxTotalRuleEntries])
  for (const days of [limits.minRetentionDays, limits.maxRetentionDays]) assert.ok(Settings.safeParse({ analyticsRetentionDays: days }).success, `${days}d is within Go's retention`)
  for (const days of [limits.minRetentionDays - 1, limits.maxRetentionDays + 1]) assert.equal(Settings.safeParse({ analyticsRetentionDays: days }).success, false, `${days}d is outside Go's retention`)
  assert.equal(REFUSAL_WORDS.nameTooLong, `At most ${limits.maxNameLength} characters`)
  assert.equal(REFUSAL_WORDS.tooManyRules, `At most ${limits.maxRules} rules per route`)
  assert.equal(REFUSAL_WORDS.tooManyEntries, `At most ${limits.maxRuleEntries.toLocaleString("en-US")} entries`)
  assert.equal(REFUSAL_WORDS.retentionRange, `${limits.minRetentionDays}d to ${limits.maxRetentionDays}d`)
})

test("every code Go sends has words of its own, and the page has none for a code Go doesn't send", () => {
  const enums = read("enums.json") as Record<string, string[]>
  for (const [name, words] of [["FailureCode", FAILURE_WORDS], ["SliceFailureCode", SLICE_FAILURE_WORDS], ["DiagnosticCode", DIAGNOSTIC_WORDS], ["EntryFault", FAULT_WORDS]] as const) {
    assert.deepEqual(Object.keys(words).toSorted(), enums[name], `${name}: the page's words and Go's codes differ`)
    /* A tag a bundle dropped and a list a profile dropped are both Removed beside their own table's name. */
    const distinct = name === "SliceFailureCode" ? Object.keys(words).length - 1 : Object.keys(words).length
    assert.equal(new Set(Object.values(words)).size, distinct, `${name}: two codes share words`)
  }
  assert.equal(SLICE_FAILURE_WORDS.missing_tag, SLICE_FAILURE_WORDS.missing_upstream)
  assert.equal(failureWords("http_503"), "HTTP 503")
  assert.equal(failureWords("http_418"), "HTTP 418", "any status reads as itself")
})

test("every reason the daemon refuses for has the page's words, and the page has none for a reason it doesn't give", () => {
  const enums = read("enums.json") as Record<string, string[]>
  assert.deepEqual(Object.keys(REFUSAL_WORDS).toSorted(), enums.RefusalReason, "the page's refusal words and Go's reasons differ")
  for (const [reason, words] of Object.entries(REFUSAL_WORDS)) assert.ok(words.split(" ").length <= 6 || ["notHttps", "deeplinkNotSupported"].includes(reason), `${reason}: "${words}" is more than a few words`)
  assert.equal(REFUSAL_WORDS.sourceEmpty, "No servers", "a source with no servers reads as its trouble does")
  assert.equal(refusalWords({ reason: "badPattern", detail: "missing closing ]", message: "Include pattern: …" }), "Missing closing ]", "a refused pattern says Go's cause")
  assert.equal(refusalWords({ reason: "fromTomorrow", detail: null, message: "A sentence." }), "A sentence.", "a reason the page doesn't know is the daemon's message")
})

test("a refused entry, its line and a URL that couldn't be read are said in the reader's language, never in Go's words", () => {
  const said = (cause: Omit<Cause, "detail" | "message">) => {
    const words = (["en", "ru"] as const).map((locale) => {
      setLocale(locale)
      return refusalWords({ detail: "Go's own words", message: "Go's own sentence.", ...cause })
    })
    setLocale("en")
    return words
  }
  assert.deepEqual(said({ reason: "badRuleEntry", line: 2, fault: "private" }), ["Private IP range on line 2", "Частный IP-диапазон в строке 2"])
  assert.deepEqual(said({ reason: "badRuleEntry", fault: "ipv6" }), ["IPv6 is not supported", "IPv6 не поддерживается"], "a rule's own entry has no line")
  assert.deepEqual(said({ reason: "badRuleEntry" }), ["Invalid entry", "Неверная запись"])
  assert.deepEqual(said({ reason: "fetchFailed", failure: "timeout" }), ["Timeout", "Тайм-аут"])
  assert.deepEqual(said({ reason: "fetchFailed", failure: "http_404" }), ["HTTP 404", "HTTP 404"])
  assert.deepEqual(said({ reason: "fetchFailed" }), ["Fetch failed", "Не удалось загрузить"])
})

test("the Gateway services exit is off with its facts alone, on with a slot's fields, and a write leaves out what it keeps", () => {
  const on = read("GatewayView.on.json") as Record<string, unknown>
  const off = read("GatewayView.off.json") as Record<string, unknown>
  assert.equal(GatewayView.safeParse({ ...off, exit: { kind: "direct" } }).success, false, "an exit that is off carries no slot's fields")
  assert.equal(GatewayView.safeParse({ ...on, name: "Gateway" }).success, false, "it has no name")
  assert.equal(GatewayView.safeParse({ ...on, runtime: { ...(on["runtime"] as object), networkEstablished: true } }).success, false, "it has no tunnel")
  assert.equal(GatewayView.safeParse({ ...on, exit: undefined }).success, false, "on, it has an Exit")
  assert.ok(GatewayInput.safeParse({ enabled: true, scope: { protect: true, drive: false, access: false, talk: false, connect: false } }).success, "an app's box leaves the Exit out")
  assert.ok(GatewayInput.safeParse({ enabled: true }).success, "Re-apply sends neither")
  assert.equal(GatewayInput.safeParse({ enabled: true, scope: { apps: true, protect: false, os: false } }).success, false, "UniFi OS and Network are no app")
  assert.equal(GatewayInput.safeParse({ enabled: false, scope: { protect: true, drive: false, access: false, talk: false, connect: false } }).success, false, "off sends nothing else")
  assert.equal(GatewayInput.safeParse({ exit: { kind: "direct" } }).success, false, "enabled is always sent")
})
