import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { ipv4Bits } from "../../shared/ipv4.ts"
import {
  asStored, chosenNetworks, clashOf, coverOf, drop, dropEntry, editText, entryLimit, freeBridges, fullRange, isWhole, lanNetworks, leave, namesNoOne, NO_ONE, outsideOf, ownShare, partsOf, pick, readTyped, refusedAt, release, scopeOf, storedScope,
  shareWords, shortRange, spansIn, take, takeBatch, takeOutside, takesAll, takesNothing, takeWhole, tileShares, unassigned, untake, type Network, type Scope,
} from "./network-scope.ts"
import type { HostInterface, SlotId } from "./schema.ts"
import type { SmartDns } from "./slots.ts"
import { prefixesOf, sizeOf, spanAt, type Span } from "./spans.ts"
import { setLocale } from "./i18n.ts"

const DNS: SmartDns = JSON.parse(readFileSync(new URL("../../tests/wire/SlotView.smartDns.json", import.meta.url), "utf8"))
const range = (from: string, to: string): Span => ({ from: ipv4Bits(from)!, to: ipv4Bits(to)! })
const single = (ip: string) => spanAt(ipv4Bits(ip)!)
const lan = (name: string, network: string, prefix: string): HostInterface => ({ name, network, prefix, address: prefix.replace(/0\/\d+$/, "1"), ipv6: false })
const HOST = [
  lan("br0", "Default", "192.168.1.0/24"), lan("br20", "IoT", "192.168.20.0/24"), lan("br30", "Guest", "192.168.30.0/24"),
  lan("br40", "Home", "192.168.40.0/24"), lan("br50", "Campus", "10.50.0.0/22"), lan("br60", "Plant", "10.60.0.0/16"),
]
const net = (name: string, interfaces: string[], allow: string[], whole?: string[]): SmartDns => ({ ...DNS, id: name.toLowerCase() as SlotId, name, ingress: { kind: "smartDns", interfaces, allow, ...(whole && { whole }) } })
const KIDS = ["192.168.40.14/32", "192.168.40.20/32", "192.168.40.23/32", "192.168.40.88/32"]
const SLOTS = [
  net("Office", ["br0"], prefixesOf(range("192.168.1.10", "192.168.1.50"))), net("Streaming", ["br0"], ["192.168.1.128/25"]), net("Cameras", ["br20"], []),
  net("Kids", ["br40"], KIDS), net("Lab", ["br50"], ["10.50.3.0/24"]), net("PLCs", ["br60"], ["10.60.10.0/24", "10.60.200.5/32", "10.60.200.25/32", "10.60.200.45/32"]),
]
const on = (interfaces: string[], slots = SLOTS, except?: SlotId): Network[] => chosenNetworks(interfaces, { slots, host: HOST, except })
const one = (bridge: string, slots = SLOTS, except?: SlotId) => on([bridge], slots, except)[0]
const chipsOf = (scope: Scope, at: Network) => { const { runs, lone } = ownShare(scope, at); return [...runs.map((run) => shortRange(run, at)), ...lone.map((ip) => shortRange(spanAt(ip), at))] }

