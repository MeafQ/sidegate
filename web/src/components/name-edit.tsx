/* A name renamed in place: a page's heading, a pane's, a tile's label.
 *
 * Slots: at rest one button, [name] [pencil | spinner], or the pencil alone. While editing, [field] [✓] [×].
 * A duplicate during rename fits inside the field. Form errors and longer refusals go below.
 * Variant predicate: `as` is a heading (`h2`) or a tile's label (`span`); `lines` 1 truncates, 2 or 3 cut at a word with the
 * pencil after the last; `trigger` "pencil" draws the pencil alone, for a row whose name has a press of its own; `commit` "inline"
 * has the ✓ and ×, "form" (a new item, whose page has its own Create and Cancel) the × alone while the name is refused. The field is 18rem wide from `@row` of its nearest container, and fills its row below it.
 * Worst-case fit: at rest the name truncates or wraps and the pencil stays beside its last letter. The field holds 8rem unless
 * a narrow tile needs room for its buttons, takes 16px text under a finger so Safari doesn't zoom, and its ✓ and × reach
 * 44px apart from each other. Opening the field moves nothing: it is as tall as the name's line. */
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from "react"
import { CheckIcon, PencilIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useDialogDraft } from "@/components/form-dialog"
import { FieldError } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { focusLost } from "@/lib/focus"
import { cutToLines } from "@/lib/format"
import { t } from "@/lib/i18n"
import { REFUSAL_WORDS, refusalWords } from "@/lib/troubles"
import { useUnsaved } from "@/lib/use-write"
import type { Refusal } from "@/lib/write"
import { cn } from "@/lib/utils"

/** The reasons the daemon refuses a name for, which its field draws. */
export const NAME_REFUSALS: ReadonlySet<string> = new Set(["nameTaken", "nameMissing", "nameTooLong", "badName"])

/** Opens the field from outside it, as a taken name's Rename does. */
export type NameEditHandle = { readonly open: () => void }

type Size = "h2" | "span"

/** The name's line at rest and the field's, one height, so opening the field moves nothing; under a finger 28px, matching its ✓/×. */
const ROOT: Record<Size, string> = { h2: "text-sm pointer-coarse:text-base font-semibold", span: "font-medium" }
const LINE: Record<Size, string> = { h2: "min-h-7", span: "min-h-6 pointer-coarse:min-h-7" }
const FIELD: Record<Size, string> = {
  h2: "h-7",
  span: "h-6 pointer-coarse:h-7 @max-[17.5rem]/tile:min-w-0",
}
/** The name's button: the muted ground under the pointer past its words' inset, as a ghost button's, and a control's focus ring. While
 * another write is out it dims as a disabled button does, and while its own rename is out it spins. */
const TRIGGER = "group/name tap rounded-md px-1 text-left transition-colors outline-none not-aria-disabled:hover:bg-foreground/[0.06] dark:not-aria-disabled:hover:bg-muted/50 focus-visible:inset-ring focus-visible:inset-ring-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 aria-disabled:cursor-default aria-disabled:not-aria-busy:opacity-50"
const MARK = "text-muted-foreground size-3.5 shrink-0"
const PENCIL = "group-hover/name:text-foreground group-aria-disabled/name:group-hover/name:text-muted-foreground transition-colors"

/** A pencil's Enter held through the save it opened: its repeats land on the pencil once the field gives the keys back, and open
 * the field again unless they go no further. */
const heldEnter = (e: { key: string; repeat: boolean; preventDefault: () => void }) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** Its name holds the name it shows, what was sent while its rename is out. */
type Trigger = { shown: string; pending: boolean; waits: boolean; onOpen: () => void }

const triggerProps = ({ shown, pending, waits, onOpen }: Trigger) => ({
  type: "button" as const, "aria-label": t("nameEdit.rename", { name: shown }), title: shown,
  "aria-disabled": pending || waits || undefined, "aria-busy": pending || undefined,
  onClick: () => { if (!pending && !waits) onOpen() }, onKeyDown: heldEnter,
})

/** A name of up to `lines` lines, cut at a word to fit, with the pencil after its last letter. It is measured again whenever its
 * row resizes. */
