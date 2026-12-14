import { useLayoutEffect, useState, useSyncExternalStore, type RefCallback } from "react"

const listeners = new Set<() => void>()
let observed: HTMLElement | null = null
let resized: ResizeObserver | null = null
let fontChanged: MutationObserver | null = null
let watching = false

const notify = () => { for (const listener of listeners) listener() }

function attachMain() {
  const main = document.querySelector<HTMLElement>("[data-slot=main]") ?? document.getElementById("main-content")
  if (main === observed) return
  resized?.disconnect()
  observed = main
  if (main && resized) resized.observe(main)
}

function start() {
  if (watching) return
  watching = true
  resized = new ResizeObserver(notify)
  attachMain()
  fontChanged = new MutationObserver(() => { attachMain(); notify() })
  fontChanged.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] })
  window.addEventListener("resize", notify)
}

function stop() {
  if (!watching || listeners.size > 0) return
  watching = false
  resized?.disconnect()
  resized = null
  observed = null
  fontChanged?.disconnect()
  fontChanged = null
  window.removeEventListener("resize", notify)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  start()
  attachMain()
  return () => {
    listeners.delete(listener)
    stop()
  }
}

/** Whether `@container/main` (`[data-slot=main]`) is at least `rem` wide, matching Tailwind's container query without scrollbar-width flips. */
export function useMainWide(rem: number): boolean {
  return useSyncExternalStore(subscribe, () => {
    const root = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const main = document.querySelector<HTMLElement>("[data-slot=main]") ?? document.getElementById("main-content")
    const width = main ? main.clientWidth : window.innerWidth
    return width >= rem * root
  })
}

/** An element's own width in rem, measured before paint and on every resize, root font changes included; 0 until it is attached.
 * For what lays out inside one pane of a page, which `@container/main` overstates once something stands beside it. */
export function useWidthRem<T extends HTMLElement>(): [RefCallback<T>, number] {
  const [element, setElement] = useState<T | null>(null)
  const [rem, setRem] = useState(0)
  useLayoutEffect(() => {
    if (!element) return
    const measure = () => setRem(element.clientWidth / (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16))
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(element)
    const fontChanged = new MutationObserver(measure)
    fontChanged.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] })
    return () => {
      resized.disconnect()
      fontChanged.disconnect()
    }
  }, [element])
  return [setElement, rem]
}
