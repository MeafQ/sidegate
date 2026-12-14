/* Lightweight zero-dependency i18n engine. Works in both Node unit tests (defaults to English) and the browser (persisted in
 * localStorage, defaulting to browser language). */
import { en, enPlurals, type MessageKey, type PluralKey } from "./locales/en.ts"
import { ru, ruPlurals } from "./locales/ru.ts"

export type Locale = "en" | "ru"
export type { MessageKey, PluralKey }

export const LOCALES: readonly { code: Locale; nativeName: string }[] = [
  { code: "en", nativeName: "English" },
  { code: "ru", nativeName: "Русский" },
]

export const LOCALE_STORAGE_KEY = "sidegate-locale"

const MESSAGES: Record<Locale, Record<MessageKey, string>> = { en, ru }
const PLURAL_EN = new Intl.PluralRules("en-US")
const PLURAL_RU = new Intl.PluralRules("ru-RU")

type BrowserGlobals = {
  readonly localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void }
  readonly navigator?: { readonly language?: string }
  readonly document?: { readonly documentElement: { lang: string } }
}
const browser = globalThis as unknown as BrowserGlobals

function detectLocale(): Locale {
  if (!browser.document) return "en"
  try {
    const saved = browser.localStorage?.getItem(LOCALE_STORAGE_KEY)
    if (saved === "en" || saved === "ru") return saved
  } catch { /* localStorage unavailable */ }
  const lang = browser.navigator?.language?.toLowerCase() ?? ""
  return lang.startsWith("ru") ? "ru" : "en"
}

let current: Locale = detectLocale()
const listeners = new Set<() => void>()

if (browser.document) browser.document.documentElement.lang = current

export const getLocale = (): Locale => current

export const intlLocale = (): string => (current === "ru" ? "ru-RU" : "en-US")

export function setLocale(next: Locale): void {
  if (browser.document) {
    browser.document.documentElement.lang = next
    try { browser.localStorage?.setItem(LOCALE_STORAGE_KEY, next) } catch { /* ignore */ }
  }
  if (next === current) return
  current = next
  for (const listener of listeners) listener()
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in params ? String(params[key]) : match))
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  return interpolate(MESSAGES[current][key], params)
}

/** Raw message template for the active locale, used when placeholders render as React nodes (e.g. inline emphasized facts). */
export function tRaw(key: MessageKey): string {
  return MESSAGES[current][key]
}

export function tp(key: PluralKey, n: number, params?: Record<string, string | number>): string {
  const values = { n, ...params }
  if (current === "ru") {
    const form = PLURAL_RU.select(n)
    const forms = ruPlurals[key]
    return interpolate(form === "one" ? forms.one : form === "few" ? forms.few : forms.many, values)
  }
  const form = PLURAL_EN.select(n)
  const forms = enPlurals[key]
  return interpolate(form === "one" ? forms.one : forms.other, values)
}
