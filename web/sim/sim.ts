// The daemon's state and clock, its timers, and its change feed.
import CLIENTS from "../tests/wire/UniFiClientsView.json" with { type: "json" }
import { isoAt, now, wallNow } from "./clock.ts"
import { skips } from "./entries.ts"
import { auroraServers, source } from "./fixtures.ts"
import { gatewayHost } from "./host.ts"
import { AURORA_GROUP } from "./library.ts"
import { groupView, ordered } from "./members.ts"
import { slotView } from "./slot-view.ts"
import type { ChangeEvent, ServerView, SimResponse, State } from "./types.ts"

/** The release's Xray, which the fake runs unless a check says an older one still does. */
export const XRAY = "26.10.31"
export const NO_VPN_CLIENTS: State["vpnClients"] = { known: false, limit: 8, foreign: [] }

/** Numbers the catalogues the fake holds, from a random start, as Go numbers its domain.Catalogue instances. */
let catalogues = Math.floor(Math.random() * 2 ** 32)

/** The daemon as it starts: Aurora, its group, and one VPN Client on it. */
const initialState = (): State => {
  const servers = auroraServers()
  const none = { not: false, values: [] }
  const aurora = groupView(AURORA_GROUP, 1, { name: "All Aurora", members: { sources: { not: false, values: ["aurora"] }, countries: none, protocols: none, include: "", exclude: "" } }, ["eu"])
  return {
    token: "token-1", stopped: false, sessionFails: 0, writeFails: 0, eventsFail: 0, badShape: false, cursor: 100, revision: 41,
    lineages: servers, catalogueInstance: ++catalogues,
    get catalogue() { return this.lineages },
    set catalogue(list: ServerView[]) { this.lineages = list; this.catalogueInstance = ++catalogues },
    slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "group", group: AURORA_GROUP } })]]),
    smartDns: new Map(), listeners: new Map(), ordinals: new Map(), passwords: new Map(),
    gateway: gatewayHost(),
    groups: new Map([[AURORA_GROUP, aurora]]),
    routes: new Map(), writes: new Map(), deletedAt: new Map(),
    sources: new Map([["aurora", ordered(source(1), servers)]]),
    secrets: new Map([["aurora", { url: "https://aurora.example/sub" }]]),
    sourceReads: new Map(), sourceReviews: new Map(), refreshes: new Map(),
    pastedItems: new Map(), pastedDropped: new Map(), pastedSeq: 0, configSeq: 0,
    lists: new Map(), builtIn: { moves7d: 0 },
    listFetchAnswer: null, listFetchEntries: { domains: ["domain:example.com"], ips: ["192.0.2.0/24"], skipped: skips() }, listBundles: new Map(), listProfiles: new Map(), listFetchMs: 0,
    settings: { analyticsRetentionDays: 30, checkForUpdates: true, releaseCandidates: false, revision: 5 },
    clockSkew: 0, keepaliveMs: 15_000, switches: [], replaced: [],
    wan: "up", vpnClients: NO_VPN_CLIENTS, hostname: "gateway", unifiTrouble: null, storageFault: null, unifiClients: CLIENTS.clients,
    unifiAcceptedAt: isoAt(wallNow() - 60e3), unifiKeyAnswer: null,
    core: { version: XRAY, running: XRAY }, smartDnsIpv6Nat: true,
    activity: { tcpAvailable: true, items: [] }, tcpDestroyAvailable: true, closedFlows: [],
    recorder: { session: null, simulate: null, arms: true, generations: 0 },
    resources: {
      daemon: { running: true, cpuPercent: 1.4, rssBytes: 37_548_032, uptimeSeconds: 18_240 },
      core: { running: true, cpuPercent: 0.3, rssBytes: 28_413_952, uptimeSeconds: 18_240 },
      host: { cpus: 4, memTotalBytes: 3_221_225_472 },
      storage: { stateDbBytes: 5_749_728, metricsDbBytes: 1_922_136, dataDirBytes: 81_920_000, diskFreeBytes: 12_456_789_012 },
    },
    version: "v0.1.0", release: "0123456789ab", latest: "v0.1.0", latestRestartsCore: false, candidate: null, candidateRestartsCore: false, checkFails: null,
    update: { startedAt: null, check: { at: null, failure: null }, found: null, running: null, pressedAt: null, last: null },
    unifi: null, readDelay: {}, readHolds: {}, holdReadback: false, readFails: {}, refuses: {}, analyticsFails: false, reads: undefined, log: [],
  }
}

