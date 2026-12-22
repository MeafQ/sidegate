import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, test } from "node:test"
import { handlerTransport, parseSseChunks, type EventCallbacks, type TransportHandler, type TransportRequest } from "./transport.ts"
import type { FeedEvents } from "../src/lib/transport.ts"

const ORIGIN = "http://demo.test"
const BASE = "/sidegate/"

/** The browser's own, which the transport must never call or replace. */
const networkFetch = async (): Promise<Response> => { throw new Error("the network was called") }
class NetworkEventSource {
  constructor() { throw new Error("the network was called") }
}

const globals = globalThis as unknown as Record<string, unknown>
const saved = { window: globals.window, location: globals.location, fetch: globals.fetch, EventSource: globals.EventSource }

beforeEach(() => {
  Object.assign(globals, { window: globalThis, location: { origin: ORIGIN }, fetch: networkFetch, EventSource: NetworkEventSource })
})
afterEach(() => {
  assert.equal(globals.fetch, networkFetch, "window.fetch stays the browser's")
  assert.equal(globals.EventSource, NetworkEventSource, "window.EventSource stays the browser's")
  Object.assign(globals, saved)
})

/** A handler that records requests and hands its event callbacks to the test. */
function recorder(answer: (req: TransportRequest) => Promise<Response> = async () => new Response("carried", { status: 201 })) {
  const requests: TransportRequest[] = []
  const streams: Array<{ url: string; callbacks: EventCallbacks; closed: number }> = []
  const handler: TransportHandler = {
    fetch(req) {
      requests.push(req)
      return answer(req)
    },
    events(url, callbacks) {
      const stream = { url, callbacks, closed: 0 }
      streams.push(stream)
      return { close: () => { stream.closed++ } }
    },
  }
  return { transport: handlerTransport(BASE, handler), requests, streams }
}

