// The daemon's rule for one Idempotency-Key. API.md says what each case means for the real daemon.
import type { Answer, State } from "./types.ts"

type Answers = State["writes"]

/** What a request under `key` gets: handled as new, the first answer again, or refused for changing the request. */
export function checkKey(answers: Answers, key: string, request: string): { kind: "first" } | { kind: "replay"; answer: Answer } | { kind: "reused" } {
  const first = answers.get(key)
  if (!first) return { kind: "first" }
  return first.request === request ? { kind: "replay", answer: first.answer } : { kind: "reused" }
}

/** A 5xx leaves the key free, so the request sent again is handled as new. Anything else is its answer for good. */
export function rememberAnswer(answers: Answers, key: string, request: string, answer: Answer) {
  if (answer.code < 500) answers.set(key, { request, answer })
}
