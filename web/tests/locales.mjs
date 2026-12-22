// Loaded before the unit tests: both languages' words, English in use, as the page has loaded its own before it draws.
import { setLocale, startLocale } from "../src/lib/i18n.ts"

await startLocale()
await setLocale("ru")
await setLocale("en")
