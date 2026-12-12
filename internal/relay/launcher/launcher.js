// The relay's launcher: the gateways this browser is paired with, and the release of the app each one runs. It holds no key and
// does no crypto: it lists sites, asks the relay which are online, and loads the gateway's own release of the app (remote.json's
// files, under their SRI hashes), which pairs, keeps its key, and speaks to the gateway end to end.
//
// IndexedDB "sidegate-remote": store "sites" ({ id, name, noisePubkey, clTag, lastVersion, addedAt }), and store "keys", the app's
// alone. A pairing link is <relay>/#pair=<base64url JSON { g, p, c, i, t, n }>; its token is never used until "Pair this device".

const DB = "sidegate-remote"
const DB_VERSION = 1
const APP_PATH = "/sidegate/"
const CURRENT = "sidegate-remote:site"
const PICK = "sidegate-remote:pick"
const ASSET = /^remote[.-][a-zA-Z0-9._-]+$/
const RELEASE = /^v(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/
const GATEWAY_ID = /^[a-zA-Z0-9_-]{8,64}$/
const KEY_B64 = /^[A-Za-z0-9_-]{43}$/
const ID_B64 = /^[A-Za-z0-9_-]{11}$/
const TAG_HEX = /^[0-9a-f]{64}$/
const SRI = /^sha384-[A-Za-z0-9+/]{64}$/

const WORDS = {
  en: {
    title: "Sidegate",
    subtitle: "Remote access",
    gateways: "Gateways",
    empty: "No gateways yet",
    emptyHelp: "Open a pairing link from your gateway's Settings, Remote access, or paste one here.",
    add: "Add gateway",
    paste: "Pairing link",
    pastePlaceholder: "https://…/#pair=…",
    continue: "Continue",
    cancel: "Cancel",
    badLink: "That isn't a pairing link. Copy the whole link from the gateway's Settings.",
    online: "Online",
    offline: "Offline",
    unknown: "Status unknown",
    refresh: "Refresh",
    forget: "Forget",
    forgetLabel: "Forget {name} on this browser",
    forgetAsk: "Forget {name} on this browser? Its key goes too: using it again takes a new pairing link.",
    pairTitle: "Pair with {name}",
    pairHelp: "This browser gets its own key for the gateway. The link works once, for 10 minutes.",
    deviceName: "This device's name",
    pair: "Pair this device",
    iosTip: "On iPhone and iPad, Safari and a Home Screen app keep separate storage. To use Sidegate from the Home Screen, add this page to the Home Screen first, open it there, and paste the pairing link inside it.",
    connecting: "Connecting to {name}…",
    loading: "Loading the app…",
    offlineTitle: "{name} is offline",
    offlineHelp: "The gateway isn't connected to the relay. Check that it is on and that remote access is enabled.",
    retry: "Retry",
    back: "All gateways",
    failed: "Couldn't reach the relay.",
    busy: "The relay is busy. Try again in a moment.",
    storage: "This browser's storage can't be read or written, so it can't keep gateways. Private browsing or full storage can cause this.",
    tooOld: "The gateway runs {version}, older than this relay serves ({min}). Update the gateway.",
    noApp: "Couldn't load the app for {version}.",
    pairOffline: "The gateway must be online to pair.",
  },
  ru: {
    title: "Sidegate",
    subtitle: "Удалённый доступ",
    gateways: "Шлюзы",
    empty: "Шлюзов пока нет",
    emptyHelp: "Откройте ссылку для подключения из настроек шлюза (Удалённый доступ) или вставьте её сюда.",
    add: "Добавить шлюз",
    paste: "Ссылка для подключения",
    pastePlaceholder: "https://…/#pair=…",
    continue: "Продолжить",
    cancel: "Отмена",
    badLink: "Это не ссылка для подключения. Скопируйте ссылку из настроек шлюза целиком.",
    online: "В сети",
    offline: "Не в сети",
    unknown: "Состояние неизвестно",
    refresh: "Обновить",
    forget: "Забыть",
    forgetLabel: "Забыть {name} в этом браузере",
    forgetAsk: "Забыть {name} в этом браузере? Ключ удалится тоже: чтобы снова пользоваться шлюзом, понадобится новая ссылка для подключения.",
    pairTitle: "Подключение к {name}",
    pairHelp: "Этот браузер получит собственный ключ для шлюза. Ссылка одноразовая и действует 10 минут.",
    deviceName: "Название устройства",
    pair: "Подключить устройство",
    iosTip: "На iPhone и iPad у Safari и приложения на экране «Домой» разное хранилище. Чтобы пользоваться Sidegate с экрана «Домой», сначала добавьте эту страницу на экран «Домой», откройте её оттуда и вставьте ссылку внутри.",
    connecting: "Подключение к {name}…",
    loading: "Загрузка приложения…",
    offlineTitle: "{name} не в сети",
    offlineHelp: "Шлюз не подключён к ретранслятору. Проверьте, что он включён и удалённый доступ разрешён.",
    retry: "Повторить",
    back: "Все шлюзы",
    failed: "Не удалось связаться с ретранслятором.",
    busy: "Ретранслятор перегружен. Повторите чуть позже.",
    storage: "Хранилище этого браузера недоступно для чтения или записи, поэтому шлюзы не сохраняются. Так бывает в приватном режиме или при заполненном хранилище.",
    tooOld: "На шлюзе версия {version}, старше той, что обслуживает ретранслятор ({min}). Обновите шлюз.",
    noApp: "Не удалось загрузить приложение версии {version}.",
    pairOffline: "Для подключения шлюз должен быть в сети.",
  },
}

const lang = (() => {
  try {
    const saved = localStorage.getItem("sidegate-locale")
    if (saved === "en" || saved === "ru") return saved
  } catch {
    // storage unavailable
  }
  return (navigator.language || "").toLowerCase().startsWith("ru") ? "ru" : "en"
})()
document.documentElement.lang = lang

function t(key, params = {}) {
  return WORDS[lang][key].replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m))
}

