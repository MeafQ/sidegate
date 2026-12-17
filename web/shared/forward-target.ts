import { ipv4Bits } from "./ipv4.ts"

/** domain.validForwardTarget accepts netip's global unicast IPv4 addresses (including private addresses)
 * and ASCII hostnames. An all-numeric dotted name must parse as an IP. */
export function validForwardTarget(name: string): boolean {
  const ip = ipv4Bits(name)
  if (ip !== null) {
    return ip !== 0 && ip !== 0xffffffff && ip >>> 24 !== 127 && ip >>> 16 !== 0xa9fe && ip >>> 28 !== 0xe
  }
  return name.length <= 253 && /[^0-9.]/.test(name)
    && name.split(".").every((label) => /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))
}
