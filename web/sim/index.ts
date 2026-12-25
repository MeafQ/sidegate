// The daemon simulated in memory, over the page's own schema: what the browser checks, `npm run dev` and the static demo run on. Plain
// Node and a browser both load it as it stands.
import { controls } from "./controls.ts"
import { handler, type ServeStatic } from "./protocol.ts"
import { createSim } from "./sim.ts"

export { pinClock } from "./clock.ts"
export { skips } from "./entries.ts"
export { ruleView } from "./exits.ts"
export { acme, failureStates, server, source, troubledSources } from "./fixtures.ts"
export { ALL_CAPABILITIES, BR0, gatewayHost } from "./host.ts"
export { VPN_CLIENT } from "./ingress.ts"
export { feedList, GEOIP, GEOSITE, homeLibrary, library, manualList, PROFILE, profileBucket, routeOf, rule, slice } from "./library.ts"
export { groupView, ranked } from "./members.ts"
export { readPasted } from "./pasted-text.ts"
export { XRAY } from "./sim.ts"
export { HOLDS } from "./slot-edit.ts"
export { gatewayRow, slotView } from "./slot-view.ts"
export type { SimRequest, SimResponse } from "./types.ts"
export { UNIFI_FORBIDDEN, unifiLogin } from "./unifi.ts"

export function createFakeDaemon({ base = "/sidegate/", serveStatic = null, recordLog = true }: { base?: string; serveStatic?: ServeStatic | null; recordLog?: boolean } = {}) {
  const sim = createSim()
  return { handle: handler(sim, base, serveStatic, recordLog), ...controls(sim) }
}
export type FakeDaemon = ReturnType<typeof createFakeDaemon>
