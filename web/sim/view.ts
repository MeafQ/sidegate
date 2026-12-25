// api/state: the whole view.
import { now } from "./clock.ts"
import { osStatus } from "./gateway.ts"
import { groupOut } from "./groups.ts"
import { slotOut } from "./lan.ts"
import { listOut } from "./lists.ts"
import { inIdOrder, ranked } from "./members.ts"
import { routeOut } from "./routes.ts"
import { sourceView } from "./catalogue.ts"
import type { BuiltInExitView, HostView, State, View } from "./types.ts"
import { allServers } from "./usage.ts"

/** The apps this gateway has installed, how unifi-core stands, and the interfaces a slot can listen on. */
const hostOut = (s: State): HostView => {
  const { available, interfaces, capabilities } = s.gateway
  return { hostname: s.hostname, available, osStatus: osStatus(s), interfaces, capabilities }
}
const builtInOut = (s: State): BuiltInExitView => {
  const resolved = allServers(s)
  const order = ranked(resolved, s.catalogue)
  return { id: "all", name: "All servers", resolved, firstChoice: order[0] ?? null, order, moves7d: s.builtIn.moves7d }
}
export const viewOf = (s: State): View => ({
  revision: s.revision, generatedAt: now(), slots: [...s.slots.values(), ...(s.gateway.row ? [s.gateway.row] : [])].map((slot) => slotOut(s, slot)),
  sources: [...s.sources.values()].map((sub) => sourceView(s, sub)), groups: [...s.groups.values()].map(groupOut),
  routes: inIdOrder(s.routes.values()).map((route) => routeOut(s, route)), lists: inIdOrder(s.lists.values()).map((l) => listOut(s, l)), builtIns: [builtInOut(s)],
  /* `badShape` asks for a value no schema has. */
  wan: s.badShape ? "degraded" as "down" : s.wan, core: s.core, unifi: { acceptedAt: s.unifiAcceptedAt }, unifiTrouble: s.unifiTrouble, storageFault: s.storageFault,
  vpnClients: { ...s.vpnClients, foreign: s.vpnClients.foreign.map((f) => ({ trouble: null, retained: false, routes: [], ...f })) },
  host: hostOut(s),
})
