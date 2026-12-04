/* A row in a list: a press, a link or a tick, or a header whose press is stretched under its own action.
 *
 * Slots: `ItemMedia` (0..1, a mark or a box) → `ItemContent` (1: `ItemTitle` + 0..3 `ItemDescription`) → a figure `ItemContent`
 * (0..1, end-aligned `tabular-nums`) → `ItemActions` (0..1, above `ItemPress`). `ItemGroup` frames flush rows with hairlines.
 * Every slot is a span, so `Item asChild` makes a `<button>`, an `<a>` or a `<label>` row with valid HTML.
 * Variant predicate: one line everywhere; an `Item` holding `ItemActions` in a container narrower than `@row` (40rem) takes them to
 * a start-aligned line of their own under its words.
 * Worst-case fit: at least 28px tall, 44px under a finger, a box in its media giving up its own hit area to the row's; the title
 * truncates before its badges and counts, which never shrink, and a description wraps to two lines. */
import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

import { Separator } from "@/components/ui/separator"

/** Flush rows parted by hairlines: a `<ul>` of `<li>`s holding `Item`s (`asChild`), or `Item`s themselves, as a `role="group"`. */
function ItemGroup({ className, asChild = false, ...props }: React.ComponentProps<"div"> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "div"
  return (
    <Comp
      role={asChild ? undefined : "list"}
      data-slot="item-group"
      className={cn(
        "group/item-group flex w-full min-w-0 flex-col divide-y divide-border/60 **:data-[slot=item]:rounded-none",
        className
      )}
      {...props}
    />
  )
}

function ItemSeparator({
  className,
  ...props
}: React.ComponentProps<typeof Separator>) {
  return (
    <Separator
      data-slot="item-separator"
      orientation="horizontal"
      className={cn("my-2", className)}
      {...props}
    />
  )
}

/* A row that is its own press (a button, a link, a label) lights under the pointer; one holding `ItemPress` lights while that is
 * hovered or focused, not while its actions are. */
const itemVariants = cva(
  "group/item flex w-full min-w-0 min-h-7 flex-wrap items-center rounded-md text-left text-xs/relaxed pointer-coarse:text-sm/relaxed transition-colors duration-100 outline-none pointer-coarse:min-h-tap focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-muted-foreground/85 dark:focus-visible:ring-ring/80 [a]:hover:bg-muted/40 [button]:hover:bg-muted/40 [label:not([data-disabled])]:hover:bg-muted/40 [label:not([data-disabled])]:cursor-pointer has-data-[slot=item-press]:relative has-[[data-slot=item-press]:hover]:bg-muted/60 has-[[data-slot=item-press]:focus-visible]:ring-2 has-[[data-slot=item-press]:focus-visible]:ring-inset has-[[data-slot=item-press]:focus-visible]:ring-muted-foreground/85 dark:has-[[data-slot=item-press]:focus-visible]:ring-ring/80 data-disabled:cursor-not-allowed data-disabled:opacity-60",
  {
    variants: {
      variant: {
        default: "",
        outline: "border border-border",
        muted: "bg-muted/50",
      },
      size: {
        default: "gap-2.5 px-3 py-2.5",
        sm: "gap-2.5 px-3 py-2.5",
        xs: "gap-2.5 px-2.5 py-2 in-data-[slot=dropdown-menu-content]:p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Item({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof itemVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "div"
  return (
    <Comp
      data-slot="item"
      data-variant={variant}
      data-size={size}
      className={cn(itemVariants({ variant, size, className }))}
      {...props}
    />
  )
}

/** A header row's press, stretched over the whole `Item` under its actions: the words it holds name it. */
function ItemPress({ asChild = false, className, ...props }: React.ComponentProps<"button"> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button"
  return (
    <Comp
      data-slot="item-press"
      type={asChild ? undefined : "button"}
      className={cn("min-w-0 truncate text-left outline-none after:absolute after:inset-0", className)}
      {...props}
    />
  )
}

const itemMediaVariants = cva(
  "flex shrink-0 items-center justify-center gap-2 group-has-data-[slot=item-description]/item:translate-y-0.5 group-has-data-[slot=item-description]/item:self-start [&_svg]:pointer-events-none [&_[data-slot=checkbox]]:tap-none",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        icon: "[&_svg:not([class*='size-'])]:size-4",
        image:
          "size-8 overflow-hidden rounded-sm group-data-[size=sm]/item:size-8 group-data-[size=xs]/item:size-6 [&_img]:size-full [&_img]:object-cover",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function ItemMedia({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof itemMediaVariants>) {
  return (
    <span
      data-slot="item-media"
      data-variant={variant}
      className={cn(itemMediaVariants({ variant, className }))}
      {...props}
    />
  )
}

/** The row's words; a second one beside it is its figure column, end-aligned in small tabular figures. */
function ItemContent({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-content"
      className={cn(
        "flex min-w-0 flex-1 flex-col gap-1 group-data-[size=xs]/item:gap-0.5 [&+[data-slot=item-content]]:flex-none [&+[data-slot=item-content]]:items-end [&+[data-slot=item-content]]:text-right [&+[data-slot=item-content]]:text-[11px] [&+[data-slot=item-content]]:pointer-coarse:text-xs [&+[data-slot=item-content]]:leading-tight [&+[data-slot=item-content]]:tabular-nums",
        className
      )}
      {...props}
    />
  )
}

/** The row's name, a `truncate` span in it giving way before the badges and counts beside it. */
function ItemTitle({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-title"
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 text-xs pointer-coarse:text-sm leading-snug font-medium underline-offset-4",
        className
      )}
      {...props}
    />
  )
}

function ItemDescription({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-description"
      className={cn(
        "line-clamp-2 min-w-0 text-left text-[11px] pointer-coarse:text-xs leading-tight font-normal text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
        className
      )}
      {...props}
    />
  )
}

function ItemActions({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="item-actions"
      className={cn("relative z-10 flex shrink-0 items-center gap-2 @max-row:basis-full", className)}
      {...props}
    />
  )
}

function ItemHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-header"
      className={cn(
        "flex basis-full items-center justify-between gap-2",
        className
      )}
      {...props}
    />
  )
}

function ItemFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-footer"
      className={cn(
        "flex basis-full items-center justify-between gap-2",
        className
      )}
      {...props}
    />
  )
}

export {
  Item,
  ItemMedia,
  ItemContent,
  ItemActions,
  ItemGroup,
  ItemSeparator,
  ItemTitle,
  ItemDescription,
  ItemPress,
  ItemHeader,
  ItemFooter,
}
