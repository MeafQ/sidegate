/* Long tables. Past `WHOLE` rows a table draws only those near the screen, with gaps as tall as the rest between them, so thousands
 * cost what forty do; a shorter one is drawn whole, for the browser's own search. The first row and the last, the one with the keys
 * and its neighbours, and any its table names are drawn wherever the screen is, so Tab goes in at either end and from row to row, and
 * what a row opened never outlives it. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type Ref } from "react"
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual"
import { focusLost } from "@/lib/focus"

/** The most rows a table draws whole. */
const WHOLE = 100
/** How many rows are drawn past each edge of the screen. */
const PAST = 12

/** Where a row stands, each part a prop of its own, so a memoized row draws again only when it moved. A table drawn whole has the
 * key alone. */
export type RowPlace = { rowKey: string; index?: number; measure?: Ref<HTMLTableRowElement> }

/** What a row's `<tr>` says of its place: its key, for `useRowFocus`, and its number among all the rows, the header the first. */
export const placed = ({ rowKey, index, measure }: RowPlace) =>
  ({ ref: measure, "data-row-key": rowKey, "data-index": index, "aria-rowindex": index === undefined ? undefined : index + 2 })

/** How many rows a table of `rows` tells a screen reader it has, its header's among them, where it doesn't draw them all. */
export const rowCountOf = (rows: number) => (rows > WHOLE ? rows + 1 : undefined)

/** The height of rows that aren't drawn. */
export const RowGap = ({ height }: { height: number }) => <tr aria-hidden data-slot="row-gap"><td className="p-0" style={{ height }} /></tr>

/** The row with the keys, in it or in what it opened, by its key; null once they are elsewhere, or nowhere, as when that row left the
 * page with them. The handlers go on what holds the rows. */
export function useRowFocus() {
  const [key, setKey] = useState<string | null>(null)
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(leaving.current), [])
  /* An element taken off the page with the keys fires no blur, so each draw looks. */
  useEffect(() => {
    if (key === null) return
    const look = setTimeout(() => { if (focusLost()) setKey(null) })
    return () => clearTimeout(look)
  })
  const onFocus = (e: FocusEvent<HTMLElement>) => {
    clearTimeout(leaving.current)
    const row = e.target.closest<HTMLElement>("[data-row-key]")
    if (row?.dataset.rowKey !== undefined) setKey(row.dataset.rowKey)
  }
  const onBlur = (e: FocusEvent<HTMLElement>) => {
    const rows = e.currentTarget
    /* What a row opens takes the keys just after the row gives them up, and a browser window left for another gives them back. */
    leaving.current = setTimeout(() => { if (document.hasFocus() && !rows.contains(document.activeElement)) setKey(null) })
  }
  return { key, onFocus, onBlur }
}

const scrollerOf = (el: Element | null) => el?.closest<HTMLElement>("[data-scroller]") ?? null
const exactHeight = (row: HTMLTableRowElement) => row.getBoundingClientRect().height

/** Which of the rows `keys` names, all of them in order, to draw, each with its place and the height of the undrawn rows right above
 * it. `height` is a row's usual one, in rem. `keep` names rows to draw wherever the screen is, and `headOf` the heading a row is drawn
 * with. Once the first row is out of sight, those in view stay where they are as rows come and go above them. `body` goes on the first
 * `<tbody>` and `style` on each. The caller is a component of its own, as it draws again as the page scrolls. */
export function useRowWindow(keys: readonly string[], { height, keep, headOf }: { height: number; keep: readonly (string | null | undefined)[]; headOf?: (index: number) => number }) {
  const windowed = keys.length > WHOLE
  const body = useRef<HTMLTableSectionElement>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const [among, setAmong] = useState(false)
  const usual = useMemo(() => height * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16), [height])
  /* Of what it returns, only `measureElement` is handed on, and that never changes. */
  // oxlint-disable-next-line react/incompatible-library
  const rows = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    enabled: windowed,
    count: keys.length,
    getItemKey: useCallback((index: number) => keys[index], [keys]),
    estimateSize: () => usual,
    getScrollElement: () => scrollerOf(body.current),
    scrollMargin,
    initialRect: { width: 0, height: window.innerHeight },
    overscan: PAST,
    measureElement: exactHeight,
    /* What the library calls the end is any row but the first: from there it keeps the row in view in place. */
    anchorTo: among ? "end" : "start",
    onChange: ({ range }) => setAmong((range?.startIndex ?? 0) > 0),
    rangeExtractor: (range) => {
      const kept = keep.flatMap((key) => {
        const at = key == null ? -1 : keys.indexOf(key)
        return at === -1 ? [] : [at - 1, at, at + 1]
      })
      const drawn = new Set([0, ...defaultRangeExtractor(range), ...kept, keys.length - 1].filter((at) => at >= 0 && at < keys.length))
      if (headOf) for (const at of [...drawn]) drawn.add(headOf(at))
      return [...drawn].toSorted((a, b) => a - b)
    },
  })
  const items = windowed ? rows.getVirtualItems() : []
  /* While a finger or a wheel moves the page the library can't move it too, and gives the rows shifted by what it owes. */
  const owed = items.length > 0 ? items[0].start - scrollMargin : 0
  /* What stands above the rows can have changed height by the time they change or a scroll begins. */
  useLayoutEffect(() => {
    const scroller = scrollerOf(body.current)
    if (!windowed || !body.current || !scroller) return
    setScrollMargin(Math.round(body.current.getBoundingClientRect().top - owed - scroller.getBoundingClientRect().top + scroller.scrollTop))
  }, [windowed, keys, rows.isScrolling, owed])
  if (!windowed) return { body, style: undefined, drawn: keys.map((rowKey, index) => ({ index, above: 0, place: { rowKey } satisfies RowPlace })) }
  return {
    body,
    /* The browser steadying the page by these rows as well would move it twice. */
    style: { overflowAnchor: "none", transform: owed === 0 ? undefined : `translateY(${owed}px)` } satisfies CSSProperties,
    drawn: items.map(({ index, start }, i) => {
      const before = items[i - 1]
      const place: RowPlace = { rowKey: keys[index], index, measure: rows.measureElement }
      return { index, above: before === undefined || before.index === index - 1 ? 0 : start - before.end, place }
    }),
  }
}
