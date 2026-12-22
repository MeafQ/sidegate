/* The tab's one Traffic recording, owned by this browser tab for its lifetime in JS memory only (never web storage): a random token
 * made once per tab, the reads that keep the recording alive while it runs (even while visiting another page in the app), its
 * Record, Stop and Clear, and its release as the tab closes. Kept out of the query cache, so no resync or focus refetch can trade a
 * stopped snapshot for the daemon's later idle. */
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { replaceEqualDeep } from "@tanstack/react-query"
import { dismiss, say } from "@/components/toast"
import { ApiError, api, signIn, type RecordingView } from "@/lib/api"
import { t } from "@/lib/i18n"
import { ending, unsure } from "@/lib/use-update"
import type { ControlKey } from "@/lib/write"

/** Owner reads while recording and on Traffic: rows arrive this often. */
export const RECORDING_POLL_MS = 2_000
/** The first owner read after Record, or a Clear that records on: soon, so the first rows don't wait a whole poll. */
export const RECORDING_FIRST_POLL_MS = 500
/** Owner reads while recording and away from Traffic or hidden: only the heartbeat, well inside the daemon's 30 s. */
export const RECORDING_HEARTBEAT_MS = 10_000
/** Reads while another tab records, shown on Traffic only, so this one unlocks once that one ends. */
export const RECORDING_BUSY_MS = 5_000

const CONTROL = "recording" as ControlKey

export type RecorderPress = "start" | "stop" | "clear"
export type RecorderRead = { error: unknown; retry: () => void; retrying: boolean }

/** 32 hex characters from getRandomValues: a page on a plain-HTTP LAN address has no crypto.randomUUID. */
const recordToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")

const WHAT: Record<RecorderPress, () => string> = {
  start: () => t("traffic.toast.start"),
  stop: () => t("traffic.toast.stop"),
  clear: () => t("traffic.toast.clear"),
}

/** Whether `truth`, read after a press had no clear answer, shows what the press was for: another recording runs after Record, none
 * after Stop, and the one it cleared is gone. */
function landed(press: RecorderPress, before: RecordingView | null, truth: RecordingView): boolean {
  const another = truth.generation !== before?.generation
  if (press === "start") return truth.state === "recording" && another
  return press === "stop" ? truth.state !== "recording" : another
}

/** `next`'s rows, each that says what it did in `was` as the same object, and all of them as the same list, so a read that brings
 * nothing new draws nothing again. */
function sameRows(was: RecordingView | null, next: RecordingView): RecordingView["items"] {
  const before = new Map(was?.items.map((item) => [item.id, item]))
  const items = next.items.map((item) => replaceEqualDeep(before.get(item.id), item))
  return was?.items.length === items.length && items.every((item, i) => item === was.items[i]) ? was.items : items
}

/** A refusal in the recorder's own words where the daemon's reason has some, else a write's ending's. */
function refused(press: RecorderPress, error: unknown) {
  const said = ending(CONTROL, WHAT[press](), error)
  if (!(error instanceof ApiError)) return said
  if (error.reason === "busy") return { ...said, why: t("traffic.busyWhy") }
  if (error.reason === "stale") return { ...said, why: t("traffic.staleWhy") }
  return said
}

export type Recorder = {
  /** The last answer, null until Traffic's first read answers. A recording the daemon lost reads as stopped, with the rows it last sent. */
  readonly view: RecordingView | null
  /** The daemon lost this tab's recording: it restarted, or missed the tab's reads for too long, as while the computer slept. */
  readonly lost: boolean
  /** The first read's failure, or a later one's while recording. */
  readonly failure: RecorderRead | null
  /** The press that is out. */
  readonly pressing: RecorderPress | null
  /** A press with no answer that the read after it shows didn't land: where it was pressed, with its Retry. */
  readonly noAnswer: { readonly press: RecorderPress; readonly status: number | null } | null
  /** When this tab's own recording started on this tab's clock, for the ticking time. */
  readonly startedLocal: number | null
  readonly press: (press: RecorderPress) => void
}

