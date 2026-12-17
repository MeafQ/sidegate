import { createContext, useContext, useEffectEvent, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react"
import { Slot } from "radix-ui"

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
type Layer = { trigger: RefObject<HTMLElement | null>; detached: RefObject<boolean> }
const Floating = createContext<Layer | null>(null)

/** Route a lost anchor through the same close as Escape, including controlled picker sessions. */
export function FloatingRoot({ open, defaultOpen = false, onOpenChange, children }: Partial<State> & { defaultOpen?: boolean; children: (state: State) => ReactNode }) {
  const [own, setOwn] = useState(defaultOpen)
  const shown = open ?? own
  const trigger = useRef<HTMLElement>(null)
  const detached = useRef(false)
  const change = (next: boolean) => {
    if (open === undefined) setOwn(next)
    onOpenChange?.(next)
  }
  useLayoutEffect(() => { if (shown) detached.current = false }, [shown])
  useAnchor(trigger, shown, () => {
    detached.current = true
    change(false)
  })
  return (
    <Floating value={{ trigger, detached }}>
      {children({ open: shown, onOpenChange: change })}
    </Floating>
  )
}

/** Compose with both the caller's ref and Radix's. A chip well has one stable anchor across changes to its + button. */
export function FloatingAnchor({ children, custom }: { children: ReactElement; custom?: boolean }) {
  const layer = useContext(Floating)
  const anchor = <Slot.Root ref={layer?.trigger}>{children}</Slot.Root>
  return custom ? <Floating value={null}>{anchor}</Floating> : anchor
}

/** Returning focus to an offscreen trigger would undo the user's scroll. */
export function useCloseAutoFocus(onCloseAutoFocus?: (event: Event) => void) {
  const layer = useContext(Floating)
  return (event: Event) => {
    if (layer?.detached.current) event.preventDefault()
    onCloseAutoFocus?.(event)
  }
}