type Timer = ReturnType<typeof setTimeout>

export interface Sim {
  /** What the daemon holds. A reset puts another in its place, so what waits must ask `waited` whether its own still stands. */
  s: State
  /** The ID of the last row made in any recording, which a reset leaves. */
  lastRow: number
  /** The daemon's clock: the wall's, moved on by `elapse`. */
  clockNow(): number
  reset(): void
  /** Runs `run` in `ms`, unless a reset comes first. */
  later(ms: number, run: () => void): void
  /** Keeps a request until `done`, or `done` milliseconds: whether the state it was asked of still stands. */
  waited(res: SimResponse, done: Promise<void> | number): Promise<boolean>
  /** A command commits: the view's next revision, and its event. */
  emit(kind: string, ids?: { slot?: string; source?: string }): void
  /** An event with no command behind it, which leaves the view's revision. */
  announce(kind: string, ids?: { slot?: string; source?: string }): void
  /** Joins a response to the change feed, and what takes it off. */
  stream(res: SimResponse): () => void
  streams(): number
  dropStreams(): void
}

export function createSim(): Sim {
  /** Each open change stream, and the timer of its next keepalive. */
  const sse = new Map<SimResponse, Timer>()
  /** The timers yet to run and the requests waiting on something. A reset clears the one and drops the other, so nothing asked of
   * one state reaches the next. */
  const timers = new Set<Timer>()
  const waiting = new Set<SimResponse>()

  const awaitQuiet = (res: SimResponse) => {
    clearTimeout(sse.get(res))
    const timer = setTimeout(() => { res.write("event: keepalive\ndata: {}\n\n"); awaitQuiet(res) }, sim.s.keepaliveMs)
    /* Node's timer, which a browser's has none of: a quiet stream alone keeps no process running. */
    ;(timer as { unref?: () => void }).unref?.()
    sse.set(res, timer)
  }

  const sim: Sim = {
    s: initialState(), lastRow: 0,
    clockNow: () => wallNow() + sim.s.clockSkew,
    reset() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const res of waiting) res.destroy?.()
      waiting.clear()
      sim.dropStreams()
      sim.s = initialState()
    },
    later(ms, run) {
      const timer = setTimeout(() => { timers.delete(timer); run() }, ms)
      timers.add(timer)
    },
    async waited(res, done) {
      const asked = sim.s
      waiting.add(res)
      await (typeof done === "number" ? new Promise<void>((r) => sim.later(done, r)) : done)
      waiting.delete(res)
      return sim.s === asked
    },
    emit(kind, ids) {
      sim.s.revision++
      sim.announce(kind, ids)
    },
    announce(kind, { slot = null, source = null }: { slot?: string | null; source?: string | null } = {}) {
      const event: ChangeEvent = { id: String(++sim.s.cursor), at: now(), revision: sim.s.revision, kind, slot, source }
      for (const res of sse.keys()) {
        res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)
        awaitQuiet(res)
      }
    },
    stream(res) {
      awaitQuiet(res)
      return () => { clearTimeout(sse.get(res)); sse.delete(res) }
    },
    streams: () => sse.size,
    dropStreams() {
      for (const [res, timer] of sse) {
        clearTimeout(timer)
        res.destroy?.()
      }
      sse.clear()
    },
  }
  return sim
}
