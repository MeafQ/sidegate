// api/update: checks for a newer release, and the update that runs.
import { above, parseRelease } from "../shared/version.ts"
import { now, wallNow } from "./clock.ts"
import { on, type Endpoint, type Handler } from "./exchange.ts"
import { invalid, refuse, UNFORMED } from "./refusals.ts"
import type { State, UpdateRecord, UpdateView } from "./types.ts"

const RELEASES = "https://example.test/OWNER/sidegate/releases"
const DAY = 24 * 3600e3
const NO_RELEASES = refuse(422, "unsupported", "noReleases", "This build takes no updates.")
const UNCHECKED: Pick<UpdateRecord, "startedAt" | "check" | "found"> = { startedAt: null, check: { at: null, failure: null }, found: null }

/** As Go's check.json: the last check of the owner's channel, or none while the last was of the other. */
const checked = (s: State) => ((s.update.candidates ?? false) === s.settings.releaseCandidates ? s.update : UNCHECKED)
/** As Go's: a move of the channel discards the last check, what it found, why it failed and when the automatic one is due. */
export const moveChannel = (s: State, candidates: boolean) => { s.update = { ...s.update, candidates, ...UNCHECKED } }
/** As Go's: the last update, pressed on the owner's channel no earlier than its check, found another release the latest than the one it offers. */
const superseded = (s: State) => {
  const { found, startedAt } = checked(s)
  const { last } = s.update
  return (s.update.attemptCandidates ?? false) === s.settings.releaseCandidates && last?.reason === "offerChanged" && last.version === found?.version
    && !(startedAt !== null && Date.parse(startedAt) > Date.parse(last.at))
}
/** As Go's offerOf: never back, and a candidate only to the owner who takes them. */
const offers = (s: State, tag: string) => above(tag, s.version) && (s.settings.releaseCandidates || !tag.includes("-rc."))
/** As Go's UpdateView, of the owner's channel: a development build has no check and no update, and only a newer release is
 * offered, unless the last update found another one the latest. */
const updateView = (s: State): UpdateView => {
  const bare: UpdateView = { version: s.version, releases: false, guide: null, check: { at: null, failure: null }, offered: null, running: null, last: null }
  if (!parseRelease(s.version) || s.release === null) return bare
  const { running, last } = s.update
  const { check, found } = checked(s)
  const offered = found && offers(s, found.version) && !superseded(s) ? { ...found, notes: `${RELEASES}/tag/${found.version}` } : null
  return { ...bare, releases: true, guide: RELEASES.replace(/releases$/, `blob/${s.version}/docs/operate.md`), check, offered, running, last: running ? null : last }
}
/** As Go's: a check fetches the head of the owner's channel. An automatic one is due a day after the channel's last began,
 * whatever came of it, at once on a channel not yet checked, or once the last update found another release the latest. A failure
 * keeps what the channel found. */
const check = (s: State, auto: boolean) => {
  const { startedAt, found } = checked(s)
  const due = startedAt === null || wallNow() - Date.parse(startedAt) >= DAY || superseded(s)
  if (auto && (!s.settings.checkForUpdates || !due)) return
  const candidates = s.settings.releaseCandidates
  const newerCandidate = candidates && s.candidate !== null && (s.latest === null || above(s.candidate, s.latest))
  const [version, restartsCore] = newerCandidate ? [s.candidate, s.candidateRestartsCore] : [s.latest, s.latestRestartsCore]
  const failure = s.checkFails ?? (version === null ? "filesUnavailable" : null)
  s.update = { ...s.update, candidates, startedAt: now(), check: { at: now(), failure }, found: failure || version === null ? found : { version, restartsCore } }
}

const checkUpdate: Handler = ({ s }, r) => {
  const auto = r.read({ auto: "*bool" })?.auto ?? null
  if (auto === null) return r.fail(UNFORMED)
  if (updateView(s).releases) check(s, auto)
  else if (!auto) return r.fail(NO_RELEASES)
  r.json<UpdateView>(200, updateView(s))
}
/** As Go's: one update at a time. A press while one runs is answered with it, and its id is the daemon's. */
const update: Handler = ({ s }, r) => {
  const input = r.read({ version: "*string", restartsCore: "*bool" })
  if (!input || input.version === null || input.restartsCore === null) return r.fail(UNFORMED)
  const { releases, offered, running } = updateView(s)
  if (!releases) return r.fail(NO_RELEASES)
  if (!running) {
    if (!offered) return r.fail(invalid("nothingNewer", "No newer release is offered."))
    if (offered.version !== input.version || offered.restartsCore !== input.restartsCore) return r.fail(invalid("offerChanged", "That isn't what is offered now."))
    s.update = { ...s.update, running: { attempt: (++s.cursor).toString(16).padStart(16, "0"), version: offered.version }, pressedAt: now(), attemptCandidates: s.settings.releaseCandidates }
  }
  r.json<UpdateView>(202, updateView(s))
}

export const UPDATES: Endpoint[] = [on("GET", "api/update", ({ s }, r) => r.json<UpdateView>(200, updateView(s))), on("POST", "api/update", update), on("POST", "api/update/check", checkUpdate)]
