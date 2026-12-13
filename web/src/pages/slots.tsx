import type { ReactNode } from "react"
import { Link } from "react-router"
import { CheckIcon, KeyRoundIcon, ListChecksIcon, PlusIcon, SettingsIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { UNIFI_PART, useAdd } from "@/components/app-shell"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { EmptyState, Loaded } from "@/components/page"
import { Board, BoardWaiting } from "@/components/slot-board"
import { ToneNote } from "@/components/status"
import { t } from "@/lib/i18n"
import { stateRead } from "@/lib/queries"
import type { View } from "@/lib/schema"
import { UNIFI_TROUBLES, type Tone } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** One step of the setup: its number, or a tick once it is done, what it is, led by its trouble's mark in its colour while a trouble
 * holds it up, and why, and at its end the control that does it. */
function Step({ n, done = false, tone, title, about, children }: { n: number; done?: boolean; tone?: Tone; title: string; about?: string; children?: ReactNode }) {
  return (
    <li data-done={done || undefined} className="flex items-center justify-between gap-4 px-4 py-3 @max-row/main:flex-wrap @max-row/main:gap-y-2">
      <span className="flex min-w-0 items-center gap-3">
        {done
          ? <span className="bg-success/15 text-success flex size-6 shrink-0 items-center justify-center rounded-full"><CheckIcon aria-label={t("onboarding.done")} className="size-3.5" /></span>
          : <span aria-hidden className="bg-muted text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">{n}</span>}
        <span className="flex min-w-0 flex-col">
          {tone ? <ToneNote tone={tone} className="text-sm font-medium">{title}</ToneNote>
            : <span className={cn("text-sm font-medium", done && "text-muted-foreground")}>{title}</span>}
          {about && <span className="text-muted-foreground">{about}</span>}
        </span>
      </span>
      {children}
    </li>
  )
}

const SETTINGS_UNIFI = { pathname: "/settings", hash: UNIFI_PART }

/** The setup's steps on an empty board, each done one ticked and each other with the control that does it, until the first connection is made. */
function GetStarted({ view, add }: { view: View; add: () => void }) {
  const trouble = view.unifiTrouble
  const sourced = view.sources.length > 0
  return (
    <EmptyState icon={<ListChecksIcon />} title={t("onboarding.title")} className="max-w-md">
      <ol className="bg-card w-full max-w-md divide-y rounded-lg border text-left">
        {trouble === null ? <Step n={1} done title={t("onboarding.unifiConnected")} />
          : trouble === "noKey" ? (
            <Step n={1} tone={UNIFI_TROUBLES.noKey.tone} title={t("onboarding.addUnifiKey")} about={t("onboarding.unifiPath")}>
              <Button asChild size="sm" className="min-w-28 shrink-0 @max-row/main:w-full"><Link to={SETTINGS_UNIFI}><KeyRoundIcon />{t("slots.addApiKey")}</Link></Button>
            </Step>
          ) : (
            <Step n={1} tone={UNIFI_TROUBLES[trouble].tone} title={t("shell.unifiLabel", { words: UNIFI_TROUBLES[trouble].words })} about={t("onboarding.unifiPath")}>
              <Button asChild size="sm" variant="outline" className="min-w-28 shrink-0 @max-row/main:w-full"><Link to={SETTINGS_UNIFI}><SettingsIcon />{t("nav.settings")}</Link></Button>
            </Step>
          )}
        {sourced ? <Step n={2} done title={t("onboarding.sourceAdded")} /> : (
          <Step n={2} title={t("onboarding.addServerSource")} about={t("onboarding.addServerSourceAbout")}>
            <Button size="sm" variant={trouble === "noKey" ? "outline" : "default"} className="min-w-28 shrink-0 @max-row/main:w-full" onClick={add}><PlusIcon />{t("source.addTitle")}</Button>
          </Step>
        )}
        <Step n={3} title={t("onboarding.createClient")} about={t("onboarding.createClientAbout")} />
      </ol>
    </EmptyState>
  )
}

/** LAN connections and UniFi OS don't require the VPN Client setup. Keep Add connection available even on a fresh install. A leave
 * of the page while a connection dialog or a name typed on a tile holds a draft asks first. */
export function SlotsPage() {
  const add = useAdd()
  const { blocker, asks, drafts } = useLeaveBlocker({})
  return (
    <DialogDrafts.Provider value={drafts}>
      <div className="flex flex-col gap-4">
        <Loaded query={stateRead} skeleton={<BoardWaiting />}>
          {(data) => {
            const empty = data.slots.length === 0 && !(data.vpnClients.known && data.vpnClients.foreign.length > 0)
            return <Board data={data}>{empty && <GetStarted view={data} add={add} />}</Board>
          }}
        </Loaded>
      </div>
      <LeaveDialog open={asks} blocker={blocker} back={() => null} onDiscard={() => {}} />
    </DialogDrafts.Provider>
  )
}
