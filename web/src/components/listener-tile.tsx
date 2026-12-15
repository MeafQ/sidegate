import { useLayoutEffect, useRef } from "react"
import { ArrowRightIcon, Settings2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Tip } from "@/components/card"
import { CopyAddress } from "@/components/copy-button"
import { Em, rich } from "@/components/manifest"
import { NameEdit } from "@/components/name-edit"
import type { Read } from "@/components/page"
import { DotMark, FaultIcon, Quiet, Toned } from "@/components/status"
import { RoutedState, saysDown, SlotExit, SlotState } from "@/components/slot-line"
import { DeleteSlot } from "@/components/slot-tiles"
import { useSlotWrite } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_TOOLS, TileDot, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { t } from "@/lib/i18n"
import type { ListenerIngress, ServerView, View } from "@/lib/schema"
import { nameInUse } from "@/lib/troubles"
import { interfaceNetworkLabel, interfaceOf, ipv4Network, isNameTaken, listenerEndpoint, listenerFault, listenerFaultWords, listenerProtocolNote, listenerWords, outageOf, type Listener } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** Let the arrow move first, then use the spare padding and tighten the digits before dropping a type size.
 * The grid's max-content tracks overflow only once both sides have used all the room. */
function useAddressFit(endpoint: string, target: string | null) {
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = row.current
    if (!el?.parentElement || !target) return
    const fit = () => {
      delete el.dataset.fit
      if (el.scrollWidth <= el.clientWidth) return
      for (const step of ["", "tight", "tighter", "xs", "xs tight", "xs tighter", "2xs", "2xs tight", "2xs tighter"]) {
        el.dataset.fit = step
        if (el.scrollWidth <= el.clientWidth) break
      }
    }
    const observer = new ResizeObserver(fit)
    // The row itself can borrow padding as it fits. Its parent's width stays fixed.
    observer.observe(el.parentElement)
    document.fonts.addEventListener("loadingdone", fit)
    return () => {
      observer.disconnect()
      document.fonts.removeEventListener("loadingdone", fit)
      delete el.dataset.fit
    }
  }, [endpoint, target])
  return row
}

/** Equal columns until an endpoint needs space from the other side. Both IPs keep their
 * digits, but long hostnames yield to the listening address and the destination port. */
function ListenerAddress({ ingress }: { ingress: ListenerIngress }) {
  const endpoint = listenerEndpoint(ingress)
  const forward = ingress.kind === "forward"
  const targetIP = forward && ipv4Network(ingress.target) !== null
  const row = useAddressFit(endpoint, targetIP ? `${ingress.target}:${ingress.targetPort}` : null)
  const numbers = targetIP
    ? "group-data-[fit~=xs]/pair:text-xs group-data-[fit~=2xs]/pair:text-2xs group-data-[fit~=tight]/pair:tracking-tight group-data-[fit~=tighter]/pair:tracking-tighter"
    : "@max-[25rem]/tile:text-xs"
  return (
    <>
      <div ref={row} className={cn("grid min-w-0 items-center justify-items-start gap-x-1.5",
        forward && "@max-[15rem]/tile:justify-items-center",
        forward && (targetIP
          ? "@min-[15rem]/tile:grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)]"
          : "@min-[15rem]/tile:grid-cols-[minmax(max-content,1fr)_auto_minmax(0,1fr)]"),
        targetIP && "group/pair data-[fit]:-mx-1 data-[fit]:gap-x-0.5 @max-[17rem]/tile:data-[fit]:-mx-1.5")}>
        <CopyAddress key={endpoint} text={endpoint}>
          <span className={numbers}>{ingress.address}<wbr /><span className="text-foreground font-medium whitespace-nowrap">:{ingress.port}</span></span>
        </CopyAddress>
        {forward && <>
          <ArrowRightIcon data-slot="listener-arrow" aria-hidden className="size-3.5 @max-[17rem]/tile:size-3 @max-[15rem]/tile:rotate-90" />
          <span data-slot="listener-target" aria-hidden className={cn("flex w-full min-w-0 items-center justify-end text-right @max-[15rem]/tile:justify-center", numbers, targetIP && "flex-wrap")} title={listenerWords(ingress)}>
            <span className={targetIP ? "min-w-0 wrap-anywhere" : "min-w-0 truncate"}>{ingress.target}</span>
            <span className="text-foreground font-medium whitespace-nowrap">:{ingress.targetPort}</span>
          </span>
        </>}
      </div>
      <span className="sr-only">{listenerWords(ingress)}</span>
    </>
  )
}

export function ListenerTile({ slot, view, servers, list, onSettings }: { slot: Listener; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onSettings: () => void }) {
  const write = useSlotWrite(slot, servers, "tile")
  const fault = listenerFault(slot)
  const failed = fault !== null || slot.status === "failed"
  const down = fault !== null || outageOf(slot) !== null
  const settings = t("listener.settingsOf", { name: slot.name })
  const ingress = slot.ingress
  const note = listenerProtocolNote(ingress)
  const endpoint = listenerEndpoint(ingress)
  /* The address stands above, so its bridge is named only where UniFi's name for the network adds to it. */
  const at = interfaceOf(view.host.interfaces, ingress)
  const network = at?.network ? interfaceNetworkLabel(at) : null
  return (
    <Card size="sm" data-failed={failed || undefined} data-tile={slot.id} data-ingress={ingress.kind} data-fault={fault ?? undefined} tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED)} role="group" aria-label={slot.name} aria-description={ingress.kind === "proxy" ? t("connections.proxy") : t("connections.forward")}
      data-control={actions.slot(slot.id).control}>
      <TileHeader band={failed ? "failed" : "plain"} className="group/tile-header items-start @max-[13rem]/tile:flex-wrap">
        <DotPlace>{fault ? <DotMark look={{ fill: { kind: "status", status: "failed" }, words: listenerFaultWords(fault), pulse: false }} /> : <TileDot slot={slot} servers={servers} />}</DotPlace>
        <NameEdit as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: settings }]}>
            <Button size="icon" variant="ghost" data-slot="listener-settings" aria-label={settings} aria-disabled={write.out !== null || undefined} className={TILE_ICON}
              onClick={() => { if (write.out === null) onSettings() }}><Settings2Icon /></Button>
          </Tip>
          <DeleteSlot slot={slot} out={write.out} held={false} description={rich("listener.deleteDesc", { endpoint: <Em ltr>{endpoint}</Em> })} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="listener-endpoint" className="text-muted-foreground flex min-w-0 flex-col gap-0.5">
          <ListenerAddress ingress={ingress} />
          {(network !== null || note !== null) && (
            <span className="flex min-w-0 items-center gap-1.5">
              {network !== null && <span data-slot="listener-network" className="truncate" title={network}>{network}</span>}
              {network !== null && note !== null && <span aria-hidden>·</span>}
              {note !== null && <span data-slot="listener-protocol" aria-hidden className="shrink-0">{note}</span>}
            </span>
          )}
          {write.out === "settings" && <Quiet>{t("listener.saving")}</Quiet>}
          {fault && <Toned tone="bad" className="flex min-w-0 items-center gap-1"><FaultIcon tone="bad" /><span className="truncate">{listenerFaultWords(fault)}</span></Toned>}
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} quietTrouble={saysDown(slot, view)} />
        <div data-slot="slot-line" className="flex min-h-7 items-center gap-1.5">
          {slot.exit.kind === "route" ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={false} rename={() => {}} />
            : <SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={false} rename={() => {}} shownExit={write.shown.exit} />}
        </div>
      </div>
    </Card>
  )
}
