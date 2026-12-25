// api/groups: a group previewed, written and deleted.
import { deleteRefused, on, precondition, preconditionMissing, type Endpoint, type Handler } from "./exchange.ts"
import { patternCause } from "./go.ts"
import { asUsage, conditioned, groupView, matchedBy } from "./members.ts"
import { gone, idRefusal, inUse, invalid, UNFORMED } from "./refusals.ts"
import type { Decoded } from "./decode.ts"
import type { GroupPreview, GroupView, Members, Refusal, State, StoredGroup } from "./types.ts"
import { namesOf } from "./usage.ts"

const AMONG = { not: "bool", values: ["string"] } as const
const MEMBERS = { sources: AMONG, countries: AMONG, protocols: AMONG, include: "string", exclude: "string", box: "*string" } as const

const PROTOCOLS: Record<Members["protocols"]["values"][number], true> = { vless: true, vmess: true, trojan: true, shadowsocks: true, socks: true, http: true, hysteria2: true }
const isProtocol = (p: string): p is keyof typeof PROTOCOLS => Object.hasOwn(PROTOCOLS, p)

/** A rule as Go admits it, a nil list an empty one, or its refusal. */
const readMembers = (sent: Decoded<typeof MEMBERS>): { members: Members; refusal?: undefined } | { refusal: Refusal } => {
  const cause = patternCause(sent.include) ?? patternCause(sent.exclude)
  if (cause) return { refusal: invalid("badPattern", `Include pattern: error parsing regexp: ${cause}.`, { detail: cause }) }
  const { box } = sent
  const among = ({ not, values }: Decoded<typeof AMONG>) => ({ not, values: values ?? [] })
  const [sources, countries, protocols] = [among(sent.sources), among(sent.countries), among(sent.protocols)]
  if ((box !== null && box !== "ticked" && box !== "unticked") || countries.values.some((c) => c.length !== 2) || !protocols.values.every(isProtocol)) {
    return { refusal: invalid("malformed", "Those members can't be used.") }
  }
  return { members: { sources, countries, protocols: { ...protocols, values: protocols.values.filter(isProtocol) }, include: sent.include, exclude: sent.exclude, box } }
}

/* A group a test writes may name the slots alone that use it. */
export const groupOut = (g: StoredGroup): GroupView => ({ ...g, usedBy: g.usedBy.map(asUsage) })

const preview: Handler = ({ s }, r) => {
  const input = r.read({ members: MEMBERS })
  if (!input) return r.fail(UNFORMED)
  const read = readMembers(input.members)
  if (read.refusal) return r.fail(read.refusal)
  r.json<GroupPreview>(200, { matched: matchedBy(read.members, s.catalogue, s.reads) })
}

const putGroup: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.groups.get(id)
  const missing = preconditionMissing(r)
  if (missing) return r.fail(missing)
  const input = r.read({ name: "string", members: MEMBERS, ticked: ["string"] })
  if (!input?.ticked) return r.fail(UNFORMED)
  const { name, ticked } = input
  const read = readMembers(input.members)
  if (read.refusal) return r.fail(read.refusal)
  const { sources } = read.members
  const known = sources.values.filter((source) => s.sources.has(source))
  const members = { ...read.members, sources: { ...sources, values: known } }
  const refusal = precondition(r, existing, "groupGone") ?? (name.trim() === "" ? invalid("nameMissing", "A group needs a name.") : null)
    ?? (existing ? null : idRefusal(id, "group"))
    ?? (known.length === 0 && sources.values.length > 0 ? invalid("sourcesGone", "Every source this group named is gone.") : null)
    ?? (ticked.includes("") || new Set(ticked).size !== ticked.length ? invalid("malformed", "A server is empty or repeated.") : null)
    ?? (ticked.every((l) => existing?.ticked.includes(l) || s.catalogue.some((x) => x.id === l && x.presence !== "tombstone")) ? null : invalid("serverGone", "That server is gone."))
    ?? (r.creates && (!conditioned(members) || (members.box === "ticked" && ticked.length === 0)) ? invalid("ruleMissing", "A new group needs a filter, or Box is ticked with a server ticked.") : null)
  if (refusal) return r.fail(refusal)
  const next = groupView(id, (existing?.revision ?? s.deletedAt.get(`group/${id}`) ?? 0) + 1, { name, members, ticked }, existing?.usedBy ?? [], s.catalogue, s.reads)
  s.groups.set(id, next)
  sim.emit("group")
  r.json<GroupView>(200, next)
}

const deleteGroup: Handler = (sim, r, id) => {
  const { s } = sim
  const existing = s.groups.get(id)
  const refused = deleteRefused(r, existing)
  if (refused) return r.fail(refused)
  if (!existing) return r.fail(gone("groupGone", "That group is gone."))
  const { usedBy } = groupOut(existing)
  if (usedBy.length) return r.fail(inUse(`Used by ${namesOf(s, usedBy)}.`, usedBy))
  forgetGroup(s, existing)
  sim.emit("group")
  r.done()
}
/** Its ID's revisions carry on if it is ever created again. */
export const forgetGroup = (s: State, existing: StoredGroup) => {
  s.deletedAt.set(`group/${existing.id}`, existing.revision)
  s.groups.delete(existing.id)
}

export const GROUPS: Endpoint[] = [on("POST", "api/groups/preview", preview), on("PUT", "api/groups/:id", putGroup), on("DELETE", "api/groups/:id", deleteGroup)]