const root = document.getElementById("launcher")
document.documentElement.classList.add("launching")

// ───── Storage ─────

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains("sites")) db.createObjectStore("sites", { keyPath: "id" })
      if (!db.objectStoreNames.contains("keys")) db.createObjectStore("keys")
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function sitesStore(mode, run, stores = "sites") {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      const req = run(tx.objectStore("sites"), tx)
      tx.oncomplete = () => resolve(req ? req.result : undefined)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

const listSites = async () => ((await sitesStore("readonly", (s) => s.getAll())) || []).filter(validSite).sort((a, b) => a.name.localeCompare(b.name))
const putSite = (site) => sitesStore("readwrite", (s) => s.put(site))
const deleteSite = (id) => sitesStore("readwrite", (s) => s.delete(id))
/** A site and the app's key for it, in one transaction. */
const forgetSite = (id) => sitesStore("readwrite", (s, tx) => { s.delete(id); tx.objectStore("keys").delete(id) }, ["sites", "keys"])

function validSite(s) {
  return s && GATEWAY_ID.test(s.id) && KEY_B64.test(s.noisePubkey) && TAG_HEX.test(s.clTag) && typeof s.name === "string"
}

function session(key, value) {
  try {
    if (value === undefined) return sessionStorage.getItem(key)
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, value)
  } catch {
    // storage unavailable
  }
  return null
}

// ───── Links ─────

