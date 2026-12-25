// The static demo's banner over the demo as it is built, whose daemon runs in the page: its one menu of hosts and setups, Reset,
// GitHub, and its one line at every width.
import assert from "node:assert/strict"
import { DEMO_CONSOLES, DEMO_SETUPS } from "../../sim/demo-seed.ts"
import { describe, ENGINES, engineTag, open, phoneFaults, test, until } from "./page-harness.mjs"

test.use({ demo: true })
/* One worker an engine, so the demo is built once for each. */
describe.configure({ mode: "default" })

const COPY = {
  en: { host: "Host", setup: "Setup", reset: "Reset", github: "Open sidegate on GitHub (opens in new tab)", title: "Interactive demo", short: "Demo", detail: "Changes stay in your browser." },
  ru: { host: "Хост", setup: "Состояние", reset: "Сбросить", github: "Открыть sidegate на GitHub (откроется в новой вкладке)", title: "Интерактивное демо", short: "Демо", detail: "Изменения остаются в браузере." },
}
const LOCALES = { en: "en-US", ru: "ru-RU" }

const banner = (page) => page.locator("[data-slot=demo-banner]")
const menuOf = (page) => banner(page).locator("[data-slot=demo-menu]")
const nameOf = (lang, host, setup) => `${COPY[lang].host}: ${host.label[lang]}. ${COPY[lang].setup}: ${setup.label[lang]}`
const query = (page) => Object.fromEntries(new URL(page.url()).searchParams)

/** Marks the document, so a reload shows. */
const mark = (page) => page.evaluate(() => { window.sameDocument = true })
const marked = (page) => page.evaluate(() => window.sameDocument === true)

/** Picks `option` in the menu's `section`. */
async function pick(page, section, option) {
  await menuOf(page).click()
  await page.getByRole("group", { name: section, exact: true }).getByRole("menuitemradio", { name: option, exact: true }).click()
}

const shows = (page, lang, host, setup) => until(async () => await menuOf(page).getAttribute("aria-label").catch(() => null) === nameOf(lang, host, setup), nameOf(lang, host, setup))

