import type { ComponentProps, ReactNode } from "react"
import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleIcon, CircleOffIcon, CircleXIcon, ClockIcon, HistoryIcon, type LucideIcon } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Fact, type Line } from "@/components/card"
import type { Rating } from "@/lib/health"
import type { Tone } from "@/lib/troubles"
import type { ServerView, SlotView } from "@/lib/schema"
import { msFigure, msUnit } from "@/lib/format"
import { t } from "@/lib/i18n"
import { slotDot, type SlotDotLook } from "@/lib/slots"
import { cn } from "@/lib/utils"

/* One vocabulary for every status: muted words, a mark carrying the colour. Nothing is tinted. */

export type Mark = "ok" | "warning" | "danger" | "working" | "waiting" | "queued" | "none" | "off"
const MARKS: Record<Mark, ReactNode> = {
  ok: <CircleCheckIcon className="text-success" aria-hidden />,
  warning: <FaultIcon tone="warn" />,
  danger: <FaultIcon tone="bad" />,
  working: <Spinner />,
  waiting: <ClockIcon aria-hidden />,
  queued: <CircleDashedIcon aria-hidden />,
  none: <CircleIcon aria-hidden />,
  off: <CircleOffIcon aria-hidden />,
}

export function MarkIcon({ mark }: { mark: Mark }) {
  return <span className="inline-flex [&_svg]:size-3.5">{MARKS[mark]}</span>
}

const RATING_COLOUR = { good: "bg-success", unstable: "bg-warning", bad: "bg-destructive", none: "bg-muted-foreground/40" } as const satisfies Record<Rating, string>

/** One rating's dot. With a label it speaks for itself, and without one it is decoration. */
export function RatingMark({ rating, label, className }: { rating: Rating; label?: string; className?: string }) {
  const a11y = label ? { role: "img", "aria-label": label, title: label } : { "aria-hidden": true }
  return <span {...a11y} className={cn("size-2 shrink-0 rounded-full", RATING_COLOUR[rating], className)} />
}

const DOT: Record<SlotView["status"], string> = { serving: "bg-success", checking: "bg-muted-foreground/40", failed: "bg-destructive", block: "bg-muted-foreground", direct: "bg-muted-foreground" }

/** A slot's state as one dot. Colour alone can't say it, so its words are its label. Serving, it is the dot of the worst server its
 * routes are drawn on. `decorative` where the slot's state is said beside it, or by a label over it: the dot is then not heard. */
export function SlotDot({ slot, servers, connecting = false, decorative = false }: { slot: SlotView; servers: Map<ServerView["id"], ServerView>; connecting?: boolean; decorative?: boolean }) {
  return <DotMark look={slotDot(slot, servers, connecting)} decorative={decorative} />
}

/** A slot's dot from its look, as `slotDot` has it. */
export function DotMark({ look: { fill, words, pulse }, decorative = false }: { look: SlotDotLook; decorative?: boolean }) {
  const pulsing = pulse ? "motion-safe:animate-pulse" : undefined
  if (fill.kind === "rated") return <RatingMark rating={fill.rating} label={decorative ? undefined : words} className={pulsing} />
  const colour = fill.kind === "noClient" ? "bg-muted-foreground/40" : DOT[fill.status]
  const a11y = decorative ? { "aria-hidden": true } : { role: "img", "aria-label": words, title: words }
  return <span {...a11y} className={cn("size-2 shrink-0 rounded-full", colour, pulsing)} />
}

/** The card's name for a server the box draws from the daemon's word alone, since no pass vouches for it now. */
export const lastKnownWords = () => t("status.lastActiveServer")

/** A quiet fact: muted text. */
export function Quiet({ className, ...props }: ComponentProps<"span">) {
  return <span className={cn("text-muted-foreground", className)} {...props} />
}

/** "25 / 35 ms" as a column draws it, the p50 in the ink around it and the rest muted, with the p95 in `p95ClassName` so a narrow
 * column can hide it. */
export function PingFigures({ p50, p95, p95ClassName }: { p50: number; p95: number; p95ClassName?: string }) {
  return <>{msFigure(p50)}<Quiet><span className={p95ClassName}> / {msFigure(p95)}</span> {msUnit()}</Quiet></>
}

/** A trouble's colour, in the heading and the list alike. */
export const TONE_TEXT = { warn: "text-warning", bad: "text-destructive" } as const satisfies Record<Tone, string>

