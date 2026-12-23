// Six networks and who already has what of them: Default in two ranges, IoT whole, Guest free, Home with four single clients, Campus
// a /22 and Plant a /16.
import { spanOf, prefixesOf } from "../../src/lib/spans.ts"
import { BR0, server, slotView, source } from "./fake-daemon.mjs"
import { parseEntry } from "../../shared/route-entry.ts"

const lan = (name, network, address, prefix, ipv6 = false) => ({ name, network, address, prefix, ipv6 })
export const NETWORKS = [
  { ...BR0, ipv6: true, network: "Default" }, lan("br20", "IoT", "192.168.20.1", "192.168.20.0/24"), lan("br30", "Guest", "192.168.30.1", "192.168.30.0/24", true),
  lan("br40", "Home", "192.168.40.1", "192.168.40.0/24", true), lan("br50", "Campus", "10.50.0.1", "10.50.0.0/22"), lan("br60", "Plant", "10.60.0.1", "10.60.0.0/16"),
]
const client = (ip, name, fixedIP = true, online = true) => ({ ip, name, fixedIP, online })
const CLIENTS = [
  client("192.168.1.4", "Printer"), client("192.168.1.14", "MacBook Pro"), client("192.168.1.20", "NAS", true, false), client("192.168.1.52", "Doorbell"), client("192.168.1.71", "Kitchen speaker"),
  client("192.168.1.104", "Apple TV"), client("192.168.1.112", "iPhone", false), client("192.168.1.201", "Kids iPad", false),
  client("192.168.20.8", "Hall camera"), client("192.168.30.41", "Guest phone", false),
  client("192.168.40.14", "Switch"), client("192.168.40.20", "Echo Dot"), client("192.168.40.53", "Boiler"), client("192.168.40.88", "Galaxy Tab", false),
]
export const AMS = { kind: "server", server: "l-ams" }

/** The allow list of a range, by its first and last address. */
export const allowOf = (from, to) => prefixesOf({ from: spanOf(from).from, to: spanOf(to).from }).toSorted()
export const network = (daemon, id, name, interfaces, allow, exit = AMS, whole = undefined) =>
  slotView(id, 1, { name, exit, ingress: { kind: "smartDns", interfaces, allow: allow.toSorted(), ...(whole && { whole }) } }, new Map(daemon.routes().map((r) => [r.id, r])))

export function seedNetworks(daemon, { more = [], without = [], unifiTrouble = null } = {}) {
  daemon.set({
    catalogue: [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)], sources: new Map([["aurora", source(1)]]),
    routes: new Map([["home", { id: "home", revision: 1, name: "Home", default: { kind: "direct" }, rules: [{ id: "video", inline: [parseEntry("video.example").at], refs: [], exit: AMS }] }]]),
    unifiClients: CLIENTS, unifiTrouble,
  })
  daemon.setGateway({ interfaces: NETWORKS })
  const slots = [
    network(daemon, "office", "Office", ["br0"], allowOf("192.168.1.10", "192.168.1.50")), network(daemon, "stream", "Streaming", ["br0"], ["192.168.1.128/25"]), network(daemon, "cams", "Cameras", ["br20"], []),
    network(daemon, "kids", "Kids", ["br40"], ["192.168.40.14/32", "192.168.40.20/32", "192.168.40.23/32", "192.168.40.88/32"]),
    network(daemon, "lab", "Lab", ["br50"], ["10.50.3.0/24"]), network(daemon, "plcs", "PLCs", ["br60"], ["10.60.10.0/24", "10.60.200.5/32", "10.60.200.25/32", "10.60.200.45/32"]), ...more,
  ].filter((slot) => !without.includes(slot.id))
  daemon.set({ slots: new Map(slots.map((slot, i) => [slot.id, { ...slot, createdAt: new Date(Date.now() + (i + 1) * 1000).toISOString() }])) })
}
