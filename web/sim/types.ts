// The simulator's shapes. What it answers is typed by the page's own schema, so a field Go and the page change fails the typecheck
// here; what it stores beside that is typed below.
import type { z } from "zod"
import type * as schema from "../src/lib/schema.ts"

/** A schema type as its JSON is written, its IDs' brands off. */
export type Wire<T> = T extends z.core.$brand ? string : T extends string | number | boolean | null | undefined ? T : { [K in keyof T]: Wire<T[K]> }

export type LeafExit = Wire<schema.LeafExit>
export type Exit = Wire<schema.Exit>
export type Ingress = Wire<schema.Ingress>
export type VpnClientIngress = Extract<Ingress, { kind: "vpnClient" }>
export type GatewayIngress = Extract<Ingress, { kind: "gateway" }>
export type ProxyIngress = Extract<Ingress, { kind: "proxy" }>
export type ListenerIngress = Extract<Ingress, { kind: "proxy" | "forward" }>
export type SmartDnsIngress = Extract<Ingress, { kind: "smartDns" }>
/** An ingress on LAN bridges, which takes one of the gateway's LAN places. */
export type LanIngress = ListenerIngress | SmartDnsIngress
export type Selection = Wire<schema.Selection>
export type SlotRevert = Wire<schema.SlotRevert>
export type SlotRuleView = Wire<schema.SlotRuleView>
export type SlotView = Wire<schema.SlotView>
export type SlotUnifi = Wire<schema.SlotUnifi>
export type SlotEdit = Wire<schema.SlotEdit>
export type SmartDNSBridge = Wire<schema.SmartDNSBridge>
export type SmartDNSStatus = Wire<schema.SmartDNSStatus>
export type UsageRef = Wire<schema.UsageRef>
export type SliceRef = Wire<schema.SliceRef>
export type RouteView = Wire<schema.RouteView>
export type RouteRuleView = Wire<schema.RouteRuleView>
export type Members = Wire<schema.Members>
export type GroupView = Wire<schema.GroupView>
export type GroupPreview = Wire<schema.GroupPreview>
export type SourceView = Wire<schema.SourceView>
export type RemoteOrigin = Wire<schema.RemoteOrigin>
export type RemoteSource = SourceView & { origin: RemoteOrigin }
export type FeedConfig = Wire<schema.FeedConfig>
export type Skip = Wire<schema.Skip>
export type Diagnostic = Wire<schema.Diagnostic>
export type RefreshEvent = Wire<schema.RefreshEvent>
export type ReplacedEvent = Wire<schema.ReplacedEvent>
export type ServerView = Wire<schema.ServerView>
export type ServerName = Wire<schema.Name>
export type Seen = Wire<schema.Seen>
export type ServerPage = Wire<schema.ServerPage>
export type ProbeResult = Wire<schema.ProbeResult>
export type AnalyticsBucket = Wire<schema.AnalyticsBucket>
export type AnalyticsReport = Wire<schema.AnalyticsReport>
export type SourceBucket = Wire<schema.SourceBucket>
export type SourceReport = Wire<schema.SourceReport>
export type SwitchEvent = Wire<schema.SwitchEvent>
export type ChangeEvent = Wire<schema.ChangeEvent>
export type Holds = Wire<schema.Holds>
export type MatchSourceView = Wire<schema.MatchSourceView>
export type FeedView = Wire<schema.FeedView>
export type SliceView = Wire<schema.SliceView>
export type ListInspection = Wire<schema.ListInspection>
export type MatchResponse = Wire<schema.MatchResponse>
export type RouteMatch = Wire<schema.RouteMatch>
export type DraftMatch = Wire<schema.DraftMatch>
export type GatewayView = Wire<schema.GatewayView>
export type RecordingView = Wire<schema.RecordingView>
export type RecordingItem = Wire<schema.RecordingItem>
export type BuiltInExitView = Wire<schema.BuiltInExitView>
export type View = Wire<schema.View>
export type {
  CatalogView, CloseFlowsView, Failure, GatewayOsStatus, GatewayScope, HostCapabilities, HostInterface, HostView, ListText, ListUrl, ProfileBucket,
  ResourcesView, Session, SettingsView, Skipped, SourceText, UniFiClientsView, UpdateView,
} from "../src/lib/schema.ts"
import type {
  CoreView, FeatureCapability, Failure, GatewayScope, HostCapabilities, HostInterface, ProfileBucketInfo, ProfileInspection, ResourcesView, SettingsView, Skipped,
  TagCount, UniFiClient, UnifiTrouble, UpdateView, WanState,
} from "../src/lib/schema.ts"