describe("the demo's banner", () => {
  test("one menu picks each of the 6 hosts and 3 setups, reloading the demo with the other part kept; the current one does nothing", async () => {
    assert.deepEqual([DEMO_CONSOLES.length, DEMO_SETUPS.length], [6, 3])
    const { page, close } = await open("", { width: 1280 })
    try {
      let [host, setup] = [DEMO_CONSOLES[0], DEMO_SETUPS[0]]
      await shows(page, "en", host, setup)
      await menuOf(page).click()
      for (const [section, options, current] of [["Host", DEMO_CONSOLES, host], ["Setup", DEMO_SETUPS, setup]]) {
        const rows = page.getByRole("group", { name: section, exact: true }).getByRole("menuitemradio")
        assert.deepEqual(await rows.allInnerTexts(), options.map((o) => o.label.en))
        assert.deepEqual(await rows.evaluateAll((all) => all.filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.innerText)), [current.label.en])
      }
      const bars = await page.locator("[role=menuitemradio][aria-checked=true]").evaluateAll((all) => all.map((el) => {
        const { width, left, content } = getComputedStyle(el, "::before")
        return { width, left, drawn: content !== "none", x: el.getBoundingClientRect().x, icons: el.querySelectorAll("svg").length }
      }))
      assert.equal(bars.length, 2)
      assert.ok(bars[0].drawn && bars[0].icons === 0, JSON.stringify(bars))
      assert.deepEqual(bars[0], bars[1], "both sections mark their pick by the same bar")
      await page.keyboard.press("Escape")
      await page.getByRole("menu").waitFor({ state: "detached" })

      const change = async (section, option) => {
        await mark(page)
        await pick(page, section, option.label.en)
        if (section === "Host") host = option
        else setup = option
        await until(async () => !(await marked(page).catch(() => true)), "the demo reloads")
        await shows(page, "en", host, setup)
        assert.deepEqual(query(page), { ...(host !== DEMO_CONSOLES[0] && { console: host.id }), ...(setup !== DEMO_SETUPS[0] && { setup: setup.id }) })
      }
      for (const option of [...DEMO_CONSOLES.slice(1), DEMO_CONSOLES[0]]) await change("Host", option)
      await change("Host", DEMO_CONSOLES[1])
      for (const option of [...DEMO_SETUPS.slice(1), DEMO_SETUPS[0]]) await change("Setup", option)

      await mark(page)
      for (const [section, option] of [["Host", host], ["Setup", setup]]) {
        await pick(page, section, option.label.en)
        await page.getByRole("menu").waitFor({ state: "detached" })
        await page.waitForTimeout(300)
        assert.equal(await marked(page), true, `the current ${section} reloads nothing`)
      }
    } finally {
      await close()
    }
  })

  test("Reset starts the demo over as it is set up, on its Dashboard; GitHub opens the repository in a new tab", async () => {
    const [host, setup] = [DEMO_CONSOLES[1], DEMO_SETUPS[1]]
    for (const [lang, copy] of Object.entries(COPY)) {
      const { page, close } = await open(`settings?console=${host.id}&setup=${setup.id}`, { width: 1280, locale: LOCALES[lang] })
      try {
        await shows(page, lang, host, setup)
        const github = banner(page).getByRole("link", { name: copy.github, exact: true })
        assert.deepEqual(await github.evaluate((a) => [a.href, a.target, a.rel]), ["https://github.com/MeafQ/sidegate", "_blank", "noreferrer"])
        await mark(page)
        await banner(page).getByRole("button", { name: copy.reset, exact: true }).click()
        await until(async () => !(await marked(page).catch(() => true)), "the demo reloads")
        await shows(page, lang, host, setup)
        assert.deepEqual(query(page), { console: host.id, setup: setup.id })
        assert.match(new URL(page.url()).pathname, /^\/proxy\/$/)
      } finally {
        await close()
      }
    }
  })

  /** The longest of a menu's labels. */
  const longest = (options, lang) => options.toSorted((a, b) => b.label[lang].length - a.label[lang].length)[0]
  const WIDTHS = [1280, 900, 768, 390, 320]

  for (const engine of ENGINES) for (const lang of ["en", "ru"]) {
    test(`one line from 1280 to 320 px, its title whole and its presses apart, in ${engine}, ${lang}`, engineTag(engine), async () => {
      for (const touch of [false, true]) for (const theme of ["dark", "light"]) {
        for (const [host, setup] of [[DEMO_CONSOLES[0], DEMO_SETUPS[0]], [longest(DEMO_CONSOLES, lang), longest(DEMO_SETUPS, lang)]]) {
          const { page, close } = await open(`?console=${host.id}&setup=${setup.id}`, { width: WIDTHS[0], locale: LOCALES[lang], touch, theme, engine })
          try {
            await shows(page, lang, host, setup)
            for (const width of WIDTHS) {
              await page.setViewportSize({ width, height: 844 })
              const at = await banner(page).evaluate(async (el) => {
                /* A control's size eases to the new width's. */
                await new Promise(requestAnimationFrame)
                await Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished))
                const menu = el.querySelector("[data-slot=demo-menu]")
                const words = document.createRange()
                words.selectNodeContents(el.querySelector(":scope > span"))
                const box = el.getBoundingClientRect()
                return {
                  height: box.height, main: el.parentElement.clientWidth, edge: box.right - parseFloat(getComputedStyle(el).paddingRight),
                  words: el.querySelector(":scope > span").innerText.trim(), menu: menu.innerText.trim(),
                  wordsRight: words.getBoundingClientRect().right,
                  presses: [menu, ...el.querySelectorAll("[data-size=icon-sm]")].map((b) => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height } }),
                  cut: menu.querySelector("span").scrollWidth - menu.querySelector("span").clientWidth,
                }
              })
              const said = `${width} px, ${touch ? "touch" : "mouse"}, ${theme}: ${JSON.stringify(at)}`
              assert.ok(at.height <= 44, said)
              assert.equal(at.words, (at.main >= 640 ? COPY[lang].title : COPY[lang].short) + (at.main >= 960 ? ` · ${COPY[lang].detail}` : ""), said)
              assert.equal(at.menu, at.main < 480 ? host.label[lang] : `${host.label[lang]} · ${setup.label[lang]}`, said)
              assert.equal(at.presses.length, 3, said)
              assert.ok(at.presses.every((p) => p.height === (touch ? 28 : 24)), said)
              assert.ok(at.wordsRight <= at.presses[0].left && at.presses.at(-1).right <= at.edge + 0.5, said)
              assert.deepEqual(await phoneFaults(page, "[data-slot=demo-banner]"), { overlaps: [], sideways: [] }, said)
            }
          } finally {
            await close()
          }
        }
      }
    })
  }
})
