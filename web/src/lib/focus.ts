import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from "react"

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

/** Marks `el` as what a closing layer gives the keys back to itself, so its card stays shut for that focus. */
export const comesBack = (el: Element) => mark(el)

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

/** Gives the keys to an element that takes them only for this, as a heading: it is focusable until it loses them. */
export function focusQuietly(el: HTMLElement) {
  if (!el.hasAttribute("tabindex")) {
    el.tabIndex = -1
    el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true })
  }
  el.focus({ preventScroll: true })
}

/** The element a dialog opened from: what was focused as it began to draw, or, for an item of a menu that closes as the dialog
 * opens, that menu's trigger. */
export const openerOf = (): HTMLElement | null => {
  const at = document.activeElement
  const menu = at?.closest<HTMLElement>("[role=menu]")
  const opener = menu?.id ? document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`) : at
  return opener instanceof HTMLElement && opener !== document.body ? opener : null
}

/** Whether `el` can take the keys now: on the page, and neither disabled nor `aria-disabled`. */
export const usable = (el: HTMLElement | null | undefined): el is HTMLElement => el != null && el.isConnected && !el.matches(":disabled, [aria-disabled=true]")

/** Whether the screen's pointer is a finger, where a focused field brings up a keyboard that covers what it was opened over. */
export const fingerPointer = () => window.matchMedia("(pointer: coarse)").matches

/** Whether the keys are on nothing: the body, or a control that has left the page. */
export const focusLost = () => {
  const at = document.activeElement
  return at === null || at === document.body || !at.isConnected
}

/** Focus handlers that keep `held` true while the keys are in what they are spread on, and as it leaves the page holding them, so
 * what stands in its place can take them. Focus that moves on clears it, and so does focus dropped to the page's background while
 * it stays; the check waits a microtask, by when a holder that left the page shows it. */
export const useHoldsKeys = (held: RefObject<boolean>) => ({
  onFocus: () => { held.current = true },
  onBlur: (e: FocusEvent) => {
    const holder = e.currentTarget
    if (e.relatedTarget instanceof Node) {
      if (!holder.contains(e.relatedTarget)) held.current = false
      return
    }
    const left = e.target
    queueMicrotask(() => { if (left.isConnected && !holder.contains(document.activeElement)) held.current = false })
  },
})

/** A smooth scroll, or a jump for a reader who asks for less motion. */
export const scrollBehavior = (): ScrollBehavior => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth")

/** A held Enter presses nothing again: one held on the control that opened a card or a dialog would press its Create too. */
export const heldEnter = (e: KeyboardEvent) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** Save's keys, after a press of it. While its write is out Save disables itself, and it takes them back once the write ends with it
 * still on screen and enabled, as after a conflict, so they never drop to the body while it waited. In a form, a press that sends
 * nothing, or whose write is refused at a field, takes them to the first field marked invalid, or the first control of a marked group. */
export function useKeysBack(busy: boolean, ref: RefObject<HTMLElement | null>) {
  const pressed = useRef(false)
  /* A press that sends nothing changes nothing else here. */
  const [presses, setPresses] = useState(0)
  useEffect(() => {
    if (busy || !pressed.current) return
    pressed.current = false
    const el = ref.current
    if (!el?.isConnected) return
    const invalid = el.closest("form")?.querySelector<HTMLElement>(":is(input, textarea, button, [role=group])[aria-invalid=true]")
    const field = invalid?.matches("[role=group]") ? invalid.querySelector<HTMLElement>("button") : invalid
    if (field) field.focus()
    else if (focusLost() && !el.matches(":disabled")) el.focus({ preventScroll: true })
  }, [busy, presses, ref])
  return () => {
    pressed.current = true
    setPresses((n) => n + 1)
  }
}
