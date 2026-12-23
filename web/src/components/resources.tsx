import type { ReactNode } from "react"
import { ActivityIcon } from "lucide-react"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Dotted, Fact, FACT_CELL, FACT_GRID, type Line } from "@/components/card"
import { CardHeading, ReadFailed, Unread, useRead } from "@/components/page"
import { Quiet, TONE_TEXT } from "@/components/status"
import { decimal, size, span } from "@/lib/format"
import { t } from "@/lib/i18n"
import { resourcesRead } from "@/lib/queries"
import type { ProcessResources, ResourcesView } from "@/lib/schema"
import { cn } from "@/lib/utils"

const percent = (v: number) => `${decimal(v)}%`
const share = (bytes: number, memory: number) => t("resources.share", { share: percent((bytes / memory) * 100) })

/** A stopped process adds nothing. A missing measurement for a running one leaves the whole total unknown. */
function total(processes: readonly ProcessResources[], metric: "cpuPercent" | "rssBytes"): number | null {
  let sum = 0
  for (const process of processes) {
    if (!process.running) continue
    const value = process[metric]
    if (value === null) return null
    sum += value
  }
  return sum
}

function Memory({ bytes, memory }: { bytes: number; memory: number | null }) {
  return (
    <span className="inline-flex flex-wrap gap-x-1">
      <span>{size(bytes)}</span>
      {memory ? <Quiet>{share(bytes, memory)}</Quiet> : null}
    </span>
  )
}

const missing = (name: string, words: string): Line => ({ name, words, drawn: <Unread words={words} /> })

/** Largest measured contributor first. CPU includes each process's uptime. */
function processes({ daemon, core, host }: ResourcesView, metric: "cpuPercent" | "rssBytes"): Line[] {
  const rank = (p: ProcessResources) => p.running ? p[metric] ?? -1 : -2
  return [{ name: "sidegated", p: daemon }, { name: "xray", p: core }]
    .sort((a, b) => rank(b.p) - rank(a.p))
    .map(({ name, p }) => {
      if (!p.running) return { name, words: t("resources.stopped"), drawn: <Quiet>{t("resources.stopped")}</Quiet> }
      if (metric === "rssBytes") {
        const bytes = p.rssBytes
        const memory = host.memTotalBytes
        if (bytes === null) return missing(name, t("settings.unavailable"))
        return { name, words: memory ? `${size(bytes)} ${share(bytes, memory)}` : size(bytes), drawn: <Memory bytes={bytes} memory={memory} /> }
      }
      const usage = p.cpuPercent === null ? missing(name, t("resources.cpuWaiting")) : { name, words: percent(p.cpuPercent) }
      if (p.uptimeSeconds === null) return usage
      const up = t("resources.uptime", { span: span(p.uptimeSeconds * 1000) })
      return { ...usage, name: `${name} ${up}`, nameDrawn: <span className="flex flex-col">{name}<Quiet>{up}</Quiet></span> }
    })
}

/** The two databases are already in the directory total. Free space belongs to the whole volume. */
function storageLines({ stateDbBytes, metricsDbBytes, dataDirBytes, diskFreeBytes }: ResourcesView["storage"]): Line[] {
  const rows = [
    { name: "state.db", bytes: stateDbBytes },
    { name: "metrics.db", bytes: metricsDbBytes },
    { name: t("resources.other"), bytes: dataDirBytes - stateDbBytes - metricsDbBytes },
  ].sort((a, b) => b.bytes - a.bytes)
  // Wrap between label and value on small screens. A volume's free space is separate from the directory total.
  const line = (name: string, bytes: number | null, free = false): Line => {
    const value = bytes === null || bytes < 0 ? null : size(bytes)
    return {
      words: `${name} ${value ?? t("settings.unavailable")}`,
      drawn: (
        <span className={cn("flex flex-wrap justify-between gap-x-3 tabular-nums", free && "border-t pt-1")}>
          <Quiet>{name}</Quiet>
          <span className="whitespace-nowrap">{value ?? <Unread words={t("settings.unavailable")} />}</span>
        </span>
      ),
    }
  }
  return [...rows.map(({ name, bytes }) => line(name, bytes)), line(t("resources.diskFree"), diskFreeBytes, true)]
}

function Metric({ name, lines, children }: { name: string; lines: Line[]; children: ReactNode }) {
  return (
    <Fact lines={lines} cue="box" align="start" className={FACT_CELL}>
      <Quiet><Dotted>{name}</Dotted></Quiet>
      <span className="text-sm font-medium tabular-nums">{children}</span>
    </Fact>
  )
}

function Read({ view }: { view: ResourcesView }) {
  const { daemon, core, host, storage } = view
  const cpu = total([daemon, core], "cpuPercent")
  const memory = total([daemon, core], "rssBytes")
  return (
    <div className={FACT_GRID}>
      <Metric name={t("resources.cpu")} lines={processes(view, "cpuPercent")}>
        {cpu === null ? <Unread words={t("resources.cpuWaiting")} /> : percent(cpu)}
      </Metric>
      <Metric name={t("resources.memory")} lines={processes(view, "rssBytes")}>
        {memory === null ? <Unread words={t("settings.unavailable")} /> : <Memory bytes={memory} memory={host.memTotalBytes} />}
      </Metric>
      <Metric name={t("resources.storage")} lines={storageLines(storage)}>{size(storage.dataDirBytes)}</Metric>
    </div>
  )
}

/** Totals and their cards share the one sample read every five seconds while Settings is visible. */
export function ResourcesCard() {
  const resources = useRead(resourcesRead)
  const stopped = resources.state === "read" && !(resources.data.daemon.running && resources.data.core.running)
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center gap-x-2">
        <CardHeading icon={ActivityIcon} tone={stopped ? TONE_TEXT.warn : undefined}>{t("resources.title")}</CardHeading>
        {resources.state === "read" && !resources.data.daemon.running && <Quiet>{t("resources.stoppedNamed", { name: "sidegated" })}</Quiet>}
        {resources.state === "read" && !resources.data.core.running && <Quiet>{t("resources.stoppedNamed", { name: "xray" })}</Quiet>}
      </CardHeader>
      <CardContent>
        {resources.state === "failed" && <ReadFailed place="row" {...resources} />}
        {resources.state === "waiting" && (
          <div className={FACT_GRID} aria-hidden>
            {[0, 1, 2].map((i) => <div key={i} className={FACT_CELL}><Skeleton className="h-[1lh] w-10" /><Skeleton className="h-[1lh] w-16 max-w-full text-sm" /></div>)}
          </div>
        )}
        {resources.state === "read" && <Read view={resources.data} />}
      </CardContent>
    </Card>
  )
}
