import { t } from "@/lib/i18n"
import { cn } from "@/lib/utils"

/** A faint ring with a quarter of it drawn in full, both about the box's centre, so it turns without a wobble. */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg viewBox="0 0 24 24" fill="none" data-slot="spinner" role="status" aria-label={t("common.loading")} className={cn("size-4 animate-spin", className)} {...props}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" className="opacity-20" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

export { Spinner }
