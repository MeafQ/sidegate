import { InfoIcon } from "lucide-react"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Fact } from "@/components/card"
import type { Refresh } from "@/components/source-details"
import { DEFAULT_REFRESH } from "@/lib/format"
import { MAX_SELECTED_TAGS, type RuleListId, type RuleListView } from "@/lib/schema"

export const nameInUse = (lists: readonly RuleListView[], name: string, self: RuleListId | null) =>
  name.trim() !== "" && lists.some((l) => l.id !== self && l.name.trim().toLowerCase() === name.trim().toLowerCase())

/** How often a source is fetched, as a number always: a rule source has no provider's interval to follow. */
export const everyOf = ({ seconds, paused }: Refresh): Refresh => ({ seconds: seconds || DEFAULT_REFRESH, paused })

/** Supported rule-list formats and their limits. */
export const Limits = () => (
  <Fact lines={[
    { name: "Limit", words: "250,000 entries per list" },
    { name: "Formats", words: "Plain, Clash/Mihomo YAML or .mrs, Surge, AdGuard, hosts, sing-box JSON or .srs" },
    { name: "Bundles", words: `geosite.dat, geoip.dat: lists of up to ${MAX_SELECTED_TAGS} tags each, one download for them all` },
    { name: "Profiles", words: "Happ or INCY routing profile JSON: a list of each of its buckets, refreshed together" },
  ]} className="text-muted-foreground hover:text-foreground -my-1.5 w-fit flex-row items-center gap-1">
    <InfoIcon aria-hidden className="text-muted-foreground/70 size-3.5 shrink-0" />
    <span>Formats &amp; limits</span>
  </Fact>
)

export function NameField({ id, label = "Name", value, disabled, autoFocus = false, error, onChange }: { id: string; label?: string; value: string; disabled: boolean; autoFocus?: boolean; error: string | null; onChange: (name: string) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input id={id} autoFocus={autoFocus} className="read-only:text-muted-foreground" value={value} readOnly={disabled} aria-invalid={error !== null || undefined} aria-describedby={error !== null ? `${id}-error` : undefined}
        onChange={(e) => onChange(e.target.value)} />
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}
