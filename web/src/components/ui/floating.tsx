import { createContext, useCallback, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode, type RefObject } from "react"
import { Slot } from "radix-ui"
import { focusBack } from "@/lib/focus"

/** The viewport and every clipping ancestor count, including the page scroller below the shell header.
 * A partially visible trigger still works, even at the very bottom of a dialog. */
export function useAnchor(anchor: RefObject<Element | null>, open: boolean, dismiss: () => void, hover = false) {
  const close = useEffectEvent(dismiss)
  useLayoutEffect(() => {
    if (!open) return
    const el = anchor.current
    if (!el) return
    // A live row can move under a stationary mouse. For hover, watch the original box with
    // four pixels of slack for rounding and small layout changes. No polling while it stays still.
    const start = hover ? el.getBoundingClientRect() : null
    const viewport = document.documentElement
    const margin = start && [-start.top, start.right - viewport.clientWidth, start.bottom - viewport.clientHeight, -start.left]
    const observer = new IntersectionObserver(([entry]) => {
      const at = entry.boundingClientRect
      if (entry.intersectionRatio === 0 || (start && (Math.abs(at.x - start.x) > 4 || Math.abs(at.y - start.y) > 4))) close()
    }, {
      rootMargin: margin?.map((n) => `${Math.ceil(n) + 4}px`).join(" "),
      threshold: [Number.EPSILON, 1],
    })
    observer.observe(el)
    const scroll = (event: Event) => {
      // The surface is portalled. Its own list and unrelated scrollers never move this trigger.
      const target = event.target
      if (!(target instanceof Node) || !target.contains(el)) return
      if (hover) return close()
      // Sticky table headings and action bars can cover a trigger inside its scroll area.
      if (!(target instanceof Element)) return
      for (const bar of target.querySelectorAll(".sticky")) {
        if (bar.contains(el)) continue
        const at = el.getBoundingClientRect()
        const box = bar.getBoundingClientRect()
        if (box.top <= at.top && box.bottom >= at.bottom && box.left <= at.left && box.right >= at.right) return close()
      }
    }
    window.addEventListener("scroll", scroll, true)
    if (hover) window.addEventListener("resize", close)
    return () => {
      observer.disconnect()
      window.removeEventListener("scroll", scroll, true)
      if (hover) window.removeEventListener("resize", close)
    }
  }, [anchor, open, hover])
}

type State = { open: boolean; onOpenChange: (open: boolean) => void }
type Layer = {
  anchor: RefObject<HTMLElement | null>
  setAnchor: (el: HTMLElement | null) => void
  setTrigger: (el: HTMLElement | null) => void
  trigger: RefObject<HTMLElement | null>
  detached: RefObject<boolean>
  anchored?: boolean
}
const Floating = createContext<Layer | null>(null)

/** Route a lost anchor through the same close as Escape, including controlled picker sessions. */
export function FloatingRoot({ open, defaultOpen = false, onOpenChange, children }: Partial<State> & { defaultOpen?: boolean; children: (state: State) => ReactNode }) {
  const [own, setOwn] = useState(defaultOpen)
  const shown = open ?? own
  const anchor = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLElement>(null)
  const detached = useRef(false)
  const change = (next: boolean) => {
    if (open === undefined) setOwn(next)
    onOpenChange?.(next)
  }
  useLayoutEffect(() => { if (shown) detached.current = false }, [shown])
  useAnchor(anchor, shown, () => {
    detached.current = true
    change(false)
  })
  const layer = useMemo<Layer>(() => ({
    anchor,
    setAnchor: (el) => { anchor.current = el },
    setTrigger: (el) => { trigger.current = el },
    trigger,
    detached,
  }), [])
  return (
    <Floating value={layer}>
      {children({ open: shown, onOpenChange: change })}
    </Floating>
  )
}

/** Compose with both the caller's ref and Radix's. A chip well has one stable anchor across changes to its + button,
 * while its inner trigger stays the focus target when a detached close restores focus without scrolling. */
export function FloatingAnchor({ children, custom }: { children: ReactElement; custom?: boolean }) {
  const layer = useContext(Floating)
  const bind = useCallback((el: HTMLElement | null) => {
    if (!layer) return
    if (custom) {
      layer.setAnchor(el)
    } else {
      layer.setTrigger(el)
      if (!layer.anchored) layer.setAnchor(el)
    }
  }, [layer, custom])
  const nested = useMemo(() => (custom && layer ? { ...layer, anchored: true } : null), [custom, layer])
  const node = <Slot.Root ref={layer ? bind : undefined}>{children}</Slot.Root>
  return nested ? <Floating value={nested}>{node}</Floating> : node
}

/** How far a popover stands from its anchor, and at least from the window's edges. */
export const GAP = 4
export const EDGE = 16
/** The least height a list opens below its anchor with while there is more room above. */
const ROOMY = 260

/** Where a list that can be long opens: below its anchor, or above it where that has more room and below is less than `ROOMY`. The
 * side is measured once an opening, before the first paint, as a list still loading would fit a sliver it then can't outgrow; and the
 * list is held to that side's room from the start, so no collision turns it round. Above, it clears `keep`, which stands over the
 * anchor, where that leaves it roomy. */
export function useRoomySide(open: boolean, keep?: RefObject<Element | null>) {
  const layer = useContext(Floating)
  const [place, setPlace] = useState<{ side: "top" | "bottom"; sideOffset: number; style: CSSProperties }>()
  useLayoutEffect(() => {
    const at = open ? layer?.anchor.current?.getBoundingClientRect() : undefined
    if (!at) return
    const below = window.innerHeight - at.bottom - GAP - EDGE
    const above = at.top - GAP - EDGE
    const side = below >= ROOMY || below >= above ? "bottom" : "top"
    const kept = keep?.current ? at.top - keep.current.getBoundingClientRect().top : 0
    const lift = side === "top" && above - kept >= ROOMY ? kept : 0
    // oxlint-disable-next-line react/set-state-in-effect -- the anchor's place is known once it is laid out
    setPlace({ side, sideOffset: GAP + lift, style: { maxHeight: `var(--radix-popover-content-available-height, ${Math.floor(side === "top" ? above - lift : below)}px)` } })
  }, [open, layer, keep])
  return place
}

/** Returning focus to an offscreen trigger with Radix's bare `.focus()` would undo the user's scroll;
 * restore it with `preventScroll` instead so focus never drops to `document.body`. */
export function useCloseAutoFocus(onCloseAutoFocus?: (event: Event) => void) {
  const layer = useContext(Floating)
  return (event: Event) => {
    const detached = layer?.detached.current === true
    const before = document.activeElement
    if (detached) event.preventDefault()
    onCloseAutoFocus?.(event)
    if (!detached || document.activeElement !== before) return
    const el = layer?.trigger.current
    if (el?.isConnected) focusBack(el, { preventScroll: true })
  }
}
