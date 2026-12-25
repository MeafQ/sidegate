// What a check does to the daemon beside its API: what it holds as things stand, another writer's changes, and the runtime's word.
import { newSource, removeSource, resolveGroups } from "./catalogue.ts"
import { now } from "./clock.ts"
import { acme, missing, refresh, server } from "./fixtures.ts"
import { running } from "./exits.ts"
import { forgetGroup } from "./groups.ts"
import { gatewayHost, normalizeCapabilities } from "./host.ts"
import { patchSmartDns } from "./lan.ts"
import { forgetList, readNow } from "./lists.ts"
import { ordered } from "./members.ts"
import { addPasted, itemsOf, pastedSeed, pasteOver } from "./pasted.ts"
import { openRecording, recordEvent } from "./recording.ts"
import { forgetRoute, syncSlotsOn } from "./routes.ts"
import { storeSettings } from "./settings.ts"
import type { Sim } from "./sim.ts"
import { expireDue } from "./slot-edit.ts"
import { GATEWAY, revised, unifiNamed } from "./slot-view.ts"
import { forgetSlot } from "./slots.ts"
import type { FeedList, GatewayHost, Hit, HostProbe, ServerView, SettingsView, SlotRuleView, SlotView, SmartDnsFacts, SourceView, State, StoredGroup, StoredList, StoredRoute, StoredSlice, UpdateView } from "./types.ts"
import { leafExitOf, refreshUsedBy } from "./usage.ts"

type Ended = NonNullable<UpdateView["last"]>
/** Whether the page hears of a change. */
interface Heard { announce?: boolean }

/** The item a check names, which it must have seeded. */
const held = <T>(items: ReadonlyMap<string, T>, id: string): T => {
  const item = items.get(id)
  if (item === undefined) throw new Error(`The fake daemon holds no ${id}`)
  return item
}

