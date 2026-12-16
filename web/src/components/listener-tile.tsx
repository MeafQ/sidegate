/* A LAN listener, a proxy or a forward, as its tile on the Dashboard.
 *
 * Slots: [dot · name · Settings · Delete] over [address:port · → target 0..1][networks · protocol 0..1][its trouble 0..1][Exit][state].
 * Variant predicate: at one address the address is its own Copy; at more the port opens them all, each with a Copy of its own. Red while
 * it listens nowhere, whatever its Exit says; amber while it fails on some of its networks, its trouble then opening the settings.
 * Worst-case fit: `useAddressFit` and the container steps below, down to a 13rem tile. */
import { ipv4Network } from "../../shared/ipv4.ts"
import { useLayoutEffect, useRef } from "react"
import { ArrowRightIcon, ChevronDownIcon, Settings2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { LinkWords, TextLink, Tip } from "@/components/card"
import { CopyAddress } from "@/components/copy-button"
import { ListenerEndpoints } from "@/components/listener-endpoints"
import { Em, rich } from "@/components/manifest"
import { NameEdit } from "@/components/name-edit"
import type { Read } from "@/components/page"
import { DotMark, FaultIcon, Quiet, TONE_TEXT, Toned } from "@/components/status"
import { RoutedState, saysDown, SlotExit, SlotState } from "@/components/slot-line"
import { DeleteSlot } from "@/components/slot-tiles"
import { useSlotWrite } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_TOOLS, TILE_WARN, TileDot, TileHeader } from "@/components/tile"
import { actions } from "@/lib/api"
import { t } from "@/lib/i18n"
import type { HostInterface, ServerView, View } from "@/lib/schema"
import { nameInUse } from "@/lib/troubles"
import { bridgeName, endpointAt, isNameTaken, listenerFault, listenerFaultWords, listenerPartialFault, listenerPartialWords, listenerPlace, listenerProtocolNote, listenerWords, networksLabel, networksTitle, outageOf, toneDot, type Listener } from "@/lib/slots"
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

/** Where it listens, at more than one address: its port, which opens them all. */
function ListenerAddresses({ slot, host, className }: { slot: Listener; host: readonly HostInterface[]; className: string }) {
  const port = `:${slot.ingress.port}`
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" data-slot="listener-addresses" aria-label={`${port} · ${t("listener.addresses")}`} className={cn("-mx-1 px-1! tabular-nums", className)}>
          {port}<ChevronDownIcon className="text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      {/* The frame takes the keys: on the first Copy they would open its tip over the next address. */}
      <PopoverContent align="start" className="overflow-y-auto" onOpenAutoFocus={(e) => { e.preventDefault(); if (e.currentTarget instanceof HTMLElement) e.currentTarget.focus() }}>
        <ListenerEndpoints slot={slot} host={host} />
      </PopoverContent>
    </Popover>
  )
}

/** Equal columns until an endpoint needs space from the other side. Both IPs keep their
 * digits, but long hostnames yield to the listening address and the destination port. `address` is null where it has none or
 * several, whose `several` then stand behind its port. */
function ListenerAddress({ slot, address, several, host }: { slot: Listener; address: string | null; several: boolean; host: readonly HostInterface[] }) {
  const { ingress } = slot
  const endpoint = endpointAt(address ?? "", ingress.port)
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
        {several ? <ListenerAddresses slot={slot} host={host} className={numbers} />
          : address === null ? <span className="text-foreground font-medium">{endpoint}</span> : (
            <CopyAddress key={endpoint} text={endpoint}>
              <span className={numbers}>{address}<wbr /><span className="text-foreground font-medium whitespace-nowrap">:{ingress.port}</span></span>
            </CopyAddress>
          )}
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
  const partly = listenerPartialFault(slot)
  const warn = !failed && partly.length > 0
  const trouble = partly.length > 0 ? listenerPartialWords(partly, view.host.interfaces) : null
  const down = fault !== null || partly.length > 0 || outageOf(slot) !== null
  const settings = t("listener.settingsOf", { name: slot.name })
  const ingress = slot.ingress
  const note = listenerProtocolNote(ingress)
  const host = view.host.interfaces
  const addresses = (slot.endpoints ?? []).flatMap((row) => row.addresses)
  const several = ingress.interfaces.length > 1 || addresses.length > 1
  const address = several ? null : addresses[0] ?? null
  /* Beside one address its bridge is named only where UniFi's name for the network adds to it. */
  const network = address !== null && bridgeName(host, ingress.interfaces[0]) === ingress.interfaces[0] ? null : networksLabel(host, ingress.interfaces)
  const open = () => { if (write.out === null) onSettings() }
  return (
    <Card size="sm" data-failed={failed || undefined} data-warns={warn || undefined} data-tile={slot.id} data-ingress={ingress.kind} data-fault={fault ?? undefined} tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED, warn && TILE_WARN)} role="group" aria-label={slot.name} aria-description={ingress.kind === "proxy" ? t("connections.proxy") : t("connections.forward")}
      data-control={actions.slot(slot.id).control}>
      <TileHeader band={failed ? "failed" : warn ? "warn" : "plain"} className="group/tile-header items-start @max-[13rem]/tile:flex-wrap">
        <DotPlace>{fault ? <DotMark look={toneDot("bad", listenerFaultWords(fault))} /> : warn && trouble ? <DotMark look={toneDot("warn", trouble)} /> : <TileDot slot={slot} servers={servers} />}</DotPlace>
        <NameEdit as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: settings }]}>
            <Button size="icon" variant="ghost" data-slot="listener-settings" aria-label={settings} aria-disabled={write.out !== null || undefined} className={TILE_ICON} onClick={open}><Settings2Icon /></Button>
          </Tip>
          <DeleteSlot slot={slot} out={write.out} held={false} description={rich("listener.deleteDesc", { endpoint: <Em ltr>{listenerPlace(slot, host)}</Em> })} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="listener-endpoint" className="text-muted-foreground flex min-w-0 flex-col gap-0.5">
          <ListenerAddress slot={slot} address={address} several={several} host={host} />
          {(network !== null || note !== null) && (
            <span className="flex min-w-0 items-center gap-1.5">
              {network !== null && <span data-slot="listener-network" className="truncate" title={networksTitle(host, ingress.interfaces)}>{network}</span>}
              {network !== null && note !== null && <span aria-hidden>·</span>}
              {note !== null && <span data-slot="listener-protocol" aria-hidden className="shrink-0">{note}</span>}
            </span>
          )}
          {write.out === "settings" && <Quiet>{t("listener.saving")}</Quiet>}
          {fault && <Toned tone="bad" className="flex min-w-0 items-center gap-1"><FaultIcon tone="bad" /><span className="truncate">{listenerFaultWords(fault)}</span></Toned>}
          {trouble && (
            <TextLink data-slot="listener-warning" className={cn(TONE_TEXT.warn, "w-fit max-w-full gap-1.5")} onClick={open} aria-label={t("networks.warnOpen", { warning: trouble, name: slot.name })}>
              <FaultIcon tone="warn" /><LinkWords className="truncate">{trouble}</LinkWords>
            </TextLink>
          )}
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
