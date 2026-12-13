/* The fields and action row shared by Add connection's four dialogs. */
import { useId, type ReactNode } from "react"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { DraftActions } from "@/components/commit"
import { ExitMenu } from "@/components/exit-menu"
import type { Read } from "@/components/page"
import { t } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type Exit, type ServerView, type View } from "@/lib/schema"
import { isNameTaken } from "@/lib/slots"
import { nameInUse, nameTooLongWords, requiredWords } from "@/lib/troubles"

/** One labelled field of the dialog, with its error under it. */
export function Labelled({ id, label, error, about, children }: { id: string; label: string; error: string | null; about?: string; children: ReactNode }) {
  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children}
      {about !== undefined && error === null && <FieldDescription id={`${id}-about`}>{about}</FieldDescription>}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** The fields' wiring to their errors, for a screen reader. */
export const described = (id: string, error: string | null, about = false) => ({
  "aria-invalid": error !== null || undefined,
  "aria-describedby": error !== null ? `${id}-error` : about ? `${id}-about` : undefined,
})

export type ConnectionDialogProps = { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onClose: () => void }

type ExitProps = Omit<ConnectionDialogProps, "onClose"> & {
  exit: Exit | null
  onExit: (exit: Exit) => void
  busy: boolean
}

export function ConnectionExit({ view, servers, list, exit, onExit, busy, exclude }: ExitProps & { exclude?: (exit: Exit) => boolean }) {
  return (
    <Field className="gap-1.5">
      <FieldLabel asChild><span>{t("listener.exit")}</span></FieldLabel>
      <ExitMenu value={exit} onChange={onExit} allowRoute exclude={exclude} routes={view.routes} lists={view.lists} slots={view.slots} busy={busy}
        groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={t("listener.exit")} className="w-full" />
    </Field>
  )
}

export function connectionNameError(name: string, view: View): string | null {
  if (!name.trim()) return requiredWords()
  if (name.length > MAX_NAME_LENGTH) return nameTooLongWords()
  return isNameTaken(name, view) ? nameInUse() : null
}

export function ConnectionFields({ name, error, onName, ...exit }: ExitProps & {
  name: string; error: string | null; onName: (name: string) => void
}) {
  const id = useId()
  return (
    <div className="grid grid-cols-1 gap-3 @min-[34rem]/field-group:grid-cols-2">
      <Labelled id={id} label={t("server.col.name")} error={error}>
        <Input id={id} maxLength={MAX_NAME_LENGTH} value={name} readOnly={exit.busy} {...described(id, error)}
          onFocus={(e) => e.target.select()} onChange={(e) => onName(e.target.value)} />
      </Labelled>
      <ConnectionExit {...exit} />
    </div>
  )
}

export function ConnectionActions({ busy, slow, canSave, onSave, editing = false }: {
  busy: boolean; slow: boolean; canSave: boolean; onSave: () => void; editing?: boolean
}) {
  return (
    <DraftActions closes busy={busy} slow={slow} canSave={canSave} onSave={onSave}
      discardLabel={t("commit.cancel")} saveLabel={editing ? undefined : t("commit.create")}
      className="bg-popover sticky -bottom-4 z-10 -mx-4 -mb-4 flex-wrap justify-end border-t px-4 py-3" />
  )
}
