/* The Connections board's stored tiles: a VPN Client's, the Gateway services exit's, and one UniFi manages; and a slot's Delete,
 * which a LAN listener's tile shares.
 *
 * Slots: [kind · dot · name · icons] / [scope] / [Exit][timer] / [last line]. The gateway's header holds its settings and Turn off, apart
 * as `TILE_TOOLS` sets them so a finger's press of one never lands on the other.
 * Variant predicate: a failed slot's tile is red at its edge and ground, as is any the host can't run, whose Exit and settings are held;
 * the gateway's is amber while it fails open or unifi-core waits, and a client's while a route to it has its Kill Switch off.
 * Worst-case fit: a name cuts inside its header, an editing name hides the icons. */
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { keys } from "@/lib/keys"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { RefreshCwIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import type { NameEditHandle } from "@/components/name-edit"
import { BusyButton } from "@/components/commit"
import { DeleteButton } from "@/components/delete-dialog"
import type { Read } from "@/components/page"
import { useConnectingGrace, useRouteFacts } from "@/components/route-line"
import { ActionCard, CutFact, Dotted, ExternalLink, Fact, HOVER_GROUND, Tip } from "@/components/card"
import { DialogMedia, Manifest, ManifestRow } from "@/components/manifest"
import { DotMark, Quiet, ToneNote, Toned } from "@/components/status"
import { GatewaySettings, OsFix, TurnOffGateway } from "@/components/gateway"
import { RoutedState, saysDown, SlotExit, SlotState } from "@/components/slot-line"
import { useGatewayWrite, useSlotWrite, type SlotOut } from "@/components/slot-write"
import { DotPlace, TILE_BODY, TILE_CARD, TILE_FAILED, TILE_FRAME, TILE_ICON, TILE_SCOPE, TILE_TOOLS, TILE_WARN, TileDot, TileHeader, TileName } from "@/components/tile"
import { actions, api, testFailedWords, UNIFI_SETTINGS } from "@/lib/api"
import { focusBack } from "@/lib/focus"
import { t } from "@/lib/i18n"
import type { PolicyRoute, VpnClients, ServerView, SlotView, View } from "@/lib/schema"
import { isPending, useControl } from "@/lib/use-write"
import { CLIENT_TROUBLES, UNIFI_TROUBLES } from "@/lib/troubles"
import { appWords, clientLine, failsOpen, GATEWAY_APPS, GATEWAY_ID, gatewayDot, gatewayWarns, isBlock, isUnrun, osWaits, outageOf, routesOf, slotLine, slotUnsupported, unestablished, unguardedRoutes, type GatewayOn, type LineFacts } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** Check on return from UniFi only while the blocked dialog or retained tile is in view. */
function useUniFiCheck(watch: boolean, onSuccess?: () => void) {
  const qc = useQueryClient()
  const surface = useRef<HTMLDivElement>(null)
  const last = useRef(0)
  const { mutate, isPending, error, reset } = useMutation({
    networkMode: "always", onSuccess,
    mutationFn: async () => {
      last.current = Date.now()
      await api.refreshUniFi()
      await qc.invalidateQueries({ queryKey: keys.state }, { throwOnError: true })
    },
  })
  useEffect(() => {
    if (!watch || isPending) return
    const check = () => {
      const rect = surface.current?.getBoundingClientRect()
      if (document.visibilityState === "visible" && rect && rect.bottom > 0 && rect.top < innerHeight && rect.width && Date.now() - last.current >= 5000) mutate()
    }
    document.addEventListener("visibilitychange", check)
    return () => document.removeEventListener("visibilitychange", check)
  }, [watch, isPending, mutate])
  return { surface, check: mutate, checking: isPending, error: error && testFailedWords(error), reset }
}

function routeKind(route: PolicyRoute) {
  switch (route.kind) {
    case "traffic route": return t("slots.trafficRoute")
    case "policy route": return t("slots.policyRoute")
    case "static route": return t("slots.staticRoute")
  }
}

type DeleteQuestion = { kind: "none" } | { kind: "asked"; blocked: boolean; refused?: boolean } | { kind: "answered"; landings: number }

/** Keep a landed delete busy until the tile goes. A route added while the dialog
 * was open leaves focus on Delete and shows the new references in place. */
export function DeleteSlot({ slot, out, held, description, unifiTrouble }: { slot: SlotView; out: SlotOut; held: boolean; description: ReactNode; unifiTrouble?: View["unifiTrouble"] }) {
  const deletion = useControl(actions.deleteSlot(slot.id), "delete")
  const [question, setQuestion] = useState<DeleteQuestion>({ kind: "none" })
  const trigger = useRef<HTMLButtonElement>(null)
  const qc = useQueryClient()
  const keyed = !!slot.unifi && unifiTrouble !== "noKey"
  const routes = keyed ? slot.unifi!.routes : []
  const refused = question.kind === "asked" && question.refused
  const blocked = routes.length > 0 || !!refused
  const { surface, ...check } = useUniFiCheck(question.kind === "asked" && blocked, () => {
    setQuestion((current) => current.kind === "asked" && current.refused ? { kind: "asked", blocked: true } : current)
  })
  const landed = question.kind === "answered" && deletion.landings > question.landings
  const removing = out === "remove" || landed
  if (question.kind === "answered" && !removing) {
    setQuestion(deletion.refusal?.reason === "routed" ? { kind: "asked", blocked: true, refused: true } : { kind: "none" })
  }
  if (question.kind === "asked" && routes.length && (!question.blocked || refused)) setQuestion({ kind: "asked", blocked: true })
  useEffect(() => {
    if (refused) void qc.invalidateQueries({ queryKey: keys.state })
  }, [qc, refused])
  const clear = question.kind === "asked" && question.blocked && !blocked && !check.error
  const ask = () => {
    setQuestion({ kind: "asked", blocked: routes.length > 0 })
    check.reset()
    if (keyed && unifiTrouble === null) check.check()
  }
  const remove = () => {
    setQuestion({ kind: "answered", landings: deletion.landings })
    deletion.press(undefined, { what: slot.name, precondition: { kind: "replace", revision: slot.version }, shows: (r) => r.reason === "routed" })
  }
  const unavailable = keyed && (check.error || unifiTrouble)
  return (
    <>
      <DeleteButton ref={trigger} surface="tile" name={slot.name} disabled={out !== null || held} className="-my-0.5" onDelete={ask} />
      <AlertDialog open={question.kind !== "none"} onOpenChange={(open) => { if (!removing && !open) setQuestion({ kind: "none" }) }}>
        <AlertDialogContent ref={surface} className="grid-cols-1" onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <DialogMedia tone="bad"><Trash2Icon aria-hidden /></DialogMedia>
            <AlertDialogTitle>{t("delete.title", { name: slot.name })}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          {routes.length > 0 && <Manifest className="max-h-60 overflow-y-auto">
            {routes.map((route, i) => <ManifestRow key={i} left={<span className="truncate" title={route.name}>{route.name}</span>}
              right={<Quiet className="flex flex-col items-end">{routeKind(route)}{!route.enabled && <span>{t("slots.routeDisabled")}</span>}</Quiet>} />)}
          </Manifest>}
          {refused && <ToneNote tone="warn" role="status">{t("clientTrouble.routed")}</ToneNote>}
          {check.error ? <ToneNote tone="warn" role="status">{check.error}</ToneNote>
            : keyed && unifiTrouble && <ToneNote tone={UNIFI_TROUBLES[unifiTrouble].tone} role="status">{UNIFI_TROUBLES[unifiTrouble].words}</ToneNote>}
          {clear && !unavailable && <Quiet role="status">{t("slots.routesClear")}</Quiet>}
          {(blocked || clear || unavailable) && <div className="flex flex-wrap items-center justify-between gap-2">
            <Button asChild variant="ghost" size="sm"><ExternalLink href={UNIFI_SETTINGS}>{t("shell.openUnifi")}</ExternalLink></Button>
            <BusyButton variant="outline" size="sm" busy={check.checking} onClick={() => check.check()}>{t("slots.checkAgain")}</BusyButton>
          </div>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
            <BusyButton variant="destructive" busy={removing || blocked || check.checking || !!unavailable} spinning={removing || check.checking} onClick={remove}>{t("commit.delete")}</BusyButton>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** The scope line's warning that UniFi lets some routes to the client fall back to the WAN: its card says which, and where to stop it. */
function KillSwitchOff({ routes }: { routes: readonly PolicyRoute[] }) {
  const words = t("slots.killSwitchOff")
  return (
    <ActionCard slot="kill-switch" label={words} className={cn(HOVER_GROUND, "-mx-1.5 shrink-0 items-center px-1.5 transition-colors")}
      lines={[{ words: t("slots.killSwitchWhy") }, { words: t("slots.killSwitchFix") }, { name: t("slots.killSwitchRoutes"), words: routes.map((r) => r.name).join(", ") }]}
      action={<Button asChild size="sm" variant="outline" className="self-start"><ExternalLink href={UNIFI_SETTINGS}>{t("slots.openUnifiSettings")}</ExternalLink></Button>}>
      <Toned tone="warn" className="whitespace-nowrap"><Dotted>{words}</Dotted></Toned>
    </ActionCard>
  )
}

/** A VPN Client's Policy Table and interface stand above its Exit, whether plain or routed. */
export function SlotTile({ slot, view, servers, list }: { slot: SlotView; view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown> }) {
  const write = useSlotWrite(slot, servers, "tile")
  const rename = useRef<NameEditHandle>(null)
  const client = useControl(actions.enableClient(slot.id))
  const split = slot.exit.kind === "route"
  const failed = isUnrun(slot) || slot.status === "failed"
  /* Every wait on the line (creating client, picking, switching, checking) comes before the missing handshake, so one grace timer
   * serves both the status line and the tile dot without resetting on branch transitions. */
  const facts: LineFacts = { ...useRouteFacts(view, servers, list)(slot, write.out === "exit"), unifiTrouble: view.unifiTrouble }
  const waitingForHandshake = split
    ? clientLine(slot, view.unifiTrouble) === null && write.out !== "exit" && !routesOf(slot, view.routes).some((r) => r.pending || r.status === "checking") && unestablished(slot)
    : slotLine(slot, facts).kind === "notConnected"
  const connecting = useConnectingGrace(slot.createdAt, waitingForHandshake)
  /* A tile that is down takes the keys from the sidebar's Dashboard entry and the phone's summary, which bring it into view. */
  const down = slotUnsupported(slot) || outageOf(slot) !== null
  const openRename = () => rename.current?.open()
  const unguarded = unguardedRoutes(slot)
  const warn = !failed && unguarded.length > 0
  return (
    <Card size="sm" data-failed={failed || undefined} data-warns={warn || undefined} data-tile={slot.id} data-ingress="vpnClient" tabIndex={down ? -1 : undefined}
      className={cn(TILE_FRAME, TILE_CARD, failed && TILE_FAILED, warn && TILE_WARN)} role="group" aria-label={slot.name} data-control={`${actions.slot(slot.id).control} ${actions.enableClient(slot.id).control}`}>
      {/* The dot stays on the name's line while a refused name's reason stands under the field. */}
      <TileHeader kind="vpnClient" band={failed ? "failed" : warn ? "warn" : "plain"} className="items-start">
        <DotPlace><TileDot slot={slot} servers={servers} connecting={connecting} /></DotPlace>
        <TileName ref={rename} slot={slot} view={view} write={write} />
        <span className={TILE_TOOLS}>
          <DeleteSlot slot={slot} out={write.out} held={isPending(client.phase)} unifiTrouble={view.unifiTrouble} description={t(view.unifiTrouble === "noKey" ? "slots.deleteUnsynced" : "slots.deleteDesc")} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="tile-scope" className={TILE_SCOPE}>
          <span className="min-w-0 flex-1 truncate">{t("connections.note.policyTable")}</span>
          {unguarded.length > 0 && <KillSwitchOff routes={unguarded} />}
          {slot.unifi?.interface && <span className="shrink-0 font-mono">{slot.unifi.interface}</span>}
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
  const out: SlotOut = write.picking ? "exit" : null
  const open = failsOpen(gateway)
  const waits = osWaits(gateway)
  const warn = open || waits
  const unsupported = slotUnsupported(gateway)
  const apps = GATEWAY_APPS.filter((app) => gateway.scope[app]).map(appWords)
  const scope = apps.length ? `${t("gateway.system")} · ${apps.join(", ")}` : t("gateway.system")
  const words = write.picking ? null : open ? t("gateway.failOpen") : waits ? t(gateway.osStatus === "missing" ? "gateway.os.missing" : "gateway.os.restartRequired") : null
  return (
    <Card size="sm" data-tile={GATEWAY_ID} data-ingress="gateway" data-failed={unsupported || undefined} data-fails-open={open || undefined} data-warns={warn || undefined} tabIndex={-1} role="group" aria-label={gateway.name} data-control={actions.gateway.control}
      className={cn(TILE_FRAME, TILE_CARD, unsupported && TILE_FAILED, warn && TILE_WARN)}>
      <TileHeader kind="gateway" band={unsupported ? "failed" : warn ? "warn" : "plain"}>
        <DotPlace><GatewayDot gateway={gateway} servers={servers} /></DotPlace>
        <span className="min-w-0 truncate font-medium" title={gateway.name}>{gateway.name}</span>
        <span className={TILE_TOOLS}>
          <GatewaySettings gateway={gateway} disabled={unsupported} className={TILE_ICON} />
          <TurnOffGateway gateway={gateway} className={TILE_ICON} />
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        <div data-slot="tile-scope" className={TILE_SCOPE}>
          <CutFact words={scope} align="start" className="text-foreground" />
        </div>
        <SlotExit slot={gateway} write={write} view={view} servers={servers} list={list} exclude={isBlock} quietTrouble={open || saysDown(gateway, view)}>
          {words !== null ? <Toned tone="warn" className="min-w-0 truncate">{words}</Toned>
            : gateway.exit.kind === "route" ? <RoutedState slot={gateway} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} />
            : <SlotState slot={gateway} view={view} servers={servers} list={list} out={out} connecting={false} rename={() => {}} shownExit={write.shown.exit} />}
          {waits && <OsFix gateway={gateway} className="ml-auto" />}
        </SlotExit>
      </div>
    </Card>
  )
}

/** A VPN Client someone else made in UniFi, or ours kept after its slot went. It takes a spot and nothing here touches it, so it
 * rests on a quiet solid edge and a band with no tint. A kept one says in Trouble words what keeps it, which only UniFi can end,
 * so its header holds the way to UniFi's settings. */
export function OccupiedTile({ client }: { client: VpnClients["foreign"][number] }) {
  const { name, retained, routes } = client
  const trouble = client.trouble ?? (routes.length ? "routed" : null)
  const { surface, ...check } = useUniFiCheck(retained)
  return (
    <Card ref={surface} size="sm" className={cn("ring-border/70 bg-muted/20 dark:bg-muted/15 min-w-0", TILE_CARD)} role="group" aria-label={name}>
      <TileHeader kind="vpnClient" band="quiet">
        <span className="border-muted-foreground/40 size-2 shrink-0 rounded-full border-[1.5px]" aria-hidden />
        <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
        <span className={TILE_TOOLS}>
          {retained && <Tip lines={[{ words: t("slots.checkAgain") }]}>
            <BusyButton busy={check.checking} size="icon" variant="ghost" className={TILE_ICON} icon={<RefreshCwIcon aria-hidden />} aria-label={t("slots.checkAgain")} onClick={() => check.check()} />
          </Tip>}
          <Tip lines={[{ words: t("slots.openUnifiSettings") }]}>
            <Button asChild size="icon" variant="ghost" className={TILE_ICON}>
              <ExternalLink href={UNIFI_SETTINGS} label={t("slots.openUnifiSettings")} />
            </Button>
          </Tip>
        </span>
      </TileHeader>
      <div className={TILE_BODY}>
        {!retained || (!trouble && routes.length === 0 && !check.error) ? <div className={TILE_SCOPE}>{t("slots.managedInUnifi")}</div> : <>
          {trouble && <div className={TILE_SCOPE}><Toned tone={CLIENT_TROUBLES[trouble].tone} className="truncate">{CLIENT_TROUBLES[trouble].words}</Toned></div>}
          {routes.length === 1 && <Quiet className="truncate" title={routes[0].name}>{routes[0].name}</Quiet>}
          {routes.length > 1 && <Fact lines={routes.map((r) => ({ words: r.name }))}><span className="truncate">{routes.map((r) => r.name).join(", ")}</span></Fact>}
          {check.error && <ToneNote tone="warn" role="status">{check.error}</ToneNote>}
        </>}
      </div>
    </Card>
  )
}