/** Feed callbacks that log what reaches the page. */
function feed(seen: string[]): FeedEvents {
  return { open: () => seen.push("open"), message: (data) => seen.push(`message ${data}`), keepalive: () => seen.push("keepalive"), error: () => seen.push("error") }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("parseSseChunks", () => {
  test("splits whole frames, keeps the tail, and reads comments, multi-line data and an event's name", () => {
    const { frames, rest } = parseSseChunks(": connected\n\nid: 7\ndata: {\"a\":1}\n\ndata: x\ndata: y\n\nevent: keepalive\ndata: {}\n\ndata: part")
    assert.deepEqual(frames, [
      { kind: "comment" },
      { kind: "event", name: "message", data: "{\"a\":1}" },
      { kind: "event", name: "message", data: "x\ny" },
      { kind: "event", name: "keepalive", data: "{}" },
    ])
    assert.equal(rest, "data: part")
    assert.deepEqual(parseSseChunks(rest + "ial\n\n").frames, [{ kind: "event", name: "message", data: "partial" }])
  })
})

describe("fetch", () => {
  test("hands the handler the path and query, the method, lowercased headers, the body and the signal", async () => {
    const { transport, requests } = recorder()
    const signal = new AbortController().signal
    const res = await transport.fetch(`${BASE}api/slots/tv?x=1`, { method: "put", headers: { "X-Sidegate-Csrf": "t", "If-Match": "\"2\"" }, body: "{\"a\":1}", signal })
    assert.equal(res.status, 201)
    assert.equal(await res.text(), "carried")
    assert.deepEqual(requests, [{ method: "PUT", url: `${BASE}api/slots/tv?x=1`, headers: { "x-sidegate-csrf": "t", "if-match": "\"2\"" }, body: "{\"a\":1}", signal }])
  })

  test("sends no body as the empty one, and takes the page's absolute URL as its path", async () => {
    const { transport, requests } = recorder()
    await transport.fetch(`${ORIGIN}${BASE}api/state`, { method: "GET", headers: {} })
    assert.deepEqual(requests.map((r) => [r.url, r.body]), [[`${BASE}api/state`, ""]])
  })

  test("refuses anything but the page's own API, without calling the handler", async () => {
    const { transport, requests } = recorder()
    for (const other of [`${BASE}index.html`, "/api/state", "/sidegate-x/api/state", "https://elsewhere.test/sidegate/api/state"]) {
      await assert.rejects(transport.fetch(other, { method: "GET", headers: {} }), TypeError, other)
    }
    assert.equal(requests.length, 0)
  })

  test("refuses an already aborted request without calling the handler", async () => {
    const { transport, requests } = recorder()
    await assert.rejects(transport.fetch(`${BASE}api/state`, { method: "GET", headers: {}, signal: AbortSignal.abort() }), { name: "AbortError" })
    assert.equal(requests.length, 0)
  })

  test("rejects at once when aborted mid-flight", async () => {
    let answer!: (r: Response) => void
    const { transport } = recorder(() => new Promise((resolve) => { answer = resolve }))
    const controller = new AbortController()
    const pending = transport.fetch(`${BASE}api/state`, { method: "GET", headers: {}, signal: controller.signal })
    await tick()
    controller.abort()
    await assert.rejects(pending, { name: "AbortError" })
    answer(new Response("late"))
  })

  test("passes on the handler's failure", async () => {
    const { transport } = recorder(async () => { throw new TypeError("down") })
    await assert.rejects(transport.fetch(`${BASE}api/state`, { method: "GET", headers: {} }), { name: "TypeError", message: "down" })
  })
})

describe("events", () => {
  test("delivers open and messages in microtasks, never inside the handler's call, and nothing after close", async () => {
    const { transport, streams } = recorder()
    const seen: string[] = []
    const stream = transport.events(`${BASE}api/events?since=3`, feed(seen))
    assert.equal(streams[0].url, `${BASE}api/events?since=3`)

    streams[0].callbacks.open()
    streams[0].callbacks.open()
    streams[0].callbacks.message("{\"kind\":\"slot\"}")
    streams[0].callbacks.keepalive()
    assert.deepEqual(seen, [], "nothing is delivered inside the handler's call")
    await tick()
    assert.deepEqual(seen, ["open", "message {\"kind\":\"slot\"}", "keepalive"])

    streams[0].callbacks.message("queued")
    stream.close()
    assert.equal(streams[0].closed, 1)
    stream.close()
    assert.equal(streams[0].closed, 1)
    streams[0].callbacks.message("after")
    streams[0].callbacks.keepalive()
    streams[0].callbacks.error()
    await tick()
    assert.deepEqual(seen, ["open", "message {\"kind\":\"slot\"}", "keepalive"], "no callbacks after close")
  })

  test("a message before open opens the feed first", async () => {
    const { transport, streams } = recorder()
    const seen: string[] = []
    transport.events(`${BASE}api/events`, feed(seen))
    streams[0].callbacks.message("a")
    await tick()
    assert.deepEqual(seen, ["open", "message a"])
  })

  test("an error closes the feed and fires once", async () => {
    const { transport, streams } = recorder()
    const seen: string[] = []
    transport.events(`${BASE}api/events`, feed(seen))
    streams[0].callbacks.open()
    streams[0].callbacks.error()
    streams[0].callbacks.error()
    streams[0].callbacks.message("after")
    await tick()
    assert.deepEqual(seen, ["open", "error"])
    assert.equal(streams[0].closed, 1)
  })

  test("a handler that throws, or a URL outside the page's API, errs the feed once", async () => {
    const seen: string[] = []
    handlerTransport(BASE, { fetch: async () => new Response(), events() { throw new Error("feed offline") } }).events(`${BASE}api/events`, feed(seen))
    const { transport, streams } = recorder()
    transport.events("/elsewhere/api/events", feed(seen))
    assert.equal(streams.length, 0)
    assert.deepEqual(seen, [])
    await tick()
    assert.deepEqual(seen, ["error", "error"])
  })
})
