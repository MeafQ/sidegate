// Retakes the README's pictures, docs/img/*.png, from the demo as it is built, its clock pinned to ui-sensor.json's fixedTime.
//   node scripts/docs-shots.mjs [--out DIR] [--only NAME,NAME]
// --out defaults to docs/img, and --only takes the files' names, with or without .png. Nothing is written unless every
// picture asked for was taken and no page logged an error.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { chromium } from "playwright-core"
import { en } from "../src/lib/locales/en.ts"
import { ru } from "../src/lib/locales/ru.ts"
import { BASE, buildPage } from "../tests/e2e/built-page.mjs"
import { startFakeDaemon } from "../tests/e2e/fake-daemon.mjs"

const REPO = path.resolve(import.meta.dirname, "../..")
const NOW = Date.parse(JSON.parse(readFileSync(path.join(REPO, "ui-sensor.json"), "utf8")).fixedTime)
const TIME_ZONE = "Europe/Moscow"
const DESKTOP = { width: 1280, height: 740 }
const LANGS = { en: { locale: "en-US", messages: en }, ru: { locale: "ru-RU", messages: ru } }

/** What each picture shows: the page it opens, its theme, and `pose`, which brings it to the state shown and answers what to clip
 * to, if not the window. A picture that `records` runs on a clock only `pose` moves; the rest stand at one moment. */
const SHOTS = {
  route: { at: "routes/home", theme: "light", pose: poseRoute },
  rulesets: { at: "rulesets", theme: "dark", pose: poseRulesets },
  servers: { at: "groups/mine", theme: "light", pose: poseServers },
  "server-details": { at: "servers", theme: "dark", pose: poseServerDetails },
  source: { at: "sources/acme", theme: "light", pose: (page) => serverRow(page, "Bulgaria").waitFor() },
  traffic: { at: "traffic", theme: "dark", pose: poseTraffic, records: true },
  events: { at: "events", theme: "light", pose: poseEvents },
}

/** Every picture by its file's name. */
const PICTURES = new Map(Object.keys(LANGS).flatMap((lang) => [
  [`hero-${lang}`, (stage) => hero(stage, lang)],
  ...Object.entries(SHOTS).map(([name, shot]) => [fileOf(name, lang), (stage) => shoot(stage, lang, shot)]),
]))

/** The English source and events pictures carry no language. */
function fileOf(name, lang) {
  return lang === "en" && (name === "source" || name === "events") ? name : `${name}-${lang}`
}

const exactly = (name) => ({ name, exact: true })
const serverRow = (page, name) => page.locator("tbody tr").filter({ has: page.getByRole("button", exactly(name)) })

async function poseRoute(page, t) {
  await page.getByRole("textbox", exactly(t("route.searchLabel"))).fill("youtube.com")
  await page.locator("[data-match]").first().waitFor()
}

async function poseRulesets(page) {
  const press = page.locator("[data-slot=lists-table]").getByRole("button", exactly("RoscomVPN"))
  await press.click()
  await page.locator("[data-slot=list-detail] input").waitFor()
  await press.evaluate((el) => el.blur())
}

/** Fast EU, which the demo ticks by hand, saved as a rule: Europe without the edges. */
async function poseServers(page, t) {
  const column = (key) => page.locator("thead").getByRole("button", exactly(t("filter.filterServersBy", { label: t(key) })))
  const editor = page.locator("[data-slot=popover-content]")
  const closeEditor = async () => {
    await page.keyboard.press("Escape")
    await editor.waitFor({ state: "detached" })
  }
  for (const name of ["Germany", "Frankfurt"]) await page.getByRole("checkbox", exactly(t("server.selectLabel", { name }))).click()
  await page.getByRole("button", exactly(t("filter.removeChipLabel", { label: t("server.col.selection") }))).click()
  await column("server.col.country").click()
  await editor.getByRole("button", exactly(t("region.europe"))).click()
  await closeEditor()
  await column("server.col.name").click()
  await editor.getByRole("radio", exactly(t("filter.doesntMatch"))).click()
  await editor.getByRole("textbox").fill("EDGE")
  await closeEditor()
  const save = page.getByRole("button", exactly(t("commit.save")))
  await save.click()
  await save.waitFor({ state: "detached" })
  /* Its tab keeps the rows it had until it is opened afresh. */
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Germany" }).click()
  await serverRow(page, "Helsinki").waitFor({ state: "detached" })
  await nav.getByRole("link", { name: "Fast EU" }).click()
  await serverRow(page, "Helsinki").waitFor()
}

async function poseServerDetails(page) {
  await serverRow(page, "Germany").getByRole("button", exactly("Germany")).click()
  const dialog = page.getByRole("dialog")
  await dialog.locator(".recharts-line-curve").first().waitFor()
  await settle(page)
  const box = await dialog.boundingBox()
  return { x: box.x - 15, y: box.y - 15, width: box.width + 30, height: box.height + 30 }
}

async function poseTraffic(page, t) {
  /* A second at a time, so what each one's timers ask for is answered before the next. */
  const pass = async (seconds) => { for (let second = 0; second < seconds; second++) await page.clock.runFor(1000) }
  await pass(5)
  await page.getByRole("button", exactly(t("traffic.record"))).click()
  await page.getByRole("button", exactly(t("traffic.stop"))).waitFor()
  await page.mouse.move(0, 0)
  await pass(14)
  await page.locator("[data-slot=traffic-row]").first().waitFor()
}

