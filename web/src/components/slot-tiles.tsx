/* The Connections board's stored tiles: a VPN Client's, the Gateway services exit's, and one UniFi manages; and a slot's Delete,
 * which a LAN listener's tile shares.
 *
 * Slots: [kind · dot · name · icons] / [scope] / [Exit][timer] / [last line]. The gateway's header holds its settings and Turn off, apart
 * as `TILE_TOOLS` sets them so a finger's press of one never lands on the other.
 * Variant predicate: a failed slot's tile is red at its edge and ground, as is any the host can't run, whose Exit and settings are held;
 * the gateway's is amber while it fails open or unifi-core waits.
 * Worst-case fit: a name cuts inside its header, an editing name hides the icons. */
import { useRef, useState, type ReactNode } from "react"
import { Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { NameEdit, type NameEditHandle } from "@/components/name-edit"
import { BusyButton } from "@/components/commit"
import { DeleteButton } from "@/components/delete-dialog"
import type { Read } from "@/components/page"
import { useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { ExternalLink, Tip } from "@/components/card"
import { DialogMedia } from "@/components/manifest"
import { DotMark, Quiet, Toned } from "@/components/status"
import { GatewaySettings, isBlock, OsFix, TurnOffGateway } from "@/components/gateway"
import { RoutedState, saysDown, SlotExit, SlotState } from "@/components/slot-line"
import { useGatewayWrite, useSlotWrite, type SlotOut } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_SCOPE, TILE_TOOLS, TILE_WARN, TileDot, TileHeader } from "@/components/tile"
import { actions, UNIFI_SETTINGS } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import type { ClientTrouble, ServerView, SlotView, View } from "@/lib/schema"
import { isPending, useControl } from "@/lib/use-write"
import { CLIENT_TROUBLES, nameInUse } from "@/lib/troubles"
import { appWords, clientLine, failsOpen, GATEWAY_APPS, GATEWAY_ID, gatewayDot, gatewayWarns, isNameTaken, osWaits, outageOf, routesOf, slotLine, slotUnsupported, unestablished, type GatewayOn, type LineFacts } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** The question before a slot's delete: not asked, asked, or answered with its Delete (keeping the control's landings at press
 * so a landed delete holds the dialog open and busy until the tile unmounts with the updated view, while a refusal closes it). */
type DeleteQuestion = { readonly kind: "none" } | { readonly kind: "asked" } | { readonly kind: "answered"; readonly landings: number }

/** Deletes a slot, asked first: a VPN Client's in UniFi with it, a listener's port with it, as `description` says. Delete is the slot's
 * own write, Pending on its button; on landing the dialog stays open and busy until the tile unmounts atomically with the view, and on
 * refusal (as while UniFi routes point at the slot) it closes with its toast. It takes no press while any write of the slot is out,
 * or one `held` beside it, as its VPN Client's. */
export function DeleteSlot({ slot, out, held, description }: { slot: SlotView; out: SlotOut; held: boolean; description: ReactNode }) {
  const deletion = useControl(actions.deleteSlot(slot.id), "delete")
  const [question, setQuestion] = useState<DeleteQuestion>({ kind: "none" })
  const trigger = useRef<HTMLButtonElement>(null)
  const landed = question.kind === "answered" && deletion.landings > question.landings
  const removing = out === "remove" || landed
  if (question.kind === "answered" && !removing) setQuestion({ kind: "none" })
  const remove = () => {
    setQuestion({ kind: "answered", landings: deletion.landings })
    deletion.press(undefined, { what: slot.name })
  }
  return (
    <>
      <DeleteButton ref={trigger} surface="tile" name={slot.name} disabled={out !== null || held} className="-my-0.5" onDelete={() => setQuestion({ kind: "asked" })} />
      <AlertDialog open={question.kind !== "none"} onOpenChange={(open) => { if (!removing) setQuestion(open ? { kind: "asked" } : { kind: "none" }) }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <DialogMedia tone="bad"><Trash2Icon aria-hidden /></DialogMedia>
            <AlertDialogTitle>{t("delete.title", { name: slot.name })}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
            <BusyButton variant="destructive" busy={removing} onClick={remove}>{t("commit.delete")}</BusyButton>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** A VPN Client's Policy Table and interface stand above its Exit, whether plain or routed. */
export function SlotTile({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "tile")
  const rename = useRef<NameEditHandle>(null)
  const client = useControl(actions.enableClient(slot.id))
  const split = slot.exit.kind === "route"
  const unsupported = slotUnsupported(slot)
  const failed = unsupported || slot.status === "failed"
  /* Every wait on the line (creating client, picking, switching, checking) comes before the missing handshake, so one grace timer
   * serves both the status line and the tile dot without resetting on branch transitions. */
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, write.out === "exit"), unifiTrouble: view.unifiTrouble }
  const waitingForHandshake = split
    ? clientLine(slot, view.unifiTrouble) === null && write.out !== "exit" && !routesOf(slot, view.routes).some((r) => r.pending || r.status === "checking") && unestablished(slot)
    : slotLine(slot, facts).kind === "notConnected"
  const connecting = useConnectingGrace(slot.createdAt, waitingForHandshake)
  /* A tile that is down takes the keys from the sidebar's Dashboard entry and the phone's summary, which bring it into view. */
  const down = unsupported || outageOf(slot) !== null
  const openRename = () => rename.current?.open()
  return (
    <Card size="sm" data-failed={failed || undefined} data-tile={slot.id} data-ingress="vpnClient" tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED)} role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      {/* The dot stays on the name's line while a refused name's reason stands under the field. */}
      <TileHeader kind="vpnClient" band={failed ? "failed" : "plain"} className="items-start">
        <DotPlace><TileDot slot={slot} servers={servers} connecting={connecting} /></DotPlace>
        <NameEdit ref={rename} as="span" shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
          refuse={(text) => (isNameTaken(text, view, slot.id) ? nameInUse() : null)} refusal={write.refusal} onCommit={write.rename} />
        <span className={TILE_TOOLS}>
          <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} description={t(view.unifiTrouble === null ? "slots.deleteDesc" : "slots.deleteUnsynced")} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="tile-scope" className={TILE_SCOPE}>
          <span className="truncate">{t("connections.note.policyTable")}</span>
          {slot.unifi?.interface && <span className="ml-auto shrink-0 font-mono">{slot.unifi.interface}</span>}
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} quietTrouble={saysDown(slot, view)}>
          {split ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={connecting} rename={openRename} />
            : <SlotState slot={slot} view={view} servers={servers} list={list} out={write.out} connecting={connecting} rename={openRename} shownExit={write.shown.exit} />}
        </SlotExit>
      </div>
    </Card>
  )
}

