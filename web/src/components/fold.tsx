import type { ReactNode } from "react"
import { ChevronRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"

/** A section that stays out of the way until asked for. */
export function Fold({ label, open, disabled = false, onOpenChange, children }: { label: ReactNode; open: boolean; disabled?: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} disabled={disabled} className="flex flex-col gap-3">
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground -ml-2.5 w-fit max-w-full">
          <ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} aria-hidden />{label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}