function LongName({ lines, line, button, ...trigger }: Trigger & { lines: number; line: string; button: RefObject<HTMLButtonElement | null> }) {
  const { shown: name, pending } = trigger
  const text = useRef<HTMLSpanElement>(null)
  const pencil = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const [el, words, mark] = [button.current, text.current, pencil.current]
    if (!el || !words || !mark) return
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
    const measure = (t: string, bare = false) => {
      words.textContent = t
      mark.style.display = bare ? "none" : ""
      return Math.round(el.getBoundingClientRect().height / lineHeight)
    }
    const fit = () => {
      words.textContent = cutToLines(name, lines, measure)
      mark.style.display = ""
    }
    fit()
    const row = new ResizeObserver(fit)
    if (el.parentElement?.parentElement) row.observe(el.parentElement.parentElement)
    return () => row.disconnect()
  }, [name, lines, button])
  /* Its padding puts the first line on the 28px line beside it, and leaves the line count its height's. */
  return (
    <button ref={button} {...triggerProps(trigger)} className={cn(TRIGGER, line, "py-1 [overflow-wrap:anywhere]")}>
      <span ref={text} />
      {/* The mark's frame outlives the swap of pencil and spinner, so the name is measured and drawn while its rename is out. */}
      <span ref={pencil} className="ml-1.5">
        {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className={cn(MARK, "inline align-[-2px]")} />
          : <PencilIcon aria-hidden className={cn(MARK, PENCIL, "inline align-[-2px]")} />}
      </span>
    </button>
  )
}

/** The ✓ and × beside a name's field, or the × alone without `onSave`. A press on either keeps the focus in the field, so its blur
 * doesn't finish first, and Tab goes from the field to them and on: the naming is over once the keys leave the field and both. A
 * ✓ that can't save is disabled while the field stays open. */
function RenameButtons({ held, onSave, onCancel }: { held: boolean; onSave?: () => void; onCancel: () => void }) {
  const keep = (e: { preventDefault: () => void }) => e.preventDefault()
  return (
    <>
      {/* A disabled ✓ takes no pointer, so its frame keeps the press off the field's blur. */}
      {onSave && (
        <span className="inline-flex shrink-0" onPointerDown={keep}>
          <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground"
            aria-label={t("nameEdit.saveName")} title={t("commit.save")} disabled={held} onPointerDown={keep} onClick={onSave}><CheckIcon className="size-3.5" /></Button>
        </span>
      )}
      <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground shrink-0" aria-label={t("commit.cancel")} title={t("commit.cancel")}
        onPointerDown={keep} onClick={onCancel}><XIcon className="size-3.5" /></Button>
    </>
  )
}

/** A name edited in place: shown, or being named with the text typed over what it began as. */
type Naming = { readonly kind: "showing" } | { readonly kind: "naming"; readonly text: string; readonly from: string }
const SHOWING: Naming = { kind: "showing" }

/** The naming, which `finish` ends as it moves, before React draws it, so the blur that follows Enter or Esc finds it over; it
 * gives the text to keep, null for none, or undefined when the naming was over already. */
function useNaming(open: string | null) {
  const [naming, setNaming] = useState<Naming>(open === null ? SHOWING : { kind: "naming", text: open, from: open })
  /* The naming as last moved, for a handler that runs before React has drawn it. */
  const now = useRef(naming)
  const move = (next: Naming) => {
    now.current = next
    setNaming(next)
  }
  const finish = (keep: boolean): string | null | undefined => {
    const was = now.current
    if (was.kind !== "naming") return undefined
    move(SHOWING)
    return keep ? was.text : null
  }
  return {
    naming,
    start: (text: string, from = text) => move({ kind: "naming", text, from }),
    type: (text: string, from: string) => move({ kind: "naming", text, from: now.current.kind === "naming" ? now.current.from : from }),
    finish,
  }
}

