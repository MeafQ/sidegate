import type { ReactNode } from "react"
import { Link } from "react-router"
import { KeyRoundIcon, PlusIcon, RssIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { UNIFI_PART, useAdd } from "@/components/app-shell"
import { EmptyState, Loaded } from "@/components/page"
import { Board, BoardWaiting } from "@/components/slot-board"
import { stateRead } from "@/lib/queries"
import { cn } from "@/lib/utils"

/** One step of the setup: its number, what it is and why, and at its end the control that does it. */
function Step({ n, title, about, active = false, muted = false, children }: { n: number; title: string; about: string; active?: boolean; muted?: boolean; children?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-4 px-4 py-3.5 max-sm:flex-wrap max-sm:gap-y-2">
      <span className="flex min-w-0 items-center gap-3">
        <span aria-hidden className={cn("flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium", active ? "bg-primary text-primary-foreground" : muted ? "bg-muted/60 text-muted-foreground" : "bg-muted text-foreground")}>{n}</span>
        <span className="flex min-w-0 flex-col">
          <span className={cn("text-sm font-medium", muted && "text-muted-foreground")}>{title}</span>
          <span className="text-muted-foreground text-xs">{about}</span>
        </span>
      </span>
      {children}
    </li>
  )
}

/** The setup checklist shown while UniFi has no key and there is no source. */
function GetStarted({ add }: { add: () => void }) {
  return (
    <div data-slot="empty" className="mx-auto flex w-full max-w-xl flex-col gap-4 py-8">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold tracking-tight">Get started</h2>
        <p className="text-muted-foreground text-xs/relaxed">Connect UniFi and add a proxy source to create your first VPN Client.</p>
      </div>
      <ol className="bg-card divide-y rounded-lg border text-left">
        <Step n={1} title="Add your UniFi API key" about="UniFi → Settings → Control Plane → Integrations" active>
          <Button asChild className="h-8 min-w-32 shrink-0 px-3 max-sm:h-10 max-sm:w-full"><Link to={{ pathname: "/settings", hash: UNIFI_PART }}><KeyRoundIcon />Add API key</Link></Button>
        </Step>
        <Step n={2} title="Add a proxy source" about="Paste a subscription URL or proxy links">
          <Button variant="outline" className="h-8 min-w-32 shrink-0 px-3 max-sm:h-10 max-sm:w-full" onClick={add}><PlusIcon />Add source</Button>
        </Step>
        <Step n={3} title="Create a VPN Client" about="Then route devices in UniFi's Policy Table" muted>
          <span className="text-muted-foreground shrink-0 text-xs">Requires API key &amp; source</span>
        </Step>
      </ol>
    </div>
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
