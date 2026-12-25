// UniFi: its login in front of the page, its key, and the clients and VPN Clients it holds.
import { now } from "./clock.ts"
import { on, type Endpoint, type Handler } from "./exchange.ts"
import { conflict, invalid, KEY_REFUSED, NOT_ANSWERING, SLOT_GONE, UNFORMED, unformed } from "./refusals.ts"
import { NO_VPN_CLIENTS } from "./sim.ts"
import type { Refusal, SimRequest, SimResponse, State, UniFiClientsView } from "./types.ts"
import { slotIdRefusal } from "./lan.ts"

/** The statuses nginx's add_header acts on, with no `always`. */
const HANDED_OUT = [200, 201, 204, 206, 301, 302, 303, 304, 307, 308]
export const UNIFI_FORBIDDEN = JSON.stringify({ error: { code: 403, message: "Forbidden" } })

/** UniFi's login and nginx behavior as measured on a gateway: a PUT, POST or DELETE whose X-Csrf-Token isn't
 * the session's `token` gets UniFi's 403 before the daemon. An answer to a request that carried none hands the token out
 * in X-Csrf-Token. The hook clears X-Csrf-Token, so the daemon never sees it. Returns false once it has answered. */
export function unifiLogin(token: string, req: SimRequest, res: SimResponse): boolean {
  const provided = req.headers["x-csrf-token"]
  delete req.headers["x-csrf-token"]
  if (provided !== token && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    res.writeHead(403, { "Content-Type": "application/json" })
    res.end(UNIFI_FORBIDDEN)
    return false
  }
  if (provided === undefined) {
    const writeHead = res.writeHead.bind(res)
    res.writeHead = (code, headers = {}) => writeHead(code, HANDED_OUT.includes(code) ? { ...headers, "X-Csrf-Token": token } : headers)
  }
  return true
}

export const NO_KEY = conflict("noKey", "Add a UniFi Network API key in Settings before creating a VPN Client.")
/** Why UniFi's clients can't be read now, or null. */
const troubleRefusal = (s: State): Refusal | null => {
  switch (s.unifiTrouble) {
    case "noKey": return { ...NO_KEY, message: "Add a UniFi Network API key in Settings." }
    case "keyRefused": return KEY_REFUSED
    case "notAnswering": return NOT_ANSWERING
    case null: return null
  }
}
const clients: Handler = ({ s }, r) => {
  const refusal = troubleRefusal(s)
  if (refusal) return r.fail(refusal)
  r.json<UniFiClientsView>(200, { clients: s.unifiClients })
}
const refreshClients: Handler = ({ s }, r) => {
  const refusal = troubleRefusal(s)
  if (refusal) return r.fail(refusal)
  r.done()
}

/** As Go's: the key is tried on UniFi before it is stored, and never comes back. */
const putKey: Handler = (sim, r) => {
  const { s } = sim
  if (r.value() === undefined) return r.fail(UNFORMED)
  const key = r.read({ key: "string" })?.key.trim() ?? ""
  if (key === "" || /\s/.test(key)) return r.fail(unformed("The key must be one line."))
  if (s.unifiKeyAnswer === "keyRefused") return r.fail(KEY_REFUSED)
  if (s.unifiKeyAnswer === "notAnswering") return r.fail(invalid("notAnswering", NOT_ANSWERING.message))
  s.unifiTrouble = null
  s.unifiAcceptedAt = now()
  // Simulate the first successful inventory pass that the daemon starts on accepting the key.
  s.vpnClients = { ...s.vpnClients, known: true }
  sim.emit("slot")
  r.done()
}
/** As Go's: nothing UniFi last said outlives the key. */
const deleteKey: Handler = (sim, r) => {
  const { s } = sim
  s.unifiTrouble = "noKey"
  s.unifiAcceptedAt = null
  s.vpnClients = NO_VPN_CLIENTS
  for (const [id, slot] of s.slots) if (slot.unifi) s.slots.set(id, { ...slot, unifi: { ...slot.unifi, known: false, client: "none", routes: [], trouble: null } })
  sim.emit("slot")
  r.done()
}

/** A slot's VPN Client turned on, or made again. A proxy's or a forward's slot has no VPN Client in UniFi, so none to do either to. */
const restoreClient = (needs: "disabled" | "deleted", refusal: Refusal): Handler => (sim, r, id) => {
  const { s } = sim
  const badId = slotIdRefusal(id)
  if (badId) return r.fail(badId)
  const slot = s.slots.get(id)
  if (!slot) return r.fail(SLOT_GONE)
  if (slot.unifi?.client !== needs) return r.fail(refusal)
  s.slots.set(id, { ...slot, unifi: { ...slot.unifi, client: "present" } })
  sim.emit("slot", { slot: id })
  r.done(202)
}

export const UNIFI: Endpoint[] = [
  on("GET", "api/unifi/clients", clients), on("POST", "api/unifi/refresh", refreshClients), on("PUT", "api/unifi/key", putKey), on("DELETE", "api/unifi/key", deleteKey),
  on("POST", "api/slots/:id/client/enable", restoreClient("disabled", invalid("clientNotDisabled", "This slot's VPN Client isn't turned off in UniFi."))),
  on("POST", "api/slots/:id/client/recreate", restoreClient("deleted", invalid("clientPresent", "This slot's VPN Client is still in UniFi."))),
]
