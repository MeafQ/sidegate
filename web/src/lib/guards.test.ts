import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

/* Guards over the page's source, so a look, a word or a link never forks from its owner: every file under src but the tests. */
const SRC = fileURLToPath(new URL("../", import.meta.url))
const FILES = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f)).map((f) => f.replaceAll("\\", "/"))
const TEXT = new Map(FILES.map((f) => [f, readFileSync(SRC + f, "utf8")]))

/** Each `file:line` where `pattern` matches, in every file but `except`. A pattern that spans lines is reported at its first. */
function found(pattern: RegExp, except: readonly string[] = []): string[] {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)
  return FILES.filter((f) => !except.includes(f)).flatMap((f) => {
    const text = TEXT.get(f) as string
    return [...text.matchAll(global)].map((m) => `${f}:${text.slice(0, m.index).split("\n").length}: ${m[0].replace(/\s+/g, " ").slice(0, 80)}`)
  })
}

const STATUS = "components/status.tsx"
const ENTITY = "components/entity.tsx"
const CARD = "components/card.tsx"
const FORMAT = "lib/format.ts"
/** shadcn's own primitives, as upstream ships them. */
const UI = FILES.filter((f) => f.startsWith("components/ui/"))
/** Every file but a page, for a guard over the pages alone. */
const BUT_PAGES = FILES.filter((f) => !f.startsWith("pages/"))

describe("the page's source", () => {
  test("names no palette colour: tones and surfaces are the theme's tokens", () => {
    assert.deepEqual(found(/\b(?:text|bg|border|ring|fill|stroke)-(?:red|amber|yellow|orange|green|emerald|rose|blue|sky|indigo|violet|purple|pink|slate|gray|zinc|neutral|stone)-\d+/), [])
  })

  test("sizes its words on the scale and mixes no tint of its own: `text-2xs` and the tints are index.css's tokens", () => {
    assert.deepEqual(found(/(?<![\w-])text-\[/, UI), [], "text-2xs, text-xs or a token instead")
    assert.deepEqual(found(/color-mix\(/, UI), [], "a tint in index.css, or a tone's opacity (bg-brand/12)")
  })

  test("draws a fault's mark only through status.tsx: a triangle nowhere, a circled × or ! nowhere else", () => {
    assert.deepEqual(found(/\b(?:Lucide)?(?:TriangleAlert|AlertTriangle)(?:Icon)?\b/), [], "no triangle")
    assert.deepEqual(found(/\b(?:Lucide)?(?:CircleX|XCircle|CircleAlert|AlertCircle)(?:Icon)?\b/, [STATUS]), [], "FaultIcon, ToneNote or MarkIcon instead")
  })

  test("says an answer's status only through httpStatus", () => {
    assert.deepEqual(found(/`HTTP \$\{|["']HTTP ["']\s*\+/, [FORMAT]), [])
  })

  test("raises no alert of its own paragraph: a field's refusal is FieldError, a write's no answer NoAnswer", () => {
    assert.deepEqual(found(/<p\b[^>]*\brole=["{]?["']?alert/, ["components/commit.tsx"]), [])
  })

  test("never tones a Quiet: a trouble's note is ToneNote, its bare words Toned", () => {
    assert.deepEqual(found(/<Quiet\b[^>]*\btext-(?:warning|destructive)\b/), [])
  })

  test("says a timed switch's way back only as (reverts)", () => {
    assert.deepEqual(found(/\(returns\)/), [])
  })

  test("draws an entity's mark only through entity.tsx: no kind-to-icon map elsewhere, and a route's, a pool's or a ruleset's icon nowhere else", () => {
    assert.deepEqual(found(/Record<[^>]*(?:Kind|Pool)[^>]*,\s*(?:LucideIcon|typeof \w+Icon)>/, [ENTITY]), [], "EntityMark and rulesetKind instead")
    assert.deepEqual(found(/\b(?:Split|Layers|Rss|Tag|Package)Icon\b/, [ENTITY]), [], "EntityMark, or EntityIcon on a control")
  })

  test("runs a Used by only through entity.tsx: no run of links, \"Used by\" label or retired owner of its own", () => {
    assert.deepEqual(found(/data-inline-(?:links|item)\b/, [ENTITY]), [], "UsedBy or UseRun instead")
    assert.deepEqual(found(/<(?!TableHead\b)[A-Za-z][\w.]*\b[^<>]*>\s*Used by\s*</, [ENTITY]), [], "UsedBy labelled instead")
    assert.deepEqual(found(/\b(?:PoolUsage|ClientLinks|RouteLinks|UseLines|InlineLinks|InlineItem|UsedByLabel|PoolMark|KindIcon|REF_ICON)\b/, [ENTITY]), [], "retired: entity.tsx owns them")
  })

  test("links out of the app only through ExternalLink: one mark, a new tab with no referrer, heard so", () => {
    assert.deepEqual(found(/\b(?:Lucide)?(?:ExternalLink|ArrowUpRight|SquareArrowOutUpRight)Icon\b/, [CARD]), [], "ExternalLink's mark instead")
    assert.deepEqual(found(/\btarget\s*[=:]\s*\{?\s*["']_blank/, [CARD]), [], "ExternalLink instead")
  })

  test("says a count, a day or a time in the locale's words only through format.ts", () => {
    assert.deepEqual(found(/\.toLocale(?:String|DateString|TimeString)\(/, [FORMAT]), [], "count, day, time, weekday or monthDay instead")
  })

  test("lays a page out on its container, never the viewport, and leaves a finger's sizes to its primitives", () => {
    assert.deepEqual(found(/(?<![\w@/[-])(?:max-)?(?:sm|md|lg|xl|2xl):/, BUT_PAGES), [], "@row/main or @dock/main instead")
    assert.deepEqual(found(/pointer-coarse:/, BUT_PAGES), [], "the primitive's own touch size instead")
  })
})
