/* The page's words, in English or Russian: the language kept in localStorage, else the browser's, else English. Each language's words
 * are a file of their own, loaded once it is asked for, so nothing is worded as a module loads. */
import type { MessageKey, PluralKey } from "./locales/en.ts"

export type Locale = "en" | "ru"
export type { MessageKey, PluralKey }

export const LOCALES: readonly { code: Locale; nativeName: string }[] = [
  { code: "en", nativeName: "English" },
  { code: "ru", nativeName: "Русский" },
]

export const LOCALE_STORAGE_KEY = "sidegate-locale"

type Forms = { readonly one: string; readonly few?: string; readonly many?: string; readonly other?: string }
type Words = { readonly messages: Readonly<Record<MessageKey, string>>; readonly plurals: Readonly<Record<PluralKey, Forms>>; readonly rules: Intl.PluralRules }

const LOAD: Record<Locale, () => Promise<Words>> = {
  en: async () => { const { en, enPlurals } = await import("./locales/en.ts"); return { messages: en, plurals: enPlurals, rules: new Intl.PluralRules("en-US") } },
  ru: async () => { const { ru, ruPlurals } = await import("./locales/ru.ts"); return { messages: ru, plurals: ruPlurals, rules: new Intl.PluralRules("ru-RU") } },
}
const loaded: { [L in Locale]?: Words } = {}
async function load(locale: Locale): Promise<Words> {
  const words = await LOAD[locale]()
  loaded[locale] = words
  return words
}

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
/** The current language's words, once `startLocale` has them. */
let words: Words
/** The language last asked for. */
let asked: Locale = current
const listeners = new Set<() => void>()

if (browser.document) browser.document.documentElement.lang = current

export const getLocale = (): Locale => current

export const intlLocale = (): string => (current === "ru" ? "ru-RU" : "en-US")

/** Loads the words of the language the page opens in, which it can't draw without. */
export async function startLocale(): Promise<void> {
  words = await load(current)
}

/** Keeps `next` for the next visit and switches the page to it once its words are here; of two asked for, to the last. */
export async function setLocale(next: Locale): Promise<void> {
  asked = next
  if (browser.document) {
    try { browser.localStorage?.setItem(LOCALE_STORAGE_KEY, next) } catch { /* ignore */ }
  }
  const fetched = loaded[next] ?? await load(next)
  if (asked !== next || next === current) return
  if (browser.document) browser.document.documentElement.lang = next
  current = next
  words = fetched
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
  return interpolate(words.messages[key], params)
}

/** Raw message template for the active locale, used when placeholders render as React nodes (e.g. inline emphasized facts). */
export function tRaw(key: MessageKey): string {
  return words.messages[key]
}

export function tp(key: PluralKey, n: number, params?: Record<string, string | number>): string {
  const forms: Forms = words.plurals[key]
  /* A fraction's form is `other`, which Russian words as `many`. */
  return interpolate(forms[words.rules.select(n) as keyof Forms] ?? forms.many ?? forms.one, { n, ...params })
}
