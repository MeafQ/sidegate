import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { Tip } from "@/components/card"
import { Button } from "@/components/ui/button"
import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** How long Copy says Copied. */
const COPIED_MS = 1500

/** If the page can't write to the clipboard, select exactly the text the user can copy by hand. */
function useCopy(text: string, field: RefObject<HTMLElement | null>) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null)
  useEffect(() => {
    if (said !== "copied") return
    const timer = setTimeout(() => setSaid(null), COPIED_MS)
    return () => clearTimeout(timer)
  }, [said])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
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
export function CopyAddress({ text, children }: { text: string; children: ReactNode }) {
  const field = useRef<HTMLSpanElement>(null)
  const { copy, copied, feedback } = useCopy(text, field)
  const label = t("copy.label", { what: text })
  return (
    <>
      <Tip lines={[{ words: feedback || t("copy.copy") }]}>
        <Button type="button" variant="ghost" aria-label={label} onClick={() => void copy()}
          className="relative -mx-1 h-auto min-h-7 min-w-0 justify-start justify-self-stretch border-0 px-1 text-left font-normal whitespace-normal @max-[17rem]/tile:justify-center pointer-coarse:h-auto pointer-coarse:min-h-10 pointer-coarse:px-1">
          <span ref={field} className={cn("min-w-0 wrap-anywhere select-all", copied && "opacity-0")}>{children}</span>
          {copied && (
            <span aria-hidden className="text-success @container/copy absolute inset-x-1 flex items-center gap-1 @max-[17rem]/tile:justify-center">
              <CheckIcon /><span className="whitespace-nowrap @max-[7rem]/copy:text-xs @max-[6rem]/copy:hidden">{feedback}</span>
            </span>
          )}
        </Button>
      </Tip>
      <span role="status" className="sr-only">{feedback}</span>
    </>
  )
}
