/** An IPv4 address's 32 bits, as Go's netip reads one: four decimal octets with no leading zero, or null. */
export function ipv4Bits(text: string): number | null {
  const octets = text.split(".")
  if (octets.length !== 4 || !octets.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)) return null
  return octets.reduce((n, o) => n * 256 + Number(o), 0)
}

export const ipv4Text = (bits: number): string => [24, 16, 8, 0].map((sh) => (bits >>> sh) & 255).join(".")
const maskOf = (length: number): number => (length === 0 ? 0 : (0xffffffff << (32 - length)) >>> 0)
/** A prefix length as Go's netip.ParsePrefix reads one, 0 to 32 with no leading zero, or null. */
const lengthOf = (text: string): number | null => (/^(0|[1-9]\d?)$/.test(text) && Number(text) <= 32 ? Number(text) : null)

/** `text` as the IPv4 network it names, masked as the daemon stores one: "192.168.1.5/24" is "192.168.1.0/24" and a bare
 * "192.168.1.7" is "192.168.1.7/32"; null for no IPv4 address or prefix. */
export function ipv4Prefix(text: string) {
  const [address = "", length = "32", ...more] = text.split("/")
  const bits = ipv4Bits(address)
  const n = lengthOf(length)
  if (more.length > 0 || bits === null || n === null) return null
  const base = (bits & maskOf(n)) >>> 0
  return { base, length: n, network: `${ipv4Text(base)}/${n}` }
}

export function ipv4Network(text: string): string | null {
  return ipv4Prefix(text)?.network ?? null
}

export type IPv4Prefix = NonNullable<ReturnType<typeof ipv4Prefix>>

/** Two prefixes overlap if their common high bits match, whichever one is wider. */
export function ipv4Overlaps(a: IPv4Prefix, b: IPv4Prefix): boolean {
  const mask = maskOf(Math.min(a.length, b.length))
  return (a.base & mask) === (b.base & mask)
}

/** Whether `by`, one or several together, hold all of `prefix`, as Go's Ingress.CoversAll has it. */
export function ipv4Covered(prefix: IPv4Prefix, by: readonly IPv4Prefix[]): boolean {
  const near = by.filter((other) => ipv4Overlaps(other, prefix))
  if (near.length === 0) return false
  if (near.some((other) => other.length <= prefix.length)) return true
  const length = prefix.length + 1
  return [prefix.base, prefix.base + 2 ** (32 - length)].every((base) => ipv4Covered({ base, length, network: `${ipv4Text(base)}/${length}` }, near))
}

/** Whether an allow list takes everyone on a network with these subnets, so its IPv6 too. */
export function allowsAll(allow: readonly string[], subnets: readonly string[]): boolean {
  if (allow.length === 0) return true
  const [by, all] = [allow, subnets].map((cidrs) => cidrs.flatMap((cidr) => ipv4Prefix(cidr) ?? []))
  return all.length > 0 && all.every((prefix) => ipv4Covered(prefix, by))
}

/** domain.RoutingExclusions, also blocked by the kernel on Direct. */
const excluded = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
].map((cidr) => ipv4Prefix(cidr)!)

export const excludedIPv4 = (prefix: IPv4Prefix): boolean => excluded.some((range) => ipv4Overlaps(range, prefix))
