import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { CheckIcon, PencilIcon, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FieldError } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { cutToLines } from "@/lib/format"
import { useUnsaved } from "@/lib/use-write"

/** A name of up to `lines` lines, cut to fit, with the pencil after its last letter. It is measured again whenever its row resizes. */
function LongName({ name, lines, pending, waits, button, onRename }: { name: string; lines: number; pending: boolean; waits: boolean; button: RefObject<HTMLButtonElement | null>; onRename: () => void }) {
  const text = useRef<HTMLSpanElement>(null)
  const pencil = useRef<SVGSVGElement>(null)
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
  return (
    <h2 className="min-w-0 text-sm font-semibold">
      <button ref={button} type="button" aria-label={`Rename ${name}`} aria-disabled={pending || waits || undefined} aria-busy={pending || undefined}
        className="focus-visible:ring-ring rounded-md text-left [overflow-wrap:anywhere] outline-none focus-visible:ring-2 aria-disabled:cursor-default" onClick={() => { if (!pending && !waits) onRename() }} onKeyDown={heldEnter}>
        <span ref={text} />
        {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground ml-1.5 inline size-3.5 align-[-2px]" />
          : <PencilIcon ref={pencil} aria-hidden className="text-muted-foreground ml-1.5 inline size-3.5 align-[-2px]" />}
      </button>
    </h2>
  )
}

/** A pencil's Enter held through the save it opened: its repeats land on the pencil once the field gives the keys back, and open
 * the field again unless they go no further. */
const heldEnter = (e: { key: string; repeat: boolean; preventDefault: () => void }) => { if (e.key === "Enter" && e.repeat) e.preventDefault() }

/** What a name field says of an empty name where nothing stands in for one. */
export const NAME_REQUIRED = "A name is required."

/** The ✓ and × beside a name's field, or the × alone without `onSave`. A press on either keeps the focus in the field, so its blur
 * doesn't finish first, and Tab goes from the field to them and on: the naming is over once the keys leave the field and both. A ✓ that can't save, its name refused, is disabled while the field stays open. On a phone each is 40px to a
 * finger and takes only the field's 24px of the line, so the line keeps its height. */
export function RenameButtons({ refused, onSave, onCancel }: { refused: boolean; onSave?: () => void; onCancel: () => void }) {
  const keep = (e: { preventDefault: () => void }) => e.preventDefault()
  return (
    <>
      {/* A disabled ✓ takes no pointer, so its frame keeps the press off the field's blur. */}
      {onSave && (
        <span className="inline-flex shrink-0 max-sm:-my-2" onPointerDown={keep}>
          <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground"
            aria-label="Save name" title="Save" disabled={refused} onPointerDown={keep} onClick={onSave}><CheckIcon className="size-3.5" /></Button>
        </span>
      )}
      <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-foreground shrink-0 max-sm:-my-2" aria-label="Cancel" title="Cancel"
        onPointerDown={keep} onClick={onCancel}><XIcon className="size-3.5" /></Button>
    </>
  )
}

/** A name edited in place: shown, or being named with the text typed over what it began as. */
type Naming = { readonly kind: "showing" } | { readonly kind: "naming"; readonly text: string; readonly from: string }
const SHOWING: Naming = { kind: "showing" }

/** A name edited in place. `finish` ends the naming as it moves, before React draws it, so the blur that follows Enter or Esc
 * finds it over; it gives the text to keep, null for none, or undefined when the naming was over already. `start` opens on a text,
 * over the name it is typed over where that is another. */
export function useNaming(open: string | null) {
  const [naming, setNaming] = useState<Naming>(open === null ? SHOWING : { kind: "naming", text: open, from: open })
  /* The naming as last moved, for a handler that runs before React has drawn it. */
  const now = useRef(naming)
  const move = (next: Naming) => {
    now.current = next
    setNaming(next)
  }
  useUnsaved(naming.kind === "naming" && naming.text !== naming.from)
  const finish = (keep: boolean): string | null | undefined => {
    const was = now.current
    if (was.kind !== "naming") return undefined
    move(SHOWING)
    return keep ? was.text : null
  }
  return { naming, start: (text: string, from = text) => move({ kind: "naming", text, from }), type: (text: string) => move({ kind: "naming", text, from: now.current.kind === "naming" ? now.current.from : text }), finish }
}

