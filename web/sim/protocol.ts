// The daemon's HTTP protocol around its endpoints: UniFi's login, the CSRF token, the Idempotency-Key, and the faults a check sets.
import { decode } from "./decode.ts"
import { on, type Endpoint, type Exchange, type Handler } from "./exchange.ts"
import { GATEWAY_SERVICES } from "./gateway.ts"
import { GROUPS } from "./groups.ts"
import { checkKey, rememberAnswer } from "./idempotency.ts"
import { LISTS } from "./lists.ts"
import { MATCHES } from "./match.ts"
import { PASTED } from "./pasted.ts"
import { RECORDING } from "./recording.ts"
import { gone, invalid, refuse } from "./refusals.ts"
import { ROUTES } from "./routes.ts"
import { SERVERS } from "./servers.ts"
import { SETTINGS } from "./settings.ts"
import type { Sim } from "./sim.ts"
import { expireDue } from "./slot-edit.ts"
import { SLOTS } from "./slots.ts"
import { SOURCES } from "./sources.ts"
import type { ErrorAnswer, LogEntry, Refusal, Session, SimRequest, SimResponse, State, StateRefusal, View } from "./types.ts"
import { UNIFI, unifiLogin } from "./unifi.ts"
import { UPDATES } from "./update.ts"
import { viewOf } from "./view.ts"

/** Answers a path that is none of the API's, the page's own among them. */
export type ServeStatic = (rel: string, req: SimRequest, res: SimResponse, entry: LogEntry) => unknown

/** The routes that take the CSRF check and no key, so their answers are never replayed and name no revision. */
const UNKEYED = new Set(["api/unifi/refresh", "api/groups/preview", "api/update/check", "api/update", "api/lists/inspect", "api/match", "api/host/restart-os", "api/activity/recording/start", "api/activity/recording/stop", "api/activity/recording/clear", "api/activity/recording/end"])
/** A slot's Close active sessions, unkeyed as well: its id in the path. */
const isUnkeyed = (rel: string) => UNKEYED.has(rel) || /^api\/slots\/[^/]+\/close-flows$/.test(rel)

/** As Go's storageMessages. */
const STORAGE_MESSAGES: Record<NonNullable<State["storageFault"]>["kind"], string> = {
  readOnly: "The gateway's storage is read-only, so nothing can be saved.",
  full: "The gateway's storage is full, so nothing can be saved.",
  failing: "The gateway's storage is failing, so nothing can be saved.",
}
/** Go's refusals of a state the fake has no other way into, for its `refuses`. */
const REFUSED_BY_STATE: Record<StateRefusal, Refusal> = {
  lifecycleRunning: refuse(409, "capacity", "lifecycleRunning", "Another install, upgrade or uninstall is running."),
  mixedFormats: invalid("mixedFormats", "These servers can't be shown as one text. Edit them one at a time."),
  notSaved: refuse(503, "retryable", "notSaved", "The gateway couldn't save that. Try again."),
  probeUnfinished: refuse(503, "retryable", "probeUnfinished", "The probe didn't finish. Try again."),
}

const session: Handler = ({ s }, r) => {
  if (s.sessionFails > 0) {
    s.sessionFails--
    return r.fail(refuse(503, "unavailable", "unavailable", "Session store busy."))
  }
  r.json<Session>(200, { user: "owner", csrf: s.token, version: s.version, release: s.release })
}
const events: Handler = (sim, r) => {
  if (sim.s.eventsFail > 0) {
    sim.s.eventsFail--
    return r.badGateway()
  }
  r.entry.status = 200
  r.res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
  r.res.write(": connected\n\n")
  r.req.on("close", sim.stream(r.res))
}

/** The first that matches answers: the Gateway services exit's come before the slots', whose ID it reserves. */
const ENDPOINTS: Endpoint[] = [
  on("GET", "api/session", session), on("GET", "api/state", ({ s }, r) => r.json<View>(200, viewOf(s))), on("GET", "api/events", events),
  ...SERVERS, ...UNIFI, ...RECORDING, ...SETTINGS, ...UPDATES, ...GATEWAY_SERVICES, ...SLOTS, ...ROUTES, ...LISTS, ...GROUPS, ...PASTED, ...SOURCES, ...MATCHES,
]

/** A refusal's body, its empty parts left out. */
const errorOf = ({ status: _status, kind, reason, message, detail, revision, existingSourceId, existingName, usedBy, confirmation, diagnostics, ruleIndex, entryIndex, entry, line, fault, failure, ref }: Refusal): ErrorAnswer => ({
  kind, reason, message, ...(revision !== undefined && { revision }), ...(detail && { detail }), ...(existingSourceId && { existingSourceId, existingName }), ...(usedBy?.length && { usedBy }), ...(confirmation && { confirmation }),
  ...(diagnostics?.length && { diagnostics }), ...(ruleIndex !== undefined && { ruleIndex }), ...(entryIndex !== undefined && { entryIndex, entry }), ...(line && { line }), ...(fault && { fault }), ...(failure && { failure }), ...(ref && { ref }),
})

