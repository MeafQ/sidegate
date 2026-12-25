// The page's code in parts: what loads and when, what stands where a part breaks or doesn't load, and the theme before any of it.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { seedDemo } from "../../sim/demo-seed.ts"
import { BASE, daemon, ENGINES, engineTag, nav, open, test, tile, toast, unreachable, until } from "./page-harness.mjs"

const EVENTS = "**/assets/events-*.js"
const heading = (page, name) => page.getByRole("heading", { level: 1, name, exact: true })
const button = (page, name) => page.getByRole("button", { name, exact: true })
const toEvents = (page) => nav(page).getByRole("link", { name: "Events", exact: true }).click()
/** The built scripts the page asked for, by name with no hash. */
const scripts = () => daemon.log().filter((r) => r.path.startsWith(`${BASE}assets/`) && r.path.endsWith(".js")).map((r) => r.path.slice(`${BASE}assets/`.length).replace(/-[\w-]{8}\.js$/, ""))

/** Answers as the daemon does for a file it doesn't have. */
const gone = (route) => route.fulfill({ status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }, body: "no such file\n" })

/** Writes the page to `other` as another build has it: the same code, each of its assets under another name. */
function otherBuild(other) {
  mkdirSync(path.join(other, "assets"))
  const assets = readdirSync(path.join(daemon.dist, "assets")).filter((name) => !name.endsWith(".gz"))
  const moved = (name) => name.replace(/\.(\w+)$/, "-other.$1")
  const named = new RegExp(assets.map((name) => name.replace(/[.-]/g, "\\$&")).join("|"), "g")
  const copy = (from, to) => writeFileSync(path.join(other, to), /\.(?:js|css|html)$/.test(from) ? readFileSync(path.join(daemon.dist, from), "utf8").replace(named, moved) : readFileSync(path.join(daemon.dist, from)))
  copy("index.html", "index.html")
  copy("theme.js", "theme.js")
  for (const name of assets) copy(`assets/${name}`, `assets/${moved(name)}`)
}

/** Opens `to` once `set` has put its routes on the page, and counts the documents asked for. */
async function openWith(to, set, options) {
  const { page, close } = await open("favicon.svg", options)
  const loads = { count: 0 }
  page.on("request", (request) => { if (request.isNavigationRequest()) loads.count++ })
  await set(page, loads)
  await page.goto(daemon.url + to)
  return { page, close, loads }
}

test("the page opens on its own code and language, then takes the rest, so any page opens while the gateway is out of reach", async () => {
  seedDemo(daemon)
  const { page, close } = await open("")
  try {
    await tile(page, "Apple TV").waitFor()
    assert.deepEqual(["slots", "en", "events", "route", "server-chart"].filter((part) => scripts().includes(part)), ["slots", "en"], "what it draws")
    await until(() => scripts().includes("server-chart"), "the rest, the chart's last")
    for (const part of ["servers", "route", "lists", "traffic", "events", "settings"]) assert.equal(scripts().filter((name) => name === part).length, 1, `${part}'s code once`)
    assert.equal(scripts().includes("ru"), false, "a language not asked for is not loaded")
    await daemon.stop()
    await unreachable(page).waitFor()
    await toEvents(page)
    await heading(page, "Events").waitFor()
    assert.equal(await page.getByText("This page couldn’t load").count(), 0)
  } finally {
    await close()
    await daemon.start()
  }
})

test("a page whose code throws leaves the shell standing, says so, and offers Reload and the Dashboard", async () => {
  seedDemo(daemon)
  const { page, close, loads } = await openWith("traffic", (p) => p.route(EVENTS, (route) => route.fulfill({ contentType: "text/javascript", body: "export const EventsPage = () => { throw new Error('broken') }" })))
  try {
    await toEvents(page)
    const main = page.locator("[data-slot=main]")
    await main.getByText("This page stopped working", { exact: true }).waitFor()
    await heading(page, "Events").waitFor()
    assert.equal(await nav(page).getByRole("link", { name: "Events", exact: true }).getAttribute("aria-current"), "page")
    await main.getByRole("link", { name: "Back to Dashboard", exact: true }).click()
    await tile(page, "Apple TV").waitFor()
    await toEvents(page)
    await main.getByText("This page stopped working", { exact: true }).waitFor()
    assert.equal(loads.count, 1, "code that throws is not reloaded for")
    await page.unroute(EVENTS)
    await button(main, "Reload").click()
    await page.getByRole("list").first().waitFor()
    await main.getByText("This page stopped working", { exact: true }).waitFor({ state: "detached" })
    assert.equal(loads.count, 2)
  } finally {
    await close()
  }
})

