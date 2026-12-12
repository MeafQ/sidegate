import type { ReactNode } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { ReadFailed, Unread, useRead } from "@/components/page"
import { Quiet } from "@/components/status"
import { size, span } from "@/lib/format"
import { t } from "@/lib/i18n"
import { resourcesRead } from "@/lib/queries"
import type { ProcessResources, ResourcesView } from "@/lib/schema"

/** A name and its value on one line, as About's are; a value too wide for the line wraps under itself, at the end. */
const ROW = "flex min-h-6 items-start justify-between gap-4"

const percent = (v: number) => `${v.toFixed(1)}%`

function Row({ name, children }: { name: ReactNode; children: ReactNode }) {
  return (
    <div className={ROW}>
      <Quiet className="shrink-0 leading-6">{name}</Quiet>
      <span className="flex min-w-0 flex-wrap justify-end gap-x-3 text-right leading-6 tabular-nums">{children}</span>
    </div>
  )
}

/** A process's CPU share, its memory and its share of the RAM, and how long it has run. A first read has no CPU share yet, which
 * the next read, 5 s on, brings; a figure the gateway doesn't say is left out, and a process not running is Stopped. */
function Figures({ process, memTotal }: { process: ProcessResources; memTotal: number | null }) {
  if (!process.running) return <Quiet>{t("resources.stopped")}</Quiet>
  const { cpuPercent, rssBytes, uptimeSeconds } = process
  return (
    <>
      {cpuPercent === null
        ? <Quiet title={t("resources.cpuWaiting")}>{t("resources.cpu", { value: "—" })}</Quiet>
        : <span>{t("resources.cpu", { value: percent(cpuPercent) })}</span>}
      {rssBytes !== null && (
        <span>{memTotal ? t("resources.memoryShare", { size: size(rssBytes), share: percent((rssBytes / memTotal) * 100) }) : t("resources.memory", { size: size(rssBytes) })}</span>
      )}
      {uptimeSeconds !== null && <span>{t("resources.uptime", { span: span(uptimeSeconds * 1000) })}</span>}
    </>
  )
}

function Read({ view }: { view: ResourcesView }) {
  const { daemon, core, host, storage } = view
  return (
    <>
      <div className="flex flex-col gap-2">
        <Row name="sidegated"><Figures process={daemon} memTotal={host.memTotalBytes} /></Row>
        <Row name="xray"><Figures process={core} memTotal={host.memTotalBytes} /></Row>
      </div>
      <div className="flex flex-col gap-2 border-t pt-4">
        <Row name="state.db">{size(storage.stateDbBytes)}</Row>
        <Row name="metrics.db">{size(storage.metricsDbBytes)}</Row>
        <Row name="/data/sidegate">{size(storage.dataDirBytes)}</Row>
        <Row name={t("resources.diskFree")}>{storage.diskFreeBytes === null ? <Unread words={t("settings.unavailable")} /> : size(storage.diskFreeBytes)}</Row>
      </div>
    </>
  )
}

/** What sidegated and Xray take of the gateway and what /data holds, read every 5 s while Settings is open and shown. A failed
 * read stands where they would, with its Retry; a later failure leaves the last figures. */
export function ResourcesCard() {
  const resources = useRead(resourcesRead)
  return (
    <Card>
      <CardHeader><CardTitle>{t("resources.title")}</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-4">
        {resources.state === "failed" && <ReadFailed place="row" {...resources} />}
        {resources.state === "waiting" && (
          <div className="flex flex-col gap-3"><Skeleton className="h-5 w-full max-w-80" /><Skeleton className="h-5 w-full max-w-80" /></div>
        )}
        {resources.state === "read" && <Read view={resources.data} />}
      </CardContent>
    </Card>
  )
}
