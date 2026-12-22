/* A server's week drawn: its ping per six hours, its failovers' dashed lines and its days. It holds the chart library, so it loads on
 * its own, as `chartCode` asks for it. */
import type { ComponentProps } from "react"
import { CartesianGrid, Line, LineChart, ReferenceLine, usePlotArea, XAxis, YAxis } from "recharts"
import { ChartContainer } from "@/components/ui/chart"
import { DayLetter, PING, type PlotProps } from "@/components/server-stats"
import { dayTicks, type DayTick, type ServerPoint } from "@/lib/analytics"
import { useNow } from "@/lib/clock"
import { dayLetter, ms, msUnit } from "@/lib/format"
import { cn } from "@/lib/utils"

const AXIS = { tickLine: false, axisLine: false, tickMargin: 6 } as const

/** A day on the chart's axis, at the bucket `dayTicks` stands it at. */
function DayMark({ x, y, payload, textAnchor, days }: {
  x?: number; y?: number; payload?: { value: string }; textAnchor?: "start" | "middle" | "end" | "inherit"; days: ReadonlyMap<string, DayTick>
}) {
  const day = payload && days.get(payload.value)
  return day ? <DayLetter x={x} y={y} textAnchor={textAnchor} letter={day.letter} today={day.today} /> : null
}

/** A tick on the ms axis, on one line however many digits it has, "4000 ms", 6px before the plot. */
function MsTick({ x, y, payload, unit = false }: { x?: number; y?: number; payload?: { value: number }; unit?: boolean }) {
  if (!payload) return null
  const words = unit ? (payload.value === 1 ? msUnit() : "") : ms(payload.value)
  return <text x={x} y={y} dy="0.355em" textAnchor="end" className="fill-muted-foreground">{words}</text>
}

/** A dot only where a point stands alone. A line needs two points in a row, and a dormant server's probes are far apart. */
function lonePoints<T>(rows: readonly T[], key: keyof T) {
  const at = (i: number) => rows[i]?.[key] ?? null
  return ({ cx, cy, index = 0, stroke }: { cx?: number; cy?: number; index?: number; stroke?: string }) => (
    <circle key={index} cx={cx} cy={cy} r={at(index) !== null && at(index - 1) === null && at(index + 1) === null ? 2 : 0} fill={stroke} />
  )
}

/** The bucket the chart reads: a band in the border's ink as wide as the bucket, under the lines. */
function Band({ place, count }: { place: number | null; count: number }) {
  const plot = usePlotArea()
  if (place === null || !plot) return null
  const width = plot.width / count
  return <rect data-slot="chart-band" x={plot.x + width * place} y={plot.y} width={width} height={plot.height} className="fill-border" />
}

/** The plot's area as what a pointer or a finger picks a place on, the one thing in the chart that takes either. A vertical drag
 * still scrolls the page. */
function PlotArea({ plot: { ref, ...handlers } }: { plot: PlotProps }) {
  const area = usePlotArea()
  if (!area) return null
  return <rect ref={ref} data-slot="chart-plot" x={area.x} y={area.y} width={area.width} height={area.height} fill="transparent" className="pointer-events-auto touch-pan-y" {...handlers} />
}

/** A week's chart: with `plot`, its two ping lines, the band on the `place` read and the area that picks it; without, its frame alone,
 * the week's days and its failovers' dashed lines. The frame's ms axis draws its unit as its one tick, at the top, so it stands where
 * a week with readings has its top tick's unit and nothing moves between them. */
export function ServerChart({ points, place = null, plot, className, ...props }: {
  points: ServerPoint[]; place?: number | null; plot?: PlotProps
} & Omit<ComponentProps<"div">, "children">) {
  const days = dayTicks(points, useNow())
  return (
    <ChartContainer config={PING} className={cn("aspect-auto h-32 w-full", className)} {...props}>
      <LineChart data={points} margin={{ left: 0, right: 4, top: 8 }} accessibilityLayer={false}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="start" {...AXIS} tickFormatter={dayLetter} scale="band" tick={<DayMark days={new Map(days.map((d) => [d.start, d]))} />} ticks={days.map((d) => d.start)} interval={0} />
        {plot ? <YAxis {...AXIS} tickSize={0} width={56} tick={<MsTick />} />
          : <YAxis {...AXIS} tickSize={0} width={56} domain={[0, 1]} allowDataOverflow ticks={[0, 1]} tick={<MsTick unit />} />}
        {plot && <Band place={place} count={points.length} />}
        {points.filter((p) => p.forced > 0).map((p) => <ReferenceLine key={p.start} x={p.start} stroke="var(--warning)" strokeDasharray="3 3" />)}
        {plot && <Line dataKey="pingP95Ms" type="monotone" stroke="var(--color-pingP95Ms)" strokeWidth={1.5} dot={lonePoints(points, "pingP95Ms")} isAnimationActive={false} />}
        {plot && <Line dataKey="pingMs" type="monotone" stroke="var(--color-pingMs)" strokeWidth={2} dot={lonePoints(points, "pingMs")} isAnimationActive={false} />}
        {plot && <PlotArea plot={plot} />}
      </LineChart>
    </ChartContainer>
  )
}
