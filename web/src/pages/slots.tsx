import type { ReactNode } from "react"
import { Link } from "react-router"
import { KeyRoundIcon, ListChecksIcon, PlusIcon, RssIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { UNIFI_PART, useAdd } from "@/components/app-shell"
import { EmptyState, Loaded } from "@/components/page"
import { Board, BoardWaiting } from "@/components/slot-board"
import { stateRead } from "@/lib/queries"

/** One step of the setup: its number, what it is and why, and at its end the control that does it. */
function Step({ n, title, about, children }: { n: number; title: string; about: string; children?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-4 px-4 py-3 max-sm:flex-wrap max-sm:gap-y-2">
      <span className="flex min-w-0 items-center gap-3">
        <span aria-hidden className="bg-muted text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">{n}</span>
        <span className="flex min-w-0 flex-col">
          <span className="text-sm font-medium">{title}</span>
          <span className="text-muted-foreground text-xs">{about}</span>
        </span>
      </span>
      {children}
    </li>
  )
}

/** The setup's steps, each with the control that does it, while UniFi has no key and there is no source. */
function GetStarted({ add }: { add: () => void }) {
  return (
    <EmptyState icon={<ListChecksIcon />} title="Get started" className="max-w-md">
      <ol className="bg-card w-full max-w-md divide-y rounded-lg border text-left">
        <Step n={1} title="Add your UniFi API key" about="UniFi → Settings → Control Plane → Integrations">
          <Button asChild size="sm" className="min-w-28 shrink-0 max-sm:w-full"><Link to={{ pathname: "/settings", hash: UNIFI_PART }}><KeyRoundIcon />Add API key</Link></Button>
        </Step>
        <Step n={2} title="Add a proxy source" about="Paste a subscription URL or proxy links">
          <Button size="sm" variant="outline" className="min-w-28 shrink-0 max-sm:w-full" onClick={add}><PlusIcon />Add source</Button>
        </Step>
        <Step n={3} title="Create a VPN Client" about="Then route devices in UniFi's Policy Table" />
      </ol>
    </EmptyState>
  )
}

/** What's connected to what, and whether it works. */
export function SlotsPage() {
  const add = useAdd()
  return (
    <div className="flex flex-col gap-4">
      <Loaded query={stateRead} skeleton={<BoardWaiting />}>
        {(data) => {
          if (data.sources.length > 0 || data.slots.length > 0) return <Board data={data} />
          if (data.unifiTrouble === "noKey") return <GetStarted add={add} />
          return <EmptyState icon={<RssIcon />} title="No sources"><Button onClick={add}><PlusIcon />Add source</Button></EmptyState>
        }}
      </Loaded>
    </div>
  )
}
