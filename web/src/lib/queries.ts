import { useEffect, useMemo, useRef, useState } from "react"
import { hashKey, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import { z } from "zod"
import { ApiError, api, read, type AnalyticsQuery, type LineageId, type ServerView, type SourceQuery } from "@/lib/api"
import { setDaemonClock } from "@/lib/clock"
import { keys, refreshChanged } from "@/lib/keys"
import { AnalyticsReport, CatalogView, ListText, ListUrl, RefreshEvent, ReplacedEvent, ResourcesView, ServerPage, Session, SettingsView, SourceReport, SourceText, SwitchEvent, UpdateView, View, type ListId, type MatchInput, type Members, type SourceId } from "@/lib/schema"

/** Whether what the page shows is the daemon's now: connected, disconnected since the feed first failed, or signed out once a
 * failed feed's session check, or a read of the state, answered 401 or 403. A disconnected or signed-out page is connected again
 * once a read of the state lands with the feed up. */
export type Connection =
  | { kind: "connected" }
  | { kind: "disconnected"; since: string; streamBack: boolean }
  | { kind: "signedOut"; status: 401 | 403; streamBack: boolean }

/** What moves the connection: the feed lost at a moment, signed out by UniFi with the feed up or not, the feed back, and a read of
 * the state that landed. */
type FeedEvent = { kind: "lost"; at: string } | { kind: "signedOut"; status: 401 | 403; streamBack: boolean } | { kind: "back" } | { kind: "read" }

function connectionAfter(c: Connection, e: FeedEvent): Connection {
  switch (e.kind) {
    case "lost": return { kind: "disconnected", since: c.kind === "disconnected" ? c.since : e.at, streamBack: false }
    case "signedOut": return e
    case "back": return c.kind === "connected" ? c : { ...c, streamBack: true }
    case "read": return c.kind !== "connected" && c.streamBack ? { kind: "connected" } : c
  }
}

const STATE_HASH = hashKey(keys.state)

/** How long a connected page waits on a lost feed before it shows the gateway unreachable: a phone's page shown again finds its
 * socket gone, and the feed's try at once is back well within it. */
export const LOST_GRACE_MS = 2_500

/** The feed's connection, and Reconnect: `reconnect` tries the feed now, and `reconnecting` holds from its press until the try is
 * lost or a read of the state after it answers or fails. */
export type LiveUpdates = { connection: Connection; reconnect: () => void; reconnecting: boolean }

/** Keeps every page current from the daemon's event feed. After a reconnect every read is fetched again, since changes may have
 * gone by unseen. A connected page shows a lost feed only once it has stayed lost for LOST_GRACE_MS, unreachable since it was lost;
 * a signed-out one at once. */
export function useLiveUpdates(): LiveUpdates {
  const qc = useQueryClient()
  const [connection, setConnection] = useState<Connection>({ kind: "connected" })
  const [reconnecting, setReconnecting] = useState(false)
  const feed = useRef<{ reconnect: () => void } | null>(null)
  useEffect(() => {
    /* What the page shows, whether the feed is up, and the wait on a lost feed while the page still shows it connected, which the
     * feed back or signed out ends. */
    const live: { shown: Connection; up: boolean; grace?: ReturnType<typeof setTimeout> } = { shown: { kind: "connected" }, up: false }
    const settle = () => { clearTimeout(live.grace); live.grace = undefined }
    const step = (e: FeedEvent) => {
      if (e.kind === "back" || e.kind === "signedOut") settle()
      live.shown = connectionAfter(live.shown, e)
      setConnection(live.shown)
    }
    /* Only a read counts: a write's answer patched into the state leaves the rest of it as old as it was. A state read that fails
     * ends a Reconnect too, which leaves the page disconnected. */
    const unwatch = qc.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.query.queryHash !== STATE_HASH) return
      if (event.action.type === "error") {
        setReconnecting(false)
        const err = event.action.error
        if (err instanceof ApiError && err.kind === "login" && (err.status === 401 || err.status === 403)) {
          step({ kind: "signedOut", status: err.status, streamBack: live.up })
        }
        return
      }
      if (event.action.type !== "success" || event.action.manual) return
      setReconnecting(false)
      const signedOut = live.shown.kind === "signedOut"
      step({ kind: "read" })
      /* The feed never dropped, so nothing else asks again for the other reads the sign-out failed. */
      if (signedOut && live.shown.kind === "connected") void qc.invalidateQueries({ predicate: (query) => query.state.status === "error" })
    })
    const events = api.events({
      change: (event) => void refreshChanged(qc, event.kind, !document.hidden),
      lost: () => {
        live.up = false
        setReconnecting(false)
        const lost: FeedEvent = { kind: "lost", at: new Date().toISOString() }
        if (live.shown.kind !== "connected") step(lost)
        else live.grace ??= setTimeout(() => { live.grace = undefined; step(lost) }, LOST_GRACE_MS)
      },
      signedOut: (status) => {
        setReconnecting(false)
        step({ kind: "signedOut", status, streamBack: false })
      },
      opened: (again) => {
        live.up = true
        step({ kind: "back" })
        /* The page's first read of the state goes out beside the stream, so a change between the two would be in neither. */
        void refreshChanged(qc, again ? undefined : "state")
      },
    })
    feed.current = events
    /* The page shown again tries a feed that is down at once rather than after its wait, as a phone's page reopened finds it, and
     * a signed-out one asks again, so signing in from another tab reconnects. UniFi checks the session only as a request starts, so
     * a feed can outlive it: that one stays, and a read of the state finds the session back. */
    const wake = () => {
      if (document.visibilityState !== "visible") return
      events.wake()
      if (live.up && live.shown.kind === "signedOut") void qc.refetchQueries({ queryKey: keys.state }, { cancelRefetch: false })
    }
    window.addEventListener("focus", wake)
    document.addEventListener("visibilitychange", wake)
    return () => {
      window.removeEventListener("focus", wake)
      document.removeEventListener("visibilitychange", wake)
      settle()
      unwatch()
      events.close()
      feed.current = null
    }
  }, [qc])
  const reconnect = () => {
    if (reconnecting) return
    setReconnecting(true)
    feed.current?.reconnect()
  }
  return { connection, reconnect, reconnecting }
}