async function poseEvents(page) {
  await page.locator("[data-slot=row-press]").first().click()
  await page.locator("[data-slot=trigger-strip]").waitFor()
}

/** Waits out what still moves: fonts, spinners and transitions. */
const settle = (page) => page.evaluate(async () => {
  await document.fonts.ready
  await Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished))
})

/** Takes one page of the demo as a PNG. */
async function shoot({ browser, url, faults }, lang, { at, theme, pose, records = false, viewport = DESKTOP }) {
  const { locale, messages } = LANGS[lang]
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: theme, locale, timezoneId: TIME_ZONE })
  try {
    if (records) {
      await context.clock.install({ time: NOW - 1000 })
      await context.clock.pauseAt(NOW)
    } else await context.clock.setFixedTime(NOW)
    await context.addInitScript((kept) => localStorage.setItem("theme", kept), theme)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    page.on("console", (message) => { if (message.type() === "error") faults.push(`${lang} ${at}: ${message.text()}`) })
    page.on("pageerror", (error) => faults.push(`${lang} ${at}: ${error.stack}`))
    await page.goto(`${url}${at}?clean`, { waitUntil: "networkidle" })
    const t = (key, values = {}) => messages[key].replace(/\{(\w+)\}/g, (_, name) => values[name])
    const clip = await pose(page, t)
    /* A scroll bar shows until a moment after the pointer leaves what it scrolls. */
    await page.mouse.move(0, 0)
    await page.locator("[data-slot=scroll-area-scrollbar]").first().waitFor({ state: "detached" })
    await settle(page)
    return await page.screenshot({ clip: clip ?? undefined, animations: "disabled" })
  } finally {
    await context.close()
  }
}

/** The Dashboard on a desktop, half dark and half light, beside a phone. */
async function hero(stage, lang) {
  const board = (theme, viewport) => shoot(stage, lang, { at: "", theme, viewport, pose: (page) => page.getByText("UniFi OS").first().waitFor() })
  const [dark, light, phone] = await Promise.all([board("dark", { width: 1366, height: 789 }), board("light", { width: 1366, height: 789 }), board("dark", { width: 390, height: 862 })])
  const page = await stage.browser.newPage({ viewport: { width: 1656, height: 756 }, deviceScaleFactor: 2 })
  try {
    const src = (png) => `data:image/png;base64,${png.toString("base64")}`
    await page.setContent(`<style>
      body { margin: 0 }
      div { position: absolute; top: 8px; height: 740px; box-sizing: border-box; overflow: hidden; border: 1px solid }
      img { position: absolute; inset: 0; width: 100%; height: 100% }
    </style>
    <div style="left: 8px; width: 1280px; border-radius: 14px; border-color: rgb(128 128 128 / 22%)"><img src="${src(light)}"><img src="${src(dark)}" style="clip-path: polygon(0 0, 48% 0, 34% 100%, 0 100%)"></div>
    <div style="left: 1312px; width: 336px; border-radius: 22px; border-color: rgb(128 128 128 / 28%)"><img src="${src(phone)}"></div>`)
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())))
    return await page.screenshot({ omitBackground: true })
  } finally {
    await page.close()
  }
}

const { values: { out, only } } = parseArgs({ options: { out: { type: "string", default: path.join(REPO, "docs/img") }, only: { type: "string" } } })
if (out === "" || only === "") {
  console.error("docs-shots: --out and --only each need a value")
  process.exit(2)
}
const names = only === undefined ? [...PICTURES.keys()] : only.split(",").map((name) => name.trim().replace(/\.png$/, ""))
const unknown = names.filter((name) => !PICTURES.has(name))
if (unknown.length > 0) {
  console.error(`docs-shots: no picture is named ${unknown.join(", ")}; there are ${[...PICTURES.keys()].join(", ")}`)
  process.exit(2)
}

const dist = mkdtempSync(path.join(tmpdir(), `sidegate-docs-shots-${process.pid}-`))
process.on("exit", () => rmSync(dist, { recursive: true, force: true, maxRetries: 3 }))
const building = buildPage(dist, true)
/* Vite writes from threads of its own, which would put files back behind the removal, so a signal waits for the build to end. */
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) process.on(signal, () => building.finally(() => process.exit(code)))
await building
const server = await startFakeDaemon({ dist, base: BASE })
/* Drawn on the GPU, the edges of glyphs differ from run to run. Playwright ends the browser as this process exits, so the signals
 * stay this script's. */
const browser = await chromium.launch({ channel: "chromium", handleSIGHUP: false, handleSIGINT: false, handleSIGTERM: false, args: ["--disable-gpu-rasterization"] })
const taken = new Map()
const faults = []
try {
  /* Each picture's page and its daemon are its own, so a few are taken side by side. */
  const left = names.values()
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const name of left) {
      taken.set(name, await PICTURES.get(name)({ browser, url: server.url, faults }))
      console.log(`took ${name}.png`)
    }
  }))
} finally {
  await browser.close()
  await server.close()
}
if (faults.length > 0) {
  console.error(`docs-shots: pages logged errors, so nothing was written\n${faults.join("\n")}`)
  process.exit(1)
}
mkdirSync(out, { recursive: true })
for (const [name, png] of taken) writeFileSync(path.join(out, `${name}.png`), png)
console.log(`wrote ${taken.size} pictures to ${path.resolve(out)}`)