function b64urlText(s) {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

/** A pairing link's fragment, as JSON with only short strings in their own shapes, or null. */
function parsePair(encoded) {
  try {
    const v = JSON.parse(b64urlText(encoded))
    if (!v || typeof v !== "object" || !GATEWAY_ID.test(v.g) || !KEY_B64.test(v.p) || !TAG_HEX.test(v.c) || !ID_B64.test(v.i) || !KEY_B64.test(v.t)) return null
    const name = typeof v.n === "string" && v.n.trim() !== "" ? v.n.trim().slice(0, 64) : v.g
    return { gatewayId: v.g, noisePubkey: v.p, clTag: v.c, tokenId: v.i, token: v.t, name }
  } catch {
    return null
  }
}

/** A pasted link: this relay's opens here; another relay's is opened there, where its own launcher asks. */
function pastedPair(text) {
  const raw = text.trim()
  const at = raw.indexOf("#pair=")
  if (at < 0) return null
  if (at > 0) {
    let url
    try {
      url = new URL(raw)
    } catch {
      return null
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname))) return null
    if (url.origin !== location.origin) return { elsewhere: url.href }
  }
  const pair = parsePair(raw.slice(at + 6))
  return pair && { pair }
}

function deviceName() {
  const ua = navigator.userAgent
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  const os = /iPhone/.test(ua) ? "iPhone" : ipad ? "iPad" : /Android/.test(ua) ? "Android" : /CrOS/.test(ua) ? "ChromeOS"
    : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : ""
  const browser = /Edg(A|iOS)?\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\/|FxiOS/.test(ua) ? "Firefox"
    : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser"
  return os ? `${os} ${browser}` : browser
}

/** iOS Safari outside a Home Screen app, whose storage the Home Screen app doesn't share. */
const iosBrowser = () => "standalone" in navigator && !navigator.standalone

// ───── Relay ─────

async function getJSON(url, init) {
  const res = await fetch(url, { credentials: "omit", ...init })
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return res.json()
}

/** Each site's presence by id: { online, version }, or { unknown, why } with why "failed" (the relay didn't answer) or "busy" (it
 * rate-limited the ask). A site the relay left out is absent. */
async function presence(sites) {
  const out = new Map()
  if (sites.length === 0) return out
  try {
    const answers = await getJSON("/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sites.slice(0, 32).map((s) => ({ id: s.id, clTag: s.clTag }))),
    })
    for (const a of Array.isArray(answers) ? answers : []) {
      if (a && typeof a.id === "string") out.set(a.id, a.rateLimited ? { unknown: true, why: "busy" } : { online: a.online === true, version: typeof a.version === "string" ? a.version : "" })
    }
  } catch {
    for (const s of sites) out.set(s.id, { unknown: true, why: "failed" })
  }
  return out
}

function atLeast(v, min) {
  const a = RELEASE.exec(v)
  const b = RELEASE.exec(min)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i])
  return true
}

/** The release's file list, each name and hash checked, or a thrown message. */
async function releaseOf(version) {
  if (version !== "dev") {
    const relay = await getJSON("/relay.json").catch(() => null)
    if (!relay) throw new Error(t("failed"))
    if (!atLeast(version, relay.minVersion)) throw new Error(t("tooOld", { version, min: relay.minVersion }))
  }
  const m = await getJSON(`/app/v/${encodeURIComponent(version)}/remote.json`, { cache: version === "dev" ? "no-cache" : "default" }).catch(() => null)
  const fine = m && m.version === version && ASSET.test(m.entry) && SRI.test(m.entryIntegrity) && Array.isArray(m.styles) &&
    m.styles.every((s) => s && ASSET.test(s.file) && SRI.test(s.integrity))
  if (!fine) throw new Error(t("noApp", { version }))
  return m
}

// ───── Drawing ─────

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v)
    else if (k === "class") el.className = v
    else el.setAttribute(k, v === true ? "" : v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c)
  return el
}

function draw(...nodes) {
  root.hidden = false
  root.replaceChildren(h("header", { class: "brand" }, h("h1", {}, t("title")), h("span", { class: "muted" }, t("subtitle"))), ...nodes)
  const focus = root.querySelector("[data-focus]")
  if (focus) focus.focus()
}

function dot(p) {
  const kind = !p || p.unknown ? "unknown" : p.online ? "online" : "offline"
  return h("span", { class: `dot ${kind === "offline" ? "" : kind}`, role: "img", "aria-label": t(kind) })
}