/** Every read the page shows goes through `read`, so one with no answer in 10 s fails and its place shows the failed form with
 * Retry. A read is tried once: offline it fails, and is never parked to be sent later. */
const READ = { networkMode: "always", retry: false } as const

/** How many times a read of every server starts over for a catalogue that changed under it. */
export const SERVER_READ_RESTARTS = 3

/** Every server, a page at a time at the daemon's size. A cursor reads on in the catalogue it came from, and once another is out the
 * daemon refuses it as catalogueChanged: the read starts over from the first page, keeping nothing of the pages before, up to
 * SERVER_READ_RESTARTS times. Any other failure ends it, a cancelled read's too. */
async function allServers(signal: AbortSignal): Promise<ServerView[]> {
  for (let restarts = 0; ; restarts++) {
    try {
      return await serverPages(signal)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof ApiError && error.reason === "catalogueChanged") || restarts === SERVER_READ_RESTARTS) throw error
    }
  }
}

async function serverPages(signal: AbortSignal): Promise<ServerView[]> {
  const items: ServerView[] = []
  let cursor = ""
  do {
    const page = await read(ServerPage, cursor === "" ? "api/servers" : `api/servers?cursor=${encodeURIComponent(cursor)}`, signal)
    items.push(...page.items)
    cursor = page.next
  } while (cursor)
  return items
}

const windowParams = (q: SourceQuery) => new URLSearchParams({ from: q.from, to: q.to, bucket: `${q.bucketSeconds}s` })

function analyticsPath(q: AnalyticsQuery): string {
  const params = windowParams(q)
  q.lineages?.forEach((l) => params.append("lineage", l))
  return `api/analytics?${params}`
}