for (const engine of ENGINES) {
  test(`in ${engine}, code gone from a daemon of another build reloads the page once, onto the page asked for`, engineTag(engine), async () => {
    seedDemo(daemon)
    const other = mkdtempSync(path.join(tmpdir(), "sidegate-page-"))
    try {
      otherBuild(other)
      /* It is gone from the start, so the page can't have taken it ahead. */
      const { page, close, loads } = await openWith("traffic", (p, seen) => p.route(EVENTS, (route) => (seen.count < 2 ? gone(route) : route.fallback())), { engine })
      try {
        await heading(page, "Traffic").waitFor()
        daemon.serve(other)
        await toEvents(page)
        await until(() => loads.count === 2, "the page loaded again")
        await page.locator("[data-slot=row-press]").first().waitFor({ state: "attached" })
        assert.equal(new URL(page.url()).pathname, `${BASE}events`)
        assert.equal(await page.getByText("This page couldn’t load").count(), 0)
        assert.equal(loads.count, 2)
      } finally {
        await close()
      }
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  test(`in ${engine}, code that never loads reloads the page once, then says so, and Reload is the reader's`, engineTag(engine), async () => {
    seedDemo(daemon)
    const { page, close, loads } = await openWith("traffic", (p) => p.route(EVENTS, gone), { engine })
    try {
      await toEvents(page)
      await until(() => loads.count === 2, "the page loaded again")
      await page.getByText("This page couldn’t load", { exact: true }).waitFor()
      await page.waitForTimeout(500)
      assert.equal(loads.count, 2, "no loop")
      await button(page, "Reload").click()
      await until(() => loads.count === 3, "the page the reader reloads")
    } finally {
      await close()
    }
  })

  test(`in ${engine}, code asked for while the gateway is out of reach waits for it, then reloads onto the page asked for`, engineTag(engine), async () => {
    seedDemo(daemon)
    let down = true
    const { page, close, loads } = await openWith("traffic", (p) => p.route(EVENTS, (route) => (down ? route.abort() : route.fallback())), { engine })
    try {
      await heading(page, "Traffic").waitFor()
      await daemon.stop()
      await unreachable(page).waitFor()
      await toEvents(page)
      await page.getByText("This page couldn’t load", { exact: true }).waitFor()
      assert.equal(loads.count, 1, "with no answer a reload would lose the page")
      down = false
      await daemon.start()
      await until(() => loads.count === 2, "the page loaded again once the gateway answers", 30_000)
      await heading(page, "Events").waitFor()
      assert.equal(new URL(page.url()).pathname, `${BASE}events`)
    } finally {
      await close()
      if (down) await daemon.start()
    }
  })

  test(`in ${engine}, a server's week whose chart doesn't load says so in the chart's frame, with Reload`, engineTag(engine), async () => {
    seedDemo(daemon)
    const CHART = "**/assets/server-chart-*.js"
    const { page, close, loads } = await openWith("sources/acme", (p) => p.route(CHART, (route) => route.abort()), { engine })
    try {
      const details = page.locator("tbody tr").first().getByRole("button").first()
      await details.click()
      const frame = page.getByRole("dialog").locator("[data-slot=chart-frame]")
      await frame.getByText("Failed to load", { exact: true }).waitFor()
      assert.equal(await frame.evaluate((el) => el.offsetHeight), 128, "the chart's room is kept")
      await page.unroute(CHART)
      await button(frame, "Reload").click()
      await until(() => loads.count === 2, "the page the reader reloads")
      await details.click()
      await page.getByRole("dialog").locator("[data-slot=chart] svg").first().waitFor()
    } finally {
      await close()
    }
  })
}

test("a read that fails before the page's words are here says why from the first draw", async () => {
  daemon.set({ badShape: true })
  const { page, close } = await openWith("", async (p) => {
    /* Everything the page's first alert has said. */
    await p.addInitScript(() => {
      window.said = []
      new MutationObserver(() => {
        const text = document.querySelector("[role=alert]")?.innerText.replace(/\s+/g, " ").trim()
        if (text && window.said.at(-1) !== text) window.said.push(text)
      }).observe(document, { childList: true, subtree: true, characterData: true })
    })
    const failed = p.waitForEvent("console", (m) => m.text().startsWith("GET api/state"))
    await p.route("**/assets/en-*.js", async (route) => { await failed; await route.fallback() })
  })
  try {
    await button(page.getByRole("alert"), "Reload").first().waitFor()
    assert.deepEqual(await page.evaluate(() => window.said), ["Page out of date Reload"])
  } finally {
    await close()
  }
})

test("a language's words load as it is picked; words that don't load leave the page in its own language, and Reload opens it in the one picked", async () => {
  seedDemo(daemon)
  const RU = "**/assets/ru-*.js"
  const { page, close, loads } = await openWith("traffic", (p) => p.route(RU, gone))
  try {
    await heading(page, "Traffic").waitFor()
    await button(page, "Language").click()
    await page.getByRole("menuitemradio", { name: /Русский/ }).click()
    const said = toast(page, "Русский")
    await said.waitFor()
    assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Русский failed to load Reload")
    await heading(page, "Traffic").waitFor()
    assert.equal(await page.locator("html").getAttribute("lang"), "en")
    await page.unroute(RU)
    await button(said, "Reload").click()
    await heading(page, "Трафик").waitFor()
    assert.equal(loads.count, 2)
    assert.equal(await page.locator("html").getAttribute("lang"), "ru")
    /* English is a file not loaded here, and picking it draws the page again in place. */
    await button(page, "Язык").click()
    await page.getByRole("menuitemradio", { name: /English/ }).click()
    await heading(page, "Traffic").waitFor()
    assert.equal(loads.count, 2)
  } finally {
    await close()
  }
})

test("the theme kept stands before the page's own code runs, under the daemon's policy", async () => {
  for (const [kept, system, expected] of [["light", "dark", "light"], ["dark", "light", "dark"], ["system", "light", "light"], ["system", "dark", "dark"]]) {
    const { page, context, close } = await open("favicon.svg", { theme: system })
    try {
      await context.addInitScript((t) => localStorage.setItem("theme", t), kept)
      await page.route("**/assets/index-*.js", () => {})
      await page.goto(daemon.url, { waitUntil: "commit" })
      await until(() => page.evaluate(() => document.querySelector("#root") !== null && getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)"), "the empty page, styled")
      const drawn = await page.evaluate(() => ({
        theme: document.documentElement.className, scheme: document.documentElement.style.colorScheme, bar: document.querySelector('meta[name="theme-color"]').content, empty: document.querySelector("#root").childElementCount === 0,
      }))
      assert.deepEqual(drawn, { theme: expected, scheme: expected, bar: expected === "light" ? "#ffffff" : "#0a0a0a", empty: true }, `${kept}, the system ${system}`)
    } finally {
      await close()
    }
  }
})
