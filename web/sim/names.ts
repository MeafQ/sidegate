// How Go names the servers of a document, and each server's country.
import { bytewise } from "./go.ts"
import type { ServerName, ServerView } from "./types.ts"

const FLAG = /[\u{1F1E6}-\u{1F1FF}]/gu
/** Go's PlainLabel: no flags, runs of space as one, and a label of nothing but flags kept. */
export const plain = (label: string) => label.replace(FLAG, " ").split(/\s+/).filter(Boolean).join(" ") || label
/** Go's oneFlag: the one distinct flag a text carries, else null. */
const oneFlag = (text: string) => {
  const letter = (indicator: string) => String.fromCharCode(indicator.codePointAt(0)! - 0x1f1e6 + 65)
  const codes = new Set([...text.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)].map((m) => letter(m[1]) + letter(m[2])))
  return codes.size === 1 ? [...codes][0] : null
}
/** Go's isoCodes, roleCodes and asWords. */
const ISO_CODES = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH
  CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU
  GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF
  MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS
  RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG
  VI VN VU WF WS YE YT ZA ZM ZW UK`.split(/\s+/))
const ROLE_CODES = new Set(["AI", "TV", "IO", "FM", "WS", "CF", "SS", "TG"])
const AS_WORDS = new Set(["AM", "AS", "AT", "BE", "BY", "DO", "ID", "IN", "IS", "IT", "ME", "MY", "NO", "SO", "TO"])
/** Go's labelCode: an upper-case ISO code alone, with a number, or ahead of more of a name. */
const labelCode = (label: string) => {
  const text = label.trim()
  const head = text.slice(0, 2)
  if (!/^[A-Z]{2}$/.test(head) || !ISO_CODES.has(head) || ROLE_CODES.has(head)) return null
  const code = head === "UK" ? "GB" : head
  const rest = text.slice(2)
  if (rest === "" || /^[-#_. \t]*\d+$/.test(rest)) return code
  const after = rest.replace(/^\s+/u, "")
  if (/^[-|·:/]/u.test(after)) return /^[-|·:/]\s*\S/u.test(after) ? code : null
  return after.length < rest.length && !AS_WORDS.has(head) ? code : null
}
const oneCode = (labels: string[]) => {
  const codes = new Set(labels.map(labelCode).filter((code) => code !== null))
  return codes.size === 1 ? [...codes][0] : null
}

/** Go's mostFrequent: the most frequent name, a tie to the bytewise least. */
const mostFrequent = (names: string[]) => {
  const counts = new Map<string, number>()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  return [...counts].toSorted(([a, x], [b, y]) => y - x || bytewise(a, b))[0][0]
}

/** Go's newName, as the API sends it: each part plain, and a part of flags alone no part. */
const newName = (remarks: string, tag: string): ServerName | null => {
  const part = (text: string) => (text.replace(FLAG, "").trim() ? plain(text) : null)
  const [head, tail] = [part(remarks), part(tag)]
  return head !== null ? { remarks: head, tag: tail } : tail !== null ? { remarks: null, tag: tail } : null
}

/** Where a server sits in a document: its config, by key, that config's remarks and its tag there. */
export interface Place { config: string; remarks: string; tag: string }

/** Go's nameServers over one document, each server a list of its places. A tag is a role when it sits on different
 * servers in different configs. A place is a home when its tag is a role, its config holds no other server, or its config is the only
 * one the server sits in. The home whose remarks, then tag, sort first names the server by the parts it has, which can be none, else
 * its most frequent tag alone. A part of flags alone is no part. Its country is the one flag its tags carry, else the home's remarks',
 * else the one country code its tags open with, else the home's remarks'. */
export const nameServers = (places: Place[][]): Pick<ServerView, "name" | "home" | "country">[] => {
  const holds = new Map<string, Set<number>>()
  const sittings = new Map<string, { configs: Set<string>; servers: Set<number> }>()
  places.forEach((list, i) => list.forEach((p) => {
    holds.set(p.config, new Set([...(holds.get(p.config) ?? []), i]))
    if (!p.tag) return
    const s = sittings.get(p.tag) ?? { configs: new Set(), servers: new Set() }
    s.configs.add(p.config)
    s.servers.add(i)
    sittings.set(p.tag, s)
  }))
  const role = (tag: string) => {
    const at = sittings.get(tag)
    return at !== undefined && at.configs.size > 1 && at.servers.size > 1
  }
  const countryOf = (tags: string[], home: Place | undefined): ServerView["country"] => {
    const tagFlag = oneFlag(tags.join(" "))
    if (tagFlag) return { code: tagFlag, source: "tagFlag" }
    const configFlag = home && oneFlag(home.remarks)
    if (configFlag) return { code: configFlag, source: "configFlag" }
    const code = oneCode(tags) ?? (home && labelCode(home.remarks))
    return code ? { code, source: "labelCode" } : { code: null, source: "unknown" }
  }
  return places.map((list) => {
    const configs = new Set(list.map((p) => p.config))
    const tags = list.map((p) => p.tag).filter(Boolean)
    const home = list.filter((p) => role(p.tag) || holds.get(p.config)?.size === 1 || configs.size === 1)
      .toSorted((a, b) => bytewise(a.remarks, b.remarks) || bytewise(a.tag, b.tag))[0] as Place | undefined
    const country = countryOf(tags, home)
    if (home) return { name: newName(home.remarks, home.tag), home: home.config, country }
    return { name: tags.length > 0 ? newName("", mostFrequent(tags)) : null, home: null, country }
  })
}

/** Go's configKeys for a first read: in document order, each config takes the least lineage ID among its roots that no earlier
 * config's key took. */
export const configKeys = (configs: string[][]) => {
  const taken = new Set<string>()
  return configs.map((ids) => {
    const key = ids.toSorted(bytewise).find((id) => !taken.has(id))
    if (key !== undefined) taken.add(key)
    return key ?? null
  })
}
