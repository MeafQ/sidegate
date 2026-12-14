/* Confirmation dialog header icon (`DialogMedia`) and quiet multi-row summary (`Manifest` + `ManifestRow`) for dialogs with
 * genuinely structured facts or multiple affected items (trial gateway/return, source servers + removed groups).
 *
 * Slots: `DialogMedia` [32px tinted icon tile]; `Manifest` [divided rows]; `ManifestRow` [left][right].
 * Worst-case fit: rows truncate long names cleanly while tabular values stay whole. */
import { Fragment, type ReactNode } from "react"
import { AlertDialogMedia } from "@/components/ui/alert-dialog"
import { t, tRaw, type MessageKey } from "@/lib/i18n"
import { cn } from "@/lib/utils"

export type DialogMediaTone = "bad" | "warn" | "brand" | "calm"

const MEDIA_TONE: Record<DialogMediaTone, string> = {
  bad: "bg-destructive/10 text-destructive",
  warn: "bg-warning/10 text-warning",
  brand: "bg-brand/12 text-brand",
  calm: "bg-muted text-muted-foreground",
}

/** Inline highlighted fact inside a muted `AlertDialogDescription` (an endpoint, gateway name, version, IP, or count). */
export function Em({ children, ltr = false }: { children: ReactNode; ltr?: boolean }) {
  return ltr
    ? <bdi dir="ltr" className="text-foreground font-medium tabular-nums">{children}</bdi>
    : <strong className="text-foreground font-medium">{children}</strong>
}

/** Renders a localized template with React-node placeholder values (such as `<Em>`) while keeping surrounding copy muted. */
export function rich(key: MessageKey, params: Record<string, ReactNode>): ReactNode {
  return tRaw(key).split(/(\{\w+\})/g).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part)
    if (m && m[1] !== undefined && m[1] in params) return <Fragment key={i}>{params[m[1]]}</Fragment>
    return part
  })
}

/** Joins React nodes with the active locale's list separator ("a, b and c"). */
export function listedNodes(items: readonly ReactNode[]): ReactNode {
  const and = t("format.and")
  return items.map((item, i) => (
    <Fragment key={i}>
      {i > 0 && (i === items.length - 1 ? and : ", ")}
      {item}
    </Fragment>
  ))
}

/** Joins emphasized string facts with the active locale's list separator ("a, b and c"). */
export const listedEm = (items: readonly string[]): ReactNode => listedNodes(items.map((item) => <Em key={item}>{item}</Em>))

/** The 32px tinted icon tile in an AlertDialogHeader, matching shadcn's AlertDialogMedia slot. */
export function DialogMedia({ tone, children, className }: { tone: DialogMediaTone; children: ReactNode; className?: string }) {
  return (
    <AlertDialogMedia data-tone={tone} className={cn(MEDIA_TONE[tone], className)}>
      {children}
    </AlertDialogMedia>
  )
}

/** A compact bordered summary panel inside a dialog for structured multi-row facts or items. */
export function Manifest({ children, className, slot = "manifest" }: { children: ReactNode; className?: string; slot?: string }) {
  return (
    <div data-slot={slot} className={cn("divide-y overflow-hidden rounded-lg border bg-muted/25 text-xs tabular-nums", className)}>
      {children}
    </div>
  )
}

/** One row inside `Manifest`: an item + quiet label (default, truncating the left) or a key/value fact (`fact`, keeping the key whole and truncating the right). */
export function ManifestRow({ left, right, fact = false, className }: {
  left: ReactNode; right?: ReactNode; fact?: boolean; className?: string
}) {
  return (
    <div data-slot="manifest-row" className={cn("flex items-center justify-between gap-3 px-3 py-2", className)}>
      <span className={cn("flex items-center gap-2", fact ? "text-muted-foreground shrink-0" : "min-w-0")}>{left}</span>
      {right !== undefined && <span className={cn("flex items-center gap-1.5", fact ? "min-w-0 justify-end" : "shrink-0")}>{right}</span>}
    </div>
  )
}