type Store = Recorder & {
  /** Tells the store whether Traffic is mounted and has connections to record. */
  readonly watch: (onTraffic: boolean, enabled: boolean) => void
}

const RecordingContext = createContext<Store | null>(null)

/** Holds the tab's Traffic recording across in-app navigation so leaving Traffic never wipes an active recording or a stopped
 * snapshot. Sends zero requests until Traffic opens with connections. */
export function RecordingProvider({ children }: { children: ReactNode }) {
  const [token] = useState(recordToken)
  const [page, setPage] = useState({ onTraffic: false, enabled: false })
  const [view, setView] = useState<RecordingView | null>(null)
  const [lost, setLost] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)
  const [retrying, setRetrying] = useState(false)
  const [pressing, setPressing] = useState<RecorderPress | null>(null)
  const [noAnswer, setNoAnswer] = useState<Recorder["noAnswer"]>(null)
  const [startedLocal, setStartedLocal] = useState<number | null>(null)
  const [hidden, setHidden] = useState(() => document.hidden)
  const [reads, setReads] = useState(0)
  /* A Start, or a Clear that records on, answered: its generation, until the read after it lands. */
  const [fresh, setFresh] = useState<string | null>(null)
  /* True when returning to Traffic in a state that should check the gateway once (recording, idle, or busy — never a stopped snapshot). */
  const [checkOnReturn, setCheckOnReturn] = useState(false)
  /* What the tab holds now, for its release and for a read that lands after a press, and when the daemon last answered. */
  const held = useRef<RecordingView | null>(null)
  const heard = useRef(0)
  /* Each press moves this on, so a read sent before it never lands over its answer. */
  const epoch = useRef(0)

  const apply = (answer: RecordingView, pressed = false) => {
    const was = held.current
    const gone = was?.state === "recording" && (answer.state === "idle" || answer.state === "busy")
    const next: RecordingView = gone ? { ...was, state: "stopped", stoppedAt: new Date(heard.current).toISOString() }
      : { ...answer, items: sameRows(was, answer) }
    heard.current = Date.now()
    setFresh(pressed && next.state === "recording" ? next.generation : null)
    setCheckOnReturn(false)
    held.current = next
    setView(next)
    setLost(gone)
    if (next.state !== "recording" && next.state !== "stopped") setStartedLocal(null)
    else if (next.state === "recording" && (was?.state !== "recording" || was.startedAt !== next.startedAt)) setStartedLocal(Date.now())
  }

  useEffect(() => {
    const seen = () => setHidden(document.hidden)
    document.addEventListener("visibilitychange", seen)
    return () => document.removeEventListener("visibilitychange", seen)
  }, [])

  const watch = useCallback((onTraffic: boolean, enabled: boolean) => {
    setPage((was) => {
      if (was.onTraffic === onTraffic && was.enabled === enabled) return was
      if (onTraffic && enabled && !was.onTraffic && held.current !== null && held.current.state !== "stopped") {
        setCheckOnReturn(true)
      }
      return { onTraffic, enabled }
    })
  }, [])

  /* Poll schedule:
   * - Never visited Traffic (or no slots): no reads.
   * - Recording: fast on Traffic & visible (500ms first, then 2s); 10s heartbeat while hidden or on another page in the app.
   * - Stopped: no reads; snapshot stays in this tab's memory across navigation until Clear, Record, or tab close.
   * - Idle: one read when Traffic opens/returns, then none.
   * - Busy: every 5s while on Traffic & visible. */
  const state = view?.state ?? null
  const unread = view === null
  const failed = failure !== null
  const first = fresh !== null && fresh === view?.generation
  const activeOnTraffic = page.onTraffic && page.enabled
  useEffect(() => {
    if (pressing !== null) return
    const wait = state === "recording"
      ? (activeOnTraffic && !hidden ? (checkOnReturn || retrying ? 0 : first ? RECORDING_FIRST_POLL_MS : RECORDING_POLL_MS) : RECORDING_HEARTBEAT_MS)
      : !activeOnTraffic ? null
        : unread || retrying || checkOnReturn ? (unread && failed && !retrying ? null : 0)
        : state === "busy" && !hidden ? RECORDING_BUSY_MS : null
    if (wait === null) return
    const ac = new AbortController()
    const at = epoch.current
    const timer = setTimeout(() => {
      void api.recording(token, ac.signal).then((answer) => {
        if (ac.signal.aborted || epoch.current !== at) return
        setFailure(null)
        setRetrying(false)
        setReads((n) => n + 1)
        apply(answer)
      }, (error: unknown) => {
        if (ac.signal.aborted || epoch.current !== at) return
        setFailure(error)
        setRetrying(false)
        setCheckOnReturn(false)
        setReads((n) => n + 1)
      })
    }, wait)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
    /* A read's end moves `reads`, which schedules the next one. */
  }, [state, unread, failed, first, hidden, pressing, reads, retrying, checkOnReturn, token, activeOnTraffic])

  /* Left to run out, the recording would keep every tab, this one reloaded among them, from recording for half a minute or more. */
  useEffect(() => {
    const leave = () => { if (held.current?.state === "recording" || held.current?.state === "stopped") api.endRecording(token) }
    const back = (e: PageTransitionEvent) => { if (e.persisted) setCheckOnReturn(true) }
    window.addEventListener("pagehide", leave)
    window.addEventListener("pageshow", back)
    return () => {
      window.removeEventListener("pagehide", leave)
      window.removeEventListener("pageshow", back)
    }
  }, [token])

  const press = (kind: RecorderPress) => {
    const before = held.current
    if (pressing !== null) return
    if (kind !== "start" && (before === null || before.generation === "")) return
    dismiss(CONTROL)
    setNoAnswer(null)
    setPressing(kind)
    const at = ++epoch.current
    const sent = kind === "start" ? api.startRecording(token, "")
      : kind === "stop" ? api.stopRecording(token, before?.generation ?? "")
      : api.clearRecording(token, before?.generation ?? "")
    void sent.then((answer) => {
      if (epoch.current !== at) return
      setFailure(null)
      apply(answer, true)
    }, async (error: unknown) => {
      const truth = await api.recording(token).catch(() => null)
      if (epoch.current !== at) return
      const done = truth !== null && landed(kind, before, truth)
      /* A press that didn't land leaves a stopped recording as it was: only this tab still has its rows. */
      if (truth && (done || before?.state !== "stopped")) {
        setFailure(null)
        apply(truth, true)
      }
      if (done) return
      if (unsure(error)) setNoAnswer({ press: kind, status: error instanceof ApiError && error.status >= 500 ? error.status : null })
      else say(refused(kind, error), signIn)
    }).finally(() => setPressing(null))
  }

  const retry = () => {
    if (retrying) return
    setRetrying(true)
    setReads((n) => n + 1)
  }

  const store: Store = {
    view,
    lost,
    failure: failure === null ? null : { error: failure, retry, retrying },
    pressing,
    noAnswer,
    startedLocal,
    press,
    watch,
  }
  return createElement(RecordingContext.Provider, { value: store }, children)
}

/** Connects the Traffic page to the tab's shared recorder. */
export function useRecording(enabled = true): Recorder {
  const store = useContext(RecordingContext)
  if (store === null) throw new Error("useRecording must be used within RecordingProvider")
  const { watch } = store
  useEffect(() => {
    watch(true, enabled)
    return () => watch(false, false)
  }, [watch, enabled])
  return store
}

/** Whether this tab currently has a live Traffic recording running (for the sidebar indicator). */
export function useIsRecording(): boolean {
  const store = useContext(RecordingContext)
  return store?.view?.state === "recording"
}
