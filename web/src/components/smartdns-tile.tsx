/* Network routing on one LAN bridge, as its tile on the Dashboard.
 *
 * Slots: [dot · name · Settings · Delete] over [network · bridge · address][allowed · IPv6 blocked or IPv4 only 0..1][its trouble 0..1][Exit][rules].
 * Variant predicate: red while it doesn't intercept, whatever its Exit says; amber while something gets past it; else its Exit's dot
 * speaks. Only its gravest trouble stands here, and an exposure opens the settings, which say every warning in full.
 * Worst-case fit: every line cuts inside a 17rem tile, its whole words its title. */
import { Settings2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { LinkWords, TextLink, Tip } from "@/components/card"
import { Em, rich } from "@/components/manifest"
import { NameEdit } from "@/components/name-edit"
import type { Read } from "@/components/page"
import { FaultIcon, Quiet, TONE_TEXT, ToneNote } from "@/components/status"
import { RoutedState, saysDown, SlotExit } from "@/components/slot-line"
import { DeleteSlot } from "@/components/slot-tiles"
import { useSlotWrite } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_TOOLS, TileDot, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { t, tp } from "@/lib/i18n"
import type { ServerView, View } from "@/lib/schema"
import { interfaceNetworkLabel, interfaceOf, isInert, isNameTaken, outageOf, smartDnsExposure, smartDnsExposureWords, smartDnsState, type SmartDns } from "@/lib/slots"
import { nameInUse } from "@/lib/troubles"
import { cn } from "@/lib/utils"

export function SmartDnsTile({ slot, view, servers, list, onSettings }: { slot: SmartDns; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onSettings: () => void }) {
  const write = useSlotWrite(slot, servers, "tile")
  const { ingress, smartDns: dns } = slot
  const state = smartDnsState(slot)
  const exposure = state.tone === "bad" ? undefined : smartDnsExposure(slot)
  const failed = state.tone === "bad" || slot.status === "failed"
  const warn = !failed && state.tone === "warn"
  const down = state.tone === "bad" || outageOf(slot) !== null
  const settings = t("listener.settingsOf", { name: slot.name })
  const bridge = interfaceNetworkLabel(interfaceOf(view.host.interfaces, ingress) ?? { name: ingress.interface })
  const place = `${bridge} · ${ingress.address}`
  const limits = [
    ingress.allow.length > 0 ? tp("smartDns.allowed", ingress.allow.length) : null,
    /* With no IPv6 DNS redirected, all it takes is IPv4. */
    dns.ipv6Bridge && dns.ipv6Blocked ? t("smartDns.ipv6Blocked") : dns.ipv6Bridge && !dns.ipv6Redirect && !isInert(slot) ? t("smartDns.ipv4Only") : null,
  ].filter((words) => words !== null).join(" · ")
  const open = () => { if (write.out === null) onSettings() }
  return (
    <Card size="sm" data-failed={failed || undefined} data-warns={warn || undefined} data-tile={slot.id} data-ingress="smartDns" tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED, warn && "ring-warning/45")} role="group" aria-label={slot.name} aria-description={t("connections.smartDns")}
      data-control={actions.slot(slot.id).control}>
      <TileHeader band={failed ? "failed" : warn ? "warn" : "plain"} className="group/tile-header items-start @max-[13rem]/tile:flex-wrap">
        <DotPlace><TileDot slot={slot} servers={servers} /></DotPlace>
        <NameEdit as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: settings }]}>
            <Button size="icon" variant="ghost" data-slot="smartdns-settings" aria-label={settings} aria-disabled={write.out !== null || undefined} className={TILE_ICON} onClick={open}><Settings2Icon /></Button>
          </Tip>
          <DeleteSlot slot={slot} out={write.out} held={false} description={rich("smartDns.deleteDesc", { bridge: <Em>{bridge}</Em> })} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="smartdns-place" className="text-muted-foreground flex min-w-0 flex-col gap-0.5">
          <span data-slot="smartdns-bridge" className="truncate" title={place}>{bridge} · <bdi dir="ltr" className="tabular-nums">{ingress.address}</bdi></span>
          {limits !== "" && <span data-slot="smartdns-limits" className="truncate" title={limits}>{limits}</span>}
          {write.out === "settings" && <Quiet>{t("listener.saving")}</Quiet>}
          {state.tone === "bad" && <ToneNote tone="bad" data-slot="smartdns-fault" title={state.words}><span className="truncate">{state.words}</span></ToneNote>}
          {exposure && (
            <TextLink data-slot="smartdns-warning" data-warning={exposure} className={cn(TONE_TEXT.warn, "w-fit max-w-full gap-1.5")} onClick={open}
              aria-label={t("smartDns.warn.open", { warning: smartDnsExposureWords(exposure), name: slot.name })}>
              <FaultIcon tone="warn" /><LinkWords className="truncate">{smartDnsExposureWords(exposure)}</LinkWords>
            </TextLink>
          )}
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} quietTrouble={saysDown(slot, view)} />
        <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5">
          <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={false} rename={() => {}} />
        </div>
      </div>
    </Card>
  )
}
