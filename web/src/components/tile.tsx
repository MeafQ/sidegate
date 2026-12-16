/* The Dashboard's tile primitives, which every tile on its Connections board shares: a VPN Client's, the Gateway services exit's, a
 * LAN listener's, one UniFi manages, and the new connection's card.
 *
 * Slots: `TileHeader` [dot · mark · name · icons] over the tile's body; `TileDot` the slot's status dot; `TILE_TOOLS` the icons.
 * Variant predicate: a header's band says what the tile is: plain, failed, quiet (UniFi's), hatched (the gateway's) or warn.
 * Worst-case fit: the header is 36px tall as a field's line is, its name cut inside it; the grid takes as many 17rem columns as fit. */
import type { KeyboardEvent, ReactNode } from "react"
import { BanIcon, CircleHelpIcon, GlobeIcon, PauseIcon, UnplugIcon } from "lucide-react"
import { DotMark } from "@/components/status"
import type { ServerView, SlotView } from "@/lib/schema"
import { slotDot } from "@/lib/slots"
import { cn } from "@/lib/utils"

/** A tile header's ghost icon button, in the same size and ink as `DeleteButton`'s tile chrome. Negative vertical margin keeps its
 * layout height aligned with the header's name line (`24px` mouse, `28px` touch), so opening rename moves nothing. */
export const TILE_ICON = "text-muted-foreground hover:text-foreground shrink-0 -my-0.5"
/** A tile header's icons at its end, hidden while its name is being edited. Under a finger an icon button's hit area reaches a
 * quarter rem past each side (`Button`'s icon sizes), so they stand two of those apart: neighbours' hit areas meet, never overlap. */
export const TILE_TOOLS = "ml-auto flex shrink-0 items-center gap-2 group-has-[[data-slot=name-edit][data-editing]]/tile-header:hidden"

/** A tile's header band, by what the tile is: a slot's, a failed one's, one UniFi manages, or the Gateway services exit's, hatched
 * (index.css's `hatch`), and amber while it wants the owner's eye. */
const BAND = {
  plain: "bg-muted/40 dark:bg-muted/30 border-border",
  failed: "bg-destructive/[0.09] dark:bg-destructive/[0.18] border-destructive/25",
  quiet: "bg-transparent border-border/70",
  hatched: "bg-muted/65 dark:bg-muted/50 hatch border-border",
  warn: "bg-warning/[0.10] dark:bg-warning/[0.15] hatch-warn border-warning/30",
} as const

/** A tile's card: its header band runs edge to edge, and its body holds the rest. */
export const TILE_CARD = "gap-0 p-0"
export const TILE_BODY = "flex flex-1 flex-col gap-2 px-3 py-2.5"
/** A stored slot's card: a container its lines lay out on, brought into view and focused by `showTile`. */
export const TILE_FRAME = "@container/tile min-w-0 scroll-mt-4 outline-none focus:outline-2 focus:outline-offset-2 focus:outline-ring"
/** Warning and failure treatments for the slot card. */
export const TILE_WARN = "ring-warning/45"
export const TILE_FAILED = "ring-destructive/45 bg-destructive/[0.05] dark:bg-destructive/[0.14]"

/** A tile's header band: its dot, its name and its icons on a tinted strip over the body, 36px tall as a field's line is. */
export function TileHeader({ band, className, children }: { band: keyof typeof BAND; className?: string; children: ReactNode }) {
  return <div data-slot="tile-header" className={cn("flex min-h-9 items-center gap-2 border-b px-3 py-1.5", BAND[band], className)}>{children}</div>
}

/** A header's leading place for the dot, on the name's line. */
export const DotPlace = ({ children }: { children: ReactNode }) => <span className="flex h-6 shrink-0 items-center pointer-coarse:h-7">{children}</span>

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

/** A held Enter presses nothing again: one held on a card's Create or Cancel would press it twice. */
export const heldEnter = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** A board's grid: as many columns as fit a tile 17rem wide, so a server's name, its ping and the chevron end uncut: three at 1280px,
 * one on a phone. */
export const BOARD_GRID = "grid items-start grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] gap-2"
/** A tile's item in the board's list: fill the column without stretching to match a taller neighbour. */
export const BOARD_ITEM = "flex min-w-0 *:min-w-0 *:flex-1"
