import type { ReactNode } from "react"
import { CheckIcon, PlusIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAdd } from "@/components/app-shell"
import { LeaveDialog, useLeaveBlocker } from "@/components/discard-dialog"
import { DialogDrafts } from "@/components/form-dialog"
import { Loaded } from "@/components/page"
import { Board, BoardWaiting } from "@/components/slot-board"
import { t } from "@/lib/i18n"
import { stateRead } from "@/lib/queries"
import { cn } from "@/lib/utils"

function Step({ n, done = false, title, about, children }: { n: number; done?: boolean; title: string; about?: string; children?: ReactNode }) {
  return (
    <li data-done={done || undefined} className="flex items-center justify-between gap-4 px-4 py-3 @max-[30rem]/main:flex-wrap @max-[30rem]/main:gap-y-2">
      <span className="flex min-w-0 items-center gap-3">
        {done
          ? <span className="bg-success/15 text-success flex size-6 shrink-0 items-center justify-center rounded-full"><CheckIcon aria-label={t("onboarding.done")} className="size-3.5" /></span>
          : <span aria-hidden className="bg-muted text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">{n}</span>}
        <span className="flex min-w-0 flex-col">
          <span className={cn("text-sm font-medium", done && "text-muted-foreground")}>{title}</span>
          {about && <span className="text-muted-foreground">{about}</span>}
        </span>
      </span>
      {children}
    </li>
  )
}

/** Direct and Block need no source, so either step can go first. */
function GetStarted({ sourced, focusAdd, children }: { sourced: boolean; focusAdd: () => boolean; children: ReactNode }) {
  const add = useAdd(focusAdd)
  return (
    <section data-slot="onboarding" aria-label={t("onboarding.title")} className="mx-auto flex w-full max-w-lg flex-col py-6">
      <ol className="bg-card w-full divide-y rounded-lg border text-left">
        {sourced ? <Step n={1} done title={t("onboarding.sourceAdded")} /> : (
          <Step n={1} title={t("onboarding.addServerSource")} about={t("onboarding.addServerSourceAbout")}>
            <Button className="@max-[30rem]/main:w-full" onClick={add}><PlusIcon />{t("source.addTitle")}</Button>
          </Step>
        )}
        <Step n={2} title={t("onboarding.addConnection")} about={t("onboarding.addConnectionAbout")}>{children}</Step>
      </ol>
    </section>
  )
}

export function SlotsPage() {
  const { blocker, asks, drafts } = useLeaveBlocker({})
  return (
    <DialogDrafts.Provider value={drafts}>
      <div className="flex flex-col gap-4">
        <Loaded query={stateRead} skeleton={<BoardWaiting />}>
          {(data) => {
            const empty = data.slots.length === 0 && !(data.vpnClients.known && data.vpnClients.foreign.length > 0)
            return <Board data={data} onboarding={empty ? GetStarted : undefined} />
          }}
        </Loaded>
      </div>
      <LeaveDialog open={asks} blocker={blocker} back={() => null} onDiscard={() => {}} />
    </DialogDrafts.Provider>
  )
}
