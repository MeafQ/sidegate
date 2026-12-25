// One request and its answer, as a handler sees them, and the preconditions a write carries.
import type { Decoded, Shape } from "./decode.ts"
import { refuse, stale } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { LogEntry, Refusal, SimRequest, SimResponse } from "./types.ts"

export interface Exchange {
  req: SimRequest
  res: SimResponse
  url: URL
  body: string
  entry: LogEntry
  /** Whether it creates alone, by If-None-Match: *. */
  creates: boolean
  /** The body as JSON, or undefined for none it reads. */
  value(): unknown
  /** The body as Go decodes it into `shape`, or undefined for a request not of its form. */
  read<const S extends Shape>(shape: S): Decoded<S> | undefined
  /** Answers with a view, whose type is always named. */
  json<T = never>(code: number, data: NoInfer<T>, headers?: Record<string, string>): void
  /** Answers with an empty body, {}. */
  done(code?: number): void
  fail(refusal: Refusal): void
  /** Answers as the gateway's nginx does for a daemon that doesn't. */
  badGateway(): void
}

export type Handler = (sim: Sim, r: Exchange, ...ids: string[]) => void | Promise<void>
/** A method and a path, each `:id` of it handed to the handler decoded, and what answers it. */
export interface Endpoint { method: string; path: RegExp; run: Handler }
export const on = (method: string, path: string, run: Handler): Endpoint => ({ method, path: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), run })

type Versioned = { version: number } | { revision: number }
const revisionOf = (item: Versioned) => ("version" in item ? item.version : item.revision)

/** Neither a create's If-None-Match: * alone nor an If-Match. */
export function preconditionMissing({ req: { headers }, creates }: Exchange): Refusal | null {
  const matches = headers["if-match"] !== undefined
  if (creates && !matches) return null
  return headers["if-none-match"] !== undefined || !matches ? refuse(428, "validation", "preconditionMissing", "Send If-Match, or If-None-Match: * to create.") : null
}

/** A versioned PUT: create with If-None-Match: *, replace with If-Match, nothing else. A refusal names the revision
 * stored at that moment, so the page never reads it later, after a third writer may have moved it on. */
export function precondition(r: Exchange, existing: Versioned | undefined, gone: string): Refusal | null {
  const missing = preconditionMissing(r)
  if (missing) return missing
  if (r.creates) return existing ? stale(revisionOf(existing)) : null
  if (!existing) return refuse(404, "validation", gone, "No such item.")
  return r.req.headers["if-match"] === `"${revisionOf(existing)}"` ? null : stale(revisionOf(existing))
}

/** As Go's ifMatch: what refuses a delete of `existing` by its own precondition, If-Match or none, `badId` in between. */
export function deleteRefused({ req: { headers } }: Exchange, existing: Versioned | undefined, badId: Refusal | null = null): Refusal | null {
  if (headers["if-none-match"] !== undefined) return refuse(428, "validation", "preconditionMissing", "A delete takes If-Match, or no precondition.")
  if (badId) return badId
  const match = headers["if-match"]
  return existing && match !== undefined && match !== `"${revisionOf(existing)}"` ? stale(revisionOf(existing)) : null
}
