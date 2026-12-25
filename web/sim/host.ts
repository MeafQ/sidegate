// The gateway as its host's probe has it, and what a host can't do.
import { refuse } from "./refusals.ts"
import { NO_SCOPE } from "./ingress.ts"
import type { Feature, GatewayHost, HostCapabilities, HostInterface, HostProbe, Refusal } from "./types.ts"

/** The gateway's interface the fake has, and Go's page daemon too: the LAN bridge, which UniFi gives no name here. */
export const BR0: HostInterface = { name: "br0", address: "192.168.1.1", prefix: "192.168.1.0/24", ipv6: false }

/** As Go's hostcap.Report on the wire: each feature supported unless the probe says otherwise, a false `indeterminate` left out. */
export const normalizeCapabilities = ({ kernel, iptablesBackend, ...features }: HostProbe = {}): HostCapabilities => {
  const feature = (name: Feature) => {
    const { supported = true, indeterminate = false, missing = [] } = features[name] ?? {}
    return { supported, ...(indeterminate && { indeterminate }), ...(missing.length > 0 && { missing: [...missing] }) }
  }
  return {
    ...(kernel && { kernel }), ...(iptablesBackend && { iptablesBackend }),
    base: feature("base"), policyRouting: feature("policyRouting"), network: feature("network"), vpnClient: feature("vpnClient"), gateway: feature("gateway"),
  }
}
export const ALL_CAPABILITIES = normalizeCapabilities()

/** The feature each kind of slot needs, and what Go's refusal calls it. A listener needs none. */
const NEEDS = new Map<string, [feature: Feature, what: string]>([["smartDns", ["network", "Network connections"]], ["vpnClient", ["vpnClient", "VPN Client connections"]], ["gateway", ["gateway", "the UniFi OS exit"]]])
/** As Go's refuseUnsupported: why the host can't run a kind of slot, or null where it can or its probe couldn't tell. */
export const unsupportedRefusal = (capabilities: HostCapabilities, kind: string): Refusal | null => {
  const needs = NEEDS.get(kind)
  if (!needs) return null
  const [feature, what] = needs
  const { supported, indeterminate, missing = [] } = capabilities[feature]
  if (supported || indeterminate) return null
  const detail = missing.join(", ")
  return refuse(422, "unsupported", "unsupported", `This console doesn't support ${what}${detail && ` (missing ${detail})`}.`, detail ? { detail } : {})
}

/** The gateway as the fake has it, its Gateway services slot off: Protect and Access installed, unifi-core.service loaded (`core`) with
 * its group (`group`), its drop-in not in place, and the LAN bridge alone to listen on. */
export const gatewayHost = ({ capabilities, ...rest }: Partial<Omit<GatewayHost, "capabilities">> & { capabilities?: HostProbe } = {}): GatewayHost => ({
  row: null, available: { ...NO_SCOPE, protect: true, access: true }, core: true, group: true, placed: false, live: false, retired: 0, restarts: 0, interfaces: [BR0],
  ...rest,
  capabilities: normalizeCapabilities(capabilities),
})
