import { getLocale, intlLocale, t, tp } from "./i18n.ts"
import type { DiagnosticCode, Failure, FailureCode, HttpFailure, Protocol, SignalKind, SliceFailureCode, SwitchReason, Transport } from "./schema.ts"

export const PROTOCOL_WORDS = {
  vless: "VLESS", vmess: "VMess", trojan: "Trojan", shadowsocks: "Shadowsocks", socks: "SOCKS", http: "HTTP", hysteria2: "Hysteria2",
} as const satisfies Record<Protocol, string>

export const TRANSPORT_WORDS = { tcp: "TCP", ws: "WebSocket", grpc: "gRPC", xhttp: "XHTTP", hysteria: "Hysteria", httpupgrade: "HTTPUpgrade" } as const satisfies Record<Transport, string>
/** Whether a protocol names its transport itself, as Hysteria2 does Hysteria's, so its transport is said no more. */
export const namesTransport = (protocol: Protocol, transport: Transport) => protocol === "hysteria2" && transport === "hysteria"
/** A server's protocol with its transport after it, unless the protocol names it. */
export const protocolWords = (protocol: Protocol, transport: Transport) =>
  namesTransport(protocol, transport) ? PROTOCOL_WORDS[protocol] : `${PROTOCOL_WORDS[protocol]} · ${TRANSPORT_WORDS[transport]}`

export const REASON_WORDS: Record<SwitchReason, string> = {
  get initialSelection() { return t("reason.initialSelection") },
  get failureMove() { return t("reason.failureMove") },
  get slownessMove() { return t("reason.slownessMove") },
  get improvementMove() { return t("reason.improvementMove") },
  get exitChanged() { return t("reason.exitChanged") },
  get serverLeftFeed() { return t("reason.serverLeftFeed") },
  get serverRefused() { return t("reason.serverRefused") },
  get revisionChanged() { return t("reason.revisionChanged") },
  get recovery() { return t("reason.recovery") },
  get udpMove() { return t("reason.udpMove") },
}

export const replacedWords = () => t("common.serverReplaced")

export const SIGNAL_WORDS: Record<SignalKind, string> = {
  get tcpInfo() { return t("signal.tcpInfo") },
  get outboundCounters() { return t("signal.outboundCounters") },
  get coreWarning() { return t("signal.coreWarning") },
  get activeProbe() { return t("signal.activeProbe") },
  get wanBaseline() { return t("signal.wanBaseline") },
}

export const DIAGNOSTIC_WORDS: Record<DiagnosticCode, string> = {
  get unsupported_protocol() { return t("diagnostic.unsupported_protocol") },
  get unsupported_transport() { return t("diagnostic.unsupported_transport") },
  get unsupported_security() { return t("diagnostic.unsupported_security") },
  get unsupported_option() { return t("diagnostic.unsupported_option") },
  get unsupported_cipher() { return t("diagnostic.unsupported_cipher") },
  get unsupported_plugin() { return t("diagnostic.unsupported_plugin") },
  get insecure_tls() { return t("diagnostic.insecure_tls") },
  get malformed_entry() { return t("diagnostic.malformed_entry") },
  get invalid_server() { return t("diagnostic.invalid_server") },
  get unresolved_dialer() { return t("diagnostic.unresolved_dialer") },
  get duplicate_tag() { return t("diagnostic.duplicate_tag") },
}

/** An answer's status, as every failure says it, a read's, a feed's and a write's toast alike: "HTTP 502". */
export const httpStatus = (code: number) => `HTTP ${code}`

/** No answer in time, as a read's failure and a feed's say it. A write's no answer says "Request timed out" under its field, and
 * "timed out" in its toast after what it was. */
export const timeoutWords = () => t("common.timeout")

export const FAILURE_WORDS: Record<FailureCode, string> = {
  get invalid_location() { return t("failure.invalid_location") },
  get address_blocked() { return t("failure.address_blocked") },
  get too_many_redirects() { return t("failure.too_many_redirects") },
  get redirect_refused() { return t("failure.redirect_refused") },
  get timeout() { return timeoutWords() },
  get network() { return t("failure.network") },
  get too_large() { return t("failure.too_large") },
  get bad_encoding() { return t("failure.bad_encoding") },
  get unexpected_304() { return t("failure.unexpected_304") },
  get malformed() { return t("failure.malformed") },
  get unknown_format() { return t("failure.unknown_format") },
  get too_many_entries() { return t("failure.too_many_entries") },
  get no_usable_entries() { return t("failure.no_usable_entries") },
  get missing_tag() { return t("failure.missing_tag") },
  get budget_exceeded() { return t("failure.budget_exceeded") },
  get deeplink_not_supported() { return t("failure.deeplink_not_supported") },
  get format_changed() { return t("failure.format_changed") },
}

