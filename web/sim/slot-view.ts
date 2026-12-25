// A slot as the fake holds one: running on what was asked of it.
import { isoAt, wallNow } from "./clock.ts"
import { ruleView, runningSlot } from "./exits.ts"
import { NO_SCOPE, isSmartDns, VPN_CLIENT } from "./ingress.ts"
import type { Exit, GatewayScope, Ingress, LeafExit, ServerView, SlotRevert, SlotRuleView, SlotUnifi, SlotView, StoredRoute, StoredRule } from "./types.ts"

/** The Gateway services exit's id, a slot's that no slot may take, and the name its runtime row carries. */
export const GATEWAY = "gateway"
export const GATEWAY_NAME = "Gateway services"

/** What a slot is made of. On a route its default and rules are the route's, or `default` and `rules`, each a stored rule or a rule
 * view. */
export interface SlotSpec {
  name: string
  exit: Exit
  revert?: SlotRevert | null
  ingress?: Ingress
  default?: LeafExit
  rules?: (StoredRule | SlotRuleView)[]
}
type Routes = ReadonlyMap<string, StoredRoute>

/** A slot running on what was asked of it, taking traffic in by `input.ingress` (a VPN Client unless it says), as a view holds it: a
 * proxy's password never. Only a VPN Client has UniFi's side and a tunnel's network. */
export const slotView = (id: string, version: number, input: SlotSpec, routes?: Routes, catalogue?: ServerView[]): SlotView => {
  const route = input.exit.kind === "route" ? routes?.get(input.exit.route) : undefined
  const { now, applied } = runningSlot(input.default ?? route?.default ?? input.exit, catalogue)
  const rules = (input.rules ?? route?.rules ?? []).map((r) => ("status" in r ? r : ruleView(r.id, r.exit, {}, catalogue)))
  const { password: _password, ...ingress } = { password: undefined, ...(input.ingress ?? VPN_CLIENT) }
  const client = ingress.kind === "vpnClient"
  return {
    createdAt: isoAt(wallNow()), id, version, ingressApplying: false, name: input.name, exit: input.exit, revert: input.revert ?? null, ...now, leavingBy: null, pending: false,
    runtime: { phase: "ready", applied, networkId: client ? "n1" : null, networkEstablished: client || isSmartDns(ingress), errorCode: null }, ingress,
    ...(client ? { unifi: { name: input.name, interface: "pxa1", known: true, client: "present", routes: [], trouble: null } } : {}), backups: ["l-fra"], rules,
  }
}

/** A slot's UniFi side renamed, while it has one. */
export const unifiNamed = (slot: SlotView, name: string): { unifi?: SlotUnifi } => (slot.unifi ? { unifi: { ...slot.unifi, name } } : {})

/** A slot after a change: what UniFi holds for it stays, as it does on the gateway, and so does how traffic comes in unless the change
 * says. */
export const revised = (existing: SlotView, version: number, input: SlotSpec, routes?: Routes, catalogue?: ServerView[]): SlotView => {
  const next = slotView(existing.id, version, { ...input, ingress: input.ingress ?? existing.ingress }, routes, catalogue)
  return { ...next, createdAt: existing.createdAt, runtime: { ...existing.runtime, applied: next.runtime.applied }, ...unifiNamed(existing, input.name) }
}

/** The Gateway services slot's row, at `version`, on `exit` and taking `scope`'s apps. */
export const gatewayRow = (version: number, exit: Exit, scope: GatewayScope = NO_SCOPE, rest: Partial<SlotView> = {}, routes?: Routes, catalogue?: ServerView[]): SlotView =>
  ({ ...slotView(GATEWAY, version, { name: GATEWAY_NAME, exit, ingress: { kind: "gateway", scope } }, routes, catalogue), ...rest })