describe("who has what of a network", () => {
  test("one connection has all of it, several have a part each, or no one is on it", () => {
    const said = (bridge: string, slots = SLOTS, except?: SlotId) => { const at = one(bridge, slots, except); return [at.full, at.shared, at.holder, at.owners.map((owner) => `${owner.name} ${shareWords(owner, at)}`).join(" · ")] }
    assert.deepEqual(said("br30"), [false, false, null, ""])
    assert.deepEqual(said("br0"), [false, true, null, "Office .10–.50 · Streaming .128–.255"])
    assert.deepEqual(said("br20"), [true, false, "Cameras", ""])
    assert.deepEqual(said("br40"), [false, true, null, "Kids 4 devices"])
    assert.deepEqual(said("br60"), [false, true, null, "PLCs .10.0–.10.255 + 3 devices"])
    assert.deepEqual(said("br30", [net("Half", ["br30"], ["192.168.30.0/25"]), net("Rest", ["br30"], ["192.168.30.128/25"])]), [true, true, null, "Half .0–.127 · Rest .128–.255"])
    assert.deepEqual(said("br30", [net("Wide", ["br30"], ["192.168.0.0/16"])])[0], true, "a wider prefix has all of it")
    assert.deepEqual(said("br30", [net("Elsewhere", ["br30"], ["10.9.0.0/16"])]), [false, true, null, "Elsewhere 0 devices"], "a list with no one here still keeps this one to a part")
    assert.deepEqual(freeBridges(SLOTS, HOST).map((bridge) => bridge.name), ["br0", "br30", "br40", "br50", "br60"])
    assert.deepEqual(said("br20", SLOTS, "cameras" as SlotId), [false, false, null, ""], "its own connection doesn't take it")
  })

  test("a share in Russian", async () => {
    await setLocale("ru")
    try {
      const at = one("br40")
      assert.deepEqual([shareWords(at.owners[0], at), chipsOf(take(NO_ONE, at, at.stretches), at)], ["4 устройства", [".0–.255 (кроме 4)"]])
    } finally { await setLocale("en") }
  })

  test("ranges are borders and single clients holes", () => {
    const left = (bridge: string, slots = SLOTS) => { const at = one(bridge, slots); const { rest, free } = unassigned(at, NO_ONE); return [rest.map((s) => shortRange(s, at)), sizeOf(free)] }
    assert.deepEqual(left("br30"), [[".0–.255"], 256])
    assert.deepEqual(left("br0"), [[".0–.9", ".51–.127"], 87])
    assert.deepEqual(left("br40"), [[".0–.255"], 252], "four clients leave one stretch")
    assert.deepEqual(left("br60"), [[".0.0–.9.255", ".11.0–.255.255"], 65277])
  })

  test("a subnet is drawn part by part, each with whose it is", () => {
    const parts = (at: Network, scope: Scope) => partsOf(at, scope, at.boxes[0]).map((part) => `${part.whose === "taken" ? at.owners[part.owner].name : part.whose} ${shortRange(part, at)}`)
    const at = one("br0")
    assert.deepEqual(parts(at, NO_ONE), ["free .0–.9", "Office .10–.50", "free .51–.127", "Streaming .128–.255"])
    assert.deepEqual(parts(at, take(NO_ONE, at, [range("192.168.1.60", "192.168.1.80")])), ["free .0–.9", "Office .10–.50", "free .51–.59", "mine .60–.80", "free .81–.127", "Streaming .128–.255"])
    assert.deepEqual(parts(one("br40"), NO_ONE), ["free .0–.13", "Kids .14", "free .15–.19", "Kids .20", "free .21–.22", "Kids .23", "free .24–.87", "Kids .88", "free .89–.255"])
    assert.deepEqual(parts(one("br30"), takeWhole(NO_ONE, one("br30"))), ["mine .0–.255"])
    assert.deepEqual(parts(one("br30"), { ...NO_ONE, interfaces: ["br30"], entries: ["192.168.0.0/16"] }), ["mine .0–.255"], "a wider entry has it too")
  })

  test("a network let go leaves none of its own entries behind, and a wider one as it was", () => {
    const [at, guest] = [one("br0"), one("br30")]
    const parts = take(take(takeWhole(NO_ONE, guest), at, [range("192.168.1.60", "192.168.1.80")]), at, [single("192.168.1.104")])
    assert.deepEqual(untake(parts, at), takeWhole(NO_ONE, guest))
    assert.deepEqual(untake(untake(parts, at), guest), NO_ONE)
    const wide = takeOutside(parts, at, ["192.168.0.0/16"])
    assert.deepEqual([untake(wide, at).interfaces, untake(wide, at).entries], [["br30"], ["192.168.0.0/16"]])
  })

  test("what is unassigned shrinks with what the draft takes", () => {
    const at = one("br0")
    const words = (scope: Scope) => { const { rest, free } = unassigned(at, scope); return [rest.map((s) => shortRange(s, at)), sizeOf(free)] }
    const some = take(take(NO_ONE, at, [range("192.168.1.51", "192.168.1.99")]), at, [single("192.168.1.104"), single("192.168.1.112")])
    assert.deepEqual(chipsOf(some, at), [".51–.99", ".104", ".112"])
    assert.deepEqual(words(some), [[".0–.9", ".100–.127"], 36])
    assert.deepEqual(words(take(some, at, at.stretches)), [[], 0])
    assert.deepEqual(words(takeWhole(NO_ONE, at)), [[".0–.9", ".51–.127"], 87], "one taken whole before the others came has it all to pick from")
  })

  test("a network the connection isn't on has none of its entries", () => {
    const guest = one("br30")
    const stray: Scope = { interfaces: ["br0"], whole: [], entries: ["192.168.1.7/32", "192.168.30.7/32"] }
    assert.deepEqual(spansIn(coverOf(stray, guest)), [])
    assert.deepEqual(outsideOf(stray.entries, on(["br0"])), ["192.168.30.7/32"])
  })
})

