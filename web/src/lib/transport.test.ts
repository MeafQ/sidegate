import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { browserTransport, installTransport, transport, type ApiTransport } from "./transport.ts"

class FakeEventSource {
  static last: FakeEventSource
  readonly url: string
  closed = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(url: string) {
    this.url = url
    FakeEventSource.last = this
  }
  close() { this.closed++ }
}

const calls: Array<{ url: string; init: RequestInit }> = []
const fakeFetch = async (url: string, init: RequestInit) => {
  calls.push({ url, init })
  return new Response("network")
}

const globals = globalThis as unknown as Record<string, unknown>
const saved = { fetch: globals.fetch, EventSource: globals.EventSource }
beforeEach(() => {
  calls.length = 0
  Object.assign(globals, { fetch: fakeFetch, EventSource: FakeEventSource })
})
afterEach(() => {
  assert.equal(globals.fetch, fakeFetch, "fetch stays the browser's")
  assert.equal(globals.EventSource, FakeEventSource, "EventSource stays the browser's")
  Object.assign(globals, saved)
})

test("the browser's transport sends through fetch as it is at the call, same-origin", async () => {
  const signal = new AbortController().signal
  const res = await browserTransport.fetch("/sidegate/api/slots", { method: "POST", headers: { "X-Sidegate-Csrf": "t" }, body: "{}", signal })
  assert.equal(await res.text(), "network")
  assert.deepEqual(calls, [{ url: "/sidegate/api/slots", init: { method: "POST", headers: { "X-Sidegate-Csrf": "t" }, body: "{}", credentials: "same-origin", signal } }])
})

test("the browser's feed is an EventSource whose error ends it", () => {
  const seen: string[] = []
  const stream = browserTransport.events("/sidegate/api/events", { open: () => seen.push("open"), message: (data) => seen.push(data), error: () => seen.push("error") })
  const source = FakeEventSource.last
  assert.equal(source.url, "/sidegate/api/events")
  source.onopen?.()
  source.onmessage?.({ data: "{}" })
  source.onerror?.()
  assert.deepEqual(seen, ["open", "{}", "error"])
  assert.equal(source.closed, 1, "EventSource never retries on its own")
  stream.close()
  source.onmessage?.({ data: "late" })
  source.onerror?.()
  assert.equal(source.closed, 1)
  assert.deepEqual(seen, ["open", "{}", "error"])
})

test("the browser's transport probes a host over no-cors fetch and ignores rejections", async () => {
  const signal = new AbortController().signal
  let rejected = false
  globals.fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    rejected = true
    throw new TypeError("blocked")
  }
  browserTransport.probeHost?.("deadbeef.check.sidegate.internal", signal)
  await Promise.resolve()
  assert.equal(rejected, true)
  assert.deepEqual(calls, [{ url: "https://deadbeef.check.sidegate.internal/", init: { mode: "no-cors", cache: "no-store", signal } }])
  globals.fetch = fakeFetch
})

test("an installed transport carries the page until its dispose puts the browser's back", () => {
  assert.equal(transport(), browserTransport)
  const other: ApiTransport = { fetch: async () => new Response(), events: () => ({ close() {} }) }
  const dispose = installTransport(other)
  assert.equal(transport(), other)
  dispose()
  assert.equal(transport(), browserTransport)
})
