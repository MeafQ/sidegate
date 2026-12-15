// Network routing from the Dashboard to Traffic: made on a bridge over a route of domains, IPs or both, edited, its DNS checked from
// this device, and kept working by its route's editor.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { BR0, parseEntry, slotView } from "./fake-daemon.mjs"
import { board, chooseConnection, connectionKind, creates, daemon, addConnection, open, opened, requests, saveBar, saveButton, servePage, tile, toast, until } from "./page-harness.mjs"

servePage()

const DEFAULT = { ...BR0, ipv6: true, network: "Default" }
const IOT = { name: "br10", address: "10.0.10.1", prefix: "10.0.10.0/24", ipv6: false, network: "IoT" }
const BARE = { name: "br20", address: "10.0.20.1", prefix: "10.0.20.0/24", ipv6: false }
const DIRECT = { kind: "direct" }
const on = (route) => ({ kind: "route", route })
const rule = (id, exit, ...inline) => ({ id, inline: inline.map((entry) => parseEntry(entry).at), refs: [], exit })
const route = (id, name, rules, exit = DIRECT) => ({ id, revision: 1, name, default: exit, rules })

/** Routes that fit Network routing, by domains, IPs or both, and one that doesn't, on a gateway of three bridges, and EU on none of them. */
function seed({ slots = [] } = {}) {
  const proxied = { kind: "server", server: "l-ams" }
  daemon.set({ routes: new Map([
    route("home", "Home", [rule("ads", { kind: "block" }, "ads.example"), rule("video", proxied, "video.example")]),
    route("mixed", "Mixed", [rule("m1", proxied, "work.example", "203.0.113.0/24")]),
    route("ranges", "Ranges", [rule("r1", proxied, "198.51.100.0/24")]),
    route("shared", "Shared", [rule("s1", DIRECT, "cdn.example"), rule("s2", { kind: "block" }, "203.0.113.0/24")]),
    route("away", "Away", [rule("a1", proxied, "away.example")], proxied),
  ].map((r) => [r.id, r])) })
  daemon.setGateway({ interfaces: [DEFAULT, IOT, BARE] })
  const at = (i) => new Date(Date.now() + i * 1000).toISOString()
  daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ...slots.map((slot, i) => [slot.id, { ...slot, createdAt: at(i + 1) }])]) })
}
const dns = (id, name, { at = DEFAULT, allow = [], route: id_ = "home" } = {}) =>
  slotView(id, 1, { name, exit: on(id_), ingress: { kind: "smartDns", interface: at.name, address: at.address, allow } }, new Map(daemon.routes().map((r) => [r.id, r])))
/** One Network routing, "Home DNS", on br0 over Home. */
function seedOne(options) {
  seed()
  seed({ slots: [dns("dns", "Home DNS", options)] })
}

const newDialog = (page) => page.getByRole("dialog", { name: "New Network routing", exact: true })
const bridgeOf = (dialog) => dialog.getByRole("combobox", { name: "LAN bridge" })
const allowOf = (dialog) => dialog.getByRole("textbox", { name: "Allowed clients" })
const words = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim()
const family = (dialog, name) => dialog.locator(`[data-family=${name}]`)
async function settingsOf(page, name = "Home DNS") {
  await tile(page, name).locator("[data-slot=smartdns-settings]").click()
  const dialog = page.getByRole("dialog", { name: `Settings of ${name}` })
  await dialog.waitFor()
  return dialog
}
/** The checks' host exists nowhere, so the browser's lookup of it fails at once, as it does on a real gateway once it was heard. */
const probes = () => daemon.log().filter((r) => r.path.includes("/dns-probe"))