describe("a share per network is one allow list", () => {
  const OFFICE = ["192.168.1.51/32", "192.168.1.52/30", "192.168.1.56/29", "192.168.1.64/27", "192.168.1.96/30"]
  const roundTrip = (interfaces: string[], allow: string[], whole?: string[], as: object = { allow }) => {
    const nets = on(interfaces)
    const scope = scopeOf({ interfaces, allow, whole }, { slots: SLOTS, host: HOST })
    assert.deepEqual(storedScope(scope), { interfaces, ...(whole && { whole }), ...as }, `${interfaces} ${allow} comes back as it was`)
    return nets.map((at) => (isWhole(scope, at.bridge.name) ? "whole" : chipsOf(scope, at)))
  }

  test("empty while every network is whole, else each whole one by its bridge", () => {
    assert.deepEqual(roundTrip(["br30"], []), ["whole"])
    assert.deepEqual(roundTrip(["br0", "br30"], OFFICE, ["br30"]), [[".51–.99"], "whole"])
    assert.deepEqual(roundTrip(["br30"], ["10.9.0.0/16"], ["br30"]), ["whole"], "beside a subnet behind another router")
    assert.deepEqual(roundTrip(["br0", "br30"], ["192.168.1.60/32", "192.168.30.0/24"], ["br0"]), ["whole", [".0–.255"]], "a list beside a whole one says what it says")
  })

  test("a list from before whole networks names their subnets, and is stored by the bridge from then on", () => {
    assert.deepEqual(roundTrip(["br0", "br30"], [...OFFICE, "192.168.30.0/24"], undefined, { allow: OFFICE, whole: ["br30"] }), [[".51–.99"], "whole"])
    assert.deepEqual(roundTrip(["br30"], ["192.168.30.7/32"]), [[".7"]])
    assert.deepEqual(roundTrip(["br30"], ["192.168.30.0/24"]), [[".0–.255"]], "a subnet someone chose stays chosen")
    assert.deepEqual(roundTrip(["br0", "br30"], OFFICE), [[".51–.99"], []], "a network with no one on it is empty, not whole")
    assert.deepEqual(roundTrip(["br30"], ["10.9.0.0/16", "192.168.30.0/24"], undefined, { allow: ["10.9.0.0/16"], whole: ["br30"] }), ["whole"])
    assert.deepEqual(roundTrip(["br30"], ["192.168.0.0/16"]), [[]], "a wider prefix belongs to no one network")
  })

  test("a draft that ends where it began is the stored one", () => {
    const [guest] = on(["br30"])
    const stored = scopeOf({ interfaces: ["br30"], allow: ["192.168.30.7/32", "192.168.30.9/32"] }, { slots: SLOTS, host: HOST })
    assert.deepEqual(drop(take(stored, guest, [range("192.168.30.50", "192.168.30.99")]), guest, [range("192.168.30.50", "192.168.30.99")]), stored)
    assert.deepEqual(take(drop(stored, guest, [single("192.168.30.7")]), guest, [single("192.168.30.7")]), stored)
  })

  test("a network stays once its clients are gone, takes nothing then, and is never whole by itself", () => {
    const [home, guest] = [one("br40"), one("br30")]
    const phone = take(NO_ONE, guest, [single("192.168.30.7")])
    assert.deepEqual(phone, { interfaces: ["br30"], whole: [], entries: ["192.168.30.7/32"] })
    const nets = [guest, home]
    const bare: Scope = { interfaces: ["br30"], whole: [], entries: [] }
    assert.deepEqual(drop(phone, guest, [single("192.168.30.7")]), bare)
    assert.deepEqual([NO_ONE, phone, takeWhole(NO_ONE, guest), bare].map((scope) => takesNothing(scope, guest, nets)), [false, false, false, true])
    const both = take(phone, home, home.stretches)
    assert.deepEqual(both.interfaces, ["br30", "br40"])
    const one7 = drop(both, guest, [single("192.168.30.7")])
    assert.deepEqual([one7.interfaces, nets.map((at) => takesNothing(one7, at, nets))], [["br30", "br40"], [true, false]])
    assert.deepEqual(leave(takeWhole(phone, one("br0")), "br0"), phone)
    /* A subnet behind another router needs a network to come in by. */
    const behind = takeOutside(phone, guest, ["10.9.0.0/16"])
    const routed = drop(behind, guest, [single("192.168.30.7")])
    assert.deepEqual(routed, { interfaces: ["br30"], whole: [], entries: ["10.9.0.0/16"] })
    assert.equal(takesNothing(routed, guest, nets), false, "nor does it take nothing")
    assert.deepEqual(dropEntry(routed, "10.9.0.0/16", nets), takeWhole(NO_ONE, guest), "with it gone nothing narrows the network")
    assert.deepEqual(dropEntry(behind, "10.9.0.0/16", nets), phone)
    const beside = takeOutside(NO_ONE, home, ["10.9.0.0/16"])
    assert.deepEqual(dropEntry(beside, "10.9.0.0/16", nets), pick(NO_ONE, home), "one others share is left with no one")
    assert.deepEqual(leave(routed, "br30"), NO_ONE, "a network the gateway lost goes with what it brought")
  })

  test("the last chip gives a network all its clients again, or leaves one others share with no one", () => {
    const [shared, guest] = [one("br0"), one("br30")]
    const phone = single("192.168.30.7")
    const two = take(NO_ONE, guest, [phone, range("192.168.30.60", "192.168.30.80")])
    assert.deepEqual(chipsOf(release(two, guest, [phone]), guest), [".60–.80"])
    assert.deepEqual(release(take(NO_ONE, guest, [phone]), guest, [phone]), takeWhole(NO_ONE, guest))
    const desk = single("192.168.1.60")
    const both = take(takeWhole(NO_ONE, guest), shared, [desk])
    assert.deepEqual(release(both, shared, [desk]), pick(takeWhole(NO_ONE, guest), shared))
    assert.deepEqual(release(take(NO_ONE, shared, [desk]), shared, [desk]), { ...NO_ONE, interfaces: ["br0"] })
    /* One another connection came to have all of can't be whole here. */
    const held = one("br30", [...SLOTS, net("Late", ["br30"], [])])
    assert.deepEqual(release(take(NO_ONE, guest, [phone]), held, [phone]), { ...NO_ONE, interfaces: ["br30"] })
    /* What another network's clients or a router behind bring stays. */
    const routed = takeOutside(take(NO_ONE, guest, [phone]), guest, ["10.9.0.0/16"])
    assert.deepEqual(release(routed, guest, [phone]), takeOutside(takeWhole(NO_ONE, guest), guest, ["10.9.0.0/16"]))
    assert.deepEqual(untake(takeOutside(takeWhole(NO_ONE, guest), guest, ["10.9.0.0/16"]), guest), NO_ONE, "off the only network, nothing brings the rest")
    /* Let go through a wider entry, that one is not cut. */
    const wide: Scope = { ...NO_ONE, interfaces: ["br30"], entries: ["192.168.0.0/16"] }
    assert.deepEqual(release(wide, guest, guest.boxes), { ...takeWhole(NO_ONE, guest), entries: ["192.168.0.0/16"] })
  })

  test("a network is picked whole, or with no one where others share it, and clashes once another connection has what it has", () => {
    const [shared, guest] = [one("br0"), one("br30")]
    assert.deepEqual([pick(NO_ONE, guest), pick(NO_ONE, shared)], [takeWhole(NO_ONE, guest), { ...NO_ONE, interfaces: ["br0"] }])
    const desk = take(pick(NO_ONE, shared), shared, [single("192.168.1.60")])
    const late = (allow: string[]) => one("br30", [...SLOTS, net("Late", ["br30"], allow)])
    const phone = take(NO_ONE, guest, [single("192.168.30.7")])
    assert.deepEqual([clashOf(desk, shared), clashOf(NO_ONE, late([])), clashOf(phone, late(["192.168.30.8/32"]))], [null, null, null])
    assert.deepEqual([clashOf(phone, late([])), clashOf(phone, late(["192.168.30.0/28"])), clashOf(pick(NO_ONE, guest), late(["192.168.30.8/32"]))], ["held", "overlap", "overlap"])
  })

  test("a whole network is narrowed by what is added, and split by what is let go", () => {
    const guest = one("br30")
    const whole = takeWhole(NO_ONE, guest)
    assert.deepEqual(chipsOf(take(whole, guest, [range("192.168.30.60", "192.168.30.80")]), guest), [".60–.80"])
    assert.deepEqual(chipsOf(drop(whole, guest, [single("192.168.30.7")]), guest), [".0–.6", ".8–.255"])
    assert.deepEqual(takeWhole(take(NO_ONE, guest, [single("192.168.30.7")]), guest), whole, "whole again in place of its part")
    const wide = { ...NO_ONE, interfaces: ["br30"], entries: ["192.168.30.0/23"] }
    assert.deepEqual(drop(wide, guest, [range("192.168.30.0", "192.168.30.255")]).entries, ["192.168.31.0/24"], "a wider entry keeps the rest")
  })

  test("a whole network stays whole while the gateway stops reporting it, or gives it other subnets", () => {
    const stored = { interfaces: ["br0", "br30"], allow: ["192.168.1.104/32"], whole: ["br30"] }
    const gone = HOST.filter((at) => at.name !== "br30")
    const moved = [...gone, lan("br30", "Guest", "192.168.77.0/24"), lan("br30", "Guest", "192.168.78.0/24")]
    for (const host of [gone, moved]) {
      const scope = scopeOf(stored, { slots: SLOTS, host })
      const nets = lanNetworks({ slots: SLOTS, host })
      const home = nets.find((at) => at.bridge.name === "br0")!
      const edited = take(scope, home, [single("192.168.1.112")])
      assert.deepEqual(storedScope(edited), { ...stored, allow: ["192.168.1.104/32", "192.168.1.112/32"] })
      assert.deepEqual(asStored(drop(edited, home, [single("192.168.1.112")]), scope, nets), scope, "and undone it is the stored one")
      assert.deepEqual(nets.filter((at) => at.name !== "Default").map((at) => takesAll(scope, at)), [false, false, false, false, ...(host === moved ? [true] : [])])
    }
    /* Both whole need no list until one is narrowed. */
    const all = scopeOf({ interfaces: ["br30", "br40"], allow: [] }, { slots: [], host: gone })
    assert.deepEqual(storedScope(all), { interfaces: ["br30", "br40"], allow: [] })
    assert.deepEqual(storedScope(take(all, one("br40", []), [single("192.168.40.53")])), { interfaces: ["br30", "br40"], allow: ["192.168.40.53/32"], whole: ["br30"] })
  })

  test("a draft that names no one for a network isn't one that takes everyone", () => {
    const guest = one("br30")
    assert.deepEqual([NO_ONE, takeWhole(NO_ONE, guest), { ...takeWhole(NO_ONE, guest), interfaces: ["br30", "br99"] }].map(namesNoOne), [false, false, true])
  })

  test("a network another connection has whole beside a list is full, and only clients behind a router fit there", () => {
    const slots = [net("Family", ["br20", "br30"], ["192.168.20.9/32"], ["br30"])]
    const at = one("br30", slots)
    assert.deepEqual([at.full, at.shared, at.holder, shareWords(at.owners[0], at)], [true, true, null, ".0–.255"])
    const routed = takeOutside(pick(NO_ONE, at), at, ["10.9.0.0/16"])
    assert.deepEqual([clashOf(routed, at), clashOf(take(NO_ONE, one("br30", []), [single("192.168.30.7")]), at), clashOf(takeWhole(NO_ONE, at), at)], [null, "overlap", "overlap"])
    const own = scopeOf(slots[0].ingress, { slots: [net("Behind", ["br30"], ["10.9.0.0/16"])], host: HOST })
    assert.equal(clashOf(own, one("br30", [net("Behind", ["br30"], ["10.9.0.0/16"])])), null, "nor do they clash with the one that has it")
  })

  test("a client let go and taken back out of a stored range changes nothing, at 64 entries too", () => {
    const guest = one("br30")
    const nets = [guest]
    /* Two pairs, and singles apart from each other. */
    const allow = ["192.168.30.20/31", "192.168.30.30/31", ...Array.from({ length: 62 }, (_, i) => `192.168.30.${100 + 2 * i}/32`)].toSorted()
    const stored = scopeOf({ interfaces: ["br30"], allow }, { slots: SLOTS, host: HOST })
    assert.equal(stored.entries.length, 64)
    const [one20, one30] = [single("192.168.30.20"), single("192.168.30.30")]
    const change = (now: Scope, next: Scope) => { const made = asStored(next, stored, nets); assert.equal(refusedAt(made, now), null); return made }
    const without = change(stored, drop(stored, guest, [one20]))
    assert.deepEqual(chipsOf(without, guest).filter((chip) => /^\.2[01]$/.test(chip)), [".21"])
    assert.deepEqual(change(without, take(without, guest, [one20])), stored)
    const neither = change(without, drop(without, guest, [one30]))
    const first = change(neither, take(neither, guest, [one20]))
    assert.equal(first.entries.includes("192.168.30.20/31"), true, "each pair is itself again as it fills")
    assert.deepEqual(change(first, take(first, guest, [one30])), stored)
    const pair = scopeOf({ interfaces: ["br30"], allow: ["192.168.30.20/32", "192.168.30.21/32"] }, { slots: SLOTS, host: HOST })
    assert.deepEqual(asStored(take(drop(pair, guest, [one20]), guest, [one20]), pair, nets), pair, "two clients stay two")
    assert.deepEqual(asStored(drop(pair, guest, [one20]), undefined, nets).entries, ["192.168.30.21/32"], "a new draft has nothing to go back to")
  })

  test("everyone else on a network with single clients out of it says so", () => {
    const home = one("br40")
    const rest = take(NO_ONE, home, home.stretches)
    assert.deepEqual(chipsOf(rest, home), [".0–.255 (excl. 4)"])
    assert.equal(sizeOf(spansIn(ownShare(rest, home))), 252)
    assert.equal(fullRange(ownShare(rest, home).runs[0], home), "192.168.40.0–.255 (excl. 4)")
    const slots = [...SLOTS, net("Rest", ["br40"], [...rest.entries])]
    const seen = one("br40", slots, "kids" as SlotId)
    assert.equal(shareWords(seen.owners[0], seen), ".0–.255 (excl. 4)", "as others see it, too")
    assert.equal(one("br40", slots).full, true)
  })

  test("a list never grows past what the daemon stores", () => {
    assert.deepEqual([0, 1, 4, 5, 64].map((n) => entryLimit({ interfaces: Array.from({ length: n }, (_, i) => `br${i}`), whole: [] })), [64, 64, 64, 51, 4])
    assert.equal(entryLimit({ interfaces: ["br0", "br1", "br2", "br3", "br4"], whole: ["br0"] }), 64, "a whole one takes none of it")
    const plant = one("br60")
    const many = Array.from({ length: 62 }, (_, i) => single(`10.60.1.${i * 2}`))
    const near = take(NO_ONE, plant, many)
    assert.equal(near.entries.length, 62)
    const over = take(near, plant, [range("10.60.2.1", "10.60.2.62")])
    assert.equal(refusedAt(over, near), "That needs 72 entries, 64 at most. Use fewer or rounder ranges.")
    assert.equal(refusedAt(take(near, plant, [range("10.60.2.0", "10.60.2.255")]), near), null)
    assert.equal(refusedAt(drop(over, plant, [many[0]]), over), null, "a list too long already may always get shorter")
  })
})