export const SLICE_FAILURE_WORDS: Record<SliceFailureCode, string> = {
  get missing_tag() { return t("sliceFailure.removed") },
  get missing_upstream() { return t("sliceFailure.removed") },
  get no_usable_entries() { return t("sliceFailure.no_usable_entries") },
  get too_many_entries() { return t("sliceFailure.too_many_entries") },
}

const isHttp = (code: Failure): code is HttpFailure => code.startsWith("http_")
/** Why a list's refresh failed: its entries are no servers. */
export const listFailureWords = (code: Failure) => (code === "no_usable_entries" ? t("failure.listNoUsableEntries") : failureWords(code))
export const sliceFailureWords = (code: SliceFailureCode) => SLICE_FAILURE_WORDS[code]
export const failureWords = (code: Failure) => (isHttp(code) ? httpStatus(Number(code.slice("http_".length))) : FAILURE_WORDS[code])

/** "18:04" today, "Nov 1, 18:04" another day. */
export function clock(iso: string, now = Date.now()): string {
  const d = new Date(iso)
  return d.toDateString() === new Date(now).toDateString() ? time(iso) : `${day(iso, now)}, ${time(iso)}`
}

/** Whether a date is more than 12 months from now, before or after, so that its year is worth saying. */
function yearAway(d: Date, now: number): boolean {
  const [before, after] = [new Date(now), new Date(now)]
  before.setFullYear(before.getFullYear() - 1)
  after.setFullYear(after.getFullYear() + 1)
  return d < before || d > after
}

/** "Nov 28", and "Nov 28, 2027" more than 12 months from now. */
export function day(iso: string, now = Date.now()): string {
  const d = new Date(iso)
  return d.toLocaleDateString(intlLocale(), { month: "short", day: "numeric", ...(yearAway(d, now) && { year: "numeric" }) })
}

/** A count with its thousands grouped: "48,213". */
export const count = (n: number) => n.toLocaleString(intlLocale())

/** "EU", "EU and Home", "EU, Home and Lab". */
export const listed = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")}${t("format.and")}${names.at(-1)}`)

/** A local day's short name: "Thu" / "Чт". */
export function weekday(at: number | string | Date): string {
  const raw = new Date(at).toLocaleDateString(intlLocale(), { weekday: "short" })
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw
}

/** A day by its month in full and its date: "November 28". */
export const monthDay = (iso: string) => new Date(iso).toLocaleDateString(intlLocale(), { month: "long", day: "numeric" })

/** "14:05", in local time. */
export const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })

/** A stretch of hours by its local day and its ends, "Mon 06:00–12:00", as a week chart's tooltip names the place it is on. */
export const hoursWords = (start: number, end: number) =>
  `${weekday(start)} ${time(new Date(start).toISOString())}–${time(new Date(end).toISOString())}`

/** How long something was in use, rounded down as `spanUnder` does, so it never says more than passed: "22h", "6d", "0m". */
export const inUseWords = (ms: number) => spanWords(spanUnder(ms) ?? { n: 0, unit: "m" })

/** What the daemon refreshes a source with no interval of its own or its provider's: catalogue.DefaultRefresh. */
export const DEFAULT_REFRESH = 6 * 3600

/** A refresh interval as Settings writes it, "4h", and a day "24h". */
export const refreshWords = (seconds: number) => (seconds === 86_400 ? `24${t("format.unitShort.h")}` : every(seconds))

