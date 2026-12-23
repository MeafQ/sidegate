import type { ReactNode, Ref } from "react"

/** A full-width in-flow strip under the top bar: connection state or a demo notice. Its words wrap beside the actions, which stay on its one row. */
export function ShellStrip({ ref, slot, icon, children, actions }: { ref?: Ref<HTMLDivElement>; slot?: string; icon: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <div ref={ref} role="status" data-slot={slot} className="bg-muted/50 text-muted-foreground flex min-h-10 shrink-0 items-center gap-2 border-b px-(--shell-x) py-1.5 text-xs/relaxed">
      {icon}
      <span className="flex-1">{children}</span>
      {actions && <span className="flex min-w-0 items-center gap-2">{actions}</span>}
    </div>
  )
}
