// The page under enlarged text on a phone: a row that has no room for its parts side by side puts them on lines of their own,
// so no words run under a control, none are squeezed to a sliver, and none spill out of their frame. At the usual text size
// the rows stay as they are.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { addAllow, addNetwork, allowBox, closePicker, networkRow } from "./allow-field.mjs"
import { seedDemo } from "./demo-seed.mjs"
import { daemon, open, opened, servePage, until } from "./page-harness.mjs"

servePage()

/** Opens `path` seeded with the demo gateway, its root text at `scale` percent. */
async function openAt(path, { width, scale, locale, theme = "dark", touch = true }) {
  seedDemo(daemon)
  const opened = await open(path, { width, height: 830, locale, theme, touch })
  await opened.page.locator("main").waitFor()
  await opened.page.evaluate((s) => { document.documentElement.style.fontSize = `${s}%` }, scale)
  /* A control's size eases to the new text's, so the checks read it once it stands. */
  await until(() => opened.page.evaluate(() => document.getAnimations().every((a) => !(a instanceof CSSTransition) || a.playState !== "running")), "the controls settle at the new text size")
  return opened
}

/** The page's presses whose areas under a finger, `tap`'s 44px included, overlap, a row's own press under its links apart; the parts
 * of one bar, which abut, too; and what scrolls sideways. */
const phoneFaults = (page, within = "main") => page.evaluate((within) => {
  const root = document.querySelector("[role=alertdialog]") ?? document.querySelector(within)
  const presses = [...root.querySelectorAll("button, a[href], input, [role=checkbox], [role=combobox]")]
    .filter((el) => el.dataset.slot !== "row-press" && el.closest("header, [data-slot=draft-bar]") === null && el.checkVisibility({ visibilityProperty: true }))
    .map((el) => {
      const b = el.getBoundingClientRect()
      const after = getComputedStyle(el, "::after")
      const at = { bar: el.closest("[data-slot=subnet-bar]"), name: el.getAttribute("aria-label") ?? el.textContent.trim(), l: b.left, r: b.right, t: b.top, b: b.bottom }
      if (after.position !== "absolute" || after.display === "none") return at
      const [w, h, left, middle] = [parseFloat(after.width), parseFloat(after.height), b.left + el.clientLeft + parseFloat(after.left), (b.top + b.bottom) / 2]
      return { ...at, l: Math.min(b.left, left), r: Math.max(b.right, left + w), t: Math.min(b.top, middle - h / 2), b: Math.max(b.bottom, middle + h / 2) }
    })
    .filter((p) => p.r - p.l > 2 && p.b - p.t > 2)
  const overlaps = presses.flatMap((a, i) => presses.slice(i + 1)
    .filter((b) => (a.bar === null || a.bar !== b.bar) && Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.6 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.6).map((b) => `${a.name} × ${b.name}`))
  const sideways = [document.documentElement, ...document.querySelectorAll("*")]
    .filter((el) => (el === document.documentElement || /auto|scroll/.test(getComputedStyle(el).overflowX)) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
    .map((el) => el.dataset.slot ?? el.tagName)
  return { overlaps, sideways }
}, within)

/** Opens the clients of Home LAN's first network. */
async function openClients(page) {
  await page.locator("[data-slot=smartdns-settings]").tap()
  const dialog = page.getByRole("dialog", { includeHidden: true }).first()
  const trigger = allowBox(dialog, "br0")
  await trigger.tap()
  return trigger
}

/** Where a source's heading puts its name, its Refresh and More, and its unread announcement's words and Mark read. */
const headingLayout = (page) => page.locator("[data-slot=source-heading]").evaluate((heading) => {
  /* The area two boxes share, in px². */
  const area = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  const rect = (el) => el.getBoundingClientRect()
  const name = heading.querySelector("[data-slot=name-edit]")
  /* Refresh and More: the buttons the heading's top row ends with, those the width shows. */
  const actions = [...heading.firstElementChild.lastElementChild.querySelectorAll("button")].filter((b) => b.offsetParent !== null)
  const strip = heading.querySelector("[data-slot=announcement]")
  const words = strip?.querySelector(".whitespace-pre-line")
  const mark = strip?.querySelector("button")
  const cut = [...name.querySelectorAll("*")].filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).length
  const n = rect(name)
  return {
    nameCut: cut, nameBottom: n.bottom, nameTop: n.top,
    actions: actions.map((b) => ({ label: b.getAttribute("aria-label") ?? b.innerText, top: rect(b).top, height: rect(b).height, overName: area(rect(b), n) })),
    strip: strip && { width: strip.clientWidth, words: rect(words).width, wordsTop: rect(words).top, wordsBottom: rect(words).bottom, markTop: rect(mark).top, markOut: Math.max(0, rect(mark).right - rect(strip).right, rect(strip).left - rect(mark).left) },
  }
})

