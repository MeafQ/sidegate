import { useState } from "react"
import { asked, type Asked } from "@/components/source-heading"
import { actions } from "@/lib/api"
import { listFailureWords } from "@/lib/format"
import type { RuleSourceView } from "@/lib/schema"
import { isPending, useControls } from "@/lib/use-write"

/** A rule source's refresh, as every way into it draws it: whether one this page asked for runs, until the daemon has checked since,
 * and the press that asks. */
export function useSourceRefresh(source: RuleSourceView) {
  const controls = useControls()
  const action = actions.refreshRuleSource(source.id)
  const write = controls.shown(action)
  const [note, setNote] = useState<Asked | null>(null)
  const next = asked(note, { ...write, way: null }, source.fetch.checkedAt)
  if (next !== note) setNote(next)
  return { source, running: isPending(write.phase) || next?.kind === "ran", go: () => controls.press(action, undefined, { what: source.name }) }
}
export type SourceRefresh = ReturnType<typeof useSourceRefresh>

/** Why a source's last read failed, in words: a profile's missing tags by name. */
export function whyFailed({ fetch: { failureCode, missingTags } }: RuleSourceView): string {
  if (missingTags.length > 0) return missingTags.length === 1 ? `Missing tag: ${missingTags[0]}` : `Missing tags: ${missingTags.join(", ")}`
  return failureCode ? listFailureWords(failureCode) : "Failed"
}