/** A refusal as it is answered: its status beside its body. */
export type Refusal = Omit<Wire<schema.ErrorBody>, "reason"> & { status: number; reason: string; diagnostics?: Diagnostic[] }
export type ErrorAnswer = Omit<Refusal, "status">
/** `T`, or the refusal that came of it. */
export type OrRefusal<T> = (T & { refusal?: undefined }) | ({ [K in keyof T]?: undefined } & { refusal: Refusal })

/** A request as Node's http and the demo's transport both hand it over, its header names in lower case. */
export interface SimRequest {
  method: string
  url: string
  headers: Record<string, string | undefined>
  on(event: string, listener: () => void): unknown
}
export interface SimResponse {
  writeHead(code: number, headers?: Record<string, string>): unknown
  write(chunk: string): unknown
  end(chunk?: string): unknown
  destroy?(): unknown
}
/** One request as the log keeps it. */
export interface LogEntry {
  method: string
  path: string
  search: string
  status: number
  ifMatch: string | null
  ifNoneMatch: string | null
  csrf: string | null
  unifiCsrf: string | null
  idempotencyKey: string | null
  contentType: string | null
  body: string
  replayed: boolean
}
export interface Answer { code: number; data: unknown; headers: Record<string, string> }

/** A route's rule as stored, its entries in the core's syntax. */
export type StoredRule = Omit<RouteRuleView, "domains" | "ips">
export type StoredRoute = Omit<RouteView, "rules" | "usedBy"> & { rules: StoredRule[] }

/** Entries in the core's syntax. */
export interface Entries { domains: string[]; ips: string[] }
/** One slice of a list: sample entries, which a match test reads, and the counts the view shows, which may stand for more. */
export interface StoredSlice extends Entries {
  domainCount: number
  ipCount: number
  skipped: Skipped
  updatedAt: string | null
  failure: SliceView["failure"]
}
/** A bundle's tag, with sample entries a rule that loads it matches. */
export type BundleTag = TagCount & { entries?: Entries }
export interface Bundle { format: "geosite" | "geoip"; tags: BundleTag[] }
export type StoredBucket = ProfileBucketInfo & { entries?: Entries }
/** A routing profile; one with no `order` matches in the usual one. */
export type Profile = Omit<ProfileInspection, "buckets" | "order"> & { order?: ProfileInspection["order"]; buckets: StoredBucket[] }
/** What a feed holds, a bundle's tags counted from its catalog. */
export type StoredHolds = Exclude<Holds, { kind: "geodat" }> | Omit<Extract<Holds, { kind: "geodat" }>, "tags">
interface ListHead { id: string; revision: number; name: string; slices: Record<string, StoredSlice> }
export interface ManualList extends ListHead { kind: "manual"; text: string }
export interface FeedList extends ListHead, Pick<FeedView, "refreshEverySeconds" | "paused" | "dueAt" | "fetch"> {
  kind: "feed"
  url: string
  holds: StoredHolds
  /** A bundle's tags as last read. */
  catalog: BundleTag[]
  profile: Profile | null
}
export type StoredList = ManualList | FeedList
export interface Library { lists: Map<string, StoredList>; routes: Map<string, StoredRoute> }

/** What uses a group: a slot's bare ID stands for its direct use. */
export type Usage = string | UsageRef
export type StoredGroup = Omit<GroupView, "usedBy"> & { usedBy: Usage[] }
export type GroupInput = Pick<GroupView, "name"> & { members: Omit<Members, "box"> & Partial<Pick<Members, "box">>; ticked?: string[] }
/** Whether a name pattern matches a name. */
export type ReadsPattern = (pattern: string, name: string) => boolean

/** A server as `readPasted` reads one: `key` its connection, `text` its own entry. */
export interface PastedServer { key: string; protocol: ServerView["protocol"]; label: string; host: string; port: number; secret: string; text: string }
export type EntryRefused = Pick<Diagnostic, "code" | "field">
/** One entry of pasted text: the place of its server among those read, or why it has none. */
export type PastedConfig = { name: string } & ({ server: number; refused?: undefined } | { refused: EntryRefused })
export interface Pasted { servers: PastedServer[]; configs: PastedConfig[]; diagnostics: Diagnostic[] }
/** A pasted source's server: its ID, and its entry. */
export interface PastedItem { id: string; entry: PastedServer }

/** What a source's new URL lists, or how reading it ends. */
export interface SourceRead { servers?: ServerView[]; failure?: Failure; ended?: boolean }
/** A new URL's read held until its write is confirmed. */
export interface SourceReview { change: string; servers: ServerView[]; usedBy: UsageRef[]; expires: number }

