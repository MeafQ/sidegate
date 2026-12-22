import type { ServerView, SourceView } from "./schema.ts"

/** Where a server stands in feed order, smallest first: its source's place in the daemon's order, then its first place in that
 * source's document, by config and by outbound. What the page doesn't list goes after the rest: a source, a source's feed until it
 * is read, or a config gone from it. */
export type FeedPlace = readonly [source: number, config: number, position: number]

/** Gives each server its place in feed order across `sources`, whose documents are read once. */
export function feedPlaces(sources: readonly Pick<SourceView, "id" | "feed">[]): (server: Pick<ServerView, "source" | "seen">) => FeedPlace {
  const known = new Map(sources.map(({ id, feed }, at) => [id as string, { at, configs: new Map((feed?.configs ?? []).map((c) => [c.key as string | null, c.place])) }]))
  return ({ source, seen }) => {
    const { at = Infinity, configs } = known.get(source) ?? {}
    let [config, position] = [Infinity, Infinity]
    for (const place of seen) {
      const its = configs?.get(place.configKey) ?? Infinity
      if (its < config || (its === config && place.position < position)) [config, position] = [its, place.position]
    }
    return [at, config, position]
  }
}

/** Orders two places, or any two lists of numbers, by the first that differ. Infinity, for what a row lacks, ties with itself. */
export function byPlace(a: readonly number[], b: readonly number[]): number {
  const i = a.findIndex((n, at) => n !== b[at])
  return i === -1 ? 0 : a[i] - b[i]
}