/** Each switch's time against the words beside or above it: the most ink they share, and how far the time's top stands from the
 * first line's. */
const timesLayout = (page) => page.locator("main ol").first().evaluate((list) => {
  /* The area two boxes share, in px². */
  const area = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  const ink = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect() }
  return [...list.querySelectorAll(":scope > li")].flatMap((li) => {
    const when = li.querySelector("[data-slot=when-words]")
    if (!when) return []
    const lines = (li.querySelector(":scope > [data-slot=collapsible] > div") ?? li.lastElementChild).firstElementChild
    const time = ink(when)
    const texts = [...lines.querySelectorAll("*")].filter((el) => [...el.childNodes].some((c) => c.nodeType === Node.TEXT_NODE && c.textContent.trim()))
    const press = li.querySelector("[data-slot=row-press]")
    const arrow = lines.querySelector("svg.lucide-arrow-right")
    const icons = arrow ? [...arrow.parentElement.querySelectorAll("svg")].filter((el) => el !== arrow) : []
    return [{
      shared: Math.round(Math.max(0, ...texts.map((el) => area(ink(el), time)))),
      rise: Math.round(time.top - ink(lines.firstElementChild).top),
      overlapsButton: !!press && area(press.getBoundingClientRect(), when.closest("button").getBoundingClientRect()) > 0,
      overlapsArrow: icons.some((el) => area(el.getBoundingClientRect(), arrow.getBoundingClientRect()) > 0),
    }]
  })
})

/** The servers table's foot: its button's words against the button and the table's frame. */
const footLayout = (page) => page.locator("[data-slot=table-foot]").evaluate((foot) => {
  const button = foot.querySelector("button")
  const r = document.createRange()
  r.selectNodeContents(button)
  const frame = foot.parentElement.getBoundingClientRect()
  return { cut: button.scrollWidth - button.clientWidth, past: Math.round(r.getBoundingClientRect().right - frame.right), height: Math.round(button.getBoundingClientRect().height), lines: Math.round(r.getBoundingClientRect().height / parseFloat(getComputedStyle(button).lineHeight)) }
})

/** What the servers table cuts or runs together: a header's words past the table, in an ellipsis or against the next header's, a
 * header button whose centre another takes, and a ping past its cell, which clips it. */
