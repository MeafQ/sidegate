import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/** index.css's own spacing steps, so a caller's gap or height replaces one of them. */
const twMerge = extendTailwindMerge({ extend: { theme: { spacing: ["tap", "rows", "rows-sm"] } } })

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
