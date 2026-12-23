import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-xs/relaxed font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/60 dark:focus-visible:ring-ring/80 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-default aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:not-focus-visible:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:not-focus-visible:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 tap",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80 aria-disabled:hover:bg-primary",
        outline:
          "border-border text-foreground hover:bg-input/50 aria-expanded:bg-muted dark:bg-input/30 dark:hover:bg-input/50 aria-disabled:hover:bg-transparent dark:aria-disabled:hover:bg-input/30",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-foreground/[0.06] aria-expanded:bg-muted aria-disabled:hover:bg-transparent",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 aria-disabled:hover:bg-destructive/10 dark:aria-disabled:hover:bg-destructive/20",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-7 pointer-coarse:h-8 gap-1 pointer-coarse:gap-1.5 px-2 pointer-coarse:px-2.5 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5 pointer-coarse:[&_svg:not([class*='size-'])]:size-4",
        xs: "h-5 pointer-coarse:h-6 gap-1 rounded-sm px-2 text-2xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-2.5 pointer-coarse:[&_svg:not([class*='size-'])]:size-3",
        sm: "h-6 pointer-coarse:h-7 gap-1 pointer-coarse:gap-1.5 px-2 pointer-coarse:px-2.5 text-xs/relaxed has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3 pointer-coarse:[&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-8 pointer-coarse:h-9 gap-1 pointer-coarse:gap-1.5 px-2.5 pointer-coarse:px-3.5 text-xs/relaxed has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 pointer-coarse:size-8 pointer-coarse:after:-inset-x-1 [&_svg:not([class*='size-'])]:size-3.5 pointer-coarse:[&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-5 pointer-coarse:size-6 rounded-sm pointer-coarse:after:-inset-x-1 [&_svg:not([class*='size-'])]:size-2.5 pointer-coarse:[&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-6 pointer-coarse:size-7 pointer-coarse:after:-inset-x-1 [&_svg:not([class*='size-'])]:size-3 pointer-coarse:[&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-8 pointer-coarse:size-9 pointer-coarse:after:-inset-x-1 [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  multiline = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    multiline?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      type={asChild ? undefined : "button"}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), multiline && "h-auto min-h-7 whitespace-normal pointer-coarse:h-auto pointer-coarse:min-h-8", className)}
      {...props}
    />
  )
}

export { Button, buttonVariants }