/** The two reads a write settles on. use-write.ts keeps both observed while the page is open, so a write's read is always asked. */
export const stateRead = queryOptions({
  ...READ, queryKey: keys.state,
  queryFn: async ({ signal }) => {
    const sentAt = Date.now()
    const view = await read(View, "api/state", signal)
    setDaemonClock(view.generatedAt, sentAt)
    return view
  },
})
/** A fresh inventory each time the client picker opens. Never keep it between opens. */
export const unifiClientsRead = queryOptions({ ...READ, queryKey: keys.unifiClients, queryFn: ({ signal }) => api.unifiClients(signal), gcTime: 0, staleTime: "static" })
export const settingsRead = queryOptions({ ...READ, queryKey: keys.settings, queryFn: ({ signal }) => read(SettingsView, "api/settings", signal) })


export const serversRead = queryOptions({ ...READ, queryKey: keys.servers, queryFn: ({ signal }) => allServers(signal) })
/** The build that answers. The page reloads itself over another release's. The CSRF token api.ts keeps is read on its own. */
export const sessionRead = queryOptions({ ...READ, queryKey: keys.session, queryFn: ({ signal }) => read(Session, "api/session", signal) })
/** The build About shows, what is offered over it, and the update that runs or ended last. */
export const updateRead = queryOptions({ ...READ, queryKey: keys.update, queryFn: ({ signal }) => read(UpdateView, "api/update", signal) })
/** How often Settings reads api/resources while it shows them. */
export const RESOURCES_POLL_MS = 5_000
/** What sidegated and Xray take of the gateway and what /data holds. The daemon samples it only when asked, so it is read every
 * RESOURCES_POLL_MS only while Settings is open and the tab is shown, and a hidden tab asks nothing. */
export const resourcesRead = queryOptions({
  ...READ, queryKey: keys.resources, queryFn: ({ signal }) => read(ResourcesView, "api/resources", signal),
  refetchInterval: () => (document.hidden ? false : RESOURCES_POLL_MS), refetchIntervalInBackground: false,
})
/** The code that draws a server's week, with the chart library: a read like the week's own, whose place shows it failed and retries it. */
export const chartCode = queryOptions({ ...READ, queryKey: keys.chartCode, queryFn: () => import("@/components/server-chart"), staleTime: Infinity, gcTime: Infinity })
export const switchesRead = queryOptions({ ...READ, queryKey: keys.switches, queryFn: ({ signal }) => read(z.array(SwitchEvent), "api/switches", signal) })
export const analyticsRead = (q: AnalyticsQuery, enabled = true) =>
  queryOptions({ ...READ, queryKey: keys.analytics(q), queryFn: ({ signal }) => read(AnalyticsReport, analyticsPath(q), signal), placeholderData: (prev) => prev, enabled })
/** Every source's buckets, each summed over its servers by the daemon, so its size is sources by steps however many servers they list. */
export const sourceAnalyticsRead = (q: SourceQuery) =>
  queryOptions({ ...READ, queryKey: keys.sourceAnalytics(q), queryFn: ({ signal }) => read(SourceReport, `api/analytics/sources?${windowParams(q)}`, signal), placeholderData: (prev) => prev })

export const useView = () => useQuery(stateRead)
export const useServers = () => useQuery(serversRead)
export const replacedRead = queryOptions({ ...READ, queryKey: keys.replaced, queryFn: ({ signal }) => read(z.array(ReplacedEvent), "api/replaced", signal) })
export const useRefreshes = (id: SourceId, enabled = true) =>
  useQuery({ ...READ, queryKey: keys.refreshes(id), queryFn: ({ signal }) => read(z.array(RefreshEvent), `api/sources/${id}/refreshes`, signal), enabled })
/** The release offered over the one that runs, for the marks that lead to it. */
export function useOffered() {
  const { data } = useQuery(updateRead)
  return data?.running ? null : data?.offered ?? null
}
const StoredUrl = z.strictObject({ url: z.string() })
/** A source's stored URL, read for the source as the page last saw it, at `revision`, only while the reader asks to see it, and
 * forgotten once no one shows it. */
export const useSourceUrl = (id: SourceId, revision: number, enabled: boolean) =>
  useQuery({ ...READ, queryKey: keys.sourceUrl(id, revision), queryFn: async ({ signal }) => (await read(StoredUrl, `api/sources/${id}/url`, signal)).url, enabled, gcTime: 0, staleTime: Infinity })
