import assert from "node:assert/strict"
import { after, afterEach, before, beforeEach, describe, mock, test } from "node:test"
import { z } from "zod"
import type { ApiTransport, FeedEvents } from "./transport.ts"
import type { Answer, Write } from "./write.ts"

type Transport = {
  api: { unifiClients: (signal: AbortSignal) => Promise<unknown>; inspectList: (target: { url: string }) => Promise<unknown> }
  errorWords: (error: unknown) => string
  attempt: (write: Write<unknown>, answer: z.ZodType<unknown>, heal: boolean, signal: AbortSignal) => Promise<Answer>
  session: () => Promise<void>
  read: <T>(schema: z.ZodType<T>, path: string) => Promise<T>
  signIn: () => void
}
type Feed = { close: () => void; reconnect: () => void; wake: () => void }
type FeedApi = { api: { events: (handlers: { change: (event: unknown) => void; lost: () => void; signedOut: (status: 401 | 403) => void; opened: (again: boolean) => void }) => Feed } }

const { pageModules } = await import(new URL("../../tests/page-modules.mjs", import.meta.url).href)
let close: () => Promise<void>
let transport: Transport
let installTransport: (next: ApiTransport) => () => void
let setLocale: (next: "en" | "ru") => Promise<void>
let presses: { ending: (id: string, what: string, error: unknown) => { why: string; button: { word: string } | null }; unsure: (error: unknown) => boolean }

type Sent = { url: string; method: string; headers: Record<string, string>; body: string | null }
let sent: Sent[] = []
let answer: (sent: Sent, signal: AbortSignal | null) => Promise<Response>
let token = "t1"

before(async () => {
  const loaded = await pageModules("/src/lib/api.ts", "/src/lib/transport.ts", "/src/lib/use-update.ts", "/src/lib/i18n.ts")
  transport = loaded.modules[0]
  installTransport = loaded.modules[1].installTransport
  presses = loaded.modules[2]
  setLocale = loaded.modules[3].setLocale
  close = loaded.close
})
after(() => close())

beforeEach(() => {
  sent = []
  token = "t1"
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const request = { url, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>) }, body: (init.body as string | undefined) ?? null }
    sent.push(request)
    if (url.endsWith("api/session")) return Response.json({ user: "owner", csrf: token, version: "v0.1.0", release: "0123456789ab" })
    return answer(request, init.signal ?? null)
  }) as typeof fetch
})

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } }))
const html = (status: number) => () => Promise.resolve(new Response("<h1>no</h1>", { status, headers: { "Content-Type": "text/html" } }))
const tick: Write<unknown> = { key: "k1", method: "PUT", path: "model/boxes/l-ams", bytes: '{"ticked":true}', precondition: null, made: null, pressed: { ticked: true }, edits: new Map() }
const Ticked = z.strictObject({ ticked: z.boolean() })
const once = (write: Write<unknown> = tick, heal = false) => transport.attempt(write, Ticked, heal, new AbortController().signal)

