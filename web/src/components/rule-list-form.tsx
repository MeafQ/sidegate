import { useEffect, useRef, useState, type ReactNode } from "react"
import { InfoIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DialogClose } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Fact } from "@/components/card"
import type { Refresh } from "@/components/source-details"
import { DEFAULT_REFRESH } from "@/lib/format"
import { MAX_SELECTED_TAGS, type RuleListId, type RuleListView, type View } from "@/lib/schema"
import { refusalWords } from "@/lib/troubles"
import type { Refusal } from "@/lib/write"

export const NAME_IN_USE = "Name in use"
export const REQUIRED = "Required"

export const nameInUse = (lists: readonly RuleListView[], name: string, self: RuleListId | null) =>
  name.trim() !== "" && lists.some((l) => l.id !== self && l.name.trim().toLowerCase() === name.trim().toLowerCase())

/** What a refusal says under its field: a name that is another list's as the page says it, a URL another source reads by its name. */
export const fieldWords = (refusal: Refusal) => (refusal.reason === "nameTaken" ? NAME_IN_USE : refusalWords(refusal))

/** How often a source is fetched, as a number always: a rule source has no provider's interval to follow. */
export const everyOf = ({ seconds, paused }: Refresh): Refresh => ({ seconds: seconds || DEFAULT_REFRESH, paused })

/** Supported rule-list formats and their limits. */
export const Limits = () => (
  <Fact lines={[
    { name: "Limit", words: "250,000 entries per list" },
    { name: "Formats", words: "Plain, Clash/Mihomo YAML or .mrs, Surge, AdGuard, hosts, sing-box JSON or .srs" },
    { name: "Bundles", words: `geosite.dat, geoip.dat: lists of up to ${MAX_SELECTED_TAGS} tags each, one download for them all` },
    { name: "Profiles", words: "Happ or INCY routing profile JSON: a list of each of its buckets, refreshed together" },
  ]} className="text-muted-foreground hover:text-foreground -my-1.5 w-fit flex-row items-center gap-1 max-sm:min-h-10">
    <InfoIcon aria-hidden className="text-muted-foreground/70 size-3.5 shrink-0" />
    <span>Format &amp; limits</span>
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

/** A dialog's last line. `busy`: its own write is out. `held`: no press closes it. `back`: the step before. Cancel closes its
 * `SettingsDialog` as × and Escape do, so a dirty draft asks first. */
export function Actions({ word, busy, held, can, back, onPress, children }: {
  word: string; busy: boolean; held: boolean; can: boolean; back?: () => void; onPress: () => void; children?: ReactNode
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="mr-auto flex min-w-0 items-center">{children}</span>
      {back && <Button variant="ghost" disabled={held} onClick={back}>Back</Button>}
      <DialogClose asChild><Button variant="outline" disabled={held}>Cancel</Button></DialogClose>
      <Button disabled={!can} aria-busy={busy || undefined} onClick={onPress}>{busy && <Spinner role={undefined} aria-label={undefined} aria-hidden />}{word}</Button>
    </div>
  )
}

/** The split routes a list's rules are in, by name. */
export const splitsOf = (list: Pick<RuleListView, "usedBy">, view: View) =>
  view.splitRoutes.filter((sr) => list.usedBy.some((use) => use.kind === "split" && use.split === sr.id))

/** Closes a dialog once its own Save has landed: `saved` past what it was at the opening. Once, however often the dialog draws
 * before its page takes it away. */
export function useCloseOnSave(saved: number, onClose: () => void) {
  const [opened] = useState(saved)
  const closed = useRef(false)
  useEffect(() => {
    if (closed.current || saved === opened) return
    closed.current = true
    onClose()
  })
}
