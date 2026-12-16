/** An IPv4 address's 32 bits, as Go's netip reads one: four decimal octets with no leading zero, or null. */
export function ipv4Bits(text: string): number | null {
  const octets = text.split(".")
  if (octets.length !== 4 || !octets.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)) return null
  return octets.reduce((n, o) => n * 256 + Number(o), 0)
}

const ipv4Text = (bits: number): string => [24, 16, 8, 0].map((sh) => (bits >>> sh) & 255).join(".")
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