/** What keeps a presence unknown, in words, or null. */
const unknownWhy = (p) => (p && p.unknown && p.why ? t(p.why) : null)

function waiting(words) {
  draw(h("div", { class: "card" }, h("div", { class: "waiting" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("p", {}, words))))
}

function pasteCard({ focus = false, onCancel } = {}) {
  const input = h("input", { type: "url", inputmode: "url", autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: t("pastePlaceholder"), "data-focus": focus || undefined })
  const error = h("p", { class: "error", role: "alert", hidden: true })
  const submit = (e) => {
    e.preventDefault()
    const found = pastedPair(input.value)
    if (!found) {
      error.textContent = t("badLink")
      error.hidden = false
      input.setAttribute("aria-invalid", "true")
      return
    }
    if (found.elsewhere) location.assign(found.elsewhere)
    else confirmPair(found.pair)
  }
  return h("form", { class: "card", onsubmit: submit },
    h("label", {}, t("paste"), input),
    error,
    iosBrowser() && h("p", { class: "tip" }, t("iosTip")),
    h("div", { class: "row end" },
      onCancel && h("button", { type: "button", class: "ghost", onclick: onCancel }, t("cancel")),
      h("button", { type: "submit", class: "primary" }, t("continue"))))
}

function errorScreen(message, retry) {
  screen++
  root.hidden = false
  document.documentElement.classList.add("launching")
  draw(h("div", { class: "card" },
    h("p", { class: "error", role: "alert" }, message),
    h("div", { class: "row end" },
      h("button", { type: "button", class: "ghost", onclick: () => pick() }, t("back")),
      retry && h("button", { type: "button", class: "primary", "data-focus": true, onclick: retry }, t("retry")))))
}

// ───── Screens ─────

/** The screen on show: each one bumps it, and an async step of an older one draws nothing. */
let screen = 0

/** The saved sites, or null once an error screen said storage failed. */
async function sitesOr(retry) {
  try {
    return await listSites()
  } catch {
    errorScreen(t("storage"), retry)
    return null
  }
}

async function pick({ adding = false } = {}) {
  const mine = ++screen
  session(CURRENT, null)
  const sites = await sitesOr(() => pick({ adding }))
  if (sites === null || mine !== screen) return
  if (sites.length === 0) {
    draw(h("section", { class: "card" }, h("h2", {}, t("empty")), h("p", { class: "note" }, t("emptyHelp"))), pasteCard({ focus: true }))
    return
  }
  const live = await presence(sites)
  if (mine !== screen) return
  const rows = sites.map((s) => {
    const p = live.get(s.id)
    const row = h("li", { class: "site" })
    const shown = () => row.replaceChildren(
      h("button", { type: "button", class: "open", onclick: () => open(s) },
        dot(p),
        h("span", { class: "names" }, h("span", { class: "name" }, s.name), h("span", { class: "muted mono" }, s.id))),
      h("button", { type: "button", class: "ghost", "aria-label": t("forgetLabel", { name: s.name }), onclick: asking }, t("forget")))
    const forget = async () => {
      try {
        await forgetSite(s.id)
      } catch {
        errorScreen(t("storage"), () => pick())
        return
      }
      pick()
    }
    function asking() {
      const cancel = h("button", { type: "button", class: "ghost", "data-focus": true, onclick: () => { shown(); row.querySelector(".ghost")?.focus() } }, t("cancel"))
      row.replaceChildren(h("div", { class: "card ask", role: "group" },
        h("p", {}, t("forgetAsk", { name: s.name })),
        h("div", { class: "row end" }, cancel, h("button", { type: "button", class: "danger", onclick: forget }, t("forget")))))
      cancel.focus()
    }
    shown()
    return row
  })
  const why = sites.map((s) => unknownWhy(live.get(s.id))).find((w) => w !== null)
  let paste = null
  const showPaste = () => {
    if (paste) return paste.querySelector("input").focus()
    paste = pasteCard({ focus: true, onCancel: () => { paste.remove(); paste = null; addButton.hidden = false; addButton.focus() } })
    addButton.hidden = true
    addButton.after(paste)
    paste.querySelector("input").focus()
  }
  const addButton = h("button", { type: "button", onclick: showPaste }, t("add"))
  draw(
    h("section", { class: "card" },
      h("div", { class: "row" }, h("h2", {}, t("gateways")), h("span", { class: "muted" }, "·"), h("button", { type: "button", class: "ghost", onclick: () => pick() }, t("refresh"))),
      why && h("p", { class: "note", role: "status" }, why),
      h("ul", { class: "sites" }, rows)),
    addButton)
  if (adding) showPaste()
}

async function open(site) {
  const mine = ++screen
  waiting(t("connecting", { name: site.name }))
  const p = (await presence([site])).get(site.id)
  if (mine !== screen) return
  if (!p || !p.online) {
    const why = unknownWhy(p)
    draw(h("div", { class: "card" },
      h("h2", {}, why ? site.name : t("offlineTitle", { name: site.name })),
      h("p", { class: why ? "error" : "note", role: why ? "alert" : undefined }, why ?? t("offlineHelp")),
      h("div", { class: "row end" },
        h("button", { type: "button", class: "ghost", onclick: () => pick() }, t("back")),
        h("button", { type: "button", class: "primary", "data-focus": true, onclick: () => open(site) }, t("retry")))))
    return
  }
  const sites = await sitesOr(() => open(site))
  if (sites === null || mine !== screen) return
  const current = { ...site, lastVersion: p.version }
  if (current.lastVersion !== site.lastVersion) await putSite(current).catch(() => {})
  if (mine !== screen) return
  session(CURRENT, site.id)
  load(current, sites, null, () => open(site))
}

function confirmPair(pair) {
  const mine = ++screen
  const name = h("input", { type: "text", maxlength: "64", autocomplete: "off", value: deviceName(), "data-focus": true })
  const status = h("p", { class: "note", role: "status" }, dot(undefined), " ", t("unknown"))
  const pairButton = h("button", { type: "submit", class: "primary" }, t("pair"))
  /* The link left the address bar, so an offline gateway is asked again here, not by pasting the link anew. */
  const retryButton = h("button", { type: "button", hidden: true, onclick: () => ask() }, t("retry"))
  const site = { id: pair.gatewayId, name: pair.name, noisePubkey: pair.noisePubkey, clTag: pair.clTag, lastVersion: "", addedAt: new Date().toISOString() }
  let version = ""
  const submit = async (e) => {
    e.preventDefault()
    if (!version) return
    const sites = await sitesOr(() => confirmPair(pair))
    if (sites === null || mine !== screen) return
    waiting(t("connecting", { name: site.name }))
    load({ ...site, lastVersion: version }, sites, { tokenId: pair.tokenId, token: pair.token, deviceName: name.value.trim() || deviceName() }, () => confirmPair(pair))
  }
  draw(h("form", { class: "card", onsubmit: submit },
    h("h2", {}, t("pairTitle", { name: pair.name })),
    h("p", { class: "muted mono" }, pair.gatewayId),
    h("p", { class: "note" }, t("pairHelp")),
    h("label", {}, t("deviceName"), name),
    status,
    iosBrowser() && h("p", { class: "tip" }, t("iosTip")),
    h("div", { class: "row end" },
      h("button", { type: "button", class: "ghost", onclick: () => pick() }, t("cancel")),
      retryButton,
      pairButton)))
  name.select()
  const ask = () => {
    version = ""
    pairButton.disabled = true
    retryButton.hidden = true
    status.replaceChildren(dot(undefined), " ", t("unknown"))
    presence([site]).then((live) => {
      if (mine !== screen) return
      const p = live.get(site.id)
      version = p && p.online ? p.version : ""
      status.replaceChildren(dot(p), " ", p && p.online ? t("online") : unknownWhy(p) ?? `${p ? t("offline") : t("unknown")} · ${t("pairOffline")}`)
      pairButton.disabled = version === ""
      retryButton.hidden = version !== ""
    })
  }
  ask()
}

// ───── The app ─────

let loaded = false

/** Loads the gateway's release of the app and hands it the site. A page loads one release once: anything after is a reload. */
async function load(site, sites, pendingPair, retry) {
  if (loaded) {
    location.reload()
    return
  }
  const mine = screen
  waiting(t("loading"))
  let release
  try {
    release = await releaseOf(site.lastVersion)
  } catch (err) {
    if (mine === screen) errorScreen(err instanceof Error ? err.message : t("failed"), retry)
    return
  }
  if (mine !== screen) return
  loaded = true
  if (!location.pathname.startsWith(APP_PATH)) history.replaceState(null, "", APP_PATH)
  const base = `/app/v/${encodeURIComponent(site.lastVersion)}/`
  window.__sidegateRemote = Object.freeze({
    site: Object.freeze({ ...site }),
    sites: Object.freeze(sites.map((s) => Object.freeze({ ...s }))),
    pendingPair: pendingPair && Object.freeze({ ...pendingPair }),
    deviceName: pendingPair ? pendingPair.deviceName : deviceName(),
    relayOrigin: location.origin,
    bundleVersion: site.lastVersion,
    saveSite: async (saved) => {
      if (!validSite(saved)) throw new Error("launcher: not a site")
      await putSite({ id: saved.id, name: saved.name, noisePubkey: saved.noisePubkey, clTag: saved.clTag, lastVersion: saved.lastVersion, addedAt: saved.addedAt })
      session(CURRENT, saved.id)
      /* Best effort: storage the browser may not evict holds the device's only key. */
      navigator.storage?.persist?.().catch(() => {})
    },
    removeSite: async (id) => {
      await deleteSite(id)
      if (session(CURRENT) === id) session(CURRENT, null)
    },
    switchSite: (id) => {
      session(CURRENT, id)
      location.assign(APP_PATH)
    },
    openPicker: ({ add = false } = {}) => {
      session(CURRENT, null)
      session(PICK, add ? "add" : "list")
      location.assign("/")
    },
    showError: (message) => errorScreen(String(message), () => location.reload()),
    ready: () => {
      root.hidden = true
      root.replaceChildren()
      document.documentElement.classList.remove("launching")
    },
  })
  for (const s of release.styles) {
    document.head.append(h("link", { rel: "stylesheet", href: base + s.file, integrity: s.integrity, crossorigin: "anonymous" }))
  }
  document.head.append(h("script", {
    type: "module", src: base + release.entry, integrity: release.entryIntegrity, crossorigin: "anonymous",
    onerror: () => errorScreen(t("noApp", { version: site.lastVersion }), () => location.reload()),
  }))
}

// ───── Start ─────

/** A pairing link in the address bar: true once it is taken out and shown, its token used only on "Pair this device". */
function pairFromHash() {
  const hash = location.hash
  if (!hash.startsWith("#pair=")) return false
  history.replaceState(null, "", location.pathname + location.search)
  const pair = parsePair(hash.slice(6))
  if (pair) confirmPair(pair)
  else {
    screen++
    draw(h("p", { class: "error", role: "alert" }, t("badLink")), pasteCard({ focus: true }))
  }
  return true
}

async function start() {
  /* A link opened while the launcher shows, in this tab or this Home Screen app, changes the hash alone. Once the app has taken
   * over, the page is the app's and the launcher leaves it be. */
  window.addEventListener("hashchange", () => { if (!loaded) pairFromHash() })
  if (pairFromHash()) return
  const picking = session(PICK)
  if (picking) {
    session(PICK, null)
    return pick({ adding: picking === "add" })
  }
  const mine = screen
  const sites = await sitesOr(() => pick())
  if (sites === null || mine !== screen) return
  const current = sites.find((s) => s.id === session(CURRENT)) ?? (sites.length === 1 ? sites[0] : null)
  if (current) return open(current)
  return pick()
}

start()
