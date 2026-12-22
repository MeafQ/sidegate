import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { browserTransport, installTransport, transport, type ApiTransport } from "./transport.ts"

class FakeEventSource extends EventTarget {
  static last: FakeEventSource
  readonly url: string
  closed = false
  constructor(url: string) {
    super()
    this.url = url
    FakeEventSource.last = this
  }
  close() { this.closed = true }
  send(name: string, data = "") { this.dispatchEvent(new MessageEvent(name, { data })) }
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

test("the browser's feed is an EventSource whose keepalives are heard and whose error ends it", () => {
  const seen: string[] = []
  browserTransport.events("/sidegate/api/events", { open: () => seen.push("open"), message: (data) => seen.push(data), keepalive: () => seen.push("keepalive"), error: () => seen.push("error") })
  const source = FakeEventSource.last
  assert.equal(source.url, "/sidegate/api/events")
  source.send("open")
  source.send("message", "{\"kind\":\"slot\"}")
  source.send("keepalive", "{}")
  source.send("error")
  const heard = ["open", "{\"kind\":\"slot\"}", "keepalive", "error"]
  assert.deepEqual(seen, heard)
  assert.equal(source.closed, true, "EventSource never retries on its own")
  for (const name of ["message", "keepalive", "error"]) source.send(name, "late")
  assert.deepEqual(seen, heard, "nothing after it ended")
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