/** A heading renamed in place by its pencil, as a single control: the text is its own while the field is open, and Enter or
 * leaving the field gives it to `onFinish`, Esc gives null. With `lines`, the name wraps to that many lines before it is cut, and
 * a click on it renames. While the rename is out (`pending`) the name shows what was sent and the spinner stands in the
 * pencil's place. While another write of its control is out (`waits`) the pencil takes no press and doesn't spin. A name the
 * page refuses (`refuse`) keeps the field open, ringed, with the reason under it: Enter and leaving the field don't take it, and
 * Cancel, as Esc does, puts the old name back. An empty name is refused so too, unless a `placeholder` says what an empty one
 * stands for. Beside the field its ✓ saves as Enter does and its × cancels, for a hand with no keys; a new item's name
 * (`startNaming`) has its page's own Save and Cancel, so its field has only the refused name's ×. `onDraft` hears the text as
 * it is typed, from the pencil's press on, and null once the field closes, after `onFinish`. Closed from its keys or its buttons,
 * the field gives the focus back to the name's pencil, which stays a stop while its rename is out, so the keys stay where they
 * were. */
export function NameEdit({ shown, start, placeholder, refuse, pending = false, waits = false, startNaming = false, lines, onFinish, onDraft }: {
  shown: string; start: string; placeholder?: string; refuse?: (text: string) => string | null; pending?: boolean; waits?: boolean; startNaming?: boolean; lines?: number
  onFinish: (name: string | null) => void
  onDraft?: (text: string | null) => void
}) {
  const { naming, start: begin, type, finish: close } = useNaming(startNaming ? start : null)
  /* Focused once its effects run, not as it mounts, so a closing sheet's focus trap, which ends in the same commit, can't take
   * the focus back. */
  const field = useRef<HTMLInputElement>(null)
  const pencil = useRef<HTMLButtonElement>(null)
  /* The field closed from its keys or its ×, not by the focus leaving it, so the focus goes back to the pencil. */
  const refocus = useRef(false)
  const open = naming.kind === "naming"
  useEffect(() => {
    if (open) field.current?.focus()
    else if (refocus.current) pencil.current?.focus()
    refocus.current = false
  }, [open])
  const errorId = useId()
  const refused = naming.kind !== "naming" ? null
    : placeholder === undefined && naming.text.trim() === "" ? NAME_REQUIRED : refuse?.(naming.text) ?? null
  const finish = (keep: boolean, back = false) => {
    if (keep && refused !== null) return
    /* Set only, since the blur that follows the field's close finishes again. */
    if (back) refocus.current = true
    const named = close(keep)
    if (named === undefined) return
    onFinish(named)
    onDraft?.(null)
  }
  const rename = () => {
    begin(start)
    onDraft?.(start)
  }
  if (naming.kind === "showing" && lines) return <LongName name={shown} lines={lines} pending={pending} waits={waits} button={pencil} onRename={rename} />
  /* The pencil is an icon button as a tile's is, 28px and 40px on a phone, and takes only the line its ✓ and × take, so opening the
   * field moves nothing. */
  if (naming.kind === "showing") {
    return (
      <>
        <h2 className="truncate text-sm font-semibold">{shown}</h2>
        <Button ref={pencil} size="icon" variant="ghost" className="text-muted-foreground hover:text-foreground aria-disabled:hover:text-muted-foreground -my-1 shrink-0 max-sm:-my-2 aria-disabled:cursor-default aria-disabled:hover:bg-transparent aria-disabled:not-aria-busy:opacity-50" aria-label={`Rename ${shown}`} title="Rename"
          aria-disabled={pending || waits || undefined} aria-busy={pending || undefined} onClick={() => { if (!pending && !waits) rename() }} onKeyDown={heldEnter}>
          {pending ? <Spinner role={undefined} aria-label={undefined} aria-hidden /> : <PencilIcon />}
        </Button>
      </>
    )
  }
  return (
    <span className="flex min-w-0 flex-col gap-1 max-sm:flex-1">
      <span className="flex min-w-0 items-center gap-1" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) finish(true) }}>
        <Input ref={field} data-inline aria-label={`Name of ${shown}`} className="h-6 w-48 min-w-0 px-1.5 text-sm font-semibold max-sm:w-auto max-sm:min-w-[8rem] max-sm:flex-1" value={naming.text} placeholder={placeholder}
          aria-invalid={refused !== null || undefined} aria-describedby={refused !== null ? errorId : undefined}
          onFocus={(e) => e.target.select()} onChange={(e) => { type(e.target.value); onDraft?.(e.target.value) }}
          onKeyDown={(e) => {
            /* The Enter's own press goes no further, or it would land on the pencil that has the focus back by then. */
            if (e.key === "Enter") { e.preventDefault(); finish(true, true) }
            if (e.key === "Escape") finish(false, true)
          }} />
        {(!startNaming || refused !== null) && <RenameButtons refused={refused !== null} onSave={startNaming ? undefined : () => finish(true, true)} onCancel={() => finish(false, true)} />}
      </span>
      {refused !== null && <FieldError id={errorId}>{refused}</FieldError>}
    </span>
  )
}