export type NameEditProps = {
  shown: string
  /** What the field opens on, where it is another than `shown`: the name as stored, or empty for one that follows another's. */
  start?: string
  /** A name to fall back to when an empty override is saved. */
  placeholder?: string
  /** The most characters the daemon takes in this name. A name stored before that may be longer, and is refused once it is edited. */
  maxLength?: number
  refuse?: (text: string) => "nameTaken" | null
  /** The daemon's refusal of the name's write, which opens the field again on what was sent. */
  refusal?: Refusal | null
  /** Its own rename is out: the name shows what was sent and spins. */
  pending?: boolean
  /** Another write of its control is out: the name takes no press, and the field no Enter. */
  waits?: boolean
  as?: Size
  /** Monospace for filenames such as bundle names. */
  mono?: boolean
  lines?: 1 | 2 | 3
  /** A name just made, open to type over as it mounts. */
  autoOpen?: boolean
  commit?: "inline" | "form"
  /** What opens the field at rest: the name itself, or a pencil alone beside a name whose row draws it. */
  trigger?: "name" | "pencil"
  ref?: Ref<NameEditHandle>
  /** A name to save, trimmed and another than it opened on. `canDraw` says whether a refusal of it can open the field again, so
   * the write draws it there rather than as a toast. */
  onCommit: (name: string, canDraw: () => boolean) => void
  /** The text as typed, from the field's opening on, and null once it closes, after `onCommit`. */
  onDraft?: (text: string | null) => void
  onOpenChange?: (open: boolean) => void
}

/** Enter or ✓ saves a rename. Esc or × restores the old name. On blur an empty or unchanged rename closes,
 * while a changed draft stays open. A daemon refusal reopens the field on the submitted name. */