describe("what is typed for a network", () => {
  const NETS = lanNetworks({ slots: SLOTS, host: HOST })
  const typed = (text: string, at = one("br0"), scope = NO_ONE, nets = NETS) => readTyped(text, at, scope, nets)
  const adds = (text: string, at?: Network) => { const read = typed(text, at); return read.kind === "here" ? [fullRange(read.span, at ?? one("br0")), sizeOf(read.free), read.keeps] : read }

  test("is a client, a prefix or a range, with what others keep of it", () => {
    assert.deepEqual(adds("51-99"), ["192.168.1.51–.99", 49, []])
    assert.deepEqual(adds("192.168.1.40-60"), ["192.168.1.40–.60", 10, [{ name: "Office", n: 11 }]])
    assert.deepEqual(adds("192.168.1.0/24"), ["192.168.1.0–.255", 87, [{ name: "Office", n: 41 }, { name: "Streaming", n: 128 }]])
    assert.deepEqual(adds("2.0-2.255", one("br50")), ["10.50.2.0–.2.255", 256, []])
    assert.deepEqual([typed("printer").kind, typed("50").kind, typed("50-").kind], ["words", "words", "half"])
    const have = typed("51-60", one("br0"), take(NO_ONE, one("br0"), [range("192.168.1.51", "192.168.1.99")]))
    assert.equal(have.kind === "here" && have.have, true)
    const narrows = typed("60-80", one("br30"), takeWhole(NO_ONE, one("br30")))
    assert.deepEqual(narrows.kind === "here" && [narrows.only, narrows.have], [true, false], "on a whole network it narrows")
    const whole = typed("0-255", one("br30"), takeWhole(NO_ONE, one("br30")))
    assert.deepEqual(whole.kind === "here" && [whole.only, whole.have], [false, true], "the whole of it is there already")
  })

  test("says whose an address is that can't be added", () => {
    assert.deepEqual(typed("192.168.1.31"), { kind: "refused", words: "192.168.1.31 is already in Office (192.168.1.10–.50)" })
    assert.deepEqual(typed("128-255"), { kind: "refused", words: "192.168.1.128–.255 is already in Streaming" })
    assert.deepEqual(typed("192.168.40.14", one("br40")), { kind: "refused", words: "192.168.40.14 is already in Kids" })
    assert.deepEqual(typed("192.168.30.7"), { kind: "refused", words: "192.168.30.7 is on Guest" })
    assert.deepEqual(typed("10.9.0.0/16"), { kind: "outside", span: range("10.9.0.0", "10.9.255.255"), cidrs: ["10.9.0.0/16"], have: false, label: "10.9.0.0/16" })
  })

  test("several at once are added as written, and the rest left with why", () => {
    const at = one("br0")
    const paste = (text: string) => takeBatch(text, NO_ONE, at, { nets: NETS })
    const done = paste("192.168.1.7, 60 - 63\n192.168.1.31 40-60 nope 192.168.1.5/24")
    assert.deepEqual(done.scope.entries, ["192.168.1.60/30", "192.168.1.7/32"])
    assert.deepEqual(done.left, ["192.168.1.31", "40-60", "nope", "192.168.1.5/24"])
    assert.equal(done.why, "192.168.1.31 is already in Office (192.168.1.10–.50) · Some clients already use another connection · Enter a valid IPv4 address or CIDR · Add CIDRs with host bits one at a time")
    const every = Array.from({ length: 66 }, (_, i) => `10.60.1.${2 * i + 1}`)
    assert.deepEqual(takeBatch(every.join(" "), NO_ONE, one("br60"), { nets: NETS }).left, every.slice(64))
    assert.deepEqual(outsideOf(paste("10.9.0.0/16 192.168.1.7").scope.entries, [at]), ["10.9.0.0/16"])
  })

  test("what reaches past the network is kept as written or refused, never cut down to it", () => {
    const guest = one("br30", [])
    const alone = (text: string, scope = NO_ONE) => { const { scope: next, left, why } = takeBatch(text, scope, guest, { nets: [guest] }); return [next.entries, left, why] }
    assert.deepEqual(alone("192.168.0.0/16, 10.4.0.1"), [["10.4.0.1/32", "192.168.0.0/16"], [], null], "a wider subnet with no other network in it")
    assert.deepEqual(alone("192.168.30.248-192.168.31.7"), [["192.168.30.248/29", "192.168.31.0/29"], [], null], "a range over the edge, both sides")
    assert.deepEqual(alone("192.168.30.248-192.168.31.7", takeWhole(NO_ONE, guest)), [["192.168.31.0/29"], [], null], "a whole network has its side already")
    assert.equal(sizeOf(spansIn(coverOf(takeBatch("192.168.0.0/16", NO_ONE, guest, { nets: [guest] }).scope, guest))), 256)
    /* Beside other networks, or over someone's part, it says so and stays to be mended. */
    const at = one("br0")
    const beside = (text: string, nets = NETS) => { const { scope, left, why } = takeBatch(text, NO_ONE, at, { nets }); return [scope.entries, left, why] }
    assert.deepEqual(beside("192.168.0.0/16, 10.4.0.1"), [["10.4.0.1/32"], ["192.168.0.0/16"], "192.168.0.0/16 also covers IoT"])
    assert.deepEqual(beside("192.168.1.100-192.168.2.20", [at]), [[], ["192.168.1.100-192.168.2.20"], "Streaming already has part of 192.168.1.100–192.168.2.20"])
    assert.deepEqual(typed("192.168.20.200-192.168.21.9"), { kind: "refused", words: "192.168.20.200–192.168.21.9 also covers IoT" })
  })
})

