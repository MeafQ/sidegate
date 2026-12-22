import assert from "node:assert/strict"
import { afterEach, describe, test } from "node:test"
import { COUNTRY_REGIONS } from "./countries.ts"
import { MARKS_NAMED, stabilityWord } from "./failures.ts"
import { ago, compact, countryName, dayLetter, decimal, every, listed, ms, msPair, size, sizeOf, spanSpoken, wearsOff, weekday } from "./format.ts"
import { RATING_WORDS, STANDING_WORDS, lastOnlineWords } from "./health.ts"
import { getLocale, setLocale, subscribeLocale, t, tp } from "./i18n.ts"
import { en, enPlurals } from "./locales/en.ts"
import { ru, ruPlurals } from "./locales/ru.ts"
import { bucketLabel, countWords, entryKind } from "./lists.ts"
import { exitWords, pastDownWords, routeNoteWords } from "./slots.ts"
import { CLIENT_TROUBLES, REFUSAL_WORDS, UNIFI_TROUBLES, formatDropRate, toastWhy } from "./troubles.ts"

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

  test("shared route hints apply across connection types and transports", () => {
    for (const catalog of [en, ru]) {
      assert.doesNotMatch(catalog["route.earlierDomain"], /\bTCP\b/i)
      assert.doesNotMatch(catalog["route.everythingElseAbout"], /\bTCP\b/i)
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
    assert.equal(countryName("D"), "D", "a code no region can have is said as it is")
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

describe("numbers and counts in each language", () => {
  const GB = 1024 ** 3
  test("a decimal takes the language's mark: a point in English, a comma in Russian", () => {
    assert.deepEqual([decimal(12.34), size(12.5 * GB), compact(1500), compact(25_000), formatDropRate(0.9), formatDropRate(0.05), formatDropRate(12)],
      ["12.3", "12.5 GB", "1.5k", "25k", "0.9/h", "<0.1/h", "12/h"])
    setLocale("ru")
    assert.deepEqual([decimal(12.34), size(12.5 * GB), compact(1500), compact(25_000), formatDropRate(0.9), formatDropRate(0.05), formatDropRate(12)],
      ["12,3", "12,5 ГБ", "1,5k", "25k", "0,9/ч", "<0,1/ч", "12/ч"])
    assert.equal(sizeOf(1.5 * GB, 250 * GB), "1,5 из 250 ГБ")
  })

  test("so many shown of a total puts the total's noun in the genitive in Russian", () => {
    assert.equal(tp("count.serverShownOf", 21, { shown: 3 }), "3 of 21 servers")
    assert.equal(tp("count.serverShownOf", 1, { shown: 1 }), "1 of 1 server")
    assert.equal(tp("count.tagShownOf", 6, { shown: 1, count: "6" }), "1 of 6 tags")
    setLocale("ru")
    assert.deepEqual([1, 2, 5, 21, 22, 111].map((n) => tp("count.serverShownOf", n, { shown: 1 })),
      ["1 из 1 сервера", "1 из 2 серверов", "1 из 5 серверов", "1 из 21 сервера", "1 из 22 серверов", "1 из 111 серверов"])
    assert.deepEqual([1, 6, 21].map((n) => tp("count.tagShownOf", n, { shown: 1, count: String(n) })), ["1 из 1 тега", "1 из 6 тегов", "1 из 21 тега"])
  })

  test("rulesets that hold a destination agree with their count in Russian", () => {
    setLocale("ru")
    assert.deepEqual([1, 3, 5, 21].map((n) => tp("count.rulesetMatches", n)), ["1 список содержит", "3 списка содержат", "5 списков содержат", "21 список содержит"])
    assert.equal(t("lists.noRulesetMatches"), "Ни один список не содержит")
  })
})

describe("words that keep two things apart", () => {
  test("a failover and a server's failure are different counts; a failover's rate and its count share one noun", () => {
    assert.equal(t("trouble.drops", { rate: "0.9/h" }), "0.9/h failovers")
    setLocale("ru")
    assert.equal(t("chart.failovers"), "Переключения")
    assert.match(t("chart.weekSummary", { failovers: 2, inUse: "3ч" }), /^Переключения: 2/)
    assert.equal(t("trouble.drops", { rate: "0,9/ч" }), "переключения 0,9/ч")
    assert.equal(tp("count.failover", 2), "2 переключения")
    assert.equal(t("stability.failures7d"), "Сбои (7д)")
  })

  test("the Discard ask names the destructive button's verb, and its safe button names editing", () => {
    setLocale("ru")
    assert.equal(t("discard.title"), "Сбросить изменения?")
    assert.ok(t("discard.titleNamed", { name: "EU" }).startsWith(t("commit.discard")))
    assert.equal(t("discard.keepEditing"), "Продолжить редактирование")
  })

  test("a rule's own entries are not called what a manual ruleset is", () => {
    assert.notEqual(t("rule.group.custom"), t("list.refKind.manual"))
    setLocale("ru")
    assert.equal(t("rule.group.custom"), "Свои записи")
    assert.notEqual(t("rule.group.custom"), t("list.refKind.manual"))
  })

  test("Russian keeps subscription for a source's provider and port forward as one word", () => {
    setLocale("ru")
    for (const key of ["list.kind.single", "list.kind.bundle", "list.kind.profile", "list.refKind.single", "lists.bundlesValue"] as const) assert.doesNotMatch(t(key), /подпис/i, key)
    assert.match(t("servers.renewSubscription"), /подпис/)
    for (const key of ["connections.forward", "connections.forwards", "listener.newForward", "listener.forwardAbout"] as const) assert.match(t(key), /проброс|пробрасыв/i, key)
    assert.deepEqual(Object.entries(ru).filter(([, words]) => /перенаправл/i.test(words)).map(([key]) => key).toSorted(), ["failure.redirect_refused", "failure.too_many_redirects"])
  })
})