const exchange = ({ s }: Sim, base: string, entry: LogEntry, url: URL, req: SimRequest, res: SimResponse, body: string) => {
  const keyed = req.method !== "GET" && !isUnkeyed(url.pathname.slice(base.length))
  let parsed: { value: unknown } | null = null
  /** The key and the request its answer is remembered under. */
  let write: { key: string; request: string } | null = null
  const r: Exchange = {
    req, res, url, body, entry, creates: req.headers["if-none-match"] === "*",
    value() {
      if (!parsed) try { parsed = { value: JSON.parse(body) } } catch { parsed = { value: undefined } }
      return parsed.value
    },
    read: (shape) => decode(shape, r.value()),
    json(code, data, given = {}) {
      /* As Go's: every answer to a keyed write names the view revision, and a replay keeps the first answer's. */
      const headers = { ...(keyed && { "Sidegate-Revision": String(s.revision) }), ...given }
      entry.status = code
      if (write) rememberAnswer(s.writes, write.key, write.request, { code, data, headers })
      res.writeHead(code, { "Content-Type": "application/json", ...headers })
      res.end(JSON.stringify(data))
    },
    done: (code = 200) => r.json<object>(code, {}),
    fail: (refusal) => r.json<ErrorAnswer>(refusal.status, errorOf(refusal), refusal.revision === undefined ? {} : { ETag: `"${refusal.revision}"` }),
    badGateway() {
      entry.status = 502
      res.writeHead(502, { "Content-Type": "text/html" })
      res.end("<h1>502 Bad Gateway</h1>")
    },
  }
  return { r, keyed, remember(key: string, request: string) { write = { key, request } } }
}

/** What answers each request of the daemon's at `base`. */
export const handler = (sim: Sim, base: string, serveStatic: ServeStatic | null, recordLog: boolean) => async (req: SimRequest, res: SimResponse, body: string): Promise<void> => {
  const { s } = sim
  const url = new URL(req.url, "http://x")
  const header = (name: string) => req.headers[name] ?? null
  const entry: LogEntry = {
    method: req.method, path: url.pathname, search: url.search, status: 0, ifMatch: header("if-match"), ifNoneMatch: header("if-none-match"),
    csrf: header("x-sidegate-csrf"), unifiCsrf: header("x-csrf-token"), idempotencyKey: header("idempotency-key"), contentType: header("content-type"), body, replayed: false,
  }
  if (recordLog) s.log.push(entry)
  if (!url.pathname.startsWith(base)) {
    res.writeHead(404)
    res.end()
    return
  }
  if (s.unifi !== null && !unifiLogin(s.unifi, req, res)) {
    entry.status = 403
    return
  }
  const rel = url.pathname.slice(base.length)
  const { r, keyed, remember } = exchange(sim, base, entry, url, req, res, body)
  const isApi = rel.startsWith("api/")
  /* A stopped daemon, as the gateway's nginx answers for it. */
  if (s.stopped && isApi) return r.badGateway()
  const GET = req.method === "GET"
  if (GET && s.readFails[rel] > 0) {
    s.readFails[rel]--
    return r.badGateway()
  }

  /* As Go's turn: what fell due returns before anything is read or written. */
  if (isApi) expireDue(sim)

  if (isApi && !GET) {
    if (entry.csrf !== s.token) return r.fail(refuse(403, "csrf", "tokenExpired", "CSRF token expired."))
    if (keyed && !entry.idempotencyKey) return r.fail(refuse(400, "validation", "keyMissing", "Idempotency-Key required."))
    if (body && !/^application\/json(;|$)/.test(entry.contentType ?? "")) return r.fail(refuse(415, "validation", "notJSON", "Send JSON."))
    if (keyed && entry.idempotencyKey) {
      const request = JSON.stringify([req.method, url.pathname, url.search, entry.ifMatch, entry.ifNoneMatch, body])
      const seen = checkKey(s.writes, entry.idempotencyKey, request)
      if (seen.kind === "reused") return r.fail(invalid("keyReused", "Idempotency-Key reused for another request."))
      if (seen.kind === "replay") {
        entry.replayed = true
        return r.json<unknown>(seen.answer.code, seen.answer.data, seen.answer.headers)
      }
      remember(entry.idempotencyKey, request)
      if (s.storageFault) return r.fail(refuse(503, "unavailable", "storageFault", STORAGE_MESSAGES[s.storageFault.kind]))
      if (s.writeFails > 0) {
        s.writeFails--
        return r.fail(refuse(503, "unavailable", "unavailable", "Controller busy."))
      }
    }
  }

  if (GET && s.readDelay[rel] && !(await sim.waited(res, s.readDelay[rel]))) return
  if (GET && rel in s.readHolds && !(await sim.waited(res, s.readHolds[rel]))) return
  if (sim.s !== s) return
  const refusing = s.refuses[`${req.method} ${rel}`]
  if (refusing) return r.fail(REFUSED_BY_STATE[refusing])

  for (const { method, path, run } of ENDPOINTS) {
    const match = method === req.method ? path.exec(rel) : null
    if (match) return run(sim, r, ...match.slice(1).map(decodeURIComponent))
  }
  if (isApi) return r.fail(gone("noRoute", "No such route."))
  if (serveStatic) {
    serveStatic(rel, req, res, entry)
    return
  }
  entry.status = 404
  res.writeHead(404)
  res.end()
}
