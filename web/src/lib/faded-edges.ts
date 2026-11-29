import { useEffect, useRef, useState } from "react"

/** How far a list's edge fades. */
const FADE_PX = 32

/** Fades a scrolling list's edge where more of it lies past, so no row is cut off with nothing to say there is more. `ref` goes on
 * the list or what holds it, `root` is that element, `scroller` finds what scrolls in it, and the mask goes on that. `clear` scrolls a row out of the fade,
 * so a row whose card is open keeps its ink. */
export function useFadedEdges<T extends HTMLElement>(scroller: (root: T) => HTMLElement | null) {
  const [root, setRoot] = useState<T | null>(null)
  const find = useRef(scroller)
  const [edges, setEdges] = useState({ top: false, bottom: false })
  useEffect(() => {
    const viewport = root && find.current(root)
    if (!viewport) return
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = viewport
      setEdges({ top: scrollTop > 1, bottom: scrollHeight - scrollTop - clientHeight > 1 })
    }
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(viewport)
    if (viewport.firstElementChild) resized.observe(viewport.firstElementChild)
    /* Rows that come and go change how far it scrolls without changing its size once it is at its cap. */
    const rows = new MutationObserver(measure)
    rows.observe(viewport, { childList: true })
    viewport.addEventListener("scroll", measure, { passive: true })
    return () => { resized.disconnect(); rows.disconnect(); viewport.removeEventListener("scroll", measure) }
  }, [root])
  const top = edges.top ? `transparent, #000 ${FADE_PX}px` : "#000"
  const bottom = edges.bottom ? `#000 calc(100% - ${FADE_PX}px), transparent` : "#000"
  const clear = (row: Element) => {
    const viewport = root && find.current(root)
    if (!viewport) return
    const hasTop = viewport.scrollTop > 1
    const hasBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 1
    const [r, v] = [row.getBoundingClientRect(), viewport.getBoundingClientRect()]
    const above = r.top - (v.top + FADE_PX)
    const below = r.bottom - (v.bottom - FADE_PX)
    if (hasTop && above < 0) viewport.scrollBy({ top: above, behavior: "instant" })
    else if (hasBottom && below > 0) viewport.scrollBy({ top: below, behavior: "instant" })
  }
  return { ref: setRoot, root, mask: `linear-gradient(to bottom, ${top}, ${bottom})`, clear }
}