/** A trouble's shape, so its tone never rests on colour alone: amber's circled !, red's circled ×. The app's one owner of both. */
const TONE_ICON = { warn: CircleAlertIcon, bad: CircleXIcon } as const satisfies Record<Tone, LucideIcon>

/** A trouble's mark, in its tone's colour, or `muted` where the words beside it are no trouble's, as a read that failed. Words beside
 * it say what it means, so it is not heard. */
export function FaultIcon({ tone, muted = false, className }: { tone: Tone; muted?: boolean; className?: string }) {
  const Icon = TONE_ICON[tone]
  return <Icon aria-hidden data-fault={tone} className={cn("size-3.5 shrink-0", muted ? "text-muted-foreground" : TONE_TEXT[tone], className)} />
}

/** A trouble's chip ground, the rule card's and Rulesets' slice flags alike: its tint mixed into the page's ground, so its words keep
 * their contrast in either theme. */
export const TONE_CHIP = {
  bad: "border-destructive/35 bg-destructive-tint text-destructive shadow-none dark:border-destructive/30 dark:bg-destructive/15",
  warn: "border-warning/35 bg-warning-tint text-warning shadow-none dark:border-warning/30 dark:bg-warning/15",
} as const satisfies Record<Tone, string>

/** A trouble's words in its colour, with no mark beside them: where a dot or a mark beside it already carries its tone. */
export function Toned({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return <span className={cn("whitespace-nowrap", TONE_TEXT[tone], className)}>{children}</span>
}

/** A trouble's words in its colour, led by its mark: a note that stands alone, with nothing else beside it to carry its tone. Words
 * that must cut come wrapped in their own `truncate` span. */
export function ToneNote({ tone, children, className, ...props }: { tone: Tone; children: ReactNode; className?: string } & Pick<ComponentProps<"span">, "role" | "id" | "aria-label" | "title"> & { "data-slot"?: string }) {
  return (
    <span {...props} data-tone={tone} className={cn("inline-flex min-w-0 items-center gap-1.5", TONE_TEXT[tone], className)}>
      <FaultIcon tone={tone} />{children}
    </span>
  )
}

/** Waiting: a skeleton where a value will stand (`value === undefined`), the value already known in muted words (`value`), or nothing
 * on the left (`value === null`, when settled text stands only on the right), and a spinner where its number goes. Its sentence is its
 * accessible name and its card, opened by hover, focus or a tap. Uses the same row height and flex wrapper as `ACTIVE_ROW` so settling
 * into a live server name causes no position shift. Neither moves where motion is reduced. */
export function Pending({ words, value, className }: { words: string; value?: ReactNode | null; className?: string }) {
  return (
    <span role="status" className={cn("flex min-w-0 flex-1", className)}>
      <Fact heard={words} lines={[{ words }]} align={value === null ? "end" : "start"} className="min-h-7 min-w-0 flex-1 flex-row items-center gap-2 py-0">
        {value === undefined
          ? <Skeleton data-slot="pending-value" className="h-2 w-3/5 rounded-full motion-reduce:animate-none" />
          : value !== null && <span className="text-muted-foreground flex min-w-0 flex-1 items-center">{value}</span>}
        <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground ml-auto size-3.5 motion-reduce:animate-none" />
      </Fact>
    </span>
  )
}

/** A muted sign that carries a quantity's kind: the refill's calendar, a reading's age, the next try's clock. */
export const Sign = ({ icon: Icon, className }: { icon: LucideIcon; className?: string }) => <Icon aria-hidden className={cn("text-muted-foreground size-3 shrink-0", className)} />

/** A sign and its plain value. */
export function Signed({ icon, children, className }: { icon: LucideIcon; children?: ReactNode; className?: string }) {
  return <span className={cn("flex items-center gap-1 whitespace-nowrap", className)}><Sign icon={icon} />{children}</span>
}

/** A server's ping as a card's row, "Ping 73 / 81 ms", and one over a day old with its age after it on the same row. */
export const pingLine = (ping: string, age: string | null): Line => ({
  name: t("server.col.ping"),
  words: age ? t("server.measuredLabel", { ping, age }) : ping,
  drawn: age ? <>{ping}<Quiet> · <Signed icon={HistoryIcon} className="inline-flex align-bottom">{age}</Signed></Quiet></> : undefined,
})

/** A card's line for how old a reading is: the history sign and "3d ago". `words` is its sentence, "Measured 3d ago". */
export const ageLine = (words: string, ago: string): Line => ({ words, drawn: <Signed icon={HistoryIcon}>{ago}</Signed> })
