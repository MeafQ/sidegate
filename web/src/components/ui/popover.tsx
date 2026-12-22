import * as React from "react"
import { FloatingAnchor, FloatingRoot, useCloseAutoFocus } from "@/components/ui/floating"
import { cn } from "@/lib/utils"
import { Popover as PopoverPrimitive } from "radix-ui"
import { heldUnderToast } from "@/components/ui/sonner"

function Popover({
  open, defaultOpen, onOpenChange, ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return (
    <FloatingRoot open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      {(state) => <PopoverPrimitive.Root data-slot="popover" {...props} {...state} />}
    </FloatingRoot>
  )
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <FloatingAnchor><PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} /></FloatingAnchor>
}

/** A popover is a dialog, so it has a name: what its trigger says it opens. */
function PopoverContent({
  onCloseAutoFocus,
  className,
  align = "center",
  sideOffset = 4,
  collisionPadding = 16,
  onInteractOutside,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { "aria-label": string }) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        onCloseAutoFocus={useCloseAutoFocus(onCloseAutoFocus)}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 flex max-h-(--radix-popover-content-available-height) w-72 max-w-[calc(100vw-2rem)] origin-(--radix-popover-content-transform-origin) flex-col gap-4 overflow-y-auto overscroll-contain rounded-lg bg-popover p-2.5 text-xs pointer-coarse:text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
          className
        )}
        onInteractOutside={(e) => { heldUnderToast(e); onInteractOutside?.(e) }}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}

function PopoverAnchor({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <FloatingAnchor custom><PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} /></FloatingAnchor>
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-1 text-xs pointer-coarse:text-sm", className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return (
    <div
      data-slot="popover-title"
      className={cn("text-sm font-medium", className)}
      {...props}
    />
  )
}

function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
}
