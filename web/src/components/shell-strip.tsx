import type { ReactNode, Ref } from "react"

/** A full-width in-flow strip under the top bar: connection state, a trial or a demo notice. */
export function ShellStrip({ ref, slot, icon, children, actions }: { ref?: Ref<HTMLDivElement>; slot?: string; icon: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <div ref={ref} role="status" data-slot={slot} className="bg-muted/50 text-muted-foreground flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-(--shell-x) py-1.5 text-xs/relaxed pointer-coarse:text-sm/relaxed">
      <span className="flex min-w-0 flex-[1_1_13rem] items-center gap-2">
        {icon}
        <span className="min-w-0 flex-1">{children}</span>
      </span>
      {actions && <span className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">{actions}</span>}
    </div>
  )
}
