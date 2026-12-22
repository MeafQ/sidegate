/** IPv4 addresses as inclusive spans of their 32 bits: a prefix, a range between two addresses, or one address. */
import { ipv4Bits, ipv4Prefix, ipv4Text } from "../../shared/ipv4.ts"

export type Span = { readonly from: number; readonly to: number }

export const spanAt = (address: number): Span => ({ from: address, to: address })
export const sizeOf = (spans: readonly Span[]): number => spans.reduce((n, s) => n + s.to - s.from + 1, 0)
export const has = (spans: readonly Span[], address: number): boolean => spans.some((s) => address >= s.from && address <= s.to)

/** The spans in order, with those that touch or overlap joined. */
export function join(spans: readonly Span[]): Span[] {
  const out: { from: number; to: number }[] = []
  for (const s of spans.toSorted((a, b) => a.from - b.from)) {
    const last = out.at(-1)
    if (last && s.from <= last.to + 1) last.to = Math.max(last.to, s.to)
    else out.push({ from: s.from, to: s.to })
  }
  return out
}

/** What of `spans` none of `cut` has, joined. */
export function minus(spans: readonly Span[], cut: readonly Span[]): Span[] {
  const out: Span[] = []
  const cuts = join(cut)
  for (const { from, to } of join(spans)) {
    let at = from
    for (const c of cuts) {
      if (c.to < at) continue
      if (c.from > to) break
      if (c.from > at) out.push({ from: at, to: c.from - 1 })
      at = c.to + 1
    }
    if (at <= to) out.push({ from: at, to })
  }
  return out
}

/** What of each span the boxes hold. Spans stay apart, so a prefix and the address beside it can still be told from a range. */
export const within = (spans: readonly Span[], boxes: readonly Span[]): Span[] =>
  spans.flatMap((s) => boxes.flatMap((box) => (s.to < box.from || s.from > box.to ? [] : [{ from: Math.max(s.from, box.from), to: Math.min(s.to, box.to) }])))

export function spanOf(cidr: string): Span | null {
  const prefix = ipv4Prefix(cidr)
  return prefix && { from: prefix.base, to: prefix.base + 2 ** (32 - prefix.length) - 1 }
}

/** The fewest prefixes that hold a span exactly: at each step the widest one that starts there and fits. */
export function prefixesOf({ from, to }: Span): string[] {
  const out: string[] = []
  for (let at = from; at <= to;) {
    let size = at === 0 ? 2 ** 32 : (at & -at) >>> 0
    while (size > to - at + 1) size /= 2
    out.push(`${ipv4Text(at)}/${32 - Math.log2(size)}`)
    at += size
  }
  return out
}

/** An address typed in full or by its last octets, which `like` completes: "192.168.1.50", "1.50", ".50" and "50" are one address in 192.168.1.0/24. */
export function typedAddress(text: string, like: number): number | null {
  const tail = text.trim().replace(/^\./, "").split(".")
  return tail.length > 4 ? null : ipv4Bits([...ipv4Text(like).split(".").slice(0, 4 - tail.length), ...tail].join("."))
}

/** Two addresses with a dash between: "192.168.1.50-192.168.1.99", "192.168.1.50-99" or "50-99". The last address is read like the
 * first, and must not come before it. */
export function typedRange(text: string, like: number): Span | null {
  const ends = text.trim().split(/\s*[-–—]\s*/)
  if (ends.length !== 2) return null
  const from = typedAddress(ends[0], like)
  const to = from === null ? null : typedAddress(ends[1], from)
  return from === null || to === null || to < from ? null : { from, to }
}

/** A range as its reader sees it, with the pieces it holds: whatever stands between two pieces is another connection's. */
export type Run = Span & { readonly pieces: readonly Span[] }

/** A list of prefixes as ranges and single addresses. Prefixes with nothing but `holes` between them are one range, and a range has
 * at least one prefix wider than an address, so clients picked one by one stay clients. */
export function runsOf(spans: readonly Span[], holes: readonly Span[]): { runs: Run[]; lone: number[] } {
  const groups: { from: number; to: number; pieces: Span[] }[] = []
  for (const s of join(spans)) {
    const last = groups.at(-1)
    if (last && minus([{ from: last.to + 1, to: s.from - 1 }], holes).length === 0) {
      last.to = s.to
      last.pieces.push(s)
    } else groups.push({ ...s, pieces: [s] })
  }
  const wide = spans.filter((s) => s.to > s.from)
  const runs = groups.filter((g) => wide.some((w) => w.from >= g.from && w.to <= g.to))
  return { runs, lone: [...new Set(spans.filter((s) => !has(runs, s.from)).map((s) => s.from))].toSorted((a, b) => a - b) }
}
