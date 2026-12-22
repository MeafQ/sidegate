import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ipv4Bits, ipv4Text } from "../../shared/ipv4.ts"
import { join, minus, prefixesOf, runsOf, sizeOf, spanAt, spanOf, typedAddress, typedRange, within, type Span } from "./spans.ts"

const at = (text: string) => ipv4Bits(text)!
const range = (from: string, to: string): Span => ({ from: at(from), to: at(to) })
const words = (spans: readonly Span[]) => spans.map(({ from, to }) => (from === to ? ipv4Text(from) : `${ipv4Text(from)}-${ipv4Text(to)}`))
const LAN = at("192.168.1.0")

describe("IPv4 spans", () => {
  test("join what touches, cut what others have, and stay inside a box", () => {
    assert.deepEqual(words(join([range("10.0.0.8", "10.0.0.9"), range("10.0.0.0", "10.0.0.7"), spanAt(at("10.0.0.11"))])), ["10.0.0.0-10.0.0.9", "10.0.0.11"])
    const cut = [spanAt(at("10.0.0.0")), range("10.0.0.4", "10.0.0.6"), range("10.0.0.250", "10.0.1.9")]
    assert.deepEqual(words(minus([spanOf("10.0.0.0/24")!], cut)), ["10.0.0.1-10.0.0.3", "10.0.0.7-10.0.0.249"])
    assert.deepEqual(minus([range("10.0.0.4", "10.0.0.6")], cut), [])
    assert.deepEqual(words(within([spanOf("10.0.0.0/16")!, spanAt(at("10.9.0.1"))], [spanOf("10.0.5.0/24")!])), ["10.0.5.0-10.0.5.255"])
    assert.equal(sizeOf([spanOf("0.0.0.0/0")!]), 2 ** 32)
  })

  test("are the fewest prefixes that hold them exactly, at both ends of the address space too", () => {
    assert.deepEqual(prefixesOf(range("192.168.1.51", "192.168.1.99")), ["192.168.1.51/32", "192.168.1.52/30", "192.168.1.56/29", "192.168.1.64/27", "192.168.1.96/30"])
    for (const cidr of ["0.0.0.0/0", "128.0.0.0/1", "192.168.1.0/24", "255.255.255.255/32"]) assert.deepEqual(prefixesOf(spanOf(cidr)!), [cidr])
    for (const [from, to] of [["0.0.0.1", "255.255.255.254"], ["10.0.0.3", "10.2.7.200"], ["192.168.1.0", "192.168.1.254"]]) {
      assert.deepEqual(words(join(prefixesOf(range(from, to)).map((cidr) => spanOf(cidr)!))), [`${from}-${to}`])
    }
  })

  test("are typed by the octets a network leaves open, with any dash", () => {
    for (const text of ["50-99", ".50-.99", "50 – 99", "1.50-99", "192.168.1.50-99", "192.168.1.50 — 192.168.1.99"]) assert.deepEqual(typedRange(text, LAN), range("192.168.1.50", "192.168.1.99"), text)
    assert.deepEqual(typedRange("3.50-99", at("10.50.0.0")), range("10.50.3.50", "10.50.3.99"), "the last address follows the first")
    assert.deepEqual(typedRange("7-7", LAN), spanAt(at("192.168.1.7")))
    for (const bad of ["99-50", "50-", "-50", "50-256", "50", "a-b", "1-2-3", "05-9", "1.2.3.4.5-6"]) assert.equal(typedRange(bad, LAN), null, bad)
    assert.equal(typedAddress("", LAN), null)
  })

  test("read a stored list as ranges and single clients", () => {
    const read = (cidrs: string[], holes: string[] = []) => {
      const { runs, lone } = runsOf(cidrs.map((cidr) => spanOf(cidr)!), holes.map((ip) => spanAt(at(ip))))
      return [words(runs), lone.map(ipv4Text)]
    }
    assert.deepEqual(read([...prefixesOf(range("192.168.1.51", "192.168.1.99")), "192.168.1.112/32", "192.168.1.104/32"]), [["192.168.1.51-192.168.1.99"], ["192.168.1.104", "192.168.1.112"]])
    assert.deepEqual(read(["192.168.1.4/32", "192.168.1.5/32"]), [[], ["192.168.1.4", "192.168.1.5"]], "neighbours picked one by one stay clients")
    const rest = minus([spanOf("192.168.1.0/24")!], [spanAt(at("192.168.1.14")), spanAt(at("192.168.1.88"))]).flatMap(prefixesOf)
    assert.deepEqual(read(rest, ["192.168.1.14", "192.168.1.88"]), [["192.168.1.0-192.168.1.255"], []], "another connection's clients are holes in it")
    assert.deepEqual(read(rest)[0].length, 3, "and gaps where no one has them")
  })
})