describe("Network routing", () => {
  test("Add offers it with the bridges left, and only a route that fits; its name follows UniFi's network", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      assert.match(await words(connectionKind(page, "Network routing")), /3 bridges free/)
      await connectionKind(page, "Network routing").click()
      const dialog = newDialog(page)
      await dialog.waitFor()
      const name = dialog.getByRole("textbox", { name: "Name" })
      assert.equal(await name.inputValue(), "Default")
      assert.equal(await words(bridgeOf(dialog)), "Default · br0 · 192.168.1.1/24")

      const exit = dialog.getByRole("combobox", { name: "Route", exact: true })
      assert.equal(await words(exit), "Home", "the first route that fits")
      await exit.click()
      const rows = await opened(page).locator("[cmdk-item]").evaluateAll((els) => els.map((el) => el.getAttribute("data-value")))
      assert.deepEqual(rows, ["route:home", "route:mixed", "route:ranges", "route:shared"], "no server, pool, Direct or Block, nor a route whose default isn't Direct")
      const precedence = dialog.locator("[data-slot=mixed-precedence-note]")
      assert.equal(await precedence.count(), 0)
      await opened(page).getByText("Shared", { exact: true }).click()
      assert.equal(await words(precedence), "On shared IPs, later IP rules win over earlier Direct domain rules.")
      await exit.click()
      await opened(page).getByText("Mixed", { exact: true }).click()
      assert.equal(await precedence.count(), 0, "no Direct domain above its IPs")

      await bridgeOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      assert.equal(await name.inputValue(), "IoT", "the offered name follows the bridge")
      await bridgeOf(dialog).click()
      await page.getByRole("option", { name: /br20/ }).click()
      assert.equal(await name.inputValue(), "Network routing 1", "a bridge UniFi doesn't name")
      await name.fill("Guests")
      await bridgeOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      assert.equal(await name.inputValue(), "Guests", "a name typed stays")

      await allowOf(dialog).fill("10.0.10.7")
      await dialog.getByText("10.0.10.7 isn't a network. Use 10.0.10.7/32").waitFor()
      assert.equal(await dialog.getByRole("button", { name: "Create", exact: true }).isDisabled(), true)
      await allowOf(dialog).fill("10.0.10.0/25")
      assert.equal(await dialog.locator("[data-slot=ipv6-allow-note]").count(), 0, "no IPv6 on that VLAN")
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(JSON.parse(creates()[0].body), { name: "Guests", exit: on("mixed"), ingress: { kind: "smartDns", interface: "br10", address: "10.0.10.1", allow: ["10.0.10.0/25"] } })

      const made = tile(page, "Guests")
      await board(page).getByRole("heading", { name: "Network routing", exact: true }).waitFor()
      assert.equal(await words(made.locator("[data-slot=smartdns-bridge]")), "IoT · br10 · 10.0.10.1")
      assert.equal(await words(made.locator("[data-slot=smartdns-limits]")), "1 allowed")
      assert.equal(await made.locator("[data-slot=smartdns-warning]").count(), 0)
    } finally { await close() }
  })

  test("a bridge takes one: it is marked with what holds it, a race is said under it, and none left closes the way in", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network routing")
      const dialog = newDialog(page)
      assert.equal(await words(bridgeOf(dialog)), "IoT · br10 · 10.0.10.1/24", "opens on a free one")
      await bridgeOf(dialog).click()
      const held = page.getByRole("option", { name: /Default/ })
      assert.equal(await held.getAttribute("aria-disabled"), "true")
      assert.match(await words(held), /used by Home DNS/)
      await page.keyboard.press("Escape")

      /* Another writer takes the bridge before the page hears of it. */
      daemon.set({ slots: new Map([...daemon.slots().map((s) => [s.id, s]), ["other", dns("other", "Other", { at: IOT })]]) })
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.getByText(/Bridge already has Network routing|Other already routes this bridge/).waitFor()
      assert.equal(creates()[0].status, 409)
      await page.keyboard.press("Escape")

      daemon.set({ slots: new Map([...daemon.slots().map((s) => [s.id, s]), ["last", dns("last", "Last", { at: BARE })]]) })
      await page.reload()
      await addConnection(page).click()
      const kind = connectionKind(page, "Network routing")
      assert.equal(await kind.getAttribute("aria-disabled"), "true")
      assert.match(await words(kind), /Every bridge in use/)
      assert.notEqual(await connectionKind(page, "Proxy").getAttribute("aria-disabled"), "true", "the LAN's other places are free")
    } finally { await close() }
  })

  test("with no route that fits, the form and the tile's menu say what one needs and lead to a new one", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      await tile(page, "Home DNS").waitFor()
      for (const id of ["mixed", "ranges", "shared"]) daemon.changeRoute(id, null)
      daemon.changeRoute("home", { default: { kind: "block" } })
      await tile(page, "Home DNS").getByRole("combobox").click()
      const none = opened(page).locator("[data-slot=no-route]")
      assert.match(await words(none), /No compatible route\. It needs Direct for everything else and a domain or IP rule\. New route/)
      assert.equal(await opened(page).locator("[cmdk-item]").count(), 0)
      await page.keyboard.press("Escape")

      await chooseConnection(page, "Network routing")
      const dialog = newDialog(page)
      assert.equal(await words(dialog.getByRole("combobox", { name: "Route", exact: true })), "Choose a route")
      assert.equal(await dialog.getByRole("button", { name: "Create", exact: true }).isDisabled(), true)
      await dialog.getByRole("link", { name: "New route" }).click()
      await page.waitForURL(/\/route\/new$/)
    } finally { await close() }
  })

  test("its settings move the bridge and narrow its clients, warning where IPv6 gets past", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page)
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      assert.equal(await save.isDisabled(), true, "nothing changed")
      await allowOf(dialog).fill("192.168.1.0/25\n192.168.1.128/26")
      assert.match(await words(dialog.locator("[data-slot=ipv6-allow-note]")), /IPv6 DNS on this VLAN won’t be intercepted/)
      const verify = dialog.locator("[data-slot=smartdns-verify]")
      assert.equal(await verify.isDisabled(), true, "a check is of what is stored")
      await dialog.getByText("Save your changes first").waitFor()

      await page.keyboard.press("Escape")
      const ask = page.getByRole("alertdialog")
      await ask.waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await save.click()
      await dialog.waitFor({ state: "hidden" })
      const edit = requests("PUT", "api/slots/dns")[0]
      assert.equal(edit.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(edit.body), { kind: "setIngress", ingress: { kind: "smartDns", interface: "br0", address: "192.168.1.1", allow: ["192.168.1.0/25", "192.168.1.128/26"] } })

      const card = tile(page, "Home DNS")
      await until(async () => (await words(card.locator("[data-slot=smartdns-limits]"))) === "2 allowed · IPv4 only", "the tile says both")
      assert.equal(await card.getAttribute("data-warns"), "true")
      /* The warning itself opens the settings. */
      await card.getByRole("button", { name: "IPv6 bypass. Open settings of Home DNS" }).click()
      await dialog.waitFor()
      await bridgeOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      assert.equal(await dialog.locator("[data-slot=ipv6-allow-note]").count(), 0, "IoT has no IPv6 to get past it")
      await save.click()
      await until(async () => (await words(card.locator("[data-slot=smartdns-bridge]"))) === "IoT · br10 · 10.0.10.1", "moved")
      assert.equal(await card.locator("[data-slot=smartdns-warning]").count(), 0)
      assert.equal(await card.getAttribute("data-warns"), null)
    } finally { await close() }
  })

  test("Verify from this device says which address asked, over each family, and stops once both are seen", async () => {
    seedOne()
    daemon.changeSmartDns("dns", { ipv4Packets: 1204, ipv6Packets: 1 })
    daemon.setDnsHits({ ipv4: "192.168.1.23", ipv6: "fd00::23" })
    const { page, close } = await open("")
    const looked = []
    await page.route("https://*.check.sidegate.internal/**", (r) => { looked.push(r.request().url()); return r.abort() })
    try {
      const dialog = await settingsOf(page)
      assert.equal(await words(dialog.locator("[data-slot=smartdns-status]")), "Routing active · Proxy ready")
      assert.equal(await family(dialog, "ipv4").getAttribute("data-state"), "idle")
      assert.match(await words(family(dialog, "ipv4")), /1,204 queries/)
      assert.match(await words(family(dialog, "ipv6")), /1 query/)
      await dialog.getByRole("button", { name: "Verify from this device" }).click()
      for (const [name, ip] of [["ipv4", "192.168.1.23"], ["ipv6", "fd00::23"]]) {
        await dialog.locator(`[data-family=${name}][data-state=verified]`).waitFor()
        assert.match(await words(family(dialog, name)), new RegExp(`Verified ${ip} · just now`))
      }
      assert.equal(looked.length, 1, "the browser looked the name up once")
      assert.match(looked[0], /^https:\/\/[0-9a-f]{16}\.check\.sidegate\.internal\/$/)
      const start = requests("POST", "api/slots/dns/dns-probe")
      assert.deepEqual(start.map((r) => r.body), ["{}"])
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "a check that is done reads no more")

      /* Opened again, the last check is told as that. */
      await page.keyboard.press("Escape")
      await settingsOf(page)
      await until(async () => (await family(dialog, "ipv4").getAttribute("data-state")) === "last", "the last check")
    } finally { await close() }
  })

  test("an unseen check says why: UniFi's filter answered, or the device is elsewhere; closing stops it", async () => {
    seedOne({ at: IOT })
    daemon.setDnsHits({ ipv4: null, ipv6: null })
    daemon.changeSmartDns("dns", { contentFiltering: true })
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      const card = tile(page, "Home DNS")
      await card.getByRole("button", { name: /^UniFi DNS filter active/ }).click()
      const dialog = page.getByRole("dialog", { name: "Settings of Home DNS" })
      await dialog.getByText(/content filtering may answer DNS first/).waitFor()
      await dialog.getByRole("button", { name: "Verify from this device" }).click()
      await dialog.locator("[data-family=ipv4][data-state=elsewhere]").waitFor()
      assert.match(await words(family(dialog, "ipv4")), /Intercepted elsewhere UniFi’s DNS filter likely answered/)
      assert.equal(await family(dialog, "ipv6").getAttribute("data-state"), "off")
      assert.match(await words(family(dialog, "ipv6")), /No IPv6 on this VLAN/)

      daemon.changeSmartDns("dns", { contentFiltering: false })
      await dialog.getByText(/content filtering may answer DNS first/).waitFor({ state: "hidden" })
      await dialog.getByRole("button", { name: "Verify from this device" }).click()
      await dialog.locator("[data-family=ipv4][data-state=missed]").waitFor()
      assert.match(await words(family(dialog, "ipv4")), /Not observed.*another VLAN, outside Allowed clients, or using DoH/)

      await dialog.getByRole("button", { name: "Verify from this device" }).click()
      await dialog.locator("[data-family=ipv4][data-state=out]").waitFor()
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      await page.waitForTimeout(400)
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "a closed dialog reads no more")
    } finally { await close() }
  })

  test("a route of IPs alone has no DNS to check: made and edited with none of its warnings, and its check stops as its domains go", async () => {
    seed()
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      await chooseConnection(page, "Network routing")
      const dialog = newDialog(page)
      const exit = dialog.getByRole("combobox", { name: "Route", exact: true })
      const allowNote = dialog.locator("[data-slot=ipv6-allow-note]")
      await allowOf(dialog).fill("192.168.1.0/25")
      await allowNote.waitFor()
      await exit.click()
      await opened(page).getByText("Ranges", { exact: true }).click()
      assert.equal(await allowNote.count(), 0, "no DNS for IPv6 to get past")
      assert.equal(await dialog.locator("[data-slot=mixed-precedence-note]").count(), 0)
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      const [made] = creates()
      assert.deepEqual([made.status, JSON.parse(made.body).exit], [200, on("ranges")])

      const id = made.path.split("/").at(-1)
      daemon.changeSmartDns(id, { contentFiltering: true, ipv6Nat: false })
      const card = tile(page, "Default")
      await until(async () => (await words(card.locator("[data-slot=smartdns-limits]"))) === "1 allowed · IPv4 only", "its limits")
      assert.equal(await card.locator("[data-slot=smartdns-warning]").count(), 0)
      assert.equal(await card.getAttribute("data-warns"), null)

      const settings = await settingsOf(page, "Default")
      const live = settings.locator("[data-slot=smartdns-live]")
      assert.equal(await words(live.locator("[data-slot=smartdns-status]")), "Routing active · Proxy ready")
      assert.equal(await words(live.locator("[data-slot=smartdns-ip-only]")), "This route matches IPs only, so DNS isn’t intercepted.")
      const notes = live.locator("[data-slot=smartdns-note]")
      assert.deepEqual(await notes.allInnerTexts(), ["IP rules match IPv4 only. IPv6 stays Direct."])
      const verify = live.locator("[data-slot=smartdns-verify]")
      const families = live.locator("[data-family]")
      const unchecked = async (why) => assert.deepEqual([await verify.count(), await families.count()], [0, 0], why)
      await unchecked("nothing to verify")
      await allowOf(settings).fill("")
      await unchecked("nor while it is edited")
      assert.equal(await settings.getByText("Save your changes first").count(), 0)
      await settings.getByRole("button", { name: "Save", exact: true }).click()
      await settings.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slot(id).ingress.allow, [])
      await until(async () => (await words(card.locator("[data-slot=smartdns-limits]"))) === "IPv4 only", "open to the VLAN")
      daemon.changeSmartDns(id, { proxyReady: false })
      await card.getByText("Routing active · Proxy waiting").waitFor()
      daemon.changeSmartDns(id, { proxyReady: true, dnsReady: false })
      await card.getByText("Routing not active").waitFor()
      assert.equal(probes().length, 0, "no check is ever asked for")

      /* Its route gains a Direct domain above the range, then loses it while a check runs. */
      daemon.changeSmartDns(id, { dnsReady: true, contentFiltering: false, ipv6Nat: true })
      daemon.setDnsHits({ ipv4: null, ipv6: null })
      const ranges = daemon.route("ranges").rules
      daemon.changeRoute("ranges", { rules: [rule("r0", DIRECT, "cdn.example"), ...ranges] })
      await settingsOf(page, "Default")
      await verify.waitFor()
      assert.equal(await families.count(), 2)
      assert.equal(await live.locator("[data-slot=smartdns-ip-only]").count(), 0)
      assert.deepEqual(await notes.allInnerTexts(), ["IP rules match IPv4 only. IPv6 stays Direct.", "On shared IPs, later IP rules win over earlier Direct domain rules."])
      assert.equal(await page.locator("[data-ingress=smartDns]").getAttribute("data-warns"), null, "neither is a fault")
      await verify.click()
      await live.locator("[data-family=ipv4][data-state=out]").waitFor()
      daemon.changeRoute("ranges", { rules: ranges })
      await live.locator("[data-slot=smartdns-ip-only]").waitFor()
      await unchecked("its check went with its domains")
      await page.waitForTimeout(400)
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "and reads no more")
      assert.equal(await live.getByRole("status").count(), 0)
    } finally { await close() }
  })

  test("in Russian it is named alike on the Dashboard, in Add and its dialog, and on Traffic", async () => {
    seedOne({ route: "ranges" })
    const { page, close } = await open("", { locale: "ru-RU" })
    try {
      await page.getByRole("heading", { name: "Сетевая маршрутизация", exact: true }).waitFor()
      await page.locator("[data-slot=smartdns-settings]").click()
      const dialog = page.getByRole("dialog")
      assert.equal(await words(dialog.locator("[data-slot=smartdns-status]")), "Работает · Прокси готов")
      assert.equal(await words(dialog.locator("[data-slot=smartdns-ip-only]")), "В маршруте только IP, поэтому DNS не перехватывается.")
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      await page.locator("[data-slot=add-connection]").click()
      const kind = page.locator("[data-add=smartDns]")
      assert.match(await words(kind), /^Сетевая маршрутизация/)
      await kind.click()
      await page.getByRole("dialog", { name: "Новая сетевая маршрутизация", exact: true }).waitFor()

      await page.goto(`${daemon.url}traffic`)
      await page.getByRole("button", { name: "Закрыть соединения" }).click()
      assert.match(await words(page.getByRole("alertdialog")), /1 сетевую маршрутизацию/)

      await page.goto(`${daemon.url}routes/ranges`)
      assert.match(await words(page.locator("[data-slot=smartdns-note]")), /^Маршрут нужен сетевой маршрутизации: .* правило с доменами или IP\.$/)
    } finally { await close() }
  })

  test("the tile is red while it doesn't intercept and amber while its proxy waits", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      const card = tile(page, "Home DNS")
      await card.waitFor()
      daemon.changeSmartDns("dns", { proxyReady: false })
      await card.getByText("Routing active · Proxy waiting").waitFor()
      assert.equal(await card.getAttribute("data-warns"), "true")
      assert.equal(await card.getAttribute("data-failed"), null)
      const now = daemon.slot("dns")
      daemon.changeSmartDns("dns", { dnsReady: false, proxyReady: false })
      daemon.changeSlot("dns", { runtime: { ...now.runtime, errorCode: "smart_dns_routing" } })
      await card.getByText("Traffic redirect failed").waitFor()
      assert.equal(await card.getAttribute("data-failed"), "true")
      const dialog = await settingsOf(page)
      assert.equal(await words(dialog.locator("[data-slot=smartdns-status]")), "Traffic redirect failed")
    } finally { await close() }
  })

  test("Traffic shows a name blocked at DNS, TCP and UDP blocked by IP, and the TCP it proxied, and closes Network routing's connections", async () => {
    seedOne()
    daemon.changeRoute("home", { rules: [...daemon.route("home").rules, rule("range", { kind: "block" }, "203.0.113.0/24")] })
    daemon.set({ activity: { tcpAvailable: true, items: [{ slot: "dns", network: "tcp", destination: "video.example:443", clientIP: "192.168.1.31", flows: 2 }] } })
    const { page, close } = await open("traffic")
    try {
      await page.getByRole("button", { name: "Record", exact: true }).click()
      await until(() => daemon.recording()?.state === "recording", "recording")
      const iphone = { slot: "dns", clientIP: "192.168.1.31", clientName: "iPhone" }
      daemon.recordHit({ ...iphone, network: "dns", protocol: "dns", destination: "ads.example", rule: "ads", exit: { kind: "block" } })
      daemon.recordHit({ ...iphone, destination: "video.example:443", protocol: "tls", rule: "video", exit: { kind: "server", server: "l-ams" }, up: 900, down: 12_400 })
      daemon.recordHit({ ...iphone, destination: "203.0.113.12:8443", rule: "range", exit: { kind: "block" } })
      daemon.recordHit({ ...iphone, network: "udp", destination: "203.0.113.12:5353", rule: "range", exit: { kind: "block" } })
      const row = (name) => page.locator("[data-slot=traffic-row]").filter({ hasText: name })
      const blocked = row("ads.example")
      await blocked.waitFor()
      const told = await words(blocked)
      assert.match(told, /ads\.example/)
      assert.doesNotMatch(told, /ads\.example:/, "a name has no port")
      assert.match(told, /Blocked at DNS/)
      assert.equal(await words(blocked.locator("[data-slot=dns-badge]")), "DNS")
      assert.match(told, /Block/)
      assert.equal(await blocked.locator("[data-slot=transferred-total]").count(), 0)
      assert.match(await words(blocked.locator("td").last()), /^—$/)
      await blocked.locator("[data-slot=route-match]").click()
      assert.equal(await page.locator("[data-slot=route-row][data-matched=true]").getAttribute("data-route"), "ads")
      await page.keyboard.press("Escape")
      const matched = page.locator("[data-slot=route-row][data-matched=true]")
      await matched.waitFor({ state: "detached" })
      for (const [destination, network] of [["203.0.113.12:8443", "TCP"], ["203.0.113.12:5353", "UDP"]]) {
        const ranged = row(destination)
        await ranged.waitFor()
        const shown = await words(ranged)
        assert.ok(shown.includes(`${destination} ${network} `), `${shown}: its address and port over its network alone`)
        assert.match(shown, /Block/)
        assert.doesNotMatch(shown, /Blocked at DNS/)
        assert.equal(await ranged.locator("[data-slot=dns-badge], [data-slot=transferred-total]").count(), 0)
        assert.equal(await words(ranged.locator("td").last()), "—")
        await ranged.locator("[data-slot=route-match]").click()
        assert.equal(await matched.getAttribute("data-route"), "range")
        await page.keyboard.press("Escape")
        await matched.waitFor({ state: "detached" })
      }
      const proxied = row("video.example")
      assert.match(await words(proxied), /TCP · TLS/)
      assert.equal(await proxied.locator("[data-slot=dns-badge]").count(), 0)

      await page.getByRole("combobox", { name: "Show traffic from" }).click()
      const pick = opened(page).locator('[data-pick="slot:dns"]')
      assert.equal(await pick.locator("[data-entity=smartDns]").count(), 1, "Network routing's own mark")
      await pick.click()
      await page.getByRole("button", { name: "Close connections" }).click()
      const ask = page.getByRole("alertdialog")
      await ask.getByRole("button", { name: "Close", exact: true }).click()
      await toast(page, "Closed 2 connections").waitFor()
      assert.deepEqual(daemon.closedFlows(), [{ slot: "dns", clientIP: "" }])
    } finally { await close() }
  })

  test("a route it uses says what it needs, refuses to lose it, and links back to its tile", async () => {
    seedOne()
    const { page, close } = await open("routes/home")
    try {
      const note = page.locator("[data-slot=smartdns-note]")
      assert.match(await words(note), /keep Direct for everything else and at least one domain or IP rule/)
      await page.getByRole("combobox", { name: "Exit of Home's Everything else" }).or(page.getByRole("combobox", { name: /Everything else/ })).first().click()
      await opened(page).getByText("Block", { exact: true }).click()
      await saveButton(page).click()
      await page.getByText("Network routing needs Direct and domains/IPs").waitFor()
      assert.equal(daemon.route("home").default.kind, "direct", "nothing was stored")
      await saveBar(page).getByRole("button", { name: "Discard", exact: true }).click()
      await page.getByRole("link", { name: "Home DNS" }).click()
      await until(() => tile(page, "Home DNS").isVisible(), "its tile")
      await page.goto(`${daemon.url}routes/mixed`)
      await page.getByText("Mixed").first().waitFor()
      assert.equal(await note.count(), 0, "a route it doesn't use says nothing of it")
    } finally { await close() }
  })

  test("LAN listeners name UniFi's network in the form and on the tile", async () => {
    seed({ slots: [slotView("socks", 1, { name: "Laptop proxy", exit: DIRECT, ingress: { kind: "proxy", interface: "br10", address: "10.0.10.1", port: 1080, allow: [], username: "", udp: true } }),
      slotView("bare", 1, { name: "Bare proxy", exit: DIRECT, ingress: { kind: "proxy", interface: "br20", address: "10.0.20.1", port: 1080, allow: [], username: "", udp: true } })] })
    const { page, close } = await open("")
    try {
      assert.equal(await words(tile(page, "Laptop proxy").locator("[data-slot=listener-network]")), "IoT · br10")
      assert.equal(await tile(page, "Bare proxy").locator("[data-slot=listener-network]").count(), 0, "UniFi names it nothing")
      await chooseConnection(page, "Port forward")
      await page.getByRole("dialog").getByRole("combobox", { name: "Interface" }).click()
      assert.deepEqual((await page.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["Default · br0 · 192.168.1.1/24", "IoT · br10 · 10.0.10.1/24", "br20 · 10.0.20.1/24"])
    } finally { await close() }
  })

  for (const [theme, locale, width, touch, on] of [["dark", "ru-RU", 360, true, "mixed"], ["light", "en-US", 390, true, "shared"], ["dark", "en-US", 1280, false, "mixed"], ["light", "ru-RU", 360, true, "ranges"]]) {
    test(`fits ${width}px in ${theme}, ${locale}, on ${on}: the tile, both dialogs and the menu, each control named`, async () => {
      seedOne({ allow: ["192.168.1.0/25"], route: on })
      daemon.changeSmartDns("dns", { contentFiltering: true, proxyReady: false, ipv4Packets: 1_204_332 })
      const { page, close } = await open("", { width, height: 780, theme, locale, touch })
      const sound = async (where) => {
        const problems = await page.evaluate(() => {
          const said = []
          const doc = document.documentElement
          if (doc.scrollWidth > doc.clientWidth) said.push(`the page is ${doc.scrollWidth}px wide`)
          const [status, verify] = ["smartdns-status", "smartdns-verify"].map((slot) => document.querySelector(`[data-slot=${slot}]`)?.lastChild)
          if (status && verify) {
            const words = document.createRange()
            words.selectNodeContents(status.parentElement)
            const [a, b] = [words.getBoundingClientRect(), verify.closest("button").getBoundingClientRect()]
            if (a.right > b.left && b.right > a.left && a.bottom > b.top && b.bottom > a.top) said.push("Verify covers the status")
          }
          const root = document.querySelector("[role=dialog]") ?? document.querySelector("[data-ingress=smartDns]")
          if (root.scrollWidth > root.clientWidth + 1) said.push(`its box overflows: ${root.scrollWidth} > ${root.clientWidth}`)
          for (const el of root.querySelectorAll("button, [role=combobox], input, textarea, a")) {
            const { left, right } = el.getBoundingClientRect()
            if (left < -1 || right > doc.clientWidth + 1) said.push(`off screen: ${el.outerHTML.slice(0, 80)}`)
            if (!(el.getAttribute("aria-label") || el.textContent.trim() || el.labels?.length)) said.push(`no name: ${el.outerHTML.slice(0, 80)}`)
          }
          return said
        })
        assert.deepEqual(problems, [], where)
      }
      const press = (locator) => (touch ? locator.tap() : locator.click())
      try {
        const card = page.locator("[data-ingress=smartDns]")
        await card.waitFor()
        await sound("the tile")
        await press(card.locator("[data-slot=smartdns-settings]"))
        const dialog = page.getByRole("dialog")
        await dialog.locator("[data-slot=smartdns-live]").waitFor()
        await sound("the settings")
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
        await press(page.locator("[data-slot=add-connection]"))
        await press(page.locator("[data-add=smartDns]"))
        await dialog.locator("[data-slot=smartdns-form]").waitFor()
        await sound("a new one")
      } finally { await close() }
    })
  }
})
