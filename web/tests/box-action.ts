import { z } from "zod"
import type { Action, ControlKey } from "../src/lib/write.ts"

/** A single checkbox in the write-store model. Its presses settle on the next state read. */
export const boxAction = (id: string): Action<{ ticked: boolean }, unknown> => ({
  control: `box:${id}` as ControlKey,
  method: "PUT",
  path: `model/boxes/${id}`,
  body: (value) => value,
  settles: "state",
  answer: z.unknown(),
})
