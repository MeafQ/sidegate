// api/settings and api/resources.
import LIMITS from "../tests/wire/limits.json" with { type: "json" }
import { on, precondition, type Endpoint, type Handler } from "./exchange.ts"
import { invalid, UNFORMED } from "./refusals.ts"
import type { Sim } from "./sim.ts"
import type { ResourcesView, SettingsView } from "./types.ts"
import { moveChannel } from "./update.ts"

/** As Go's: settings stored at the next revision. */
export const storeSettings = (sim: Sim, patch: Partial<Omit<SettingsView, "revision">>) => {
  const { s } = sim
  if (patch.releaseCandidates !== undefined && patch.releaseCandidates !== s.settings.releaseCandidates) moveChannel(s, patch.releaseCandidates)
  s.settings = { ...s.settings, ...patch, revision: s.settings.revision + 1 }
  sim.emit("settings")
}

const putSettings: Handler = (sim, r) => {
  const refusal = precondition(r, sim.s.settings, "malformed")
  if (refusal) return r.fail(refusal)
  const input = r.read({ analyticsRetentionDays: "int" })
  if (!input) return r.fail(UNFORMED)
  const [least, most] = [LIMITS.minRetentionDays, LIMITS.maxRetentionDays]
  if (input.analyticsRetentionDays < least || input.analyticsRetentionDays > most) return r.fail(invalid("retentionRange", `analyticsRetentionDays is outside ${least}..${most}.`))
  storeSettings(sim, input)
  r.json<SettingsView>(200, sim.s.settings)
}
const putUpdates: Handler = (sim, r) => {
  const refusal = precondition(r, sim.s.settings, "malformed")
  if (refusal) return r.fail(refusal)
  const { checkForUpdates = null, releaseCandidates = null } = r.read({ checkForUpdates: "*bool", releaseCandidates: "*bool" }) ?? {}
  if (checkForUpdates === null || releaseCandidates === null) return r.fail(UNFORMED)
  storeSettings(sim, { checkForUpdates, releaseCandidates })
  r.json<SettingsView>(200, sim.s.settings)
}

export const SETTINGS: Endpoint[] = [
  on("GET", "api/settings", ({ s }, r) => r.json<SettingsView>(200, s.settings)), on("PUT", "api/settings", putSettings), on("PUT", "api/settings/updates", putUpdates),
  on("GET", "api/resources", ({ s }, r) => r.json<ResourcesView>(200, s.resources)),
]
