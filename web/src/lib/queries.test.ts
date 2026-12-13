import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"

const { pageModules } = await import(new URL("../../tests/page-modules.mjs", import.meta.url).href)
const { server } = await import(new URL("../../tests/e2e/fake-daemon-core.mjs", import.meta.url).href)

type Read = (context: { signal: AbortSignal }) => Promise<{ id: string }[]>
let readAll: Read
let restarts: number
let close: () => Promise<void>

before(async () => {
  const loaded = await pageModules("/src/lib/queries.ts")
  const queries = loaded.modules[0]
  readAll = queries.serversRead.queryFn
  restarts = queries.SERVER_READ_RESTARTS
  close = loaded.close
})
after(() => close())

/** The paths asked, and the answer to each by its cursor ("" for the first page). */
let asked: string[] = []
let answer: (cursor: string, signal: AbortSignal | null) => Promise<Response>

beforeEach(() => {
  asked = []
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = url.slice(url.indexOf("api/"))
    asked.push(path)
    return answer(new URL(path, "http://x/").searchParams.get("cursor") ?? "", init.signal ?? null)
  }) as typeof fetch
})

const page = (ids: string[], next = "") => Response.json({ items: ids.map((id) => server(id, id, "DE", 10)), next })
const changed = () => Response.json({ kind: "conflict", reason: "catalogueChanged", message: "The servers changed." }, { status: 409 })
const signal = () => new AbortController().signal
const ids = (items: { id: string }[]) => items.map((i) => i.id)

test("reads every page at the daemon's size, by the cursor each gives", async () => {
  answer = async (cursor) => (cursor === "" ? page(["a", "b"], "c/1") : page(["c"]))
  assert.deepEqual(ids(await readAll({ signal: signal() })), ["a", "b", "c"])
  assert.deepEqual(asked, ["api/servers", "api/servers?cursor=c%2F1"], "no limit of its own, and the cursor as given")
})

test("a catalogue changed between pages starts over from the first, keeping nothing of the pages before", async () => {
  let catalogue = 1
  answer = async (cursor) => {
    if (cursor === "") return catalogue === 1 ? page(["a", "b"], "one") : page(["a", "b2"], "two")
    if (cursor === "one") { catalogue = 2; return changed() }
    return page(["c"])
  }
  assert.deepEqual(ids(await readAll({ signal: signal() })), ["a", "b2", "c"])
  assert.deepEqual(asked, ["api/servers", "api/servers?cursor=one", "api/servers", "api/servers?cursor=two"])
})

test("a catalogue that keeps changing fails the read after its restarts", async () => {
  answer = async (cursor) => (cursor === "" ? page(["a"], "next") : changed())
  await assert.rejects(readAll({ signal: signal() }), (error: { reason?: string }) => error.reason === "catalogueChanged")
  assert.equal(asked.length, 2 * (restarts + 1))
})

test("any other failure fails the read at once", async () => {
  answer = async (cursor) => (cursor === "" ? page(["a"], "bad") : Response.json({ kind: "validation", reason: "badQuery", message: "cursor isn't one this daemon gave." }, { status: 400 }))
  await assert.rejects(readAll({ signal: signal() }), (error: { reason?: string }) => error.reason === "badQuery")
  assert.equal(asked.length, 2)
})

test("a read cancelled between pages asks nothing more", async () => {
  const cancel = new AbortController()
  answer = (cursor, sent) => {
    if (cursor === "") return Promise.resolve(page(["a"], "next"))
    cancel.abort()
    return Promise.reject(sent?.reason ?? new Error("not aborted"))
  }
  await assert.rejects(readAll({ signal: cancel.signal }))
  assert.equal(asked.length, 2)
})

test("a read cancelled as the catalogue changed doesn't start over", async () => {
  const cancel = new AbortController()
  answer = async (cursor) => {
    if (cursor === "") return page(["a"], "next")
    cancel.abort()
    return changed()
  }
  await assert.rejects(readAll({ signal: cancel.signal }))
  assert.equal(asked.length, 2)
})