/** The Gateway services exit's dot: a slot's, amber where its Exit carries nothing, since its traffic then fails open to the WAN, and
 * while unifi-core waits. */
function GatewayDot({ gateway, servers }: { gateway: GatewayOn; servers: Map<ServerView["id"], ServerView> }) {
  if (gatewayWarns(gateway)) return <DotMark look={gatewayDot(gateway, servers)} />
  return <TileDot slot={gateway} servers={servers} />
}

/** The Gateway services exit takes none of UniFi's spots and has no name to change.
 * Its settings open from its header, and Turn off sits where a
 * client's Delete does. Its Exit is any but Block, for good or for a while, as a tile's is. Its last line is a client's, unless its
 * Exit is offline, when it says the traffic goes out the WAN, never that it is dropped, or unifi-core waits, with the press that
 * fixes it. Either one turns the tile amber. On a host that can't run it the tile is red and only Turn off is left. */
export function GatewayTile({ gateway, view, servers, list }: { gateway: GatewayOn; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useGatewayWrite(gateway, servers, "tile")
  const { slot } = write
  const out: SlotOut = write.picking ? "exit" : null
  const open = failsOpen(gateway)
  const waits = osWaits(gateway)
  const warn = open || waits
  const unsupported = slotUnsupported(gateway)
  const apps = GATEWAY_APPS.filter((app) => gateway.scope[app]).map(appWords)
  const scope = apps.length ? `${t("gateway.system")} · ${apps.join(", ")}` : t("gateway.system")
  const words = write.picking ? null : open ? t("gateway.failOpen") : waits ? t(gateway.osStatus === "missing" ? "gateway.os.missing" : "gateway.os.restartRequired") : null
  return (
    <Card size="sm" data-tile={GATEWAY_ID} data-ingress="gateway" data-failed={unsupported || undefined} data-fails-open={open || undefined} data-warns={warn || undefined} tabIndex={-1} role="group" aria-label={slot.name} data-control={actions.gateway.control}
      className={cn(TILE_FRAME, TILE_CARD, unsupported && TILE_FAILED, warn && TILE_WARN)}>
      <TileHeader kind="gateway" band={unsupported ? "failed" : warn ? "warn" : "plain"}>
        <DotPlace><GatewayDot gateway={gateway} servers={servers} /></DotPlace>
        <span className="min-w-0 truncate font-medium" title={slot.name}>{slot.name}</span>
        <span className={TILE_TOOLS}>
          <GatewaySettings gateway={gateway} disabled={unsupported} className={TILE_ICON} />
          <TurnOffGateway gateway={gateway} className={TILE_ICON} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="tile-scope" className={TILE_SCOPE}>
          <span className="truncate" title={scope}>{scope}</span>
        </div>
        <SlotExit slot={slot} write={write} view={view} servers={servers} list={list} exclude={isBlock} quietTrouble={open || saysDown(slot, view)} wrapStatus={waits}>
          {words !== null ? <Toned tone="warn" className="min-w-0 truncate">{words}</Toned>
            : slot.exit.kind === "route" ? <RoutedState slot={slot} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} />
            : <SlotState slot={slot} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} shownExit={write.shown.exit} />}
          {waits && <OsFix gateway={gateway} className="ml-auto" />}
        </SlotExit>
      </div>
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it, so it
 * rests on a quiet solid edge and a band with no tint. A kept one says in Trouble words what keeps it, which only UniFi can end,
 * so its header holds the way to UniFi's settings. */
export function OccupiedTile({ name, trouble }: { name: string; trouble: ClientTrouble | null }) {
  return (
    <Card size="sm" className={cn("ring-border/70 bg-muted/20 dark:bg-muted/15 min-w-0", TILE_CARD)} role="group" aria-label={name}>
      <TileHeader kind="vpnClient" band="quiet">
        <span className="border-muted-foreground/40 size-2 shrink-0 rounded-full border-[1.5px]" aria-hidden />
        <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
        <span className={TILE_TOOLS}>
          <Tip lines={[{ words: t("slots.openUnifiSettings") }]}>
            <Button asChild size="icon" variant="ghost" className={TILE_ICON}>
              <ExternalLink href={UNIFI_SETTINGS} label={t("slots.openUnifiSettings")} />
            </Button>
          </Tip>
        </span>
      </TileHeader>
      <div className={cn(TILE_BODY, "min-h-16 justify-center")}>
        {trouble ? <Toned tone={CLIENT_TROUBLES[trouble].tone} className="truncate">{CLIENT_TROUBLES[trouble].words}</Toned> : <Quiet>{t("slots.managedInUnifi")}</Quiet>}
      </div>
    </Card>
  )
}
