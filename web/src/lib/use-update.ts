/* The updater as the page runs it: the automatic check, the presses of Check and Update, and the reload over another release. */
import { useEffect, useRef, useState } from "react"
import { CancelledError, useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { dismiss, say, type Said } from "@/components/toast"
import { ApiError, api, signIn, updateControls, type UpdateView } from "@/lib/api"
import { httpStatus } from "@/lib/format"
import { t } from "@/lib/i18n"
import { keys } from "@/lib/keys"
import { sessionRead, settingsRead, updateRead } from "@/lib/queries"
import { refusalWords, toastWhy } from "@/lib/troubles"
import { moving, pressedSince, type Offer } from "@/lib/update"
import { writesFor } from "@/lib/use-write"
import type { ControlKey } from "@/lib/write"

/** How often the view is read while it is about to change by itself. */
const POLL_MS = 2_000
const PRESS = ["update", "press"]
const CHECK = ["update", "check"]
/** How long a check pressed that found nothing newer says so. */
const UP_TO_DATE_MS = 4_000

/** Reads the view afresh, over what an answer brought: the last read asked is the last to land, whatever order answers came in. A
 * read a reconnect or another reread cancels is asked again, joining any asked since, so two rereads never cancel each other on. */
async function reread(qc: QueryClient, answered?: UpdateView): Promise<UpdateView> {
  await qc.cancelQueries({ queryKey: keys.update })
  if (answered) qc.setQueryData(updateRead.queryKey, answered)
  for (;;) {
    try {
      return await qc.fetchQuery({ ...updateRead, staleTime: 0 })
    } catch (error) {
      if (!(error instanceof CancelledError)) throw error
    }
  }
}

/** The release channel as the page last read it: whether release candidates are offered, or undefined before the settings are read. */
const channelOf = (qc: QueryClient): boolean | undefined => qc.getQueryData(settingsRead.queryKey)?.releaseCandidates

/** A check, sent on the channel the page holds, and the view afresh. Its answer stands over what the page holds only while that
 * channel does: one sent before a move of it (`moved`) offers what the other channel's check found, which the view no longer says.
 * Sent before the settings are read, there is no move to know of. */
async function check(qc: QueryClient, auto: boolean): Promise<{ readonly answered: UpdateView; readonly moved: boolean; readonly read: Promise<UpdateView> }> {
  const channel = channelOf(qc)
  const answered = await api.checkForUpdate(auto)
  const moved = channel !== undefined && channelOf(qc) !== channel
  return { answered, moved, read: reread(qc, moved ? undefined : answered) }
}

/** No answer came, the daemon couldn't say, or the page can't read what it said: the press may have started something. */
export const unsure = (error: unknown): boolean => !(error instanceof ApiError) || error.kind === "network" || error.kind === "mismatch" || error.status >= 500

/** What a failed press says, in the words a write's ending has: its own limit ran out, no answer came, the answer was the page's of
 * another version, a server error's status, or a refusal. None of them says nothing was done: `unsure` keeps what may have been. */
export function ending(id: ControlKey, what: string, error: unknown): Said {
  const danger = (why: string, button: Said["button"] = null): Said => ({ id, mark: "danger", what, why, muted: null, button, stays: button !== null })
  if (!(error instanceof ApiError)) return danger(toastWhy(t("common.failed")))
  if (error.kind === "network") return danger(error.timedOut ? t("write.timedOut") : toastWhy(t("api.noAnswer")))
  if (error.kind === "mismatch") return danger(toastWhy(t("page.pageOutOfDate")))
  if (error.status >= 500) return danger(httpStatus(error.status))
  if (error.kind === "login") return danger(error.status === 401 ? t("write.sessionExpired") : t("write.unifiRefused"), { word: t("write.button.signIn"), icon: "signIn" })
  if (error.reason === null) return danger(httpStatus(error.status))
  return danger(toastWhy(refusalWords({ reason: error.reason, detail: error.detail, message: error.message })))
}

/** Check for a newer release, as a press. Pending until what it found is shown. `upToDate` while this press, answered, found nothing
 * newer, no update running and the check unfailed, for a moment or until the next press; never for a press the channel moved
 * under, which checked the other one. */
export function useCheck(): { readonly out: boolean; readonly upToDate: boolean; readonly press: () => void } {
  const qc = useQueryClient()
  const out = useIsMutating({ mutationKey: CHECK }) > 0
  const [upToDate, setUpToDate] = useState(false)
  useEffect(() => {
    if (!upToDate) return
    const timer = setTimeout(() => setUpToDate(false), UP_TO_DATE_MS)
    return () => clearTimeout(timer)
  }, [upToDate])
  const { mutate } = useMutation({
    mutationKey: CHECK, networkMode: "always",
    mutationFn: async (): Promise<UpdateView | null> => {
      dismiss(updateControls.check)
      try {
        const { answered, moved, read } = await check(qc, false)
        const final = await read.catch(() => answered)
        return moved ? null : final
      } catch (error) {
        say(ending(updateControls.check, t("update.toast.updateCheck"), error), signIn)
        return null
      }
    },
  })
  const press = () => {
    if (out) return
    setUpToDate(false)
    mutate(undefined, { onSuccess: (final) => setUpToDate(final !== null && !final.check.failure && !final.offered && !final.running) })
  }
  return { out, upToDate, press }
}

/** Update, confirmed: one press, sent once. Pending until the view says what became of it. One refused, or with no answer and
 * nothing in the view of it, is a toast, and the view shows what is offered now. */
export function useUpdate(): { readonly out: boolean; readonly press: (offer: Offer) => void } {
  const qc = useQueryClient()
  const out = useIsMutating({ mutationKey: PRESS }) > 0
  const { mutate } = useMutation({
    mutationKey: PRESS, networkMode: "always",
    mutationFn: async ({ version, restartsCore }: Offer) => {
      const before = qc.getQueryData(updateRead.queryKey)
      dismiss(updateControls.update)
      try {
        const answered = await api.update({ version, restartsCore })
        await reread(qc, answered).catch(() => {})
      } catch (error) {
        const after = await reread(qc).catch(() => null)
        if (unsure(error) && after && pressedSince(before, after)) return
        say(ending(updateControls.update, t("update.toast.update"), error), signIn)
      }
    },
  })
  return { out, press: (offer) => { if (!out) mutate(offer) } }
}

/** The app shell's part, on whichever tab: the page's one automatic check as it loads, the view read on while an update runs, the
 * channel's view as it moves, and the release that answers. Another release's is another page's: the tab reloads, or says so and waits to be told, while that would lose something of the
 * reader's. Each release is acted on once. */
export function useUpdateWatch(): void {
  const qc = useQueryClient()
  useQuery({ ...updateRead, refetchInterval: (query) => (query.state.data && moving(query.state.data) ? POLL_MS : false) })
  useEffect(() => { void check(qc, true).then(({ read }) => read).catch(() => {}) }, [qc])
  useChannelWatch(qc)
  const { data: session } = useQuery(sessionRead)
  const releases = useRef<{ readonly loaded: string | null; answered: string | null } | null>(null)
  useEffect(() => {
    if (!session) return
    const { release, version } = session
    releases.current ??= { loaded: release, answered: release }
    const known = releases.current
    if (release === known.answered) return
    known.answered = release
    dismiss(updateControls.release)
    if (release === known.loaded) return
    const reload = () => window.location.reload()
    if (writesFor(qc).unsaved()) say({ id: updateControls.release, mark: "ok", what: t("update.toast.updatedTo", { version }), why: t("update.toast.saveFirst"), muted: null, button: { word: t("update.toast.reload"), icon: "retry" }, stays: true }, reload)
    else reload()
  }, [session, qc])
}

/** A move of the release channel, from this tab's switch or another's: the view read afresh at once, which says nothing the other
 * channel's check found, and the automatic check where checks are, which the daemon runs at once for a channel not yet checked. */
function useChannelWatch(qc: QueryClient): void {
  const { data: settings } = useQuery(settingsRead)
  const channel = useRef<boolean | null>(null)
  useEffect(() => {
    if (!settings) return
    const was = channel.current
    channel.current = settings.releaseCandidates
    if (was === null || was === settings.releaseCandidates) return
    void reread(qc).catch(() => {})
    if (settings.checkForUpdates) void check(qc, true).then(({ read }) => read).catch(() => {})
  }, [settings, qc])
}
