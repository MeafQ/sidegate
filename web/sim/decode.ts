// Go's encoding/json, as its handlers read a request's body.

/** A Go type: a scalar, a pointer to one, a list, a pointer to an object, or an object of fields. */
export type Shape = "string" | "bool" | "int" | "float" | "*string" | "*float" | "*bool" | readonly [Shape] | { readonly pointer: Shape } | { readonly [field: string]: Shape }

export type Decoded<S> =
  S extends "string" ? string : S extends "*string" ? string | null
  : S extends "bool" ? boolean : S extends "*bool" ? boolean | null
  : S extends "int" | "float" ? number : S extends "*float" ? number | null
  : S extends readonly [infer Item] ? Decoded<Item>[] | null
  : S extends { readonly pointer: infer Target } ? Decoded<Target> | null
  : { -readonly [K in keyof S]: Decoded<S[K]> }

const ZERO = { string: "", bool: false, int: 0, float: 0 }
const POINTERS = { "*string": "string", "*float": "number", "*bool": "boolean" }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

function read(shape: Shape, value: unknown): unknown {
  if (typeof shape === "string") {
    if (shape === "*string" || shape === "*float" || shape === "*bool") return value === null || typeof value === POINTERS[shape] ? value : undefined
    if (value === null) return ZERO[shape]
    return typeof value === typeof ZERO[shape] && (shape !== "int" || Number.isInteger(value)) ? value : undefined
  }
  if (Array.isArray(shape)) {
    if (value === null) return null
    if (!Array.isArray(value)) return undefined
    const items = value.map((item) => read(shape[0], item))
    return items.includes(undefined) ? undefined : items
  }
  const fields = shape as Record<string, Shape>
  if ("pointer" in fields) return value === null ? null : read(fields.pointer, value)
  const given = value ?? {}
  if (!isObject(given) || Object.keys(given).some((key) => !Object.hasOwn(fields, key))) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    out[key] = read(field, given[key] ?? null)
    if (out[key] === undefined) return undefined
  }
  return out
}

/** `value` as Go decodes it into `shape`: null leaves a value its zero and a pointer or a list nil, which is null here. A field it
 * doesn't know, a type that doesn't fit or no value at all is no request of its form, undefined. */
export const decode = <const S extends Shape>(shape: S, value: unknown) => (value === undefined ? undefined : read(shape, value)) as Decoded<S> | undefined

/** The one string an object may hold, under `field`: "" for an empty object, undefined for anything else. */
export function soleString(value: unknown, field: string): string | undefined {
  if (!isObject(value)) return undefined
  const [first, ...more] = Object.entries(value)
  if (first === undefined) return ""
  return more.length === 0 && first[0] === field && typeof first[1] === "string" ? first[1] : undefined
}

export { isObject }
