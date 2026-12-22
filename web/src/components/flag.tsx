import { countryName } from "@/lib/format"
import { cn } from "@/lib/utils"

/* Shipped with the page, as files: the gateway serves them, and no flag is fetched from anywhere else. */
const FILES = import.meta.glob<string>("/node_modules/circle-flags/flags/??.svg", { eager: true, query: "?url&no-inline", import: "default" })
const fileOf = (code: string) => FILES[`/node_modules/circle-flags/flags/${code.toLowerCase()}.svg`]

/** A country as a filter's option, a chip and a server's details draw it: its round flag and its name. */
export const countryDrawing = (code: string | null) => ({ words: countryName(code), mark: <Flag code={code} decorative /> })

/** A country's round flag, a hairline rim keeping a dark top stripe off a dark ground. No country, or one with no flag, gets the
 * set's own unknown flag. `decorative` where the country's name stands beside it: the flag then has no words of its own. */
export function Flag({ code, className, titled = true, decorative = false }: { code: string | null; className?: string; titled?: boolean; decorative?: boolean }) {
  const name = decorative ? "" : countryName(code)
  return <img src={(code ? fileOf(code) : undefined) ?? fileOf("xx")} alt={name} title={titled && !decorative ? name : undefined} loading="lazy" className={cn("inline-block size-4 shrink-0 rounded-full ring-1 ring-foreground/15", className)} />
}
