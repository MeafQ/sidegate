// The thread that sends real-daemon.mjs's controls, so the checks' own thread can wait for each answer without yielding.
import { parentPort } from "node:worker_threads"

parentPort.on("message", async ({ url, body, done, reply }) => {
  let answer
  try {
    const res = await fetch(url, { method: "POST", body })
    answer = { ok: res.ok, text: await res.text() }
  } catch (e) {
    answer = { ok: false, text: String(e.cause ?? e) }
  }
  reply.postMessage(answer)
  Atomics.store(done, 0, 1)
  Atomics.notify(done, 0)
})
