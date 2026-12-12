import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, test } from "node:test"
import { installTransportShim, parseSseChunks, type EventCallbacks, type TransportHandler, type TransportRequest } from "./transport.ts"

const ORIGIN = "http://demo.test"
const BASE = "/sidegate/"

class NetworkEventSource {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  readonly url: string
  constructor(url: string | URL) {
    this.url = String(url)
  }
}

const networkCalls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
async function networkFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  networkCalls.push({ input, init })
  return new Response("network")
}

const globals = globalThis as unknown as Record<string, unknown>
const saved = { window: globals.window, location: globals.location, fetch: globals.fetch, EventSource: globals.EventSource }

beforeEach(() => {
  networkCalls.length = 0
  Object.assign(globals, { window: globalThis, location: { origin: ORIGIN }, fetch: networkFetch, EventSource: NetworkEventSource })
})
afterEach(() => {
  Object.assign(globals, saved)
})

/** A handler that records requests and hands its event callbacks to the test. */
function recorder(answer: (req: TransportRequest) => Promise<Response> = async () => new Response("shim", { status: 201 })) {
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
  return { handler, requests, streams }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("parseSseChunks", () => {
  test("splits whole frames, keeps the tail, and reads comments, ids and multi-line data", () => {
    const { frames, rest } = parseSseChunks(": connected\n\nid: 7\ndata: {\"a\":1}\n\ndata: x\ndata: y\n\nevent: z\n\ndata: part")
    assert.deepEqual(frames, [{ kind: "comment" }, { kind: "message", data: "{\"a\":1}", id: "7" }, { kind: "message", data: "x\ny" }])
    assert.equal(rest, "data: part")
    assert.deepEqual(parseSseChunks(rest + "ial\n\n").frames, [{ kind: "message", data: "partial" }])
  })
})

describe("fetch", () => {
  test("routes the page's API to the handler and everything else to the network", async () => {
    const { handler, requests } = recorder()
    installTransportShim(BASE, handler)
    const ours = await window.fetch(`${BASE}api/state?x=1`)
    assert.equal(ours.status, 201)
    assert.equal(await ours.text(), "shim")
    assert.deepEqual(requests.map((r) => [r.method, r.url]), [["GET", `${BASE}api/state?x=1`]])

    for (const other of [`${BASE}index.html`, "/api/state", "https://elsewhere.test/sidegate/api/state"]) {
      assert.equal(await (await window.fetch(other)).text(), "network")
    }
    assert.deepEqual(networkCalls.map((c) => String(c.input)), [`${BASE}index.html`, "/api/state", "https://elsewhere.test/sidegate/api/state"])
    assert.equal(requests.length, 1)
  })

  test("reads a Request's method, headers and body, with init overriding its headers", async () => {
    const { handler, requests } = recorder()
    installTransportShim(BASE, handler)
    const request = new Request(`${ORIGIN}${BASE}api/slots/tv`, { method: "put", headers: { "X-Sidegate-Csrf": "t", "If-Match": "1" }, body: "{\"a\":1}" })
    await window.fetch(request, { headers: [["If-Match", "2"]] })
    assert.deepEqual(requests[0], { method: "PUT", url: `${BASE}api/slots/tv`, headers: { "content-type": "text/plain;charset=UTF-8", "x-sidegate-csrf": "t", "if-match": "2" }, body: "{\"a\":1}", signal: request.signal })
  })

  test("reads a string, a Blob and a URLSearchParams body, and Headers objects", async () => {
    const { handler, requests } = recorder()
    installTransportShim(BASE, handler)
    await window.fetch(new URL(`${ORIGIN}${BASE}api/a`), { method: "POST", body: "text", headers: new Headers({ "Content-Type": "text/plain" }) })
    await window.fetch(`${BASE}api/b`, { method: "POST", body: new Blob(["blob"]) })
    await window.fetch(`${BASE}api/c`, { method: "POST", body: new URLSearchParams({ q: "1" }) })
    assert.deepEqual(requests.map((r) => [r.url, r.body, r.headers]), [
      [`${BASE}api/a`, "text", { "content-type": "text/plain" }],
      [`${BASE}api/b`, "blob", {}],
      [`${BASE}api/c`, "q=1", {}],
    ])
  })

  test("refuses an already aborted request without calling the handler", async () => {
    const { handler, requests } = recorder()
    installTransportShim(BASE, handler)
    await assert.rejects(window.fetch(`${BASE}api/state`, { signal: AbortSignal.abort() }), { name: "AbortError" })
    await assert.rejects(window.fetch(new Request(`${ORIGIN}${BASE}api/state`, { signal: AbortSignal.abort() })), { name: "AbortError" })
    assert.equal(requests.length, 0)
  })

  test("rejects at once when aborted mid-flight, and passes the signal on", async () => {
    let answer!: (r: Response) => void
    const { handler, requests } = recorder(() => new Promise((resolve) => { answer = resolve }))
    installTransportShim(BASE, handler)
    const controller = new AbortController()
    const pending = window.fetch(`${BASE}api/state`, { signal: controller.signal })
    await tick()
    assert.equal(requests[0].signal, controller.signal)
    controller.abort()
    await assert.rejects(pending, { name: "AbortError" })
    answer(new Response("late"))
  })

  test("passes on the handler's failure", async () => {
    installTransportShim(BASE, recorder(async () => { throw new TypeError("down") }).handler)
    await assert.rejects(window.fetch(`${BASE}api/state`), { name: "TypeError", message: "down" })
  })
})

describe("EventSource", () => {
  test("hands other URLs to the original EventSource", () => {
    const { handler, streams } = recorder()
    installTransportShim(BASE, handler)
    const source = new window.EventSource("/elsewhere/api/events")
    assert.ok(source instanceof NetworkEventSource)
    assert.equal(streams.length, 0)
  })

  test("opens, delivers messages in microtasks, and stops on close", async () => {
    const { handler, streams } = recorder()
    installTransportShim(BASE, handler)
    const source = new window.EventSource(`${BASE}api/events`)
    assert.equal(source.url, `${ORIGIN}${BASE}api/events`)
    assert.equal(source.readyState, window.EventSource.CONNECTING)
    assert.equal(streams.length, 0, "the handler starts after the constructor returns")
    await tick()
    assert.equal(streams[0].url, `${BASE}api/events`)

    const seen: string[] = []
    source.onopen = () => seen.push(`onopen ${source.readyState}`)
    source.addEventListener("open", () => seen.push("open"))
    source.onmessage = (ev) => seen.push(`onmessage ${ev.data} ${ev.lastEventId}`)
    source.addEventListener("message", (ev) => seen.push(`message ${(ev as MessageEvent).data}`))

    streams[0].callbacks.open()
    streams[0].callbacks.message("{\"kind\":\"slot\"}", "3")
    assert.deepEqual(seen, [], "nothing is delivered inside the handler's call")
    await tick()
    assert.deepEqual(seen, ["onopen 1", "open", "onmessage {\"kind\":\"slot\"} 3", "message {\"kind\":\"slot\"}"])
    assert.equal(source.readyState, window.EventSource.OPEN)

    streams[0].callbacks.message("queued")
    source.close()
    assert.equal(source.readyState, window.EventSource.CLOSED)
    assert.equal(streams[0].closed, 1)
    source.close()
    assert.equal(streams[0].closed, 1)
    streams[0].callbacks.message("after")
    streams[0].callbacks.error()
    await tick()
    assert.equal(seen.length, 4, "no callbacks after close")
  })

  test("a message before open opens the stream first", async () => {
    const { handler, streams } = recorder()
    installTransportShim(BASE, handler)
    const source = new window.EventSource(`${BASE}api/events`)
    const seen: string[] = []
    source.onopen = () => seen.push("open")
    source.onmessage = (ev) => seen.push(ev.data)
    await tick()
    streams[0].callbacks.message("a")
    await tick()
    assert.deepEqual(seen, ["open", "a"])
  })

  test("an error closes the stream and fires once", async () => {
    const { handler, streams } = recorder()
    installTransportShim(BASE, handler)
    const source = new window.EventSource(`${BASE}api/events`)
    let errors = 0
    source.onerror = () => errors++
    source.addEventListener("error", () => errors++)
    await tick()
    streams[0].callbacks.open()
    streams[0].callbacks.error()
    streams[0].callbacks.error()
    await tick()
    assert.equal(errors, 2)
    assert.equal(source.readyState, window.EventSource.CLOSED)
    assert.equal(streams[0].closed, 1)
  })

  test("closing before the handler starts never starts it", async () => {
    const { handler, streams } = recorder()
    installTransportShim(BASE, handler)
    new window.EventSource(`${BASE}api/events`).close()
    await tick()
    assert.equal(streams.length, 0)
  })

  test("closing inside the handler's call stops the stream it returns", async () => {
    let source!: EventSource
    let closed = 0
    installTransportShim(BASE, {
      fetch: async () => new Response(),
      events() {
        source.close()
        return { close: () => { closed++ } }
      },
    })
    source = new window.EventSource(`${BASE}api/events`)
    await tick()
    assert.equal(closed, 1)
  })
})

test("uninstall puts back the originals", async () => {
  const { handler, requests } = recorder()
  const uninstall = installTransportShim(BASE, handler)
  assert.notEqual(window.fetch, networkFetch)
  assert.notEqual(window.EventSource, NetworkEventSource)
  uninstall()
  assert.equal(window.fetch, networkFetch)
  assert.equal(window.EventSource, NetworkEventSource as unknown as typeof EventSource)
  assert.equal(await (await window.fetch(`${BASE}api/state`)).text(), "network")
  assert.equal(requests.length, 0)
})

test("a synchronous throw from handler.events closes the source and fires error", async () => {
  const uninstall = installTransportShim(BASE, {
    fetch: async () => new Response("ok"),
    events() { throw new Error("relay offline") },
  })
  try {
    const es = new window.EventSource(`${BASE}api/events`)
    let errors = 0
    es.onerror = () => { errors++ }
    await tick()
    assert.equal(es.readyState, 2)
    assert.equal(errors, 1)
  } finally {
    uninstall()
  }
})
