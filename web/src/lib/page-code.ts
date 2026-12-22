/* The page's code that loads as it is asked for. The daemon serves its own release's files alone, so a page left open over an update
 * may ask for one that is gone. */

/** What failed to load, by the error its import threw. */
const lost = new WeakSet<object>()

/** Notes each part of the page's code that fails to load, for `isLost`. */
export function watchPageCode(): void {
  window.addEventListener("vite:preloadError", ({ payload }) => { lost.add(payload) })
}

/** Whether `error` is of code that didn't load, and not one its code threw. */
export const isLost = (error: unknown): boolean => typeof error === "object" && error !== null && lost.has(error)

const RELOADED_KEY = "sidegate-reloaded"
/** How long a page that reloaded for its code doesn't again, so code that never loads is no loop. */
const AGAIN_MS = 60_000

/** Reloads the page for code that didn't load, unless it just did, or can't keep that it did. */
export function reloadForCode(): void {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_KEY) ?? -Infinity)
    if (Math.abs(Date.now() - last) < AGAIN_MS) return
    sessionStorage.setItem(RELOADED_KEY, String(Date.now()))
  } catch {
    return
  }
  window.location.reload()
}
