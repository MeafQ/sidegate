import assert from "node:assert/strict"
import { afterEach, describe, test } from "node:test"
import { COUNTRY_REGIONS } from "./countries.ts"
import { MARKS_NAMED, stabilityWord } from "./failures.ts"
import { ago, countryName, dayLetter, every, listed, ms, msPair, size, sizeOf, spanSpoken, wearsOff, weekday } from "./format.ts"
import { RATING_WORDS, STANDING_WORDS, lastOnlineWords } from "./health.ts"
import { getLocale, setLocale, subscribeLocale, t, tp } from "./i18n.ts"
import { en, enPlurals } from "./locales/en.ts"
import { ru, ruPlurals } from "./locales/ru.ts"
import { bucketLabel, countWords, entryKind } from "./lists.ts"
import { exitWords, pastDownWords, routeNoteWords } from "./slots.ts"
import { CLIENT_TROUBLES, REFUSAL_WORDS, UNIFI_TROUBLES, toastWhy } from "./troubles.ts"

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).toSorted()

afterEach(() => {
  setLocale("en")
})

describe("i18n catalogs", () => {
  test("English and Russian catalogs share the exact same keys and placeholders", () => {
    assert.deepEqual(Object.keys(ru).toSorted(), Object.keys(en).toSorted())
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      assert.ok(en[key].length > 0, `empty en key: ${key}`)
      assert.ok(ru[key].length > 0, `empty ru key: ${key}`)
      assert.deepEqual(placeholders(ru[key]), placeholders(en[key]), `placeholder mismatch for ${key}`)
    }
    assert.deepEqual(Object.keys(ruPlurals).toSorted(), Object.keys(enPlurals).toSorted())
    for (const key of Object.keys(enPlurals) as (keyof typeof enPlurals)[]) {
      const want = placeholders(enPlurals[key].other)
      assert.deepEqual(placeholders(ruPlurals[key].one), want, `ru one placeholder mismatch for ${key}`)
      assert.deepEqual(placeholders(ruPlurals[key].few), want, `ru few placeholder mismatch for ${key}`)
      assert.deepEqual(placeholders(ruPlurals[key].many), want, `ru many placeholder mismatch for ${key}`)
    }
  })

  test("defaults to English in Node and notifies listeners on locale changes", () => {
    assert.equal(getLocale(), "en")
    let calls = 0
    const off = subscribeLocale(() => { calls += 1 })
    setLocale("en")
    assert.equal(calls, 0)
    setLocale("ru")
    assert.equal(getLocale(), "ru")
    assert.equal(calls, 1)
    off()
    setLocale("en")
    assert.equal(calls, 1)
  })
})

describe("Russian localization", () => {
  test("Russian 3-form plurals select one / few / many accurately", () => {
    setLocale("ru")
    assert.equal(tp("count.rule", 0), "0 правил")
    assert.equal(tp("count.rule", 1), "1 правило")
    assert.equal(tp("count.rule", 2), "2 правила")
    assert.equal(tp("count.rule", 4), "4 правила")
    assert.equal(tp("count.rule", 5), "5 правил")
    assert.equal(tp("count.rule", 11), "11 правил")
    assert.equal(tp("count.rule", 14), "14 правил")
    assert.equal(tp("count.rule", 21), "21 правило")
    assert.equal(tp("count.rule", 22), "22 правила")
    assert.equal(tp("count.rule", 25), "25 правил")
  })

  test("formatters, countries, regions and live getters switch cleanly between EN and RU", () => {
    assert.equal(countryName("DE"), "Germany")
    assert.equal(countryName(null), "Unknown")
    assert.equal(RATING_WORDS.good, "Online")
    assert.equal(COUNTRY_REGIONS[0]?.label, "EU")

    setLocale("ru")
    assert.equal(countryName("DE"), "Германия")
    assert.equal(countryName(null), "Неизвестно")
    assert.equal(COUNTRY_REGIONS[0]?.label, "ЕС")
    assert.equal(COUNTRY_REGIONS[1]?.label, "Европа")
    assert.equal(ms(67), "67 мс")
    assert.equal(msPair(50, 90), "50 / 90 мс")
    assert.equal(size(0), "0 МБ")
    assert.equal(sizeOf(100 * 1024 ** 3, 250 * 1024 ** 3), "100 из 250 ГБ")
    assert.equal(every(6 * 3600), "6ч")
    assert.equal(listed(["А", "Б", "В"]), "А, Б и В")
    assert.equal(spanSpoken({ n: 1, unit: "h" }), "1 час")
    assert.equal(spanSpoken({ n: 3, unit: "d" }), "3 дня")
    assert.equal(spanSpoken({ n: 5, unit: "m" }), "5 минут")
    const now = Date.parse("2026-11-05T12:00:00Z")
    assert.equal(ago("2026-11-05T11:59:40Z", now), "только что")
    assert.equal(ago("2026-11-05T09:00:00Z", now), "3ч назад")
    assert.deepEqual(wearsOff("2026-11-05T13:00:00Z", now), { shown: "через 1ч", heard: "через 1 час" })
    assert.equal(weekday("2026-11-05T12:00:00Z"), "Чт")
    assert.equal(dayLetter("2026-11-05T12:00:00Z"), "Чт")

    assert.equal(RATING_WORDS.good, "В сети")
    assert.equal(STANDING_WORDS.unsupported, "Не поддерживается")
    assert.equal(lastOnlineWords({ lastOnlineAt: null }), "Никогда")
    assert.equal(stabilityWord({ confidence: "measured", bars: 4 }), "Высокая")
    assert.equal(MARKS_NAMED[0]?.name, "Высокая")
    assert.equal(MARKS_NAMED[4]?.name, "Не проверен")
    assert.equal(REFUSAL_WORDS.nameTaken, "Имя уже занято")
    assert.equal(CLIENT_TROUBLES.limitReached.words, "Лимит исчерпан")
    assert.equal(UNIFI_TROUBLES.noKey.words, "Нет API-ключа")
    assert.equal(toastWhy("Имя уже занято"), "имя уже занято")
    assert.equal(toastWhy("URL уже добавлен"), "URL уже добавлен")
    assert.equal(exitWords({ kind: "all" }, [], [], new Map()), "Все серверы")
    assert.equal(exitWords({ kind: "direct" }, [], [], new Map()), "Напрямую")
    assert.equal(pastDownWords("confirmedDead"), "Сбой сервера")
    assert.equal(routeNoteWords({ kind: "rules", count: 3 }), "3 правила")
    assert.equal(bucketLabel("proxy:domains"), "Прокси (сайты)")
    assert.equal(countWords({ domains: 12, ips: 2 }), "12 + 2 диапазона")
    assert.equal(entryKind("full:example.com"), "Точный домен")
    assert.equal(t("common.block"), "Блокировка")
  })
})