test("the client picker sends one cancellable GET and leaves the session alone", async () => {
  const controller = new AbortController()
  answer = (_request, signal) => new Promise((_resolve, reject) => {
    assert.ok(signal)
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  const pending = transport.api.unifiClients(controller.signal)
  controller.abort()
  await assert.rejects(pending)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, "GET")
  assert.ok(sent[0].url.endsWith("api/unifi/clients"))
})

describe("one attempt of a write, parsed into an Answer", () => {
  const cases: [string, () => Promise<Response>, Answer][] = [
    ["a 2xx that fits, with its revision, is a yes", json(200, { ticked: true }, { "Sidegate-Revision": "42" }), { kind: "yes", revision: 42, body: { ticked: true } }],
    ["a 2xx with no Sidegate-Revision may have landed", json(200, { ticked: true }), { kind: "unknown", status: 200 }],
    ["a 2xx that doesn't fit its schema landed, on a daemon of another version", json(200, { ticked: true, since: "tomorrow" }, { "Sidegate-Revision": "42" }), { kind: "skewed" }],
    ["a 2xx with neither its schema nor a Sidegate-Revision may have landed", json(200, { ticked: "yes" }), { kind: "unknown", status: 200 }],
    ["a 2xx that isn't JSON may have landed", () => Promise.resolve(new Response("{", { status: 200, headers: { "Sidegate-Revision": "42" } })), { kind: "unknown", status: 200 }],
    ["the daemon's 412 names the stored revision in its body", json(412, { kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: 6 }, { "Sidegate-Revision": "9" }), { kind: "conflict", revision: 9, stored: 6 }],
    ["the daemon's 412 names it in ETag alone", json(412, { kind: "staleRevision", reason: "stale", message: "Changed." }, { ETag: 'W/"7"', "Sidegate-Revision": "9" }), { kind: "conflict", revision: 9, stored: 7 }],
    ["the daemon's own 422 is its refusal, with its reason", json(422, { kind: "validation", reason: "serverGone", message: "No such server." }, { "Sidegate-Revision": "9" }), { kind: "refused", revision: 9, status: 422, code: "validation", reason: "serverGone", detail: null, message: "No such server." }],
    ["the daemon's 404 is its refusal", json(404, { kind: "validation", reason: "slotGone", message: "No such item." }, { "Sidegate-Revision": "9" }), { kind: "refused", revision: 9, status: 404, code: "validation", reason: "slotGone", detail: null, message: "No such item." }],
    ["the daemon's refusal of a pasted entry has its line and why it is none", json(422, { kind: "validation", reason: "badRuleEntry", message: "Invalid entry on line 2.", detail: "Invalid entry on line 2", line: 2, fault: "invalid" }, { "Sidegate-Revision": "9" }),
      { kind: "refused", revision: 9, status: 422, code: "validation", reason: "badRuleEntry", detail: "Invalid entry on line 2", message: "Invalid entry on line 2.", line: 2, fault: "invalid" }],
    ["the daemon's refusal of a rule's entry pins it, with why it is none", json(422, { kind: "validation", reason: "badRuleEntry", message: "Private.", ruleIndex: 0, entryIndex: 1, entry: "10.0.0.0/8", fault: "private" }, { "Sidegate-Revision": "9" }),
      { kind: "refused", revision: 9, status: 422, code: "validation", reason: "badRuleEntry", detail: null, message: "Private.", fault: "private", pinned: { ruleIndex: 0, entryIndex: 1, entry: "10.0.0.0/8" } }],
    ["the daemon's refusal of a URL it couldn't read has the failure's code", json(422, { kind: "validation", reason: "fetchFailed", message: "HTTP 404.", detail: "HTTP 404", failure: "http_404" }, { "Sidegate-Revision": "9" }),
      { kind: "refused", revision: 9, status: 422, code: "validation", reason: "fetchFailed", detail: "HTTP 404", message: "HTTP 404.", failure: "http_404" }],
    ["the daemon's csrf refusal is a token to heal", json(403, { kind: "csrf", reason: "tokenExpired", message: "The page's token expired." }, { "Sidegate-Revision": "9" }), { kind: "token", status: 403 }],
    ["UniFi's 403 is a token to heal", html(403), { kind: "token", status: 403 }],
    ["UniFi's 401 is a token to heal", json(401, { error: "unauthorized" }), { kind: "token", status: 401 }],
    ["a 413 from in front stored nothing and says its code", html(413), { kind: "front", status: 413, retry: false }],
    ["a 429 from in front stored nothing and may take later", html(429), { kind: "front", status: 429, retry: true }],
    ["a plain 404 from in front stored nothing", html(404), { kind: "front", status: 404, retry: false }],
    ["a daemon refusal with no Sidegate-Revision can't be read", json(422, { kind: "validation", reason: "serverGone", message: "No such server." }), { kind: "unknown", status: 422 }],
    ["the daemon's 503 may have landed", json(503, { kind: "unavailable", reason: "unavailable", message: "Busy." }, { "Sidegate-Revision": "9" }), { kind: "unknown", status: 503 }],
    ["the daemon's 503 for a disk that takes no write is its refusal", json(503, { kind: "unavailable", reason: "storageFault", message: "The storage is full." }, { "Sidegate-Revision": "9" }), { kind: "refused", revision: 9, status: 503, code: "unavailable", reason: "storageFault", detail: null, message: "The storage is full." }],
    ["nginx's 502 may have landed", html(502), { kind: "unknown", status: 502 }],
    ["no connection may have landed", () => Promise.reject(new TypeError("fetch failed")), { kind: "unknown", status: 0 }],
  ]
  for (const [name, respond, expected] of cases) {
    test(name, async () => {
      answer = respond
      assert.deepEqual(await once(), expected)
    })
  }
})

test("a preview's refusal says why by its codes", async () => {
  answer = json(422, { kind: "validation", reason: "fetchFailed", message: "Request timed out.", detail: "Go's own words", failure: "timeout" })
  await assert.rejects(transport.api.inspectList({ url: "https://lists.example/a" }), (error: { reason: string }) => error.reason === "fetchFailed" && transport.errorWords(error) === "Timeout")
})

test("a failed read is worded in the language the page has as it shows", async () => {
  const cases: [() => Promise<Response>, string, string][] = [
    [() => Promise.reject(new TypeError("fetch failed")), "Gateway not answering", "Шлюз не отвечает"],
    [json(200, "no view"), "Bad answer from the gateway: page and daemon may differ in version", "Неверный ответ шлюза: версии интерфейса и демона могут не совпадать"],
    [html(401), "Signed out of UniFi. Sign in again.", "Вы вышли из UniFi. Войдите снова."],
    [html(403), "Refused by UniFi. Sign in again.", "Отклонено UniFi. Войдите снова."],
    [html(502), "HTTP 502", "HTTP 502"],
    [json(404, { kind: "validation", reason: "groupGone", message: "No such group." }), "Group removed", "Группа удалена"],
  ]
  const errors = mock.method(console, "error", () => {})
  for (const [respond, english, russian] of cases) {
    answer = respond
    const error = await transport.read(z.object({ revision: z.number() }), "api/state").then(() => assert.fail("the read landed"), (e: unknown) => e)
    assert.equal(transport.errorWords(error), english)
    await setLocale("ru")
    assert.equal(transport.errorWords(error), russian)
    await setLocale("en")
  }
  errors.mock.restore()
})

describe("what one attempt sends", () => {
  test("its key, its exact bytes, both tokens and no precondition for a tick", async () => {
    await transport.session()
    answer = json(200, { ticked: true }, { "Sidegate-Revision": "1", "X-Csrf-Token": "unifi-1" })
    await once()
    await once()
    const [first, second] = sent.filter((s) => s.method === "PUT")
    assert.equal(first.headers["Idempotency-Key"], "k1")
    assert.equal(first.body, '{"ticked":true}')
    assert.equal(first.headers["Content-Type"], "application/json")
    assert.equal(first.headers["X-Sidegate-Csrf"], "t1")
    assert.equal(first.headers["If-Match"], undefined)
    assert.equal(first.headers["If-None-Match"], undefined)
    assert.equal(second.headers["X-Csrf-Token"], "unifi-1", "UniFi's token the first answer handed out goes on the next")
  })

  test("a replace sends If-Match, a create If-None-Match, a bodiless write no Content-Type", async () => {
    answer = json(200, {}, { "Sidegate-Revision": "1" })
    await transport.attempt({ ...tick, precondition: { kind: "replace", revision: 4 } }, z.unknown(), false, new AbortController().signal)
    await transport.attempt({ ...tick, precondition: { kind: "create" } }, z.unknown(), false, new AbortController().signal)
    await transport.attempt({ ...tick, method: "DELETE", bytes: null }, z.unknown(), false, new AbortController().signal)
    const [replace, create, del] = sent.filter((s) => s.method !== "GET")
    assert.equal(replace.headers["If-Match"], '"4"')
    assert.equal(create.headers["If-None-Match"], "*")
    assert.equal(del.body, null)
    assert.equal(del.headers["Content-Type"], undefined)
  })

  test("a healing attempt rereads api/session first and sends the new token", async () => {
    await transport.session()
    token = "t2"
    answer = json(200, { ticked: true }, { "Sidegate-Revision": "1" })
    sent = []
    await once(tick, true)
    assert.deepEqual(sent.map((s) => `${s.method} ${s.url}`), ["GET /api/session", `PUT /${tick.path}`])
    assert.equal(sent[1].headers["X-Sidegate-Csrf"], "t2")
  })

  test("a healing attempt whose session read fails still goes, so the refusal is the daemon's", async () => {
    const working = globalThis.fetch
    globalThis.fetch = ((url: string, init?: RequestInit) => (url.endsWith("api/session") ? Promise.reject(new TypeError("down")) : working(url, init))) as typeof fetch
    answer = json(403, { kind: "csrf", reason: "tokenExpired", message: "The page's token expired." }, { "Sidegate-Revision": "1" })
    assert.deepEqual(await once(tick, true), { kind: "token", status: 403 })
    assert.equal(sent.filter((s) => s.method === "PUT").length, 1)
  })
})

describe("the session", () => {
  test("a read of it that failed is read again by the next attempt, which goes with the token it brings", async () => {
    const working = globalThis.fetch
    let failing = true
    globalThis.fetch = ((url: string, init?: RequestInit) => (url.endsWith("api/session") && failing ? Promise.reject(new TypeError("down")) : working(url, init))) as typeof fetch
    await assert.rejects(transport.session())
    failing = false
    answer = json(200, { ticked: true }, { "Sidegate-Revision": "4" })
    assert.deepEqual(await once(), { kind: "yes", revision: 4, body: { ticked: true } })
    const put = sent.filter((s) => s.method === "PUT")
    assert.equal(put.length, 1)
    assert.equal(put[0].headers["X-Sidegate-Csrf"], "t1", "with a token read anew")
  })

  for (const [by, refusal] of [["the daemon's csrf refusal", json(403, { kind: "csrf", reason: "tokenExpired", message: "The page's token expired." })], ["UniFi's 403", html(403)]] as const) {
    test(`a preview refused by ${by} reads the session again and goes once more, with the new token`, async () => {
      await transport.session()
      token = "t2"
      let refused = false
      answer = (request) => (request.method === "POST" && !refused ? (refused = true, refusal()) : json(200, { matched: [] })())
      const preview = (transport as unknown as { api: { previewGroup: (members: unknown) => Promise<unknown> } }).api
      assert.deepEqual(await preview.previewGroup({}), { matched: [] })
      const posts = sent.filter((s) => s.method === "POST")
      assert.deepEqual(posts.map((d) => d.headers["X-Sidegate-Csrf"]), ["t1", "t2"], "refused with the old token, then sent with the new")
    })
  }

  test("a preview refused twice for its token is that refusal", async () => {
    await transport.session()
    answer = html(403)
    const preview = (transport as unknown as { api: { previewGroup: (members: unknown) => Promise<unknown> } }).api
    await assert.rejects(preview.previewGroup({}), (e: Error & { status: number }) => e.status === 403)
    assert.equal(sent.filter((s) => s.method === "POST").length, 2, "once more, and no further")
  })
})

describe("a read", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  test("with no answer in 10 s is a failed read", async () => {
    answer = (_, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
    const reading = transport.read(z.unknown(), "api/state")
    let ended = false
    const outcome = reading.then(() => "landed", transport.errorWords).finally(() => { ended = true })
    mock.timers.tick(9_999)
    await new Promise((r) => setImmediate(r))
    assert.equal(ended, false, "still reading at 9,999 ms")
    mock.timers.tick(1)
    assert.equal(await outcome, "Gateway not answering")
  })

  test("of the session with no answer in 10 s fails, and the attempt waiting on it goes on and is answered", { timeout: 10_000 }, async () => {
    const working = globalThis.fetch
    globalThis.fetch = ((url: string, init?: RequestInit) => (url.endsWith("api/session")
      ? new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
      : working(url, init))) as typeof fetch
    answer = json(403, { kind: "csrf", reason: "tokenExpired", message: "The page's token expired." }, { "Sidegate-Revision": "1" })
    let ended = false
    const attempt = once(tick, true).finally(() => { ended = true })
    mock.timers.tick(9_999)
    await new Promise((r) => setImmediate(r))
    assert.equal(ended, false, "still reading the session at 9,999 ms")
    mock.timers.tick(10_001)
    assert.deepEqual(await attempt, { kind: "token", status: 403 })
    assert.equal(sent.filter((s) => s.method === "PUT").length, 1)
  })

  test("whose body is cut off on the way is a failed read, not a page out of date", async () => {
    const errors = mock.method(console, "error", () => {})
    answer = () => Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"revis')); c.error(new TypeError("network error")) } }), { status: 200 }))
    await assert.rejects(transport.read(z.object({ revision: z.number() }), "api/state"), { kind: "network", status: 0 })
    assert.equal(errors.mock.callCount(), 0, "nothing said about versions")
    errors.mock.restore()
  })

  test("whose answer isn't the page's schema says the page is out of date", async () => {
    const errors = mock.method(console, "error", () => {})
    answer = json(200, { revision: "three" })
    await assert.rejects(transport.read(z.object({ revision: z.number() }), "api/state"), { kind: "mismatch" })
    assert.equal(errors.mock.callCount(), 1, "the details go to the console")
    errors.mock.restore()
  })

  test("that answers in time lands", async () => {
    answer = json(200, { revision: 3 })
    assert.deepEqual(await transport.read(z.object({ revision: z.number() }), "api/state"), { revision: 3 })
  })
})

describe("a bare press's failure, as its toast says it", () => {
  const restart = () => (transport as unknown as { api: { restartGatewayOs: () => Promise<unknown> } }).api.restartGatewayOs()
  const failed = async () => {
    const error = await restart().then(() => assert.fail("the press landed"), (e: unknown) => e)
    const said = presses.ending("gateway-restart", "Restart UniFi OS", error)
    return { why: said.why, button: said.button?.word ?? null, unsure: presses.unsure(error) }
  }
  const cases: [string, () => Promise<Response>, { why: string; button: string | null; unsure: boolean }][] = [
    ["nginx's 503 is its status, and may have been done", html(503), { why: "HTTP 503", button: null, unsure: true }],
    ["the daemon's own 503 is its status, and may have been done", json(503, { kind: "retryable", reason: "busy", message: "The gateway is busy. Try again." }), { why: "HTTP 503", button: null, unsure: true }],
    ["a 200 that isn't the page's schema says the page is out of date, and may have been done", json(200, { bad: true }), { why: "page out of date", button: null, unsure: true }],
    ["a 200 that isn't JSON says the page is out of date", () => Promise.resolve(new Response("<h1>ok</h1>", { status: 200 })), { why: "page out of date", button: null, unsure: true }],
    ["no connection is a gateway not answering, and may have been done", () => Promise.reject(new TypeError("fetch failed")), { why: "gateway not answering", button: null, unsure: true }],
    ["the daemon's refusal is its reason's words", json(409, { kind: "conflict", reason: "slotsFull", message: "No room for another connection." }), { why: "connection limit reached", button: null, unsure: false }],
    ["a refusal with no body the page knows is its status", html(404), { why: "HTTP 404", button: null, unsure: false }],
    ["UniFi's 401 is a session expired, with Sign in", html(401), { why: "session expired", button: "Sign in", unsure: false }],
    ["UniFi's 403, twice, is UniFi refused, with Sign in", html(403), { why: "UniFi refused", button: "Sign in", unsure: false }],
  ]
  for (const [name, respond, expected] of cases) {
    test(name, async () => {
      const errors = mock.method(console, "error", () => {})
      answer = respond
      assert.deepEqual(await failed(), expected)
      errors.mock.restore()
    })
  }

  test("with no answer by its limit is timed out, and may have been done", async () => {
    await transport.session()
    mock.timers.enable({ apis: ["setTimeout"] })
    try {
      answer = (_, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
      const outcome = failed()
      await new Promise((r) => setImmediate(r))
      mock.timers.tick(10_000)
      assert.deepEqual(await outcome, { why: "timed out", button: null, unsure: true })
    } finally {
      mock.timers.reset()
    }
  })
})

describe("the change feed", () => {
  type Stream = { url: string; on: FeedEvents; closed: boolean }
  let streams: Stream[]
  let sessionStatus: number
  let seen: string[]
  let dispose: () => void
  const flush = () => new Promise((r) => setImmediate(r))
  const change = { id: "c1", at: "2026-01-01T00:00:00Z", revision: 4, kind: "slot", slot: null, source: null }

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] })
    streams = []
    sessionStatus = 200
    seen = []
    /* The page's whole feed, its session probe included, goes over the installed transport and never the browser's fetch. */
    dispose = installTransport({
      fetch: async (url, req) => {
        seen.push(`${req.method} ${url}`)
        return new Response("{}", { status: sessionStatus })
      },
      events: (url, on) => {
        const stream: Stream = { url, on, closed: false }
        streams.push(stream)
        return { close: () => { stream.closed = true } }
      },
    })
  })
  afterEach(() => {
    dispose()
    mock.timers.reset()
    assert.deepEqual(sent, [], "nothing reached the browser's fetch")
  })

  const subscribe = () => (transport as unknown as FeedApi).api.events({
    change: (event) => seen.push(`change ${(event as { id: string }).id}`),
    lost: () => seen.push("lost"),
    signedOut: (status) => seen.push(`signedOut ${status}`),
    opened: (again) => seen.push(again ? "opened again" : "opened"),
  })

  test("reads changes, reopens at once after an open stream fails, then backs off, and wakes early", async () => {
    const feed = subscribe()
    assert.equal(streams[0].url, "/api/events")
    streams[0].on.open()
    streams[0].on.message("not json")
    streams[0].on.message(JSON.stringify(change))
    assert.deepEqual(seen, ["opened", "change c1"], "a malformed frame is dropped")

    streams[0].on.error()
    await flush()
    assert.equal(streams.length, 2, "reopened at once")
    streams[1].on.open()
    feed.reconnect()
    assert.deepEqual(seen.slice(2), ["lost", "GET /api/session", "opened again", "opened again"], "an open after a failure may have missed changes, as Reconnect says while up")

    streams[1].on.error()
    await flush()
    assert.equal(streams.length, 2, "the second failure waits")
    mock.timers.tick(999)
    assert.equal(streams.length, 2)
    feed.wake()
    assert.equal(streams.length, 3, "a wake tries at once")
    feed.reconnect()
    assert.equal(streams.length, 4, "Reconnect replaces one still opening")
    assert.equal(streams[2].closed, true)
    streams[3].on.open()
    feed.wake()
    assert.equal(streams.length, 4, "a wake leaves one that is up")

    feed.close()
    assert.equal(streams[3].closed, true)
    mock.timers.tick(60_000)
    assert.equal(streams.length, 4)
  })

  test("a stream that doesn't open in 10 s has failed", async () => {
    const feed = subscribe()
    mock.timers.tick(9_999)
    assert.deepEqual(seen, [])
    mock.timers.tick(1)
    await flush()
    assert.equal(streams[0].closed, true)
    assert.equal(streams.length, 2)
    assert.deepEqual(seen, ["lost", "GET /api/session"])
    streams[1].on.open()
    assert.equal(seen.at(-1), "opened again")
    feed.close()
  })

  test("a stream with no change and no keepalive for 40 s has failed, and either one keeps it", async () => {
    const feed = subscribe()
    streams[0].on.open()
    mock.timers.tick(39_999)
    streams[0].on.keepalive()
    mock.timers.tick(39_999)
    streams[0].on.message(JSON.stringify(change))
    mock.timers.tick(39_999)
    assert.equal(streams.length, 1)
    mock.timers.tick(1)
    await flush()
    assert.equal(streams[0].closed, true)
    assert.equal(streams.length, 2, "reopened at once")
    assert.deepEqual(seen, ["opened", "change c1", "lost", "GET /api/session"])
    feed.close()
  })

  test("a failure whose session check is refused signs out and stops reopening", async () => {
    const feed = subscribe()
    streams[0].on.open()
    sessionStatus = 401
    streams[0].on.error()
    await flush()
    assert.equal(streams.length, 2)
    assert.equal(streams[1].closed, true, "the reopened stream is closed")
    assert.deepEqual(seen, ["opened", "lost", "GET /api/session", "signedOut 401"])
    mock.timers.tick(60_000)
    assert.equal(streams.length, 2)

    sessionStatus = 200
    feed.wake()
    await flush()
    assert.equal(streams.length, 3, "a wake that finds the session back reopens")
    feed.close()
  })
})

test("Sign in opens UniFi's login in a new tab, with nothing of the page in its address", (t) => {
  const opened: unknown[][] = []
  const page = globalThis as { window?: unknown }
  page.window = { open: (...args: unknown[]) => { opened.push(args) } }
  t.after(() => { delete page.window })
  transport.signIn()
  assert.deepEqual(opened, [["/login", "_blank", "noopener"]])
})