describe("a tile says its share", () => {
  const words = (slot: SmartDns, others = SLOTS) => tileShares(slot, [...others, slot], HOST).words
  test("in short, and in full by network", () => {
    assert.deepEqual(SLOTS.map((slot) => tileShares(slot, SLOTS, HOST).words), ["Default .10–.50", "Default .128–.255", "IoT · br20", "Home 4 devices", "Campus .3.0–.3.255", "Plant .10.0–.10.255 + 3 devices"])
    const mixed = net("Mixed", ["br0", "br30"], [...prefixesOf(range("192.168.1.51", "192.168.1.99")), "192.168.1.104/32", "192.168.1.112/32", "192.168.30.0/24"])
    assert.equal(words(mixed), "Default .51–.99 + 2 devices, Guest")
    assert.deepEqual([...tileShares(mixed, [...SLOTS, mixed], HOST).clients], [["br0", "192.168.1.51–.99, .104, .112"]])
    assert.equal(words(net("All", ["br0", "br30"], []), []), "Default, Guest")
    assert.equal(words(net("Chosen", ["br30"], ["192.168.30.0/24"])), "Guest · br30")
    const family = net("Family", ["br0", "br20"], ["192.168.20.9/32"], ["br0"])
    const moved = HOST.flatMap((at) => (at.name === "br0" ? [lan("br0", "Default", "192.168.77.0/24"), lan("br0", "Default", "192.168.78.0/24")] : [at]))
    assert.deepEqual([HOST, moved].map((host) => tileShares(family, [family], host).words), ["Default, IoT 1 device", "Default, IoT 1 device"], "a whole one by its bridge, whatever its subnets")
    assert.deepEqual(tileShares(family, [family], HOST.slice(1)).words, "IoT 1 device, br0", "and while it has none")
    assert.equal(words(net("Behind", ["br30"], ["10.9.0.0/16"])), "Guest, 10.9.0.0/16")
    assert.equal(shareWords(ownShare({ ...NO_ONE, entries: ["192.168.30.0/28", "192.168.30.32/28", "192.168.30.64/28"] }, one("br30")), one("br30")), ".0–.15, 2 more ranges")
  })
})

