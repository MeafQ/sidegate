import { useEffect, useId, useState } from "react"
import { ArrowRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { ExitMenu } from "@/components/exit-menu"
import { useRead } from "@/components/page"
import { SettingsDialog } from "@/components/source-details"
import { Quiet } from "@/components/status"
import { actions, newId } from "@/lib/api"
import { compact } from "@/lib/format"
import { serversRead, useServerIndex } from "@/lib/queries"
import { bucketAction, profileExit, splitRouteName } from "@/lib/rule-profile"
import { bucketOf, listsOf, shortName } from "@/lib/rule-sources"
import type { LeafExit, RuleSourceView, ServerExit, SplitRouteInput, View } from "@/lib/schema"
import { exitWords, splitRouteAt } from "@/lib/slots"
import { splitRouteRefusalWords } from "@/lib/troubles"
import { isPending, useControl } from "@/lib/use-write"

const NAME_IN_USE = "Name in use"

/** A split route made of a routing profile's lists: a rule on each that has entries and that the profile still holds, in the order its
 * buckets match, Block and Direct as the profile says, its proxied rules and default through one Exit the owner picks. The preview
 * says each rule before it is made, and Create opens the split route made. */
export function CreateSplitRouteFromProfile({ source, view, onClose }: { source: RuleSourceView; view: View; onClose: () => void }) {
  const id = useId()
  const [opening] = useState(newId)
  const servers = useServerIndex()
  const list = useRead(serversRead)
  const [name, setName] = useState(() => splitRouteName(source.name, view.splitRoutes))
  const [proxy, setProxy] = useState<ServerExit | null>(null)
  const create = useControl(actions.createSplitRoute(opening))
  const out = isPending(create.phase)
  const [landed] = useState(create.landings)
  useEffect(() => { if (create.landings !== landed) onClose() })
  const defaultAction = source.holds.kind === "profile" ? source.holds.defaultExit : "direct"
  const lists = listsOf(source, view.ruleLists).filter((l) => !l.state?.removedUpstream && l.domainCount + l.ipCount > 0)
  const proxied = defaultAction === "proxy" || lists.some((l) => bucketAction(bucketOf(l) ?? "DirectSites") === "proxy")
  const exitOf = (action: Parameters<typeof profileExit>[0]): LeafExit | null => profileExit(action, proxy)
  const target = (exit: LeafExit | null) => (exit === null ? "Proxy exit" : exitWords(exit, view.groups, view.sources, servers))
  const taken = name.trim() !== "" && view.splitRoutes.some((sr) => sr.name.trim().toLowerCase() === name.trim().toLowerCase())
  const nameError = taken ? NAME_IN_USE : null
  const rules = lists.map((l) => ({ list: l.id, exit: exitOf(bucketAction(bucketOf(l) ?? "DirectSites")) }))
  const fallback = exitOf(defaultAction)
  const can = !out && name.trim() !== "" && nameError === null && lists.length > 0 && (!proxied || proxy !== null) && fallback !== null
  const press = () => {
    if (!can || fallback === null) return
    const body: SplitRouteInput = { name: name.trim(), default: fallback, rules: rules.flatMap((r) => (r.exit === null ? [] : [{ list: r.list, exit: r.exit }])) }
    create.press(body, {
      what: body.name, precondition: { kind: "create" }, shows: () => true,
      opens: (made) => ({ route: made === null ? "/rule-lists" : splitRouteAt(made), here: true, state: { inApp: true } }),
    })
  }
  return (
    <SettingsDialog title="Create split route" description={source.name} held={out} onClose={onClose} className="sm:max-w-lg">
      <div className="flex flex-col gap-4" data-control={actions.createSplitRoute(opening).control}>
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
            <Input id={`${id}-name`} autoFocus value={name} readOnly={out} aria-invalid={nameError !== null || undefined} aria-describedby={nameError !== null ? `${id}-name-error` : undefined}
              onChange={(e) => setName(e.target.value)} />
            {nameError !== null && <FieldError id={`${id}-name-error`}>{nameError}</FieldError>}
          </Field>
          {proxied && (
            <Field>
              <FieldLabel id={`${id}-proxy`}>Proxy goes to</FieldLabel>
              <ExitMenu serverOnly value={proxy} onChange={setProxy} busy={out} groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list}
                label="Proxy goes to" placeholder="Select proxy exit" align="start" className="w-full" />
            </Field>
          )}
          <ol aria-label="Rules" className="divide-y rounded-md border text-xs">
            {lists.map((l) => {
              const exit = exitOf(bucketAction(bucketOf(l) ?? "DirectSites"))
              return (
                <li key={l.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto_8rem] items-center gap-x-2.5 px-3 py-1.5">
                  <span className="truncate">{shortName(l, source)}</span>
                  <Quiet className="text-right tabular-nums">{compact(l.domainCount + l.ipCount)}</Quiet>
                  <ArrowRightIcon aria-hidden className="text-muted-foreground/60 size-3.5" />
                  <span className={exit === null ? "text-muted-foreground truncate" : "truncate"}>{target(exit)}</span>
                </li>
              )
            })}
            <li className="bg-muted/30 grid grid-cols-[minmax(0,1fr)_auto_auto_8rem] items-center gap-x-2.5 px-3 py-1.5">
              <span className="text-muted-foreground">Everything else</span>
              <span />
              <ArrowRightIcon aria-hidden className="text-muted-foreground/60 size-3.5" />
              <span className={fallback === null ? "text-muted-foreground truncate" : "truncate"}>{target(fallback)}</span>
            </li>
          </ol>
          {create.refusal !== null && <FieldError>{splitRouteRefusalWords(create.refusal)}</FieldError>}
        </FieldGroup>
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" disabled={out} onClick={onClose}>Cancel</Button>
          <Button disabled={!can} aria-busy={out || undefined} onClick={press}>{out && <Spinner role={undefined} aria-label={undefined} aria-hidden />}Create split route</Button>
        </div>
      </div>
    </SettingsDialog>
  )
}
