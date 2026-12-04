/* A pasted source's servers a few at a time: Add servers, which pastes more onto the source, and one server's Edit, which gives it
 * new text under its own id, with its Remove. Each opens in a `FormDialog`; the whole paste is the source's Settings.
 *
 * Slots: Add servers' [pasted text, its mark] [refusal or no answer] [Cancel · Add]; Edit server's [its text, read as it opens]
 * [refusal or no answer] [Remove ··· Cancel · Save], and Remove's ask over it.
 * Variant predicate: Edit's text is Pending until read, and a read that failed is its Retry in its place; Remove refused while a
 * client or route is on the server says so in its ask, which stays.
 * Worst-case fit: the text scrolls inside the field, 20rem tall at most; on a phone the footer wraps, Remove first. */
import { useEffect, useId, useRef, useState } from "react"
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError } from "@/components/ui/field"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { BusyButton, DraftActions, NoAnswerRetry } from "@/components/commit"
import { FormDialog } from "@/components/form-dialog"
import { failureOf, ReadFailed, useRead } from "@/components/page"
import { TextMark } from "@/components/source-details"
import { actions, type ServerWay } from "@/lib/api"
import { counted } from "@/lib/format"
import { serverTextRead, useView } from "@/lib/queries"
import type { Exit, ServerView, SourceView, View } from "@/lib/schema"
import { listed } from "@/lib/slots"
import { readSourceText } from "@/lib/source-text"
import { refusalWords } from "@/lib/troubles"
import { isPending, noAnswer, useControl, useForm } from "@/lib/use-write"
import type { Form } from "@/lib/write"
import { cn } from "@/lib/utils"

const PLACEHOLDER = "vless://…\nhysteria2://…\nor Xray / sing-box / Clash JSON"