export function NameEdit({ shown, start, placeholder, maxLength, refuse, refusal = null, pending = false, waits = false, as = "h2", mono = false, lines = 1, autoOpen = false, commit = "inline", trigger: opens = "name", ref, onCommit, onDraft, onOpenChange }: NameEditProps) {
  const opening = start ?? shown
  const { naming, start: begin, type, finish: close } = useNaming(autoOpen ? opening : null)
  const field = useRef<HTMLInputElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  /* The field closed from its keys or its buttons, not by the focus leaving it, so the focus goes back to the name. */
  const refocus = useRef(false)
  const errorId = useId()
  const showing = naming.kind === "showing"
  /* What was last committed, which a refusal opens on, and the last refusal the reader has answered, by an edit, an opening or
   * Cancel. One from before the name came was drawn or said then. */
  const [sent, setSent] = useState("")
  const [answered, setAnswered] = useState(refusal)
  const served = showing && !pending && refusal !== null && refusal !== answered && NAME_REFUSALS.has(refusal.reason) ? refusal : null
  const text = naming.kind === "naming" ? naming.text : served !== null ? sent : null
  const editing = text !== null
  // Clearing a subscription override is a real edit. Other empty renames have nothing to save or discard.
  const missing = placeholder === undefined && text?.trim() === ""
  const emptyRename = commit === "inline" && missing
  const dirty = (naming.kind === "naming" && !emptyRename && naming.text !== naming.from) || served !== null
  useUnsaved(dirty)
  /* An inline name's draft outlives its field's blur, so a page that asks before a leave drops a draft hears it; a form's is its
   * form's own. */
  useDialogDraft(dirty && commit === "inline")
  /* Whether a refusal can have the field: the name is on the page and nothing is being typed there. */
  const free = useRef(false)
  useLayoutEffect(() => {
    free.current = showing
    return () => { free.current = false }
  }, [showing])
  const tooLong = text !== null && maxLength !== undefined && text.trim() !== opening.trim() && [...text.trim()].length > maxLength
  const local = text === null || emptyRename ? null : missing ? "nameMissing" : tooLong ? "nameTooLong" : refuse?.(text) ?? null
  const refused = local ? REFUSAL_WORDS[local] : served && refusalWords(served)
  const taken = commit === "inline" && (local ?? served?.reason) === "nameTaken"
  const held = emptyRename || refused !== null || waits

  /* Focused once its effects run, not as it mounts, so a closing sheet's focus trap, which ends in the same commit, can't take the
   * focus back. A refusal comes when it comes, so its field takes the keys only from nothing. */
  useEffect(() => { if (naming.kind === "naming") field.current?.focus() }, [naming.kind])
  useLayoutEffect(() => { if (served !== null && focusLost()) field.current?.focus() }, [served])
  useEffect(() => {
    if (!editing && refocus.current) trigger.current?.focus()
    refocus.current = false
  }, [editing])

  const open = () => {
    setAnswered(refusal)
    begin(opening)
    onOpenChange?.(true)
    onDraft?.(opening)
  }
  useImperativeHandle(ref, () => ({ open: () => { if (!pending && !waits) open() } }))
  const typed = (next: string) => {
    setAnswered(refusal)
    if (showing) onOpenChange?.(true)
    type(next, opening)
    onDraft?.(next)
  }
  const finish = (keep: boolean, back = false) => {
    if (keep && held) return
    /* Set only, since the blur that follows the field's close finishes again. */
    if (back) refocus.current = true
    setAnswered(refusal)
    const kept = close(keep)
    /* A daemon's refusal drawn with nothing typed over it is no naming to close, yet its Cancel ends it for the page too. */
    if (kept === undefined) {
      if (served !== null) onOpenChange?.(false)
      return
    }
    const trimmed = kept?.trim()
    if (trimmed !== undefined && trimmed !== opening.trim()) {
      setSent(trimmed)
      onCommit(trimmed, () => free.current)
    }
    onOpenChange?.(false)
    onDraft?.(null)
  }

  const left = () => {
    if (commit === "form") finish(true)
    else if (served === null && (emptyRename || text?.trim() === opening.trim())) finish(false)
  }

  const Root = as
  if (!editing) {
    const props = { shown, pending, waits, onOpen: open }
    if (opens === "pencil") {
      return (
        <Root data-slot="name-edit" className={cn("inline-flex shrink-0 items-center", LINE[as])}>
          <button ref={trigger} {...triggerProps(props)} title={undefined}
            className={cn(TRIGGER, "inline-flex size-6 shrink-0 items-center justify-center px-0 pointer-coarse:after:-inset-x-1")}>
            {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className={MARK} /> : <PencilIcon aria-hidden className={cn(MARK, PENCIL)} />}
          </button>
        </Root>
      )
    }
    return (
      <Root data-slot="name-edit" aria-label={as === "h2" ? shown : undefined} className={cn("-mx-1 min-w-0 max-w-[calc(100%+0.5rem)]", ROOT[as])}>
        {lines > 1 ? <LongName {...props} button={trigger} lines={lines} line={LINE[as]} /> : (
          <button ref={trigger} {...triggerProps(props)} className={cn(TRIGGER, LINE[as], "inline-flex max-w-full min-w-0 items-center gap-1.5")}>
            <span className={cn("min-w-0 truncate", mono && "font-mono")}>{shown}</span>
            {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className={MARK} /> : <PencilIcon aria-hidden className={cn(MARK, PENCIL)} />}
          </button>
        )}
      </Root>
    )
  }
  return (
    <span data-slot="name-edit" data-editing="" className="flex w-72 max-w-full min-w-0 flex-col gap-1 @max-row:w-full @max-row:flex-1">
      <span data-slot="name-edit-row" className="flex min-w-0 items-center gap-1 pointer-coarse:gap-2"
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) left() }}
        onKeyDown={(e) => {
          /* Esc from the field or its buttons cancels the naming alone, never a layer or pane around it. */
          if (e.key !== "Escape") return
          e.preventDefault()
          e.stopPropagation()
          finish(false, true)
        }}>
        <InputGroup className={cn("min-w-32 flex-1", FIELD[as])}>
          <InputGroupInput ref={field} data-inline aria-label={t("nameEdit.nameOf", { name: shown })}
            className={cn("px-1.5", ROOT[as], mono && "font-mono")} value={text} maxLength={maxLength}
            placeholder={placeholder ?? (commit === "inline" ? t("nameEdit.name") : undefined)}
            aria-invalid={refused !== null || undefined} aria-describedby={refused !== null ? errorId : undefined}
            onFocus={(e) => e.target.select()} onChange={(e) => typed(e.target.value)}
            onKeyDown={(e) => {
              /* The Enter's own press goes no further, or it would land on the name that has the focus back by then. */
              if (e.key === "Enter") { e.preventDefault(); finish(true, true) }
            }} />
          {taken && (
            <InputGroupAddon align="inline-end" className="shrink-0 py-0 whitespace-nowrap">
              <FieldError id={errorId}>
                <span aria-hidden>{t("nameEdit.taken")}</span>
                <span className="sr-only">{refused}</span>
              </FieldError>
            </InputGroupAddon>
          )}
        </InputGroup>
        {(commit === "inline" || refused !== null) && <RenameButtons held={held} onSave={commit === "inline" ? () => finish(true, true) : undefined} onCancel={() => finish(false, true)} />}
      </span>
      {!taken && refused !== null && <FieldError id={errorId}>{refused}</FieldError>}
    </span>
  )
}
