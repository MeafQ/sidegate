import { UsedBy } from "@/components/entity"
import { ToneNote } from "@/components/status"
import { t } from "@/lib/i18n"
import { useServerIndex } from "@/lib/queries"
import type { LineageId, ServerView, UsageRef, View } from "@/lib/schema"
import { gatewayOf, gatewayUse, isGateway, routeUse, ruleAt, slotUse, type Use } from "@/lib/slots"

/** The uses a `replacementImpact` names, as the view has them: the Gateway services exit, each client (a timed switch's return only
 * where the client isn't on it already), and each route by its default or rule. One the view no longer has is left out. */
export function impactUses(refs: readonly UsageRef[], view: View, servers: ReadonlyMap<LineageId, ServerView>): Use[] {
  const on = new Set(refs.flatMap((ref) => (ref.kind === "slot" ? [ref.slot] : [])))
  const gateway = gatewayOf(view)
  return refs.flatMap((ref): Use[] => {
    switch (ref.kind) {
      case "gateway": return gateway ? [gatewayUse(gateway, servers)] : []
      case "gatewayRevert": return gateway && !refs.some((r) => r.kind === "gateway") ? [gatewayUse(gateway, servers, true)] : []
      case "slot": case "slotRevert": {
        const slot = view.slots.find((s) => s.id === ref.slot)
        if (!slot || isGateway(slot) || (ref.kind === "slotRevert" && on.has(ref.slot))) return []
        return [slotUse(slot, view, servers, ref.kind === "slotRevert")]
      }
      case "route": {
        const route = view.routes.find((r) => r.id === ref.route)
        if (!route) return []
        if (ref.rule === null) return [routeUse(route, view)]
        const n = route.rules.findIndex((r) => r.id === ref.rule)
        return [routeUse(route, view, { rule: { id: ref.rule, n: n < 0 ? null : n + 1 }, to: ruleAt(route.id, ref.rule) })]
      }
    }
  })
}

/** What a subscription's new URL would take from: the warning, then each use it names. A link followed is a leave, which asks
 * before it drops the draft. */
export function ReplacementImpact({ id, usedBy, view }: { id: string; usedBy: readonly UsageRef[]; view: View | undefined }) {
  const servers = useServerIndex()
  const uses = view ? impactUses(usedBy, view, servers) : []
  return (
    <div id={id} data-slot="replacement-impact" className="flex flex-col gap-1.5 text-sm">
      <ToneNote tone="warn" className="items-start [&>svg]:mt-0.5">{t("source.replaceImpact")}</ToneNote>
      {uses.length > 0 && <UsedBy uses={uses} wrap />}
    </div>
  )
}
