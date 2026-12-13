// Release tags as internal/version parses them: a stable vX.Y.Z, or a candidate vX.Y.Z-rc.N that comes before it, each number
// canonical and at most nine digits. Tested against internal/version/testdata.

/** A release tag's numbers; candidate is N of -rc.N, or null for a stable release. */
export interface Release {
  core: [number, number, number]
  candidate: number | null
}

const TAG = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-rc\.(0|[1-9]\d{0,8}))?$/

export function parseRelease(tag: string): Release | null {
  const m = TAG.exec(tag)
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], candidate: m[4] === undefined ? null : Number(m[4]) }
}

/** Whether next is a later release than current: of one vX.Y.Z, rc.0 < rc.1 < … < the stable release. False unless both are tags. */
export function above(next: string, current: string): boolean {
  const a = parseRelease(next)
  const b = parseRelease(current)
  if (!a || !b) return false
  const x = [...a.core, a.candidate ?? Infinity]
  const y = [...b.core, b.candidate ?? Infinity]
  const at = x.findIndex((n, i) => n !== y[i])
  return at >= 0 && x[at]! > y[at]!
}