export interface OpenFlow { slot: string; network: "tcp" | "udp"; destination: string; flows: number; clientIP?: string; originalDestination?: string; byAddress?: boolean }
/** One route decision or LAN meter open. */
export interface Hit {
  slot: string
  destination: string
  clientIP?: string
  clientName?: string
  network?: RecordingItem["network"]
  originalDestination?: string
  byAddress?: boolean
  protocol?: string
  rule?: string | null
  exit?: RecordingItem["lastExit"]
  at?: number
  up?: number
  down?: number
}
/** A hit played `at` ms after Record, and again every `every`. */
export type ScriptedHit = Hit & { at: number; every: number }
export type RecordingRow = Omit<RecordingItem, "clientName"> & { decided: number }
export interface RecordingSession extends Pick<RecordingView, "generation" | "scope" | "stoppedAt" | "tcpAvailable" | "interrupted" | "capped" | "expired" | "dropped"> {
  owner: string
  state: "recording" | "stopped"
  startedAt: string
  expiresAt: string
  started: number
  simulated: number
  rows: Map<string, RecordingRow>
  names: Map<string, string>
  keepUntil: number
  /** Another tab's. */
  elsewhere?: boolean
}

/** What the runtime reports of a Network routing's bridge over a healthy one. */
export type SmartDnsFacts = Partial<Omit<SmartDNSBridge, "bridge" | "addresses" | "ipv6Redirect">>
export type SmartDnsReport = SmartDnsFacts & { bridges?: Record<string, SmartDnsFacts> }

export type Feature = Exclude<keyof HostCapabilities, "kernel" | "iptablesBackend">
/** A host's probe, each feature it leaves out supported. */
export type HostProbe = Pick<HostCapabilities, "kernel" | "iptablesBackend"> & Partial<Record<Feature, Partial<FeatureCapability>>>
/** The gateway as the fake has it: the Gateway services exit's row while on, and unifi-core as its host has it. */
export interface GatewayHost {
  row: SlotView | null
  available: GatewayScope
  /** Whether unifi-core.service is loaded, and has its group. */
  core: boolean
  group: boolean
  /** unifi-core's drop-in in place and loaded, and unifi-core restarted into its group. */
  placed: boolean
  live: boolean
  /** The version the exit was last turned off at. */
  retired: number
  restarts: number
  interfaces: HostInterface[]
  capabilities: HostCapabilities
}

type ForeignClient = Wire<schema.VpnClients>["foreign"][number]
/** UniFi's VPN Clients; a foreign one without a trouble, routes or word of being retained has none. */
export type StoredVpnClients = Omit<Wire<schema.VpnClients>, "foreign"> & { foreign: (Pick<ForeignClient, "id" | "name" | "enabled"> & Partial<ForeignClient>)[] }

export interface UpdateRecord {
  /** When the last check began. */
  startedAt: string | null
  check: UpdateView["check"]
  found: { version: string; restartsCore: boolean } | null
  running: UpdateView["running"]
  pressedAt: string | null
  last: UpdateView["last"]
  /** The channel the check was of, and the one the last press was of; left out, the stable releases. */
  candidates?: boolean
  attemptCandidates?: boolean
}

/** The reasons `refuses` takes: refusals of a state the fake has no other way into. */
export type StateRefusal = "lifecycleRunning" | "mixedFormats" | "notSaved" | "probeUnfinished"

