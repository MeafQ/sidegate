/* A pasted source's servers a few at a time: Add servers, which pastes more onto the source, and one server's Edit, which gives it
 * new text under its own id, with its Remove. Each opens in a `FormDialog`; the whole paste is the source's Settings.
 *
 * Slots: Add servers' [pasted text, its mark] [refusal or no answer] [Cancel · Add]; Edit server's [its text, read as it opens]
 * [refusal or no answer] [Remove ··· Cancel · Save], and Remove's ask over it.
 * Variant predicate: Edit's text is Pending until read, and a read that failed is its Retry in its place; Remove refused while a
 * client or route is on the server says so in its ask, which stays.
 * Worst-case fit: the text scrolls inside the field, 20rem tall at most; on a phone the footer wraps, Remove first. */
import { useEffect, useId, useRef, useState } from "react"
import { PlusIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { BusyButton, DraftActions, NoAnswerRetry } from "@/components/commit"
import { UsedBy } from "@/components/entity"
import { FormDialog } from "@/components/form-dialog"
import { failureOf, ReadFailed, useRead } from "@/components/page"
import { TextMark } from "@/components/source-details"
import { actions, type ServerWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { t } from "@/lib/i18n"
import { serverTextRead, useServerIndex, useView } from "@/lib/queries"
import type { Exit, ServerView, SourceView, View } from "@/lib/schema"
import { clientUse, routeUse, type Use } from "@/lib/slots"
import { readSourceText } from "@/lib/source-text"
import { refusalWords } from "@/lib/troubles"
import { isPending, noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

/** Pasted text's mark in its field's corner: the links it counts, or that it is text. */
function PastedMark({ text }: { text: string }) {
  const typed = readSourceText(text)
  if (typed.kind === "empty") return null
  const links = typed.kind === "pasted" ? typed.links : null
  return <TextMark kind="pasted" label={links === null ? t("source.pastedText") : counted(links, "link")} count={links} />
}

/** The source as the view has it now, and its revision. */
const storedOf = (source: SourceView, data: unknown) => (data as View | undefined)?.sources.find((s) => s.id === source.id) ?? null

// ───── Add servers ─────

type AddDraft = { text: string }

function addForm(source: SourceView): Form<AddDraft, { text: string }, SourceView> {
  return {
    action: actions.addServers(source.id),
    what: source.name,
    blank: { text: "" },
    stored: (data) => {
      const stored = storedOf(source, data)
      return stored ? { value: { text: "" }, revision: stored.revision } : null
    },
    body: (shown) => ({ text: shown.text }),
    print: () => null,
    shows: () => true,
    fieldOf: () => "text",
    resentWhy: t("source.changedSinceAdd"),
    ownsNoAnswer: true,
  }
}

/** One opening of Add servers. Its source's tab draws it only until an Add lands, so it closes onto the servers it added. */
function AddServers({ source, onClose }: { source: SourceView; onClose: () => void }) {
  const f = useId()
  const form = useForm(addForm(source))
  const out = form.phase === "out"
  const text = form.shown.text
  const problem = form.refusal !== null ? refusalWords(form.refusal) : null
  const unanswered = noAnswer(form.phase)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (unanswered) field.current?.focus() }, [unanswered])
  const canAdd = !out && form.refusal === null && text.trim() !== ""
  const add = () => {
    if (!canAdd) return
    if (form.retries) form.retry()
    else form.press()
  }
  return (
    <FormDialog title={t("source.addServers")} description={source.name} described held={out} dirty={form.dirty} kept={out || unanswered} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <Field>
          <InputGroup className="relative">
            <InputGroupTextarea ref={field} id={`${f}-text`} aria-label={t("server.tableLabel")} className={cn("read-only:text-muted-foreground max-h-80 min-h-32 pr-10 font-mono", text !== "" && "min-h-0")} value={text}
              placeholder={t("source.pastedPlaceholder")} spellCheck={false} readOnly={out} aria-invalid={problem !== null || undefined}
              aria-describedby={problem !== null ? `${f}-error` : unanswered ? `${f}-no-answer` : undefined}
              onChange={(e) => form.edit({ text: e.target.value })} />
            <PastedMark text={text} />
          </InputGroup>
          {problem !== null && <FieldError id={`${f}-error`}>{problem}</FieldError>}
          {problem === null && unanswered && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={() => { field.current?.focus(); form.retry() }} />}
        </Field>
        <DraftActions closes busy={out} slow={form.slow} canSave={canAdd} discardLabel={t("commit.cancel")} saveLabel={t("commit.add")} control={actions.addServers(source.id).control} onSave={add} className="justify-end" />
      </div>
    </FormDialog>
  )
}

/** Adding servers to a pasted source: its Add server button, which opens the dialog, and the dialog. An opening an Add has landed for
 * is drawn no more. */
export function useServerAdding(source: SourceView) {
  const added = useControl(actions.addServers(source.id))
  const [opening, setOpening] = useState<number | null>(null)
  const open = () => setOpening(added.landings)
  const dialog = opening !== null && opening === added.landings && <AddServers source={source} onClose={() => setOpening(null)} />
  const button = <Button className="shrink-0" onClick={open}><PlusIcon />{t("commit.add")}</Button>
  return { open, button, dialog }
}

// ───── one server's Edit ─────

/** The server's text, null until it is read, at the source's revision it is of. */
type EditDraft = { text: string | null }

function editForm(source: SourceView, server: ServerView, read: { text: string; revision: number } | undefined): Form<EditDraft, { text: string }, SourceView, ServerWay> {
  return {
    action: actions.server(source.id, server.id),
    way: "save",
    what: server.label,
    blank: { text: read?.text ?? null },
    stored: (data) => {
      const stored = storedOf(source, data)
      return stored ? { value: { text: read?.text ?? null }, revision: stored.revision } : null
    },
    pinRevision: read?.revision ?? source.revision,
    body: (shown) => ({ text: shown.text ?? "" }),
    print: () => null,
    shows: () => true,
    fieldOf: () => "text",
    resentWhy: t("source.changedSinceSave"),
    ownsNoAnswer: true,
  }
}

/** The server's text as last read, which stands while a newer one is read, so a conflict's read empties no field. */
function useServerText(source: SourceView, server: ServerView) {
  const read = useRead(serverTextRead(source.id, server.id, source.revision, true))
  const fresh = read.state === "read" ? { text: read.data, revision: source.revision } : undefined
  const [kept, setKept] = useState(fresh)
  if (fresh !== undefined && (kept === undefined || fresh.text !== kept.text || fresh.revision !== kept.revision)) setKept(fresh)
  return { read: kept, failed: failureOf(read) }
}

/** Who the server's removal reaches, as a Used by names them: the clients and routes that name it as their Exit, which keep the
 * daemon from removing it, and otherwise the clients whose traffic it carries now through a group or a source, which switch to
 * another of its servers. */
function removalReach(view: View | undefined, servers: Map<ServerView["id"], ServerView>, id: ServerView["id"]): { pinned: Use[]; carried: Use[] } {
  if (!view) return { pinned: [], carried: [] }
  const names = (exit: Exit | undefined) => exit?.kind === "server" && exit.server === id
  const pinning = view.slots.filter((s) => names(s.exit) || names(s.revert?.exit) || s.rules.some((r) => names(r.exit)))
  const pinned = [
    ...pinning.map((s) => clientUse(s, servers, !names(s.exit) && !s.rules.some((r) => names(r.exit)))),
    ...view.routes.filter((r) => names(r.default) || r.rules.some((rule) => names(rule.exit))).map((r) => routeUse(r, view)),
  ]
  const carried = view.slots.filter((s) => !pinning.includes(s) && (s.appliedServer === id || s.rules.some((r) => r.appliedServer === id))).map((s) => clientUse(s, servers))
  return { pinned, carried }
}

/** What Remove's ask says will happen, past the link and credentials going, before who it reaches. */
function removalWords(source: SourceView, reach: ReturnType<typeof removalReach>): string {
  const goes = t("source.removeServerGoes", { source: source.name })
  if (reach.pinned.length > 0) return t("source.removeServerPinned", { goes })
  if (reach.carried.length > 0) return t("source.removeServerCarried", { goes })
  return goes
}

/** Removes the server for good, so it asks first, saying who it reaches. The ask stays while its write is out, and says why when the daemon refuses its
 * press, as while a client or a route is on the server. Each ask starts with no refusal: one an earlier ask was given is not said again. */
function RemoveServer({ source, server, disabled }: { source: SourceView; server: ServerView; disabled: boolean }) {
  const remove = useControl(actions.removeServer(source.id, server.id), "remove")
  const view = useView()
  const servers = useServerIndex()
  const reach = removalReach(view.data, servers, server.id)
  const [asked, setAsked] = useState(false)
  const [pressedAt, setPressedAt] = useState<number | null>(null)
  const landed = pressedAt !== null && remove.landings > pressedAt
  const removing = (isPending(remove.phase) && remove.way === "remove") || landed
  const refused = removing || pressedAt === null ? null : remove.refusal
  const ask = (open: boolean) => {
    if (removing) return
    setAsked(open)
    if (open) setPressedAt(null)
  }
  const press = () => {
    setPressedAt(remove.landings)
    remove.press(undefined, {
      what: server.label, precondition: { kind: "replace", revision: source.revision },
      /* Its ask says an in-use refusal, with whom, while it is open. */
      shows: (refusal) => refusal.reason === "inUse",
    })
  }
  return (
    <AlertDialog open={asked} onOpenChange={ask}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive mr-auto" disabled={disabled || removing}><Trash2Icon />{t("commit.remove")}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{t("source.removeServerTitle", { name: server.label })}</AlertDialogTitle>
          <AlertDialogDescription>{removalWords(source, reach)}</AlertDialogDescription>
          {/* A link followed leaves the ask, and the editor under it, for what it opens. */}
          {reach.pinned.length + reach.carried.length > 0 && <UsedBy uses={reach.pinned.length > 0 ? reach.pinned : reach.carried} onFollow={() => setAsked(false)} />}
        </AlertDialogHeader>
        {refused !== null && <FieldError>{refused.reason === "inUse" ? refused.message : refusalWords(refused)}</FieldError>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
          <BusyButton variant="destructive" busy={removing} data-control={actions.removeServer(source.id, server.id).control} onClick={press}>{t("commit.remove")}</BusyButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** One opening of a pasted server's Edit, from its row's pencil. Its text is read as it opens; Save gives the server what the field
 * says, and closes once it lands, and so does Remove, its row going with the server. */
export function EditServer({ source, server, from, onClose }: { source: SourceView; server: ServerView; from: HTMLElement | null; onClose: () => void }) {
  const f = useId()
  const { read, failed } = useServerText(source, server)
  const form = useForm(editForm(source, server, read))
  const control = useControl(actions.server(source.id, server.id))
  /* The control's landings when this opening began: a later one is its Save's or its Remove's. */
  const [landed] = useState(control.landings)
  const [way, setWay] = useState<ServerWay | null>(null)
  if (control.phase === "out" && control.way !== null && control.way !== way) setWay(control.way)
  const done = control.landings > landed ? way : null
  useEffect(() => {
    if (done === null) return
    form.discard()
    onClose()
  })
  const out = form.phase === "out"
  const saving = out && form.way === "save"
  const text = form.shown.text
  const problem = form.refusal !== null ? refusalWords(form.refusal) : null
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (form.unheard) field.current?.focus() }, [form.unheard])
  const canSave = form.dirty && !out && form.refusal === null && text !== null && text.trim() !== ""
  const save = () => {
    if (!canSave) return
    if (form.retries) form.retry()
    else form.press()
  }
  return (
    <FormDialog title={t("source.editServer")} description={server.label} described held={saving} from={from} dirty={form.dirty} kept={out || form.unheard} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <Field>
          {failed && <ReadFailed {...failed} place="row" />}
          {text === null ? (!failed && <span role="status" aria-label={t("server.loadingServer")}><Skeleton className="h-40 w-full rounded-md" /></span>) : (
            <InputGroup className="relative">
              <InputGroupTextarea ref={field} id={`${f}-text`} aria-label={t("server.label")} className="read-only:text-muted-foreground max-h-80 min-h-40 pr-10 font-mono" value={text} placeholder={t("source.pastedPlaceholder")} spellCheck={false}
                readOnly={out} aria-invalid={problem !== null || undefined} aria-describedby={problem !== null ? `${f}-error` : form.unheard ? `${f}-no-answer` : undefined}
                onChange={(e) => form.edit({ text: e.target.value })} />
              <PastedMark text={text} />
            </InputGroup>
          )}
          {problem !== null && <FieldError id={`${f}-error`}>{problem}</FieldError>}
          {problem === null && form.unheard && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={() => { field.current?.focus(); form.retry() }} />}
        </Field>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <RemoveServer source={source} server={server} disabled={out} />
          <DraftActions closes busy={saving} slow={form.slow} canSave={canSave} discardLabel={t("commit.cancel")} control={actions.server(source.id, server.id).control} onSave={save} />
        </div>
      </div>
    </FormDialog>
  )
}
