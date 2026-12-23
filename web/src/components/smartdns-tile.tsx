/* Network routing on LAN networks, as its tile on the Dashboard.
 *
 * Slots: [kind · dot · name · Settings · Delete] over [networks · limits][Exit][rules].
 * Variant predicate: red while the host can't run it, its settings and Exit held, and while it intercepts nowhere, whatever its Exit says; amber while one of its networks fails or something gets
 * past it; else its Exit's dot speaks. Only its gravest trouble stands here, its card saying what it means, and an amber one opens
 * the settings, which say every one in full. What it leaves to UniFi by design is a limit, quiet.
 * Worst-case fit: every line cuts inside a 17rem tile, its whole words in its card. */
import { Settings2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { CutFact, Fact, LinkWords, TextLink, Tip, useCut } from "@/components/card"
import { Em, rich } from "@/components/manifest"
import type { Read } from "@/components/page"
import { DotMark, FaultIcon, TONE_TEXT } from "@/components/status"
import { IngressState, RoutedState, saysDown, SlotExit } from "@/components/slot-line"
import { DeleteSlot } from "@/components/slot-tiles"
import { useSlotWrite } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_SCOPE, TILE_TOOLS, TILE_WARN, TileDot, TileHeader, TileName, TileNetworks } from "@/components/tile"
import { actions } from "@/lib/api"
import { t } from "@/lib/i18n"
import { tileShares } from "@/lib/network-scope"
import type { ServerView, View } from "@/lib/schema"
import { applyingIngress, bridgeName, exposureWords, isExposure, isInert, isUnrun, networksLabel, outageOf, smartDnsBridgeFault, smartDnsFailedBridges, smartDnsNote, smartDnsState, smartDnsWarnings, slotUnsupported, toneDot, unsupportedWords, warnedBridges, warningWords, type SmartDns } from "@/lib/slots"
import { cn } from "@/lib/utils"

