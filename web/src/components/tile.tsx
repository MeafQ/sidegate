/* The Dashboard's tile primitives, which every tile on its Connections board shares: a VPN Client's, the Gateway services exit's, a
 * LAN listener's, one UniFi manages, and the new connection's card.
 *
 * Slots: `TileHeader` [kind · dot · name · icons] over [scope][Exit][status].
 * Variant predicate: a plain header takes the connection's tint. Failures and warnings override it. UniFi's own clients stay quiet.
 * Worst-case fit: the header truncates the name and the grid takes as many 17rem columns as fit. */
import type { ReactNode, Ref } from "react"
import { BanIcon, CircleHelpIcon, GlobeIcon, PauseIcon, UnplugIcon } from "lucide-react"
import { Fact, Tip, type Line } from "@/components/card"
import { CONNECTION_BADGE, EntityIcon } from "@/components/entity"
import { NameEdit, type NameEditHandle } from "@/components/name-edit"
import { FACT_CELL } from "@/components/route-line"
import type { useSlotWrite } from "@/components/slot-write"
import { DotMark, Quiet } from "@/components/status"
import { t } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type HostInterface, type ServerView, type SlotView, type View } from "@/lib/schema"
import { bridgeName, isNameTaken, networksLabel, slotDot, type ConnectionKind, type Listener, type SmartDns } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A tile header's ghost icon button, in the same size and ink as `DeleteButton`'s tile chrome. Negative vertical margin keeps its
 * layout height aligned with the header's name line (`24px` mouse, `28px` touch), so opening rename moves nothing. */
export const TILE_ICON = "text-muted-foreground not-aria-disabled:hover:text-foreground shrink-0 -my-0.5"
/** A tile header's icons at its end, hidden while its name is being edited. Under a finger an icon button's hit area reaches a
 * quarter rem past each side (`Button`'s icon sizes), so they stand two of those apart: neighbours' hit areas meet, never overlap. */
export const TILE_TOOLS = "ml-auto flex shrink-0 items-center gap-2 group-has-[[data-slot=name-edit][data-editing]]/tile-header:hidden"

const KIND_BAND: Record<ConnectionKind, string> = {
  smartDns: "bg-kind-smartdns/[0.08] border-b-kind-smartdns/20 dark:bg-kind-smartdns/10 dark:border-b-kind-smartdns/20",
  vpnClient: "bg-kind-vpn/[0.08] border-b-kind-vpn/20 dark:bg-kind-vpn/10 dark:border-b-kind-vpn/20",
  proxy: "bg-kind-proxy/[0.08] border-b-kind-proxy/20 dark:bg-kind-proxy/10 dark:border-b-kind-proxy/20",
  forward: "bg-kind-forward/[0.08] border-b-kind-forward/20 dark:bg-kind-forward/10 dark:border-b-kind-forward/20",
  gateway: "bg-kind-gateway/[0.08] border-b-kind-gateway/20 dark:bg-kind-gateway/10 dark:border-b-kind-gateway/20",
}

const BAND = {
  plain: "bg-muted/40 dark:bg-muted/30 border-border",
  failed: "bg-destructive/[0.09] dark:bg-destructive/[0.18] border-destructive/25",
  quiet: "bg-transparent border-border/70",
  warn: "bg-warning/[0.10] dark:bg-warning/[0.15] hatch-warn border-warning/30",
} as const

/** A tile's card: its header band runs edge to edge, and its body holds the rest. */
export const TILE_CARD = "gap-0 p-0"
/** On touch a 28px scope or status button and a 32px Exit need 14px between them for their 44px hit areas. The minimum height
 * matches a healthy four-band body (`157px` / `177px` total), so single-message tiles stay aligned even alone in a row. */
export const TILE_BODY = "flex flex-1 flex-col gap-2 px-3 py-2.5 min-h-[7.5rem] pointer-coarse:gap-3.5 pointer-coarse:min-h-[8.5rem]"
export const TILE_SCOPE = "text-muted-foreground flex min-h-7 min-w-0 items-center gap-2"
/** A fact on the scope line, on the same ground past its words as the address's Copy beside it. */
export const TILE_FACT = cn("tap -mx-1 flex min-h-7 min-w-0 items-center rounded-md px-1 text-left hover:text-foreground", FACT_CELL)
/** Keep the Exit and status together at the foot of the tile. */
export const TILE_EXIT = "mt-auto flex flex-col gap-2 pointer-coarse:gap-3.5"
/** A stored slot's card: a container its lines lay out on, brought into view and focused by `showTile`. */
export const TILE_FRAME = "@container/tile min-w-0 scroll-mt-4 outline-none focus:outline-2 focus:outline-offset-2 focus:outline-ring"
/** Warning and failure treatments for the slot card. */
export const TILE_WARN = "ring-warning/45"
export const TILE_FAILED = "ring-destructive/45 bg-destructive/[0.05] dark:bg-destructive/[0.14]"

