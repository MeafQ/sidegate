import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { Button } from "@/components/ui/button"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** How long Copy says Copied or shows a copy failure. */
const COPIED_MS = 1500
const FAILED_MS = 3500

/** Synchronous fallback for non-secure HTTP LAN origins where `navigator.clipboard` is unavailable. */
function copyLegacy(text: string): boolean {
  const area = document.createElement("textarea")
  area.value = text
  area.setAttribute("readonly", "")
  area.style.cssText = "position:fixed;inset:0;opacity:0;pointer-events:none"
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const host = active?.closest("[data-radix-popper-content-wrapper], [role='dialog']") ?? document.body
  host.append(area)
  area.select()
  area.setSelectionRange(0, text.length)
  let ok = false
  try { ok = document.execCommand("copy") } finally {
    area.remove()
    active?.focus({ preventScroll: true })
  }
  return ok
}

/** If the page can't write to the clipboard, select exactly the text the user can copy by hand. */
function useCopy(text: string, field: RefObject<HTMLElement | null>) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null)
  useEffect(() => {
    if (said === null) return
    const timer = setTimeout(() => setSaid(null), said === "copied" ? COPIED_MS : FAILED_MS)
    return () => clearTimeout(timer)
  }, [said])
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else if (!copyLegacy(text)) {
        throw new Error("copy failed")
      }
      setSaid("copied")
    } catch {
      setSaid("failed")
      if (field.current) window.getSelection()?.selectAllChildren(field.current)
    }
  }
  const feedback = said === "copied" ? t("copy.copied") : said === "failed" ? t("copy.failed") : ""
  return { copy, copied: said === "copied", feedback }
}

/** Compact icon-only copy action immediately beside a selectable value: always visible in quiet muted ink (lifting on hover/focus),
 * switching to a green check for 1.5 s on copy. */
export function CopyIconButton({ text, label, field, className }: { text: string; label: string; field: RefObject<HTMLElement | null>; className?: string }) {
  const { copy, copied, feedback } = useCopy(text, field)
  return (
    <>
      <Tip lines={[{ words: feedback || t("copy.copy") }]}>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          onClick={() => void copy()}
          className={cn("text-muted-foreground hover:text-foreground -my-1 size-6 shrink-0", className)}
        >
          {copied ? <CheckIcon className="text-success size-3.5" /> : <CopyIcon className="size-3.5" />}
        </Button>
      </Tip>
      <span role="status" className="sr-only">{feedback}</span>
    </>
  )
}

/** The listening address is its own copy action. Keep its dimensions during feedback. */
export function CopyAddress({ text, className, children }: { text: string; className?: string; children: ReactNode }) {
  const field = useRef<HTMLSpanElement>(null)
  const { copy, copied, feedback } = useCopy(text, field)
  const label = t("copy.label", { what: text })
  return (
    <>
      <Tip lines={[{ words: feedback || t("copy.copy") }]} align="start">
        <Button type="button" variant="ghost" aria-label={label} onClick={() => void copy()}
          className={cn("relative -mx-1 h-auto min-h-7 min-w-0 justify-start justify-self-stretch border-0 px-1 text-left font-normal whitespace-normal @max-[17rem]/tile:justify-center pointer-coarse:h-auto pointer-coarse:px-1", className)}>
          <span ref={field} className={cn("min-w-0 wrap-anywhere select-all", copied && "opacity-0")}>{children}</span>
          {copied && (
            <span aria-hidden className="text-success @container/copy absolute inset-x-1 flex items-center gap-1 @max-[17rem]/tile:justify-center">
              <CheckIcon /><span className="whitespace-nowrap pointer-coarse:@max-[7rem]/copy:text-2xs @max-[6rem]/copy:hidden">{feedback}</span>
            </span>
          )}
        </Button>
      </Tip>
      <span role="status" className="sr-only">{feedback}</span>
    </>
  )
}
