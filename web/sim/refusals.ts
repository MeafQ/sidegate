// The daemon's refusals more than one of its handlers gives.
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import type { Failure, Refusal } from "./types.ts"

type More = Omit<Partial<Refusal>, "status" | "kind" | "reason" | "message">

export const refuse = (status: number, kind: string, reason: string, message: string, more: More = {}): Refusal => ({ status, kind, reason, message, ...more })
/** A 422: the request is read, and what it asks can't be. */
export const invalid = (reason: string, message: string, more?: More) => refuse(422, "validation", reason, message, more)
export const gone = (reason: string, message: string) => refuse(404, "validation", reason, message)
export const badQuery = (message: string) => refuse(400, "validation", "badQuery", message)
export const unformed = (message: string) => refuse(400, "validation", "malformed", message)
export const conflict = (reason: string, message: string, more?: More) => refuse(409, "conflict", reason, message, more)
export const inUse = (message: string, usedBy: Refusal["usedBy"]) => refuse(409, "referenced", "inUse", message, { usedBy })
export const stale = (revision: number) => refuse(412, "staleRevision", "stale", "Changed by another editor.", { revision })

export const UNFORMED = unformed("That request isn't in the expected form.")
export const UNAVAILABLE = refuse(503, "unavailable", "unavailable", "The gateway couldn't answer that just now.")
export const NOT_ANSWERING = refuse(503, "unavailable", "notAnswering", "UniFi didn't answer. Try again.")
export const KEY_REFUSED = invalid("keyRefused", "UniFi refused that key.")
export const NAME_TAKEN = invalid("nameTaken", "That name is already in use.")
export const EXIT_MALFORMED = invalid("malformed", "An Exit is one server, group, source, route, all servers, Direct or Block.")
export const SLOT_GONE = gone("slotGone", "That slot is gone.")
export const SOURCE_GONE = gone("sourceGone", "That source is gone.")
export const ROUTE_GONE = gone("routeGone", "That route is gone.")
/** Go's refusal of a deeplink, which pins the lists it names. */
export const DEEPLINK = invalid("deeplinkNotSupported", "A happ:// or incy:// link pins the lists it names, so it never refreshes. Use the routing profile's JSON URL instead.")

/** As Go's validateID: what refuses an ID of a new `noun`, and of a slot any write names, or null. */
export const idRefusal = (id: string, noun: string) => (/^[a-zA-Z0-9_-]{1,32}$/.test(id) ? null
  : invalid("badId", `A ${noun} ID is 1 to 32 letters, digits, dashes and underscores.`))

/** As Go's admitName: what refuses a connection's, a route's or a list's new name, or null. */
export const nameRefusal = (name: string) => {
  const kept = name.trim()
  if (kept === "") return invalid("nameMissing", "A name can't be blank.")
  if ([...kept].length > LIMITS.maxNameLength) return invalid("nameTooLong", `A name is at most ${LIMITS.maxNameLength} characters.`)
  return /\p{Cc}/u.test(kept) ? invalid("badName", "A name can't hold a control character.") : null
}

/** Go's fetchFailureDetail. */
const FETCH_DETAIL: Partial<Record<Failure, string>> = {
  timeout: "Request timed out", network: "Could not connect", address_blocked: "Private address blocked", redirect_refused: "Redirect to plain HTTP refused",
  too_many_redirects: "Too many redirects", bad_encoding: "Unsupported content encoding", invalid_location: "Must start with https://",
}
/** As Go's fetchRefusal: a read a write needed that failed, by why, never quoting the URL. `missing` names the tags a bundle lacked. */
export const fetchRefusal = (failure: Failure, missing: string[] = []): Refusal => {
  switch (failure) {
    case "too_large": return invalid("tooLarge", "The rule list is too large.", { failure })
    case "too_many_entries": return invalid("tooManyEntries", "The rule list has too many entries.", { failure })
    case "no_usable_entries": return invalid("noUsableEntries", "No domains or IPv4 addresses were found.", { failure })
    case "unknown_format": case "malformed": return invalid("unsupportedFormat", "That file isn't a rule list the gateway can read.", { failure })
    case "format_changed": return invalid("formatChanged", "That URL holds something else now. Inspect it again.", { failure })
    case "missing_tag": return invalid("missingTag", "Some tags aren't in the bundle.", { failure, ...(missing.length > 0 && { detail: missing.join(", ") }) })
    case "budget_exceeded": return invalid("budgetExceeded", "The routes together would match more than the gateway has room for.", { failure })
    case "deeplink_not_supported": return { ...DEEPLINK, failure }
  }
  const detail = failure.startsWith("http_") ? `HTTP ${failure.slice(5)}` : FETCH_DETAIL[failure] ?? "Fetch failed"
  return invalid("fetchFailed", `${detail}.`, { failure, detail })
}
