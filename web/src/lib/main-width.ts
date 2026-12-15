import { useSyncExternalStore } from "react"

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