/** "6h", "30m", "1d". */
export function every(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}${t("format.unitShort.d")}`
  if (seconds % 3600 === 0) return `${seconds / 3600}${t("format.unitShort.h")}`
  return `${Math.round(seconds / 60)}${t("format.unitShort.m")}`
}

const MINUTE = 60_000
const HOUR = 3_600_000
/** A day's two letters, "Tu", the one name a week's picture gives a day, the week's card and the charts' day axis alike. Two
 * tell every day of a week apart, where one letter gives two days T and two S. */
export const dayLetter = (at: number | string) => weekday(at).slice(0, 2)

export const DAY = 86_400_000
const YEAR = 365.25 * DAY
const MONTH = YEAR / 12
const MONTHS_FROM_DAYS = 60

/** A length of time as the page says it. */
export type Span = { n: number; unit: "m" | "h" | "d" | "mo" | "y" }

/** Months and years are whole and rounded down, as a person says them, so a span under a year never reads "12mo". */
const long = (ms: number): Span => (ms < YEAR ? { n: Math.floor(ms / MONTH), unit: "mo" } : { n: Math.floor(ms / YEAR), unit: "y" })

/** Minutes under an hour and never under 1m, hours under a day, days under 60, then months and years. Minutes, hours and days are
 * rounded to the nearest, and the unit is chosen after rounding, so 23.6 hours is 1d. */
export function spanOf(ms: number): Span {
  const minutes = Math.round(ms / MINUTE)
  if (minutes < 60) return { n: Math.max(1, minutes), unit: "m" }
  const hours = Math.round(ms / HOUR)
  if (hours < 24) return { n: hours, unit: "h" }
  const days = Math.round(ms / DAY)
  return days < MONTHS_FROM_DAYS ? { n: days, unit: "d" } : long(ms)
}

/** The longest span `ms` passes, for "over N": each unit rounded down, so the words never claim more. Under a minute, none. */
export function spanUnder(ms: number): Span | null {
  const minutes = Math.floor(ms / MINUTE)
  if (minutes < 1) return null
  if (minutes < 60) return { n: minutes, unit: "m" }
  const hours = Math.floor(ms / HOUR)
  if (hours < 24) return { n: hours, unit: "h" }
  const days = Math.floor(ms / DAY)
  return days < MONTHS_FROM_DAYS ? { n: days, unit: "d" } : long(ms)
}

const UNIT_SHORT = {
  m: "format.unitShort.m",
  h: "format.unitShort.h",
  d: "format.unitShort.d",
  mo: "format.unitShort.mo",
  y: "format.unitShort.y",
} as const satisfies Record<Span["unit"], `format.unitShort.${Span["unit"]}`>

/** The page's one way to write a time: its unit against its number, "59m", "10h", "3d", "10mo", "2y". */
export const spanWords = ({ n, unit }: Span) => `${n}${t(UNIT_SHORT[unit])}`
/** "3d": how long, whichever way it runs. */
export const span = (ms: number) => spanWords(spanOf(Math.abs(ms)))
/** "3h ago", and "just now" under a minute. */
export const ago = (iso: string, now = Date.now()) => (now - Date.parse(iso) < MINUTE ? t("format.justNow") : t("format.ago", { span: span(now - Date.parse(iso)) }))

/** How a time is heard: "3 days", "1 hour". */
const SPOKEN_KEY = { m: "unit.minute", h: "unit.hour", d: "unit.day", mo: "unit.month", y: "unit.year" } as const
const IN_SPOKEN_KEY = { m: "unit.inMinute", h: "unit.inHour", d: "unit.inDay", mo: "unit.inMonth", y: "unit.inYear" } as const
export const spanSpoken = ({ n, unit }: Span) => tp(SPOKEN_KEY[unit], n)

/** The shortest span `ms` stays within, for "within N": each unit rounded up and the unit chosen after rounding, so 59m10s is 1h
 * and 23h10m is 1d, and never under 1m. */
function spanWithin(ms: number): Span {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE))
  if (minutes < 60) return { n: minutes, unit: "m" }
  const hours = Math.ceil(ms / HOUR)
  return hours < 24 ? { n: hours, unit: "h" } : { n: Math.ceil(ms / DAY), unit: "d" }
}

/** How far the page's clock (useNow) can be behind the time: its tick. */
const TICK_MS = 30_000

/** What a timed switch has left until `endsAt`, counted down as a pick's end is: "4h", heard "4 hours". The page's clock may be a
 * tick behind, so a switch made since it last ticked still reads its own hold, 4h and not 5h. */
export function timeLeft(endsAt: string, now: number): { shown: string; heard: string } {
  const left = spanWithin(Math.min(Date.parse(endsAt) - now - TICK_MS, DAY))
  return { shown: spanWords(left), heard: spanSpoken(left) }
}

/** What a UniFi OS trial has left, on the gateway's clock: its end less the view's `generatedAt`, less what this page's clock has
 * counted since it read that view (`readAt`), so a browser whose clock is wrong still counts the gateway's minutes. "4:12", heard
 * "5 minutes"; at its end "0:00", heard as returning. */
export function trialLeft(endsAt: string, generatedAt: string, readAt: number, now: number): { ms: number; shown: string; heard: string } {
  const ms = Math.max(0, Date.parse(endsAt) - Date.parse(generatedAt) - Math.max(0, now - readAt))
  const seconds = Math.ceil(ms / 1000)
  const shown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  return { ms, shown, heard: ms > 0 ? tp("unit.minute", Math.ceil(ms / MINUTE)) : t("trial.returning") }
}

/** When a pin the daemon holds wears off, by its end: "in 2h", heard "in 2 hours", counted as a timed switch's time left. The pin
 * holds firm for the 1, 4 or 24 hours its press asked for and ends whole at its end; a failover moves the slots off it sooner but
 * leaves the pin. A pin made since the page's clock last ticked reads its own length, 1h and not 2h. */
export function wearsOff(endsAt: string, now: number): { shown: string; heard: string } {
  const left = spanWithin(Math.min(Date.parse(endsAt) - now - TICK_MS, DAY))
  return { shown: t("format.in", { span: spanWords(left) }), heard: tp(IN_SPOKEN_KEY[left.unit], left.n) }
}

/** How long a timed switch holds: "1h", "4h", "24h". */
export const holdWords = (seconds: number) => `${seconds / 3600}${t("format.unitShort.h")}`

const BYTES = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 } as const
type SizeUnit = keyof typeof BYTES
const SIZE_UNIT_KEY = { MB: "format.sizeUnit.MB", GB: "format.sizeUnit.GB", TB: "format.sizeUnit.TB" } as const
const sizeUnitWords = (unit: SizeUnit) => t(SIZE_UNIT_KEY[unit])
const tenths = (v: number) => Math.round(v * 10) / 10
const TENTHS = { maximumFractionDigits: 1, useGrouping: false } as const
/** One decimal with the page's decimal mark: "12.5", "12,5" in Russian. */
export const decimal = (v: number) => v.toLocaleString(intlLocale(), { ...TENTHS, minimumFractionDigits: 1 })
/** One decimal under 100 and none from 100, judged after rounding. */
const figure = (v: number) => (tenths(v) < 100 ? decimal(tenths(v)) : String(Math.round(v)))

/** MB under 1 GB, GB, and TB from 1000 GB, each judged after rounding. */
export function unitOf(bytes: number): SizeUnit {
  const gb = tenths(bytes / BYTES.GB)
  return gb >= 1000 ? "TB" : gb >= 1 ? "GB" : "MB"
}

/** Traffic as providers count it, in units of 1024. Zero is "0 MB". */
export function size(bytes: number): string {
  const unit = unitOf(bytes)
  return unit === "MB" && tenths(bytes / BYTES.MB) === 0 ? `0 ${sizeUnitWords("MB")}` : `${figure(bytes / BYTES[unit])} ${sizeUnitWords(unit)}`
}

/** Short-lived connections often have only a few bytes in flight. */
export function transferSize(bytes: number | null): string {
  if (bytes === null) return "—"
  if (bytes < 1024) return `${bytes} ${t("format.sizeUnit.B")}`
  if (bytes < BYTES.MB) return `${figure(bytes / 1024)} ${t("format.sizeUnit.KB")}`
  return size(bytes)
}

/** One decimal under 10 and none from 10, judged after rounding: a rate's figure. */
const rateFigure = (v: number) => (tenths(v) < 10 ? decimal(tenths(v)) : String(Math.round(v)))

/** A live speed in units of 1024 a second: "0 B/s", "512 B/s", "84 KB/s", "5.2 MB/s", and "—" where it isn't known. */
export function transferRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "—"
  const per = t("format.perSecond")
  if (Math.round(bytesPerSec) < 1024) return `${Math.round(bytesPerSec)} ${t("format.sizeUnit.B")}${per}`
  if (Math.round(bytesPerSec / 1024) < 1024) return `${rateFigure(bytesPerSec / 1024)} ${t("format.sizeUnit.KB")}${per}`
  if (Math.round(bytesPerSec / BYTES.MB) < 1024) return `${rateFigure(bytesPerSec / BYTES.MB)} ${t("format.sizeUnit.MB")}${per}`
  return `${rateFigure(bytesPerSec / BYTES.GB)} ${t("format.sizeUnit.GB")}${per}`
}

/** A destination without its port: "example.com" of "example.com:443", "192.0.2.1" of "192.0.2.1:443", "2001:db8::1" of
 * "[2001:db8::1]:443". A bare IPv6 address, or a host with no port, is kept whole. */
export function destinationHost(destination: string): string {
  const d = destination.trim()
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(d)
  if (bracketed) return bracketed[1] as string
  const port = /^([^:]+):\d+$/.exec(d)
  return port ? (port[1] as string) : d
}

/** "14:05:09", in local time: a paused sample's moment. */
export const timeSeconds = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/** A part in its whole's unit: "100 of 250 GB", and "0 of 250 GB" for nothing, or "100 / 250 GB" with "/" between. */
export const sizeOf = (part: number, whole: number, between: "of" | "/" = "of") =>
  `${part > 0 ? figure(part / BYTES[unitOf(whole)]) : "0"} ${between === "of" ? t("format.of") : "/"} ${size(whole)}`

/** Nothing, in a whole's unit: "0 GB". */
export const noSize = (whole: number) => `0 ${sizeUnitWords(unitOf(whole))}`

/** A count in a table's cell: "14", "1.5k", "25k". */
export const compact = (n: number) => (n < 1000 ? String(n) : `${tenths(n / 1000).toLocaleString(intlLocale(), TENTHS)}k`)

const COUNT_KEYS = {
  rule: "count.rule",
  failover: "count.failover",
  server: "count.server",
  connection: "count.connection",
  route: "count.route",
  exit: "count.exit",
  link: "count.link",
  entry: "count.entry",
  destination: "count.destination",
  hit: "count.hit",
  ruleset: "count.ruleset",
  tag: "count.tag",
} as const

/** "1 failover", "3 failovers". */
export function counted(n: number, one: string, many = `${one}s`): string {
  const key = COUNT_KEYS[one as keyof typeof COUNT_KEYS]
  if (key) return tp(key, n, key === "count.tag" ? { count: String(n) } : undefined)
  return `${n} ${n === 1 ? one : many}`
}

/** What is left of a name cut to fit `lines` lines: by the word, or by the letter when the word at the cut is too long for a line of
 * its own, and a comma, opening bracket, hyphen or full stop left at the cut goes too. `measure` lays out a text and says how many lines it
 * takes, the pencil after it included unless `bare`. */
export function cutToLines(name: string, lines: number, measure: (text: string, bare?: boolean) => number): string {
  if (measure(name) <= lines) return name
  const cut = (n: number) => `${name.slice(0, n).replace(/[\s,.([{-]+$/u, "")}…`
  let [fits, over] = [0, name.length]
  while (over - fits > 1) {
    const mid = (fits + over) >> 1
    if (measure(cut(mid)) <= lines) fits = mid
    else over = mid
  }
  const start = name.lastIndexOf(" ", fits)
  if (start <= 0 || /\s/u.test(name[fits])) return cut(fits)
  const end = name.indexOf(" ", fits)
  return measure(name.slice(start + 1, end < 0 ? undefined : end), true) <= 1 ? cut(start) : cut(fits)
}

/** "Nov 23, 14:05", in local time, with the year more than 12 months from now. */
export const moment = (iso: string, now = Date.now()) => `${day(iso, now)}, ${time(iso)}`


/** The unit for ping and latency figures ("ms" / "мс"). */
export const msUnit = () => t("format.msUnit")
/** A ping's figure in whole ms, "67": every ping and every time the page measures in ms is written from it. */
export const msFigure = (v: number) => String(Math.round(v))
/** "67 ms", or the dash where there is no reading. */
export const ms = (v: number | null) => (v === null ? "—" : `${msFigure(v)} ${msUnit()}`)
/** "67 / 70 ms": typical and bad case, or the dash where either is missing. */
export const msPair = (p50: number | null, p95: number | null) => (p50 === null || p95 === null ? "—" : `${msFigure(p50)} / ${msFigure(p95)} ${msUnit()}`)
/** A chart's place's p50 and p95, "76 / 104 ms", with the dash for the figure it lacks, "76 / — ms", or nothing where it has neither. */
export const placePair = (p50: number | null, p95: number | null) =>
  (p50 === null && p95 === null ? "" : `${p50 === null ? "—" : msFigure(p50)} / ${p95 === null ? "—" : msFigure(p95)} ${msUnit()}`)

const REGION_EN = new Intl.DisplayNames(["en"], { type: "region" })
const REGION_RU = new Intl.DisplayNames(["ru"], { type: "region" })
export const countryName = (code: string | null) => (code ? (getLocale() === "ru" ? REGION_RU : REGION_EN).of(code) ?? code : t("common.unknown"))
