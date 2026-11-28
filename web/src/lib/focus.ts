import { useRef } from "react"

/** Controls whose next focus is the keys coming back from a layer that closed, not the reader reaching them: a card on one stays
 * shut for that focus. A mark lasts until that focus or the end of the task it was made in, whichever is first. */
const returning = new WeakSet<Element>()

const mark = (el: Element) => {
  returning.add(el)
  setTimeout(() => returning.delete(el))
}

/** Gives the keys back to `el` as a layer closes, its card left shut. */
export function focusBack(el: HTMLElement, options?: FocusOptions) {
  mark(el)
  el.focus(options)
}

/** Whether this focus of `el` is the keys coming back, which uses the mark up. */
export const focusCameBack = (el: Element) => returning.delete(el)

/** A layer's auto-focus handlers that note what had the keys as it opened, and mark it as it closes, so the focus the layer gives
 * back, its own or its owner's, leaves that control's card shut. */
export function useFocusComesBack({ onOpenAutoFocus, onCloseAutoFocus }: { onOpenAutoFocus?: (e: Event) => void; onCloseAutoFocus?: (e: Event) => void }) {
  const opener = useRef<Element | null>(null)
  return {
    onOpenAutoFocus: (e: Event) => {
      opener.current = document.activeElement
      onOpenAutoFocus?.(e)
    },
    onCloseAutoFocus: (e: Event) => {
      if (opener.current) mark(opener.current)
      opener.current = null
      onCloseAutoFocus?.(e)
    },
  }
}