/** Pasted text's mark in its field's corner: the links it counts, or that it is text. */
function PastedMark({ text }: { text: string }) {
  const typed = readSourceText(text)
  if (typed.kind === "empty") return null
  const links = typed.kind === "pasted" ? typed.links : null
  return <TextMark kind="pasted" label={links === null ? "Pasted text" : counted(links, "link")} count={links} />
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
    resentWhy: "changed since this Add",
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
    <FormDialog title="Add servers" description={source.name} described held={out} dirty={form.dirty} kept={out || unanswered} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <Field>
          <InputGroup className="relative">
            <InputGroupTextarea ref={field} id={`${f}-text`} aria-label="Servers" className={cn("read-only:text-muted-foreground max-h-80 min-h-32 pr-10 font-mono", text !== "" && "min-h-0")} value={text}
              placeholder={PLACEHOLDER} spellCheck={false} readOnly={out} aria-invalid={problem !== null || undefined}
              aria-describedby={problem !== null ? `${f}-error` : unanswered ? `${f}-no-answer` : undefined}
              onChange={(e) => form.edit({ text: e.target.value })} />
            <PastedMark text={text} />
          </InputGroup>
          {problem !== null && <FieldError id={`${f}-error`}>{problem}</FieldError>}
          {problem === null && unanswered && <NoAnswerRetry id={`${f}-no-answer`} status={form.failedWith} onRetry={() => { field.current?.focus(); form.retry() }} />}
        </Field>
        <DraftActions closes busy={out} slow={form.slow} canSave={canAdd} discardLabel="Cancel" saveLabel="Add" control={actions.addServers(source.id).control} onSave={add} className="justify-end" />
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
  const button = <Button variant="outline" className="shrink-0" onClick={open}><PlusIcon />Add server</Button>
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
    resentWhy: "changed since this Save",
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

/** Who the server's removal reaches: the slots and routes that name it as their Exit, which keep the daemon from removing it, and
 * otherwise the slots whose traffic it carries now through a group or a source, which switch to another of its servers. */
function removalReach(view: View | undefined, id: ServerView["id"]): { pinned: string[]; carried: string[] } {
  if (!view) return { pinned: [], carried: [] }
  const names = (exit: Exit | undefined) => exit?.kind === "server" && exit.server === id
  const pinned = new Set([
    ...view.slots.filter((s) => names(s.exit) || names(s.revert?.exit) || s.rules.some((r) => names(r.exit))).map((s) => s.name),
    ...view.routes.filter((r) => names(r.default) || r.rules.some((rule) => names(rule.exit))).map((r) => r.name),
  ])
  const carried = view.slots.filter((s) => s.appliedServer === id || s.rules.some((r) => r.appliedServer === id)).map((s) => s.name).filter((n) => !pinned.has(n))
  return { pinned: [...pinned], carried }
}

/** What Remove's ask says will happen, past the link and credentials going. */
function removalWords(source: SourceView, reach: ReturnType<typeof removalReach>): string {
  const goes = `Its link and credentials go from ${source.name}.`
  if (reach.pinned.length > 0) return `${goes} Directly used by ${listed(reach.pinned)}.`
  if (reach.carried.length > 0) return `${goes} ${listed(reach.carried)} will switch to another server.`
  return goes
}

/** Removes the server for good, so it asks first, saying who it reaches. The ask stays while its write is out, and says why when the daemon refuses its
 * press, as while a client or a route is on the server. Each ask starts with no refusal: one an earlier ask was given is not said again. */
function RemoveServer({ source, server, disabled }: { source: SourceView; server: ServerView; disabled: boolean }) {
  const remove = useControl(actions.removeServer(source.id, server.id), "remove")
  const view = useView()
  const [asked, setAsked] = useState(false)
  const [pressed, setPressed] = useState(false)
  const removing = isPending(remove.phase) && remove.way === "remove"
  const refused = removing || !pressed ? null : remove.refusal
  const ask = (open: boolean) => {
    if (removing) return
    setAsked(open)
    if (open) setPressed(false)
  }
  const press = () => {
    setPressed(true)
    remove.press(undefined, {
      what: server.label, precondition: { kind: "replace", revision: source.revision },
      /* Its ask says an in-use refusal, with whom, while it is open. */
      shows: (refusal) => refusal.reason === "inUse",
    })
  }
  return (
    <AlertDialog open={asked} onOpenChange={ask}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive mr-auto" disabled={disabled || removing}><Trash2Icon />Remove</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">Remove {server.label}?</AlertDialogTitle>
          <AlertDialogDescription>{removalWords(source, removalReach(view.data, server.id))}</AlertDialogDescription>
        </AlertDialogHeader>
        {refused !== null && <FieldError>{refused.reason === "inUse" ? refused.message : refusalWords(refused)}</FieldError>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
          <BusyButton variant="destructive" busy={removing} data-control={actions.removeServer(source.id, server.id).control} onClick={press}>Remove</BusyButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** One opening of a pasted server's Edit. Its text is read as it opens; Save gives the server what the field says, and closes once
 * it lands, as Remove closes the server's details. */
function EditServer({ source, server, onClose, onRemoved }: { source: SourceView; server: ServerView; onClose: () => void; onRemoved: () => void }) {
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
    if (done === "remove") onRemoved()
    else onClose()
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
    <FormDialog title="Edit server" description={server.label} described held={saving} dirty={form.dirty} kept={out || form.unheard} onClose={() => { form.discard(); onClose() }}>
      <div className="flex flex-col gap-4">
        <Field>
          {failed && <ReadFailed {...failed} place="row" />}
          {text === null ? (!failed && <span role="status" aria-label="Loading server…"><Skeleton className="h-40 w-full rounded-md" /></span>) : (
            <InputGroup className="relative">
              <InputGroupTextarea ref={field} id={`${f}-text`} aria-label="Server" className="read-only:text-muted-foreground max-h-80 min-h-40 pr-10 font-mono" value={text} placeholder={PLACEHOLDER} spellCheck={false}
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
          <DraftActions closes busy={saving} slow={form.slow} canSave={canSave} discardLabel="Cancel" control={actions.server(source.id, server.id).control} onSave={save} />
        </div>
      </div>
    </FormDialog>
  )
}

/** A pasted server's Edit, beside its Test in its details: the button, and the dialog it opens. Removed, the details close too. */
export function EditServerButton({ source, server, onRemoved }: { source: SourceView; server: ServerView; onRemoved: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}><PencilIcon />Edit</Button>
      {open && <EditServer source={source} server={server} onClose={() => setOpen(false)} onRemoved={onRemoved} />}
    </>
  )
}
