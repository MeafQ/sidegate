import { useSyncExternalStore } from "react"
import { getLocale, setLocale, subscribeLocale, type Locale } from "./i18n.ts"

export function useLocale(): readonly [Locale, (next: Locale) => Promise<void>] {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, () => "en" as const)
  return [locale, setLocale] as const
}