/** Everything the daemon holds, which a reset makes anew and a check sets. */
export interface State {
  token: string
  stopped: boolean
  /** How many more reads of the session, writes and change streams fail. */
  sessionFails: number
  writeFails: number
  eventsFail: number
  /** Whether the view carries a value no schema has. */
  badShape: boolean
  cursor: number
  revision: number
  /** The servers. Each list set as `catalogue` is another instance, as each catalogue Go builds is, and a server page's cursor names
   * the one it read. Go keeps a Test's health apart from its catalogue, so the probe writes `lineages` alone. */
  lineages: ServerView[]
  catalogueInstance: number
  catalogue: ServerView[]
  slots: Map<string, SlotView>
  /** What the runtime reports of each Network routing over a healthy one, by slot: a patch of every bridge's facts, and in `bridges`
   * one of each bridge's own over it. */
  smartDns: Map<string, SmartDnsReport>
  /** The error each bridge of a proxy or forward fails with, by slot, then bridge. */
  listeners: Map<string, Record<string, string>>
  /** The ordinal each LAN slot was allocated, which sets Network routing's ports. One seeded takes its own when it is first asked for. */
  ordinals: Map<string, number>
  /** Each proxy slot's password, which no view holds. */
  passwords: Map<string, string>
  gateway: GatewayHost
  groups: Map<string, StoredGroup>
  routes: Map<string, StoredRoute>
  /** The first answer to each Idempotency-Key. */
  writes: Map<string, { request: string; answer: Answer }>
  /** The revision each deleted item was at, which its ID carries on from. */
  deletedAt: Map<string, number>
  sources: Map<string, SourceView>
  secrets: Map<string, { url: string | null }>
  /** What a source's new URL answers, by URL. Any other new URL lists what its source has. */
  sourceReads: Map<string, SourceRead>
  /** Each new URL's read a write was refused for the uses it would leave with no server, by its confirmation. */
  sourceReviews: Map<string, SourceReview>
  /** Each source's refreshes, newest first, a write of pasted servers among them. */
  refreshes: Map<string, RefreshEvent[]>
  /** Each pasted source's servers, in its order. */
  pastedItems: Map<string, PastedItem[]>
  /** Each pasted source's servers a whole paste dropped, missing now: a later paste or Add of one brings it back under its id. */
  pastedDropped: Map<string, PastedItem[]>
  pastedSeq: number
  configSeq: number
  lists: Map<string, StoredList>
  /** All servers' own: its forced moves. */
  builtIn: { moves7d: number }
  /** Why every read of a feed's URL fails, or null. */
  listFetchAnswer: Failure | null
  /** What a URL that holds one list holds, as Go's page daemon reads every such URL. */
  listFetchEntries: Entries & { skipped: Skipped }
  /** Bundles of tagged lists by URL, beside the geosite.dat and geoip.dat any URL names by its file. */
  listBundles: Map<string, Bundle>
  /** Routing profiles by URL, as Go's inspection gives each. */
  listProfiles: Map<string, Profile>
  /** How long a read of a feed's URL takes, an inspection's or a write's. */
  listFetchMs: number
  settings: SettingsView
  /** How far the daemon's clock runs ahead of the wall's, which `elapse` moves on. */
  clockSkew: number
  /** How long a change stream is quiet before its next keepalive. */
  keepaliveMs: number
  switches: SwitchEvent[]
  /** GET /api/replaced: servers a refresh kept across a changed connection. */
  replaced: ReplacedEvent[]
  wan: WanState
  vpnClients: StoredVpnClients
  hostname: string
  unifiTrouble: UnifiTrouble | null
  /** What keeps the disk from taking a write, which refuses every one, or null. */
  storageFault: View["storageFault"]
  unifiClients: UniFiClient[]
  /** When UniFi last answered the key, or null since a start until it does. */
  unifiAcceptedAt: string | null
  /** How UniFi answers a try of a key: null takes it. */
  unifiKeyAnswer: Exclude<UnifiTrouble, "noKey"> | null
  core: CoreView
  /** Whether the kernel can redirect IPv6 DNS, on every bridge whose facts (`smartDns`) don't say. */
  smartDnsIpv6Nat: boolean
  /** The open flows a recording's sample counts; they never add a row. */
  activity: { tcpAvailable: boolean; items: OpenFlow[] }
  /** Whether the gateway's kernel can close single TCP sockets, as every RecordingView says it. */
  tcpDestroyAvailable: boolean
  /** Each Close active sessions the daemon took, in order, `clientIP` "" for the whole connection. */
  closedFlows: { slot: string; clientIP: string }[]
  /** The traffic recorder, as Go's: one session at most, owned by a tab's token. `simulate` plays the demo's traffic as the daemon's
   * clock runs; `arms` false fails the next Start as an unconfirmed arm does. */
  recorder: { session: RecordingSession | null; simulate: ScriptedHit[] | null; arms: boolean; generations: number }
  resources: ResourcesView
  /** The build api/session names: a release's tag and content name, or a checkout's "dev-…" and null. */
  version: string
  release: string | null
  /** The release the releases address has marked Latest, or null for a 404, and whether it carries another core. */
  latest: string | null
  latestRestartsCore: boolean
  /** The head of the release candidates' channel, which its own address names, or null for a 404, and whether it carries another core. */
  candidate: string | null
  candidateRestartsCore: boolean
  /** Why a check learns nothing, when that is no 404, or null. */
  checkFails: UpdateView["check"]["failure"]
  update: UpdateRecord
  /** UniFi's CSRF token while the fake plays UniFi's login in front of it, or null. */
  unifi: string | null
  /** Milliseconds a GET of a path waits before it is answered, so a check can see what the page shows meanwhile. */
  readDelay: Record<string, number>
  /** What the GETs of a path wait on before they are answered, from `holdReads` until its release. */
  readHolds: Record<string, Promise<void>>
  /** Whether an Exit write's move waits for `readback` before the runtime shows it. */
  holdReadback: boolean
  /** How many more GETs of a path answer 502, as the gateway's nginx does while the daemon won't answer it. */
  readFails: Record<string, number>
  /** Why a request is refused, by its method and path. */
  refuses: Record<string, StateRefusal>
  /** Whether reads of the analytics fail, as a daemon whose metrics store won't answer. */
  analyticsFails: boolean
  /** The analytics from `from` to `to`, of the lineages and sources named, or of all. */
  analytics?: (from: number, to: number, bucketSeconds: number, lineages: string[], sources: string[]) => AnalyticsBucket[]
  /** How the daemon reads a name pattern, or undefined for JavaScript's reading. */
  reads: ReadsPattern | undefined
  log: LogEntry[]
}
