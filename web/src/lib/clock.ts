import { useSyncExternalStore } from "react"

let now = Date.now()
const listeners = new Set<() => void>()
let tick: ReturnType<typeof setInterval> | undefined

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    now = Date.now()
    tick = setInterval(() => {
      now = Date.now()
      listeners.forEach((l) => l())
    }, 30_000)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) clearInterval(tick)
  }
}

/** The time, again every half minute, so what reads it ("Refreshed 5 m ago", "1 in 12 h") keeps up. It is one clock for the whole
 * page: the list and a source's heading read the same week, so they count the same failovers. */
export const useNow = () => useSyncExternalStore(subscribe, () => now)

/** How far the daemon's clock stands from this device's, by the last read of its state. */
let daemonAhead = 0

/** Sets the daemon's clock by a read of its state: it was `at` there once the read had been sent, at `sentAt` here. Counted from the
 * send, a countdown is never longer than what is left. */
export function setDaemonClock(at: string, sentAt: number) {
  daemonAhead = Date.parse(at) - sentAt
}

/** `useNow` by the daemon's clock, for what ends when the daemon says: a device whose own clock is off still counts it down right. */
export const useDaemonNow = () => useSyncExternalStore(subscribe, () => now + daemonAhead)

const QUARTER_HOUR = 15 * 60_000

/** Coarse clock for large tables: advances on 15-minute boundaries (covering every timezone's midnight) so resting rows don't re-render every 30s. */
export const useCoarseNow = () => useSyncExternalStore(subscribe, () => Math.floor(now / QUARTER_HOUR) * QUARTER_HOUR)