const tableFaults = (page) => page.locator("main table").first().evaluate((table) => {
  const ink = (cell) => {
    const texts = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
    const boxes = []
    for (let n = texts.nextNode(); n; n = texts.nextNode()) {
      if (!n.data.trim() || !n.parentElement.checkVisibility() || n.parentElement.closest(".sr-only")) continue
      const r = document.createRange()
      r.selectNodeContents(n)
      boxes.push(r.getBoundingClientRect())
    }
    return boxes.length === 0 ? null : { left: Math.min(...boxes.map((b) => b.left)), right: Math.max(...boxes.map((b) => b.right)) }
  }
  const frame = table.getBoundingClientRect()
  const heads = [...table.querySelectorAll("thead th")].filter((th) => th.offsetWidth > 0)
  const words = heads.map((th) => ({ th, said: th.innerText.trim(), at: ink(th) })).filter((h) => h.at)
  const faults = words.flatMap(({ th, said, at }, i) => [
    ...(at.left < frame.left || at.right > frame.right || [...th.querySelectorAll("*")].some((el) => getComputedStyle(el).textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth) ? [`${said} is cut`] : []),
    ...(i > 0 && at.left - words[i - 1].at.right < 4 ? [`${said} runs into ${words[i - 1].said}`] : []),
  ])
  for (const button of heads.flatMap((th) => [...th.querySelectorAll("button")]).filter((b) => b.offsetWidth > 0)) {
    const box = button.getBoundingClientRect()
    if (document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button") !== button) faults.push(`${button.ariaLabel} is under another header`)
  }
  for (const cell of table.querySelectorAll("tbody td[data-col=ping]")) {
    const [at, box] = [ink(cell), cell.getBoundingClientRect()]
    if (at.left < box.left || at.right > box.right) faults.push(`${cell.innerText.trim()} is cut`)
  }
  return faults
})

const LARGE = [["ru-RU", 320, "dark"], ["ru-RU", 360, "light"], ["en-US", 320, "light"], ["en-US", 360, "dark"]]

describe("enlarged text on a phone", () => {
  for (const locale of ["ru-RU", "en-US"]) {
    test(`the picker keeps client addresses aligned and wraps the dynamic IP note as a unit, ${locale}`, async () => {
      const { page, close } = await openAt("", { width: 320, scale: 100, locale })
      try {
        await openClients(page)
        const menu = opened(page)
        await menu.getByRole("option", { name: "192.168.1.88", exact: true }).waitFor()
        await menu.getByText("—", { exact: true }).waitFor()
        await page.evaluate(() => document.fonts.ready)
        for (const width of [320, 360, 1280]) {
          await page.setViewportSize({ width, height: 830 })
          const rows = await menu.locator("[cmdk-item]:not([data-value=whole], [data-value=rest])").evaluateAll((items) => items.map((item) => {
            const ip = item.querySelector(".font-mono").getBoundingClientRect()
            const name = item.querySelector("bdi, span[aria-hidden]").getBoundingClientRect()
            return { right: ip.right, inline: name.right < ip.left && name.bottom > ip.top && name.top < ip.bottom }
          }))
          assert.equal(rows.length, 5)
          assert.ok(rows.every((row) => row.inline && Math.abs(row.right - rows[0].right) < 1), JSON.stringify(rows))
          const heading = await menu.locator("[cmdk-group-heading]").nth(1).evaluate((el) => {
            const [title, note] = el.firstElementChild.children
            const line = parseFloat(getComputedStyle(el).lineHeight)
            return {
              fits: el.scrollWidth <= el.clientWidth && title.offsetHeight <= line && note.offsetHeight <= line,
              inline: title.offsetTop === note.offsetTop,
            }
          })
          assert.ok(heading.fits, `the label and note each fit intact at ${width}px`)
          if (width === 1280) assert.ok(heading.inline, "the dynamic heading fits one line on desktop")
        }
      } finally { await close() }
    })

    test(`a Network connection's rows keep their presses apart, ${locale}`, async () => {
      const { page, close } = await openAt("", { width: 320, scale: 100, locale })
      try {
        await page.locator("[data-slot=smartdns-settings]").tap()
        const dialog = page.getByRole("dialog", { includeHidden: true }).first()
        for (const text of ["192.168.1.5", "60-80"]) await addAllow(page, dialog, text, "br0")
        await addNetwork(dialog).tap()
        await networkRow(dialog).waitFor()
        for (const width of [320, 360, 390]) {
          await page.setViewportSize({ width, height: 830 })
          await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
          assert.deepEqual(await phoneFaults(page, "[data-slot=field]:has([data-slot=network-rows])"), { overlaps: [], sideways: [] }, `${width}px`)
          await allowBox(dialog, "br0").tap()
          await opened(page).locator("[cmdk-input]").fill("60-80")
          await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
          assert.deepEqual(await phoneFaults(page, "[data-slot=popover-content]"), { overlaps: [], sideways: [] }, `the clients at ${width}px`)
          await closePicker(page)
        }
      } finally { await close() }
    })

    test(`the client picker wraps names and addresses at 320px and 150%, ${locale}`, async () => {
      const { page, close } = await openAt("", { width: 320, scale: 150, locale })
      try {
        daemon.set({ unifiClients: [
          { ip: "192.168.1.254", name: "Desk".repeat(40), online: false, fixedIP: true },
          { ip: "192.168.1.253", name: "Телефон", online: true, fixedIP: false },
        ] })
        const trigger = await openClients(page)
        await opened(page).getByRole("option", { name: /Телефон/ }).waitFor()
        assert.ok(await trigger.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
        const cut = await page.locator("[data-slot=network-rows]").evaluate((root) => [root, ...root.querySelectorAll("[data-slot=network-row], [data-slot=network-row] > *, [data-chip] > span, [data-part=edit-match] > span")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent))
        assert.deepEqual(cut, [])
        const clipped = await opened(page).evaluate((menu) => [menu, ...menu.querySelectorAll("[cmdk-item], [cmdk-group-heading], [cmdk-list]")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent))
        assert.deepEqual(clipped, [])
      } finally { await close() }
    })
  }

  for (const [locale, width, scale] of [["ru-RU", 320, 150], ["en-US", 320, 125], ["ru-RU", 390, 150]]) {
    test(`route exits and their readings remain separate at ${width}px, ${scale}%, ${locale}`, async () => {
      const { page, close } = await openAt("routes/home", { width, scale, locale })
      try {
        await page.locator("[data-rule] [data-slot=route-segment]").first().waitFor()
        const issues = await page.locator("[data-rule], section[aria-label]:has([data-part=exit-lead])").evaluateAll((cards) => {
          const clipped = []
          for (const card of cards) {
            const about = card.querySelector("button[aria-label]:not([data-slot])")
            if (card.matches("section") && about && about.getBoundingClientRect().right > card.getBoundingClientRect().right + 1) clipped.push(about.textContent)
            const exit = card.querySelector("[role=combobox]")
            const segment = card.querySelector("[data-slot=route-segment]")
            if (!exit || !segment) continue
            const { left, right, width, top, bottom } = exit.getBoundingClientRect()
            const reading = segment.getBoundingClientRect()
            if (exit.scrollWidth > exit.clientWidth + 1 || width < 80 || (reading.left < right && reading.right > left && reading.top < bottom && reading.bottom > top)) {
              clipped.push([exit.innerText, width, reading.left])
            }
          }
          return clipped
        })
        assert.deepEqual(issues, [])
      } finally { await close() }
    })
  }

  test("narrow Settings headers keep the title, state and external link inside the card", async () => {
    const { page, close } = await openAt("settings", { width: 320, scale: 150, locale: "ru-RU" })
    try {
      await page.locator("#unifi [data-slot=card-header] a").first().waitFor()
      const titles = await page.locator("#unifi [data-slot=card-header]").evaluateAll((headers) => headers.map((header) => {
        const a = header.closest("[data-slot=card]").getBoundingClientRect()
        return Array.from(header.querySelectorAll("svg, [data-slot=card-title], button, a, span")).every((el) => {
          const b = el.getBoundingClientRect()
          return !b.width || b.left >= a.left - 1 && b.right <= a.right + 1
        })
      }))
      assert.deepEqual(titles, [true])
    } finally { await close() }
  })

  test("Settings keeps Update, release notes and both switches visible in Russian", async () => {
    for (const scale of [100, 150]) {
      const { page, close } = await openAt("settings", { width: 320, scale, locale: "ru-RU" })
      try {
        await page.locator("#updates a").first().waitFor()
        const cut = await page.locator("#updates").evaluateAll((cards) => cards.flatMap((card) => {
          const box = card.getBoundingClientRect()
          return [...card.querySelectorAll('button, a, [role="switch"]')].filter((e) => {
            const r = e.getBoundingClientRect()
            return r.width && (r.left < box.left - 1 || r.right > box.right + 1)
          }).map((e) => e.getAttribute("aria-label") ?? e.textContent)
        }))
        assert.deepEqual(cut, [], `no controls clipped at ${scale}%`)
        const info = page.locator("#updates button:has(svg.lucide-info)").last()
        const toggle = page.locator("#release-candidates")
        const [a, b] = await Promise.all([info.boundingBox(), toggle.boundingBox()])
        assert.ok(a.x + a.width <= b.x, "the card and the switch stay apart")
      } finally { await close() }
    }
  })

  test("the count leaves room to identify the ruleset at 150% text", async () => {
    const { page, close } = await openAt("rulesets", { width: 320, scale: 150, locale: "ru-RU" })
    try {
      const name = page.getByRole("button", { name: "Ad feed", exact: true }).getByText("Ad feed", { exact: true })
      await name.waitFor()
      assert.ok(await name.evaluate((e) => e.clientWidth > 0 && e.scrollWidth <= e.clientWidth + 1))
      const refresh = page.locator("[data-slot=card-meta] button")
      assert.ok(await refresh.evaluateAll((els) => els.every((e) => e.getBoundingClientRect().right <= innerWidth)))
    } finally { await close() }
  })

  for (const [locale, width, theme] of LARGE) {
    test(`a source's heading gives the name its line and the announcement its words, ${locale} ${width} px at 150%, ${theme}`, async () => {
      const { page, close } = await openAt("sources/acme", { width, scale: 150, locale, theme })
      try {
        await page.locator("[data-slot=announcement] button").waitFor()
        const at = await until(async () => {
          const l = await headingLayout(page)
          return l.actions.length >= 2 && l.strip && l.strip.words > l.strip.width / 2 ? l : null
        }, `the announcement's words take their room at ${width} px`).catch(() => headingLayout(page))
        assert.equal(at.nameCut, 0, "the name is whole")
        for (const a of at.actions) {
          assert.equal(a.overName, 0, `${a.label} stays clear of the name`)
          assert.ok(a.top >= at.nameBottom - 1, `${a.label} goes under the name: ${a.top} < ${at.nameBottom}`)
          assert.ok(a.height >= 44, `${a.label} is a finger's height: ${a.height}`)
        }
        assert.ok(at.strip.words > at.strip.width / 2, `the announcement's words keep their room: ${at.strip.words} of ${at.strip.width}`)
        assert.ok(at.strip.markTop >= at.strip.wordsBottom - 1, "Mark read goes under the words")
        assert.equal(at.strip.markOut, 0, "Mark read stays inside its strip")
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the page doesn't scroll sideways")
        /* The keys reach each of the heading's controls where it stands, inside the page. */
        await page.locator("[data-slot=source-heading] [data-slot=name-edit] button").first().focus()
        const main = await page.locator("main").evaluate((m) => m.getBoundingClientRect().right)
        for (let i = 0; i < 6; i++) {
          const right = await page.evaluate(() => document.activeElement?.closest("[data-slot=source-heading]") ? document.activeElement.getBoundingClientRect().right : null)
          if (right === null) break
          assert.ok(right <= main + 1, `focus ${i} stands inside the page: ${right} > ${main}`)
          await page.keyboard.press("Tab")
        }
      } finally {
        await close()
      }
    })

    test(`a switch's time stays clear of its words, ${locale} ${width} px at 150%, ${theme}`, async () => {
      const { page, close } = await openAt("events", { width, scale: 150, locale, theme })
      try {
        await page.locator("[data-slot=when-words]").first().waitFor()
        const rows = await timesLayout(page)
        assert.ok(rows.length > 0, "the events show")
        assert.deepEqual(rows.filter((r) => r.shared > 0), [], "no time runs into its row's words")
        assert.deepEqual(rows.filter((r) => r.rise > 0 && r.overlapsButton), [], "a time on its own line takes no taps from the row above")
        assert.deepEqual(rows.filter((r) => r.overlapsArrow), [], "a source's mark stays clear of the arrow")
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the page doesn't scroll sideways")
      } finally {
        await close()
      }
    })

    test(`the servers table's foot wraps its words inside the table, ${locale} ${width} px at 150%, ${theme}`, async () => {
      const { page, close } = await openAt("groups/mine", { width, scale: 150, locale, theme })
      try {
        await page.locator("[data-slot=table-foot] button").waitFor()
        const foot = await footLayout(page)
        assert.ok(foot.cut <= 0, `the button holds its words: ${foot.cut} px over`)
        assert.ok(foot.past <= 0, `its words stay inside the table: ${foot.past} px out`)
        assert.ok(foot.height >= 44, `it is a finger's height: ${foot.height}`)
      } finally {
        await close()
      }
    })
  }
})

describe("the usual text size", () => {
  for (const locale of ["ru-RU", "en-US"]) {
    test(`the servers table shows its headers and three-digit pings whole at any width, ${locale}`, async () => {
      for (const [width, touch] of [[320, true], [390, true], [668, true], [768, true], [1024, true], [1280, true], [640, false], [1024, false], [1280, false]]) {
        const { page, close } = await openAt("servers", { width, scale: 100, locale, touch })
        try {
          await page.locator("td[data-col=ping]").filter({ hasText: "215" }).first().waitFor()
          await page.locator("td[data-col=ping] .line-through").filter({ hasText: "185" }).first().waitFor()
          await page.evaluate(() => document.fonts.ready)
          assert.deepEqual(await tableFaults(page), [], `${width}px, ${touch ? "a finger" : "a mouse"}`)
        } finally {
          await close()
        }
      }
    })
  }

  for (const [width, touch] of [[390, true], [1280, false]]) {
    test(`a source's Refresh and More stay beside its name, and Mark read beside the words at 1280 px, ${width} px`, async () => {
      const { page, close } = await openAt("sources/acme", { width, scale: 100, locale: "ru-RU", touch })
      try {
        await page.locator("[data-slot=announcement] button").waitFor()
        const at = await headingLayout(page)
        assert.ok(at.actions.length >= 1)
        for (const a of at.actions) assert.ok(a.top < at.nameBottom, `${a.label} shares the name's line: ${a.top} ≥ ${at.nameBottom}`)
        if (width === 1280) assert.ok(at.strip.markTop < at.strip.wordsBottom, "Mark read stands beside the words")
      } finally {
        await close()
      }
    })

    test(`a switch's time stays on its first line, ${width} px`, async () => {
      const { page, close } = await openAt("events", { width, scale: 100, locale: "ru-RU", touch })
      try {
        await page.locator("[data-slot=when-words]").first().waitFor()
        const rows = await timesLayout(page)
        assert.ok(rows.length > 0)
        assert.deepEqual(rows.filter((r) => r.shared > 0 || Math.abs(r.rise) > 4), [], "each time beside its first line")
      } finally {
        await close()
      }
    })

    test(`the servers table's foot keeps one line at its control's height, ${width} px`, async () => {
      const { page, close } = await openAt("groups/mine", { width, scale: 100, locale: "ru-RU", touch })
      try {
        await page.locator("[data-slot=table-foot] button").waitFor()
        const foot = await footLayout(page)
        assert.equal(foot.lines, 1)
        assert.equal(foot.height, touch ? 32 : 28)
      } finally {
        await close()
      }
    })
  }
})

describe("a phone at its usual text size", () => {
  for (const [path, ready] of [
    ["servers", "tbody [data-slot=server-name]"], ["sources/acme", "tbody [data-slot=server-name]"], ["sources/manual", "tbody [data-slot=server-name]"],
    ["groups/mine", "tbody [data-slot=server-name]"], ["rulesets", "li[data-list]"], ["traffic", "[data-slot=traffic-meta]"], ["events", "[data-slot=when-words]"], ["settings", "#unifi-key"],
  ]) {
    test(`no press reaches into another and nothing scrolls sideways: ${path}`, async () => {
      for (const [width, locale] of [[320, "ru-RU"], [390, "en-US"]]) {
        const { page, close } = await openAt(path, { width, scale: 100, locale })
        try {
          await page.locator(`main ${ready}`).first().waitFor()
          assert.deepEqual(await phoneFaults(page), { overlaps: [], sideways: [] }, `${width} px`)
        } finally { await close() }
      }
    })
  }

  test("an ask stands clear of a 320 px screen's edges, its two buttons apart", async () => {
    const { page, close } = await openAt("settings", { width: 320, scale: 100, locale: "ru-RU" })
    try {
      await page.locator("#unifi").getByRole("button", { name: "Убрать API-ключ" }).tap()
      const box = await page.getByRole("alertdialog").boundingBox()
      await until(async () => { Object.assign(box, await page.getByRole("alertdialog").boundingBox()); return box.width === 288 }, "the ask opens whole")
      assert.equal(box.x, 16)
      assert.deepEqual((await phoneFaults(page)).overlaps, [])
    } finally { await close() }
  })

  test("a route's exits and Rulesets' title stand whole at 320 px", async () => {
    const { page, close } = await openAt("routes/home", { width: 320, scale: 100, locale: "ru-RU" })
    const cut = (locator) => locator.evaluateAll((els) => els.filter((el) => [el, ...el.querySelectorAll("*")].some((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth)).map((el) => el.textContent))
    try {
      const exits = page.locator("main [data-rule] [role=combobox]")
      await exits.first().waitFor()
      assert.deepEqual(await cut(exits), [])
      await page.goto(daemon.url + "rulesets")
      const title = page.locator("main > header h1")
      await title.getByText("Списки правил", { exact: true }).waitFor()
      assert.deepEqual(await cut(title), [])
    } finally { await close() }
  })
})
