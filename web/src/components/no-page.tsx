/* What stands where a page can't: an address the page doesn't have (`NotFound`), and a page that can't be drawn (`PageFailed`).
 *
 * Slots: [mark] [what] [the ways out], the one block on the page; the top bar still names the address.
 * Variant predicate: a page that can't be drawn says whether its code failed or didn't load, and offers the Dashboard anywhere else.
 * Worst-case fit: its buttons wrap. */
import { useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FileQuestionIcon, RotateCcwIcon } from "lucide-react"
import { Link, useLocation, useRouteError } from "react-router"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/page"
import { FaultIcon } from "@/components/status"
import { t } from "@/lib/i18n"
import { isLost, reloadForCode } from "@/lib/page-code"
import { sessionRead } from "@/lib/queries"
import { writesFor } from "@/lib/use-write"

const ToDashboard = () => <Button asChild variant="outline"><Link to="/">{t("slots.backToDashboard")}</Link></Button>

/** An address the page doesn't have. */
export function NotFound() {
  return (
    <EmptyState icon={<FileQuestionIcon aria-label={t("shell.title.notFound")} />} title={t("slots.notFoundTitle")}>
      <ToDashboard />
    </EmptyState>
  )
}

/** Once the daemon answers, reloads a page whose code didn't load, unless the reader holds something unsaved. Without an answer a
 * reload would only lose what is open. */
function useReloadForCode(lost: boolean) {
  const qc = useQueryClient()
  const { refetch, isFetchedAfterMount, status } = useQuery(sessionRead)
  useEffect(() => { if (lost) void refetch() }, [lost, refetch])
  const answered = lost && isFetchedAfterMount && status === "success"
  useEffect(() => { if (answered && !writesFor(qc).unsaved()) reloadForCode() }, [answered, qc])
}

/** A page whose code threw as it drew, or didn't load. */
export function PageFailed() {
  const lost = isLost(useRouteError())
  const { pathname } = useLocation()
  useReloadForCode(lost)
  return (
    <EmptyState icon={<FaultIcon tone="bad" muted />} title={lost ? t("page.notLoaded") : t("page.stopped")} className="flex-row flex-wrap justify-center">
      <Button onClick={() => window.location.reload()}><RotateCcwIcon />{t("page.reload")}</Button>
      {pathname !== "/" && <ToDashboard />}
    </EmptyState>
  )
}
