/* Network routing on LAN networks, as its tile on the Dashboard.
 *
 * Slots: [dot · name · Settings · Delete] over [networks][some active · allowed · IPv6 blocked or IPv4 only 0..1][its trouble 0..1][Exit][rules].
 * Variant predicate: red while the host can't run it, its settings and Exit held, and while it intercepts nowhere, whatever its Exit says; amber while one of its networks fails or something gets
 * past it; else its Exit's dot speaks. Only its gravest trouble stands here, and an amber one opens the settings, which say every one
 * in full.
 * Worst-case fit: every line cuts inside a 17rem tile, its whole words its title. */
import { Settings2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { LinkWords, TextLink, Tip } from "@/components/card"
import { Em, rich } from "@/components/manifest"
import { NameEdit } from "@/components/name-edit"
import type { Read } from "@/components/page"
import { DotMark, FaultIcon, Quiet, TONE_TEXT, ToneNote } from "@/components/status"
import { RoutedState, saysDown, SlotExit } from "@/components/slot-line"
import { DeleteSlot } from "@/components/slot-tiles"
import { useSlotWrite } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_TOOLS, TILE_WARN, TileDot, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { t, tp } from "@/lib/i18n"
import type { ServerView, View } from "@/lib/schema"
import { isInert, isNameTaken, networksLabel, networksTitle, outageOf, smartDnsExposure, smartDnsFailedBridges, smartDnsState, slotUnsupported, toneDot, unsupportedWords, type SmartDns } from "@/lib/slots"
import { nameInUse } from "@/lib/troubles"
import { cn } from "@/lib/utils"

export function SmartDnsTile({ slot, view, servers, list, onSettings }: { slot: SmartDns; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onSettings: () => void }) {
  const write = useSlotWrite(slot, servers, "tile")
  const { ingress, smartDns: dns } = slot
  const host = view.host.interfaces
  const state = smartDnsState(slot, host)
  const unsupported = slotUnsupported(slot)
  const fault = unsupported ? unsupportedWords(slot, view.host.capabilities) : state.words
  const partly = smartDnsFailedBridges(slot).length
  const failed = state.tone === "bad" || slot.status === "failed"
  const warn = !failed && state.tone === "warn"
  const down = state.tone === "bad" || partly > 0 || outageOf(slot) !== null
  const settings = t("listener.settingsOf", { name: slot.name })
  const networks = networksLabel(host, ingress.interfaces)
  const place = ingress.interfaces.length > 1 ? networksTitle(host, ingress.interfaces) : [networks, ...dns.bridges.flatMap((row) => row.addresses)].join(" · ")
  const limits = [
    partly > 0 ? t("networks.someActive", { n: dns.bridges.length - partly, total: dns.bridges.length }) : null,
    ingress.allow.length > 0 ? tp("smartDns.allowed", ingress.allow.length) : null,
    /* With no IPv6 DNS redirected, all it takes is IPv4. Unsupported, it takes nothing. */
    unsupported ? null : dns.bridges.some((row) => row.ipv6Bridge && row.ipv6Blocked) ? t("smartDns.ipv6Blocked") : dns.ipv6Bridge && !dns.ipv6Redirect && !isInert(slot) ? t("smartDns.ipv4Only") : null,
  ].filter((words) => words !== null).join(" · ")
  const open = () => { if (write.out === null) onSettings() }
  return (
    <Card size="sm" data-failed={failed || undefined} data-warns={warn || undefined} data-tile={slot.id} data-ingress="smartDns" tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED, warn && TILE_WARN)} role="group" aria-label={slot.name} aria-description={t("connections.smartDns")}
      data-control={actions.slot(slot.id).control}>
      <TileHeader band={failed ? "failed" : warn ? "warn" : "plain"} className="group/tile-header items-start @max-[13rem]/tile:flex-wrap">
        <DotPlace>{state.tone !== null && slot.status !== "failed" ? <DotMark look={toneDot(state.tone, state.words)} /> : <TileDot slot={slot} servers={servers} />}</DotPlace>
        <NameEdit as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: settings }]}>
            <Button size="icon" variant="ghost" data-slot="smartdns-settings" aria-label={settings} disabled={unsupported} aria-disabled={write.out !== null || undefined} className={TILE_ICON} onClick={open}><Settings2Icon /></Button>
          </Tip>
          <DeleteSlot slot={slot} out={write.out} held={false} description={rich("smartDns.deleteDesc", { bridge: <Em>{networks}</Em> })} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="smartdns-place" className="text-muted-foreground flex min-w-0 flex-col gap-0.5">
          <span data-slot="smartdns-bridge" className="truncate" title={place}>{networks}</span>
          {limits !== "" && <span data-slot="smartdns-limits" className="truncate" title={limits}>{limits}</span>}
          {write.out === "settings" && <Quiet>{t("listener.saving")}</Quiet>}
          {state.tone === "bad" && <ToneNote tone="bad" data-slot="smartdns-fault" title={fault}><span className={unsupported ? "wrap-anywhere" : "truncate"}>{fault}</span></ToneNote>}
          {state.tone === "warn" && (
            <TextLink data-slot="smartdns-warning" data-warning={partly > 0 ? "partly" : smartDnsExposure(slot)} className={cn(TONE_TEXT.warn, "w-fit max-w-full gap-1.5")} onClick={open}
              aria-label={t("networks.warnOpen", { warning: state.words, name: slot.name })}>
              <FaultIcon tone="warn" /><LinkWords className="truncate">{state.words}</LinkWords>
            </TextLink>
          )}
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} quietTrouble={saysDown(slot, view)} />
        {!unsupported && (
          <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5">
            <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={false} rename={() => {}} />
          </div>
        )}
      </div>
    </Card>
  )
}