export const controls = (sim: Sim) => ({
  reset: sim.reset,
  log: () => sim.s.log,
  slot: (id: string) => sim.s.slots.get(id),
  slots: () => [...sim.s.slots.values()],
  group: (id: string) => sim.s.groups.get(id),
  groups: () => [...sim.s.groups.values()],
  route: (id: string) => sim.s.routes.get(id),
  routes: () => [...sim.s.routes.values()],
  list: (id: string) => sim.s.lists.get(id),
  lists: () => [...sim.s.lists.values()],
  source: (id: string) => sim.s.sources.get(id),
  sources: () => [...sim.s.sources.values()],
  catalogue: () => sim.s.catalogue,
  settings: () => sim.s.settings,
  sseClients: () => sim.streams(),
  /** The write-only fields as stored: the view never shows them. */
  secrets: (id: string) => sim.s.secrets.get(id),
  /** A proxy slot's password as stored, which no view holds, or undefined. */
  password: (id: string) => sim.s.passwords.get(id),
  /** The Gateway services exit as the fake holds it: its row while on, and the gateway's tiers and drop-in. */
  gateway: () => sim.s.gateway,
  /** The recorder as the fake holds it, or null: its owner token, state and rows, and `elsewhere` for another tab's. */
  recording: () => sim.s.recorder.session,
  /** Each Close active sessions taken, in order. */
  closedFlows: () => sim.s.closedFlows,

  set: (patch: Partial<State>) => { Object.assign(sim.s, patch) },
  /** Seeds the Gateway services exit, `gatewayHost`'s fields over its own, and what it uses with it. */
  setGateway(host?: Parameters<typeof gatewayHost>[0]) {
    sim.s.gateway = gatewayHost(host)
    refreshUsedBy(sim)
  },
  /** Replaces the gateway's probed kernel/tool capabilities and announces a host change. */
  setCapabilities(probe?: HostProbe) {
    sim.s.gateway.capabilities = normalizeCapabilities(probe)
    sim.announce("host")
  },
  /** The gateway's own read changes: its tiers, its interfaces, the drop-in placed or gone, unifi-core restarted into its group. */
  changeHost(patch: Partial<GatewayHost>) {
    Object.assign(sim.s.gateway, patch)
    sim.emit("host")
  },
  /** The daemon's word of the Gateway services slot's row changes: `patch` over it as it stands. */
  changeGateway(patch: Partial<SlotView>) {
    const { gateway } = sim.s
    if (!gateway.row) throw new Error("The Gateway services exit is off")
    gateway.row = { ...gateway.row, ...patch }
    sim.emit("slot", { slot: GATEWAY })
  },
  /** Holds every GET of `rel` not yet answered until the release, which answers each as things then stand. Held here, where
   * the answer is made, a change made meanwhile is in no answer before the release, whenever the page sent its read. */
  holdReads(rel: string) {
    const { readHolds } = sim.s
    let release = () => {}
    readHolds[rel] = new Promise((done) => { release = done })
    return () => { delete readHolds[rel]; release() }
  },
  /** The runtime shows a held move: what the slot is on is now applied. */
  readback(id: string) {
    const { s } = sim
    const current = held(s.slots, id)
    const { applied } = running(leafExitOf(s, current.exit), s.catalogue)
    const rules = current.rules.map((r) => (r.pending ? { ...r, appliedServer: r.server, pending: false, applied: running(r.exit, s.catalogue).applied } : r))
    s.slots.set(id, { ...current, rules, appliedServer: current.server, pending: false, runtime: { ...current.runtime, applied } })
    sim.emit("slot", { slot: id })
  },
  /** Another writer renames a slot. */
  renameSlot(id: string, name: string) {
    const { s } = sim
    const current = held(s.slots, id)
    s.slots.set(id, revised(current, current.version + 1, { name, exit: current.exit, revert: current.revert, rules: current.rules }, s.routes, s.catalogue))
    sim.emit("slot", { slot: id })
  },
  /** Another writer changes a slot, or deletes it with `null`. `announce` false is a change the page hasn't heard of yet. */
  changeSlot(id: string, patch: Partial<SlotView> | null, { announce = true }: Heard = {}) {
    const { s } = sim
    const current = held(s.slots, id)
    if (patch === null) forgetSlot(sim, current)
    else {
      const next = { ...current, ...patch }
      s.slots.set(id, { ...next, ...unifiNamed(next, patch.name ?? current.unifi?.name ?? next.name), version: current.version + 1 })
      refreshUsedBy(sim)
    }
    if (announce) sim.emit("slot", { slot: id })
    else s.revision++
  },
  /** The daemon's word of one rule of a slot changes: `patch` over it as it stands. */
  changeRule(slotId: string, ruleId: string, patch: Partial<SlotRuleView>) {
    const current = held(sim.s.slots, slotId)
    sim.s.slots.set(slotId, { ...current, rules: current.rules.map((r) => (r.id === ruleId ? { ...r, ...patch } : r)) })
    sim.emit("slot", { slot: slotId })
  },
  /** Another writer deletes a slot. */
  deleteSlot(id: string) {
    forgetSlot(sim, held(sim.s.slots, id))
    sim.emit("slot", { slot: id })
  },
  /** The owner's UniFi routes come to point at a slot's VPN Client. */
  reference(id: string) {
    const slot = held(sim.s.slots, id)
    if (!slot.unifi) throw new Error(`${id} has no VPN Client`)
    sim.s.slots.set(id, { ...slot, unifi: { ...slot.unifi, routes: [{ name: "To EU", kind: "traffic route", enabled: true, killSwitch: false }] } })
  },
  /** The runtime reports Network routing anew: `patch` over what it says of every bridge, or of `bridge` alone, as
   * `{ contentFiltering: true }`, `{ externalDns: ["1.1.1.1"] }` or `{ errorCode: "smart_dns_routing" }`. */
  changeSmartDns(id: string, patch: SmartDnsFacts, bridge?: string) {
    patchSmartDns(sim.s, id, patch, bridge)
    sim.emit("slot", { slot: id })
  },
  /** A proxy or forward fails on some of its bridges: `{ br20: "port_busy" }`, or `{}` once it listens on them all. */
  failListener(id: string, faults: Record<string, string>) {
    sim.s.listeners.set(id, faults)
    sim.emit("slot", { slot: id })
  },
  /** Another writer changes a route, or deletes it with `null`. `announce` false is a change the page hasn't heard of yet. */
  changeRoute(id: string, patch: Partial<StoredRoute> | null, { announce = true }: Heard = {}) {
    const { s } = sim
    const current = held(s.routes, id)
    if (patch === null) forgetRoute(sim, current)
    else {
      s.routes.set(id, { ...current, ...patch, revision: current.revision + 1 })
      syncSlotsOn(s, id)
      refreshUsedBy(sim)
    }
    if (announce) sim.emit("route")
    else s.revision++
  },
  /** Another writer renames a group. */
  renameGroup(id: string, name: string) {
    const current = held(sim.s.groups, id)
    sim.s.groups.set(id, { ...current, name, revision: current.revision + 1 })
    sim.emit("group")
  },
  /** Another writer deletes a group. */
  deleteGroup(id: string) {
    forgetGroup(sim.s, held(sim.s.groups, id))
    sim.emit("group")
  },
  /** Another writer changes a list, or deletes it with `null`. */
  changeList(id: string, patch: Partial<StoredList> | null) {
    const current = held(sim.s.lists, id)
    if (patch === null) forgetList(sim.s, current)
    else sim.s.lists.set(id, { ...current, ...patch, revision: current.revision + 1 } as StoredList)
    sim.emit("list")
  },
  /** A read of a feed ends: it worked, bringing `slices` (patches by slice name), or failed for `failureCode`. No revision moves. */
  fetchedList(id: string, { failureCode = null, missingTags = [], slices = {} }: Partial<Pick<FeedList["fetch"], "failureCode" | "missingTags">> & { slices?: Record<string, Partial<StoredSlice>> } = {}) {
    const current = held(sim.s.lists, id)
    if (current.kind !== "feed") throw new Error(`${id} is no feed`)
    const { fetch } = current
    const next: FeedList["fetch"] = failureCode ? { ...fetch, outcome: "failed", checkedAt: now(), failures: fetch.failures + 1, failureCode, missingTags } : { ...fetch, ...readNow() }
    const patched = Object.fromEntries(Object.entries(slices).map(([name, patch]) => [name, { ...current.slices[name], ...patch }]))
    sim.s.lists.set(id, { ...current, fetch: next, slices: { ...current.slices, ...patched } })
    sim.announce("list")
  },
  /** Another writer renames a source. */
  renameSource(id: string, name: string) {
    const current = held(sim.s.sources, id)
    sim.s.sources.set(id, { ...current, name, revision: current.revision + 1 })
    sim.emit("source", { source: id })
  },
  /** Another writer deletes a source. */
  deleteSource(id: string) {
    const refusal = removeSource(sim, id)
    if (refusal) throw new Error(`deleteSource ${id}: ${refusal.message}`)
  },
  /** Another writer changes a group or a source, as a slot that leaves it changes them. */
  changeOwner(...[kind, id, patch]: [kind: "group", id: string, patch: Partial<StoredGroup>] | [kind: "source", id: string, patch: Partial<SourceView>]) {
    const { groups, sources } = sim.s
    if (kind === "group") groups.set(id, { ...held(groups, id), ...patch })
    else sources.set(id, { ...held(sources, id), ...patch })
    sim.emit(kind, kind === "group" ? {} : { source: id })
  },
  /** A refresh changes the source's servers without moving its revision. `announce` false is one the page hasn't heard of. */
  refreshDocument(id: string, { addServer, announce = true }: Heard & { addServer?: ServerView } = {}) {
    const { s } = sim
    const current = held(s.sources, id)
    if (addServer) s.catalogue = [...s.catalogue, addServer]
    s.sources.set(id, ordered(current, s.catalogue))
    if (announce) sim.emit("source", { source: id })
  },
  /** Simulates a remote source refresh completing cleanly, updating checkedAt and refresh history. */
  completeSourceRefresh(id: string) {
    const { s } = sim
    const current = s.sources.get(id)
    if (current?.origin.kind !== "remote") return
    const at = now()
    s.sources.set(id, { ...current, origin: { ...current.origin, fetch: { ...current.origin.fetch, checkedAt: at, failures: 0, failureCode: null } } })
    s.refreshes.set(id, [refresh(at), ...(s.refreshes.get(id) ?? [])])
    sim.emit("source", { source: id })
  },
  /** The reference feed joins Aurora as a second source. The servers labelled in `missing` left the feed. */
  addAcme({ missing: left = [] }: { missing?: string[] } = {}) {
    const { s } = sim
    const { servers, source } = acme()
    s.catalogue = [...s.catalogue, ...servers.map((l) => (left.includes(l.label) ? missing(l) : l))]
    s.sources.set(source.id, ordered(source, s.catalogue))
    s.secrets.set(source.id, { url: "https://acme.example/sub" })
  },
  /** Another writer pastes source `id`, the servers `text` lists. Their ids, in its order. */
  pasteSource(id: string, name: string, text: string) {
    pasteOver(sim, { ...newSource(sim.s, id, { kind: "manual" }), name, nameSet: true }, pastedSeed(text))
    return itemsOf(sim.s, id).map((i) => i.id)
  },
  /** Another writer adds the servers `text` lists to pasted source `id`, as its Add servers does. */
  addPastedServers(id: string, text: string) { addPasted(sim, held(sim.s.sources, id), pastedSeed(text)) },
  /** Probes change what the daemon says of the servers. */
  updateServers(catalogue: ServerView[]) {
    sim.s.catalogue = catalogue
    sim.emit("catalogue")
  },
  prependServer() {
    const { s } = sim
    s.catalogue = [server("l-ber", "Berlin", "DE", 12), ...s.catalogue]
    s.sources.set("aurora", ordered(held(s.sources, "aurora"), s.catalogue))
    sim.emit("catalogue")
  },
  /** Server `id` left its source's feed: it stays in the catalogue, missing, and its source and groups rank it no
   * more. The real daemon's control commits no command, so the page hears of it and the view's revision stays. */
  missServer(id: string) {
    const { s } = sim
    const left = s.catalogue.find((l) => l.id === id)
    if (!left) throw new Error(`The fake daemon holds no server ${id}`)
    s.catalogue = s.catalogue.map((l) => (l.id === id ? missing(l) : l))
    const owner = held(s.sources, left.source)
    s.sources.set(owner.id, { ...ordered(owner, s.catalogue), stored: owner.stored - 1, missing: owner.missing + 1 })
    resolveGroups(s)
    sim.announce("catalogue")
    sim.announce("source", { source: owner.id })
    sim.announce("group")
  },
  /** A route decision or a LAN meter's open reaches the running recording, as Go's webhook and listeners deliver them. */
  recordHit(hit: Hit) {
    const { session } = sim.s.recorder
    if (session) recordEvent(sim, session, hit)
  },
  /** What stops a recording by itself: `capped` at the row limit, `interrupted` by a core restart, `dropped` events. */
  recordTrouble(trouble: { capped?: boolean; interrupted?: boolean; dropped?: number } = {}) {
    const { session } = sim.s.recorder
    if (session) Object.assign(session, trouble)
  },
  /** Another tab starts its own recording, which this one only reads as busy, or with `false` it ends. */
  recordElsewhere(on = true) {
    sim.s.recorder.session = null
    if (on) openRecording(sim, "another-tab-secret-token", "", sim.clockNow()).elsewhere = true
  },
  /** Whether the gateway's kernel can close single TCP sockets, as every RecordingView says it. */
  setTcpDestroyAvailable(on: boolean) { sim.s.tcpDestroyAvailable = on },
  /** The daemon's clock moves on by `ms`, and every timed switch that falls due by then returns. */
  elapse(ms: number) {
    sim.s.clockSkew += ms
    expireDue(sim)
  },
  /** Another writer changes a setting. */
  changeSettings(patch: Partial<Omit<SettingsView, "revision">>) { storeSettings(sim, patch) },
  /** The disk stops taking writes, `{ kind, since }`, or takes them again, null. */
  changeStorage(fault: State["storageFault"]) {
    sim.s.storageFault = fault
    sim.announce("state")
  },
  /** The update that runs ends: `outcome`, and for failed a `reason`. */
  endUpdate({ outcome, reason = null, message = null }: Pick<Ended, "outcome"> & Partial<Pick<Ended, "reason" | "message">>) {
    const { running: run, pressedAt } = sim.s.update
    if (!run || pressedAt === null) throw new Error("No update runs")
    sim.s.update = { ...sim.s.update, running: null, last: { ...run, at: pressedAt, outcome, reason, message } }
  },
  rotateToken() { sim.s.token = `token-${Number(sim.s.token.split("-")[1]) + 1}` },
  /** The daemon stops: the stream drops and every API request fails until `start`. */
  stop() {
    sim.s.stopped = true
    sim.dropStreams()
  },
  start() { sim.s.stopped = false },
  dropEvents: sim.dropStreams,
})