/** Keep the kind and status on the name's line even when a refused name has a message underneath. */
export function TileHeader({ kind, band, className, children }: { kind?: ConnectionKind; band: keyof typeof BAND; className?: string; children: ReactNode }) {
  const tint = kind && band === "plain" ? KIND_BAND[kind] : BAND[band]
  const label = kind && t(kind === "gateway" ? "gateway.title" : `connections.${kind}`)
  return (
    <div data-slot="tile-header" className={cn("group/tile-header flex min-h-9 items-center gap-2 border-b px-3 py-1.5", tint, className)}>
      {kind && label && (
        <DotPlace>
          <Tip lines={[{ words: label }]}>
            <span role="img" aria-label={label} className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-sm", CONNECTION_BADGE[kind])}>
              <EntityIcon kind={kind} className="size-3.5" />
            </span>
          </Tip>
        </DotPlace>
      )}
      {children}
    </div>
  )
}

/** On narrow tiles the editor needs the space normally taken by the kind badge and status dot. */
export const DotPlace = ({ children }: { children: ReactNode }) => (
  <span className="flex h-6 shrink-0 items-center pointer-coarse:h-7 @max-[17.5rem]/tile:group-has-[[data-slot=name-edit][data-editing]]/tile-header:hidden">
    {children}
  </span>
)

/** A connection's name, renamed in place. */
export function TileName({ slot, view, write, ref }: { slot: SlotView; view: View; write: ReturnType<typeof useSlotWrite>; ref?: Ref<NameEditHandle> }) {
  return (
    <NameEdit ref={ref} as="span" maxLength={MAX_NAME_LENGTH} shown={write.shown.name} start={slot.name} pending={write.out === "name"} waits={write.out !== null}
      refuse={(text) => (isNameTaken(text, view, slot.id) ? "nameTaken" : null)} refusal={write.refusal} onCommit={write.rename} />
  )
}

/** A connection's networks as a card's rows, each with the clients it takes there, or whole with the gateway's addresses. */
export const networkLines = (slot: Listener | SmartDns, host: readonly HostInterface[], clients?: ReadonlyMap<string, string>): Line[] =>
  slot.ingress.interfaces.map((bridge) => {
    const name = networksLabel(host, [bridge])
    const own = clients?.get(bridge)
    if (own !== undefined) return { name, words: own }
    const addresses = (slot.smartDns?.bridges ?? slot.endpoints)?.find((row) => row.bridge === bridge)?.addresses
    return addresses ? { name, words: addresses.join(", ") || t("listener.noAddress") } : { words: name }
  })

/** Networks as `networksLabel` words them, a lone one's bridge muted after UniFi's name for it. */
export function NetworksWords({ host, bridges }: { host: readonly HostInterface[]; bridges: readonly string[] }) {
  const name = bridges.length === 1 ? bridgeName(host, bridges[0]) : null
  return name === null || name === bridges[0] ? networksLabel(host, bridges) : <>{name}<Quiet> · {bridges[0]}</Quiet></>
}

/** A connection's networks on its scope line, cut to their room, their card naming each. `share` is what a Network connection has
 * of them, in short and by network. */
export function TileNetworks({ slot, host, align, share }: { slot: Listener | SmartDns; host: readonly HostInterface[]; align: "start" | "end"; share?: { words: string; clients: ReadonlyMap<string, string> } }) {
  return (
    <Fact asChild lines={networkLines(slot, host, share?.clients)} align={align}>
      <button type="button" data-slot="tile-networks" className={TILE_FACT}><span className="text-foreground truncate">{share?.words ?? <NetworksWords host={host} bridges={slot.ingress.interfaces} />}</span></button>
    </Fact>
  )
}

/** Ratings and outages keep their colours. Neutral states use distinct shapes even without the tooltip. */
export function TileDot({ slot, servers, connecting = false }: { slot: SlotView; servers: Map<ServerView["id"], ServerView>; connecting?: boolean }) {
  const look = slotDot(slot, servers, connecting)
  const { fill, words, pulse } = look
  const pulsing = pulse && "motion-safe:animate-pulse"
  if (fill.kind === "status" && fill.status === "checking") {
    return <span role="img" aria-label={words} title={words} className={cn("size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground/40", pulsing)} />
  }
  const Icon = fill.kind === "noClient" ? (slot.unifi?.client === "disabled" ? PauseIcon : UnplugIcon)
    : fill.kind === "rated" ? (fill.rating === "none" ? CircleHelpIcon : null)
    : fill.status === "block" ? BanIcon : fill.status === "direct" ? GlobeIcon : null
  if (!Icon) return <DotMark look={look} />
  return (
    <span role="img" aria-label={words} title={words} className={cn("text-muted-foreground shrink-0", pulsing)}>
      <Icon aria-hidden className="size-3.5" />
    </span>
  )
}

/** What a failed slot says at the start of its tile's last line, in the destructive red: plain words matching the tile's red dot
 * and tint, without a redundant fault icon. */
export function OfflineBadge({ words }: { words: string }) {
  return (
    <span data-slot="offline-badge" className="text-destructive inline-flex min-w-0 items-center font-medium">
      <span className="truncate">{words}</span>
    </span>
  )
}

/** A board's grid: as many columns as fit a tile 17rem wide, so a server's name, its ping and the chevron end uncut: three at 1280px,
 * one on a phone. */
export const BOARD_GRID = "grid grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] gap-2"
/** Each tile fills its track and matches the tallest tile in its row. */
export const BOARD_ITEM = "flex min-w-0 *:min-w-0 *:flex-1"