describe("a chip's text to edit", () => {
  const nets = lanNetworks({ slots: [], host: HOST })
  const on = (name: string) => nets.find((net) => net.name === name)!

  test("is short where one subnet completes it, and reads back as the same addresses", () => {
    const cases: [string, Span, string][] = [
      ["Default", range("192.168.1.51", "192.168.1.99"), "51-99"], ["Default", range("192.168.1.0", "192.168.1.255"), "0-255"],
      ["Default", single("192.168.1.104"), "192.168.1.104"], ["Campus", range("10.50.0.0", "10.50.2.255"), "0.0-2.255"], ["Plant", range("10.60.9.4", "10.60.200.7"), "9.4-200.7"],
    ]
    for (const [name, span, text] of cases) {
      const net = on(name)
      assert.equal(editText(span, net), text)
      const typed = readTyped(text, net, NO_ONE, nets)
      assert.deepEqual(typed.kind === "here" && [typed.span.from, typed.span.to], [span.from, span.to], text)
    }
  })

  test("is whole on a network of two subnets, or one whose first octet alone is shared", () => {
    const [wide] = lanNetworks({ slots: [], host: [lan("br70", "Wide", "10.0.0.0/8")] })
    const two = { ...on("Default"), boxes: [range("192.168.1.0", "192.168.1.255"), range("192.168.2.0", "192.168.2.255")], lead: 2 }
    for (const [net, span, text] of [[wide, range("10.1.0.0", "10.2.0.9"), "10.1.0.0-10.2.0.9"], [two, range("192.168.2.4", "192.168.2.9"), "192.168.2.4-192.168.2.9"]] as const) {
      assert.equal(editText(span, net), text)
      const typed = readTyped(text, net, NO_ONE, [net])
      assert.deepEqual(typed.kind === "here" && [typed.span.from, typed.span.to], [span.from, span.to], text)
    }
  })
})
