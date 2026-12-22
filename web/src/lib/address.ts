import { useEffect, useState } from "react"
import { useLocation, useSearchParams } from "react-router"
import { useSettled } from "@/lib/queries"

/* A page's filters kept in its address, so a reload, or Back to the page, opens on them. Each is written in place, never as a step
 * of history of its own, and a filter at its default leaves the address. */

/** The text a search param holds as the page opened, null while it holds none. Read once, for a filter's first value. */
export function useOpenedWith(): (key: string) => string | null {
  const [params] = useSearchParams()
  const [opened] = useState(() => new URLSearchParams(params))
  return (key) => opened.get(key)
}

/** Writes the page's filters to its address, the `picked` ones as they change and the `typed` ones once the typing pauses, since
 * Safari refuses more than 100 writes in 10 s: each search param its text, or gone while it is null. One call per page writes every
 * one of its filters, so two that change together never undo each other. */
export function useKeptInAddress(picked: Readonly<Record<string, string | null>>, typed: Readonly<Record<string, string | null>> = {}) {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const text = JSON.stringify({ ...picked, ...useSettled(typed) })
  const current = params.toString()
  useEffect(() => {
    const next = new URLSearchParams(current)
    for (const [key, value] of Object.entries(JSON.parse(text) as Record<string, string | null>)) {
      if (value === null) next.delete(key)
      else next.set(key, value)
    }
    if (next.toString() !== current) setParams(next, { replace: true, preventScrollReset: true, state: location.state })
    /* Keeps the address matched to the mounted filters, including after a same-page sidebar link strips the query string. */
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [text, current])
}

/** A set filter, Is any of or Is none of its values, in the address: its values with commas between, after "not:" for Is none of. */
type Among = { not: boolean; values: string[] }
const NOT = "not:"

export const amongText = ({ not, values }: Among): string | null => (!not && values.length === 0 ? null : `${not ? NOT : ""}${values.join(",")}`)

/** A set filter of the address's text, keeping only the values `known` takes: none left, it is not set. */
export function amongOf(text: string | null, known: (value: string) => boolean): Among {
  if (text === null) return { not: false, values: [] }
  const not = text.startsWith(NOT)
  const values = [...new Set((not ? text.slice(NOT.length) : text).split(","))].filter((v) => v !== "" && known(v))
  return values.length === 0 ? { not: false, values: [] } : { not, values }
}
