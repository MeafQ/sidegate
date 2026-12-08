"use client"

import * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"

function Switch({
  className,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border border-muted-foreground transition-colors outline-none tap not-pointer-coarse:after:absolute not-pointer-coarse:after:-inset-x-2 not-pointer-coarse:after:-inset-y-1.5 pointer-coarse:after:-inset-x-2 data-[state=unchecked]:bg-input/80 dark:data-[state=unchecked]:bg-input/50 data-[state=checked]:border-primary data-[state=checked]:bg-primary focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-default",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block size-3 translate-x-0.5 rounded-full bg-muted-foreground transition-transform data-[state=checked]:translate-x-3 data-[state=checked]:bg-primary-foreground"
        )}
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