/** A pasted source's servers as one document, read while its Settings are open, at `revision`, and forgotten after. */
export const sourceTextRead = (id: SourceId, revision: number, enabled: boolean) =>
  queryOptions({ ...READ, queryKey: keys.sourceText(id, revision), queryFn: async ({ signal }) => (await read(SourceText, `api/sources/${id}/text`, signal)).text, enabled, gcTime: 0, staleTime: Infinity })
/** One pasted server's text, read while its editor is open and forgotten after. */
export const serverTextRead = (id: SourceId, server: LineageId, revision: number, enabled: boolean) =>
  queryOptions({ ...READ, queryKey: keys.serverText(id, server, revision), queryFn: async ({ signal }) => (await read(SourceText, `api/sources/${id}/servers/${server}/text`, signal)).text, enabled, gcTime: 0, staleTime: Infinity })
/** A feed's stored URL, as a source's, never cached. */
export const useListUrl = (id: ListId, revision: number, enabled: boolean) =>
  useQuery({ ...READ, queryKey: keys.listUrl(id, revision), queryFn: async ({ signal }) => (await read(ListUrl, `api/lists/${id}/url`, signal)).url, enabled, gcTime: 0, staleTime: Infinity })
/** Pasted text and the revision it is of, read while its editor is open and forgotten after. */
export const listTextRead = (id: ListId, revision: number, enabled: boolean) =>
  queryOptions({ ...READ, queryKey: keys.listText(id, revision), queryFn: ({ signal }) => read(ListText, `api/lists/${id}/text`, signal), enabled, gcTime: 0, staleTime: Infinity })
/** A bundle's catalog at the list's revision, read when something asks for its tags: its page, or a rule's picker searching them. */
export const catalogRead = (id: ListId, revision: number, enabled = true) =>
  queryOptions({ ...READ, queryKey: keys.catalog(id, revision), queryFn: ({ signal }) => read(CatalogView, `api/lists/${id}/catalog`, signal), enabled, staleTime: Infinity })
/** Where a destination goes, against what the daemon last published and a draft's rules when one is sent. Null input asks nothing. */
export const useMatch = (input: MatchInput | null) =>
  useQuery({ ...READ, queryKey: keys.match(input ?? { query: "" }), queryFn: ({ signal }) => api.match(input as MatchInput, signal), enabled: input !== null, gcTime: 30_000 })
export const useAnalytics = (q: AnalyticsQuery, enabled = true) => useQuery(analyticsRead(q, enabled))

/** A preview of a rule as the page has it: no answer yet; refused or failed, with what the last answer matched if one stands; or
 * an answer, `current` while it is for these members over this list and no newer list is on its way. */
export type PreviewRead =
  | { state: "waiting" }
  | { state: "failed"; error: unknown; matched: readonly LineageId[] | null }
  | { state: "read"; matched: readonly LineageId[]; current: boolean }

/** What the daemon says `members` resolve to over the server list the page holds. Each new list is asked about again, after it
 * arrives, so an answer never predates the rows it filters. The last answer stays while the next is read. */
export function useGroupPreview(members: Members, enabled = true): PreviewRead {
  const list = useServers()
  const preview = useQuery({
    queryKey: keys.groupPreview(members, list.dataUpdatedAt),
    queryFn: ({ signal }) => api.previewGroup(members, signal),
    enabled, retry: false, gcTime: 0, placeholderData: (previous) => previous,
  })
  const matched = preview.data?.matched ?? null
  if (preview.isError) return { state: "failed", error: preview.error, matched }
  if (matched === null) return { state: "waiting" }
  return { state: "read", matched, current: !list.isFetching && preview.isSuccess && !preview.isPlaceholderData && !preview.isFetching }
}

/** Servers by id, for every page that names a server from an id. */
export function useServerIndex(): Map<LineageId, ServerView> {
  const { data } = useServers()
  return useMemo(() => new Map((data ?? []).map((l) => [l.id, l])), [data])
}

/** A value that settles a moment after the typing stops, so a preview reads what was meant and not each keystroke. */
export function useSettled<T>(value: T, delay = 250): T {
  const [settled, setSettled] = useState(value)
  const key = JSON.stringify(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay)
    return () => clearTimeout(timer)
    // The key stands for the value, so an equal value in a new object restarts nothing.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key, delay])
  return settled
}
