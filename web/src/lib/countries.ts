import { t } from "./i18n.ts"

const codes = (list: string): readonly string[] => list.trim().split(/\s+/)

/** Every country and territory ISO 3166-1 assigns a two-letter code, and Kosovo's XK. Each has a name and a flag of its own. */
export const ALL_COUNTRIES = codes(`
  AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE
  BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD
  CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM
  DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF
  GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU
  ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
  KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME
  MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA
  NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM
  PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI
  SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK
  TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
  VN VU WF WS XK YE YT ZA ZM ZW
`)

/** Countries picked together, under one name. */
export type CountryRegion = { readonly label: string; readonly codes: readonly string[] }

/** In the order a filter offers them. But for EU in Europe, no country is in two. Central Asia and the Caucasus are in none, so Asia is the
 * East, South and Southeast alone. */
export const COUNTRY_REGIONS: readonly CountryRegion[] = [
  { get label() { return t("region.eu") }, codes: codes(`
    AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT
    NL PL PT RO SE SI SK
  `) },
  { get label() { return t("region.europe") }, codes: codes(`
    AD AL AT BA BE BG BY CH CY CZ DE DK EE ES FI FR GB GR HR HU
    IE IS IT LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE
    SI SK SM UA VA XK
  `) },
  { get label() { return t("region.northAmerica") }, codes: codes(`
    AG BB BS BZ CA CR CU DM DO GD GT HN HT JM KN LC MX NI PA SV
    TT US VC
  `) },
  { get label() { return t("region.southAmerica") }, codes: codes(`
    AR BO BR CL CO EC GY PE PY SR UY VE
  `) },
  { get label() { return t("region.asia") }, codes: codes(`
    AF BD BN BT CN HK ID IN JP KH KP KR LA LK MM MN MO MV MY NP
    PH PK SG TH TL TW VN
  `) },
  { get label() { return t("region.middleEast") }, codes: codes(`
    AE BH IL IQ IR JO KW LB OM PS QA SA SY TR YE
  `) },
  { get label() { return t("region.oceania") }, codes: codes(`
    AU FJ FM KI MH NR NZ PG PW SB TO TV VU WS
  `) },
  { get label() { return t("region.africa") }, codes: codes(`
    AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG ER ET GA GH GM GN
    GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RW SC SD
    SL SN SO SS ST SZ TD TG TN TZ UG ZA ZM ZW
  `) },
]

/** Whether every country of a region is selected. */
export const hasRegion = (selected: readonly string[], region: CountryRegion): boolean => region.codes.every((code) => selected.includes(code))

/** The selection with a whole region taken out when all of it is in, or else filled in. Countries outside it stay. */
export const toggleRegion = (selected: readonly string[], region: CountryRegion): string[] =>
  hasRegion(selected, region) ? selected.filter((code) => !region.codes.includes(code)) : [...new Set([...selected, ...region.codes])]

/** The region a selection is, exactly, in any order. */
export function matchedRegion(selected: readonly string[]): CountryRegion | null {
  const size = new Set(selected).size
  return COUNTRY_REGIONS.find((region) => region.codes.length === size && hasRegion(selected, region)) ?? null
}