export function SmartDnsTile({ slot, view, servers, list, onSettings }: { slot: SmartDns; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onSettings: () => void }) {
  const write = useSlotWrite(slot, servers, "tile")
  const { ingress, smartDns: dns } = slot
  const host = view.host.interfaces
  const state = smartDnsState(slot, host)
  const unsupported = slotUnsupported(slot)
  const fault = unsupported ? unsupportedWords(slot, view.host.capabilities) : state.words
  const broken = smartDnsFailedBridges(slot)
  const partly = broken.length
  const failed = state.tone === "bad" || (!applyingIngress(slot) && slot.status === "failed")
  const warn = !failed && state.tone === "warn"
  const down = state.tone === "bad" || partly > 0 || outageOf(slot) !== null
  const settings = t("listener.settingsOf", { name: slot.name })
  const said = smartDnsWarnings(slot)
  const named = (bridge: string, words: string) => t("networks.named", { network: bridgeName(host, bridge), words })
  const blocked = dns.bridges.filter((row) => row.ipv6Bridge && row.ipv6Blocked)
  /* With no IPv6 DNS redirected, all it takes is IPv4. While it can't run, it takes nothing. A network whose IPv6 stays on UniFi is said
   * ahead of those that block theirs. */
  const limit = isUnrun(slot) ? null
    : said.includes("ipv6Bypass") ? { words: warningWords(slot, "ipv6Bypass", host, t("smartDns.ipv4Only")), why: [smartDnsNote("ipv6Bypass", [], host), ...blocked.map((row) => named(row.bridge, t("smartDns.ipv6Blocked")))] }
    : blocked.length > 0 ? { words: t("smartDns.ipv6Blocked"), why: [] }
    : dns.ipv6Bridge && !dns.ipv6Redirect && !isInert(slot) ? { words: t("smartDns.ipv4Only"), why: said.includes("ipv6IpOnly") ? [smartDnsNote("ipv6IpOnly", [], host)] : [] }
    : null
  const warnings = state.tone === "warn" ? said.filter(isExposure) : []
  const warning = partly ? "partly" : warnings.find((code) => code !== "proxyWaiting")
  const words = warning && warning !== "partly" ? exposureWords(slot, warning, host) : state.words
  /* One failed network's fault is all in the link's own words. The filter's note is long for a card, so the settings alone hold it. */
  const why = warning === undefined ? [] : warning === "contentFiltering" ? [t("smartDns.tip.contentFiltering")]
    : warning !== "partly" ? [smartDnsNote(warning, warnedBridges(slot, warning), host)] : partly > 1 ? broken.map((row) => named(row.bridge, smartDnsBridgeFault(row) ?? "")) : []
  const waiting = warnings.includes("proxyWaiting") ? exposureWords(slot, "proxyWaiting", host) : undefined
  const open = () => { if (write.out === null) onSettings() }
  return (
    <Card size="sm" data-failed={failed || undefined} data-warns={warn || undefined} data-tile={slot.id} data-ingress="smartDns" tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED, warn && TILE_WARN)} role="group" aria-label={slot.name}
      data-control={actions.slot(slot.id).control}>
      <TileHeader kind={ingress.kind} band={failed ? "failed" : warn ? "warn" : "plain"} className="items-start @max-[13rem]/tile:flex-wrap">
        <DotPlace>{state.tone !== null && slot.status !== "failed" ? <DotMark look={toneDot(state.tone, state.words)} /> : <TileDot slot={slot} servers={servers} />}</DotPlace>
        <TileName slot={slot} view={view} write={write} />
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: settings }]}>
            <Button size="icon" variant="ghost" data-slot="smartdns-settings" aria-label={settings} disabled={unsupported} aria-disabled={write.out !== null || undefined} className={TILE_ICON} onClick={open}><Settings2Icon /></Button>
          </Tip>
          <DeleteSlot slot={slot} out={write.out} held={false} description={rich("smartDns.deleteDesc", { bridge: <Em>{networksLabel(host, ingress.interfaces)}</Em> })} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        {/* Into the card's padding, for the ground of the fact at its end. */}
        <div data-slot="tile-scope" className={cn(TILE_SCOPE, "-mr-1.5 pr-1.5")}>
          <TileNetworks slot={slot} host={host} align="start" share={tileShares(slot, view.slots, host)} />
          {warning ? (
            <WarningLink warning={warning} words={words} why={why} label={t("networks.warnOpen", { warning: words, name: slot.name })} onOpen={open} />
          ) : limit && <span data-slot="smartdns-limits" className="ml-auto flex min-w-0">{limit.why.length > 0 ? <LimitFact {...limit} /> : <CutFact words={limit.words} align="end" />}</span>}
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} quietTrouble={saysDown(slot, view)}>
          <IngressState slot={slot} out={write.out} fault={state.tone === "bad" ? fault : null} waiting={waiting} onSettings={unsupported ? undefined : open}>
            <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={false} rename={() => {}} />
          </IngressState>
        </SlotExit>
      </div>
    </Card>
  )
}

/** A card's lines: what the words mean, after the words themselves while they are cut. */
const linesOf = (words: string, why: readonly string[], cut: boolean) => (cut ? [words, ...why] : why).map((line) => ({ words: line }))

/** Its gravest trouble, a link to its settings. */
function WarningLink({ warning, words, why, label, onOpen }: { warning: string; words: string; why: readonly string[]; label: string; onOpen: () => void }) {
  const [cut, measure] = useCut()
  const lines = linesOf(words, why, cut)
  const link = (
    <TextLink data-slot="smartdns-warning" data-warning={warning} className={cn(TONE_TEXT.warn, "ml-auto max-w-3/5 gap-1.5")} onClick={onOpen} aria-label={label}>
      <FaultIcon tone="warn" /><LinkWords ref={measure} className="truncate">{words}</LinkWords>
    </TextLink>
  )
  return lines.length > 0 ? <Tip lines={lines}>{link}</Tip> : link
}

/** What it leaves to UniFi by design. */
function LimitFact({ words, why }: { words: string; why: readonly string[] }) {
  const [cut, measure] = useCut()
  return <Fact lines={linesOf(words, why, cut)} align="end" className="min-h-6 min-w-0 flex-row items-center py-0"><span ref={measure} className="min-w-0 truncate">{words}</span></Fact>
}
