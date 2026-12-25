/** The daemon's wall clock: the real one, or the instant `pinClock` holds it at. */
let wall = () => Date.now()
/** Holds the daemon's clock at `at` (ms since the epoch), seed and answers alike, so a preview draws the same data each run. */
export const pinClock = (at: number) => { wall = () => at }
export const wallNow = () => wall()
export const isoAt = (ms: number) => new Date(ms).toISOString()
export const now = () => isoAt(wall())
/** The time `hours` ago, or ahead for less than none. */
export const hoursAgo = (hours: number, from = wall()) => isoAt(from - hours * 3600e3)
