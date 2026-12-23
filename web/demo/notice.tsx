import { ChevronDownIcon, FlaskConicalIcon, RotateCcwIcon } from "lucide-react"
import { ShellStrip } from "@/components/shell-strip"
import { ExternalLink, Tip } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"
import { activeDemo, consoles, openDemo, setups, type DemoOption } from "./presets"

const REPO_URL = "https://github.com/MeafQ/sidegate"

interface DemoCopy {
  title: string
  short: string
  detail: string
  host: string
  setup: string
  reset: string
  githubLabel: string
  unifiWhat: string
  unifiWhy: string
  releaseWhat: string
  releaseWhy: string
}

const COPY: Record<Locale, DemoCopy> = {
  en: {
    title: "Interactive demo",
    short: "Demo",
    detail: "Changes stay in your browser.",
    host: "Host",
    setup: "Setup",
    reset: "Reset",
    githubLabel: "Open sidegate on GitHub",
    unifiWhat: "Not part of the demo",
    unifiWhy: "On a gateway, this opens UniFi.",
    releaseWhat: "Simulated release",
    releaseWhy: "The demo uses sample versions.",
  },
  ru: {
    title: "Интерактивное демо",
    short: "Демо",
    detail: "Изменения остаются в браузере.",
    host: "Хост",
    setup: "Состояние",
    reset: "Сбросить",
    githubLabel: "Открыть sidegate на GitHub",
    unifiWhat: "Не входит в демо",
    unifiWhy: "На шлюзе здесь открывается UniFi.",
    releaseWhat: "Демо-версия",
    releaseWhy: "В демо показаны примерные релизы.",
  },
}

const DEMO_UNIFI_TOAST = "demo:unifi" as ControlKey
const DEMO_RELEASE_TOAST = "demo:release" as ControlKey

/** Shows a localized toast when a demo visitor clicks a gateway-only UniFi link. */
export function sayDemoUnavailable(): void {
  const copy = COPY[getLocale()]
  say({ id: DEMO_UNIFI_TOAST, mark: "warning", what: copy.unifiWhat, why: copy.unifiWhy, muted: null, stays: false, button: null }, () => {})
}

/** Shows a localized toast when a demo visitor clicks a simulated release-notes or recovery-guide link. */
export function sayDemoSimulatedRelease(): void {
  const copy = COPY[getLocale()]
  say({ id: DEMO_RELEASE_TOAST, mark: "warning", what: copy.releaseWhat, why: copy.releaseWhy, muted: null, stays: false, button: null }, () => {})
}

/** GitHub's mark, drawn as lucide draws its icons: lucide ships no brands. */
const GitHubMark = () => (
  <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
    <path d="M9 18c-4.51 2-5-2-7-2" />
  </svg>
)

/** One part of the demo's state; picking another option reloads the demo, picking the current one doesn't. */
function DemoOptions({ label, options, value, locale, onPick }: { label: string; options: readonly DemoOption[]; value: DemoOption; locale: Locale; onPick: (option: DemoOption) => void }) {
  return (
    <DropdownMenuRadioGroup aria-label={label} value={value.id} onValueChange={(id) => { if (id !== value.id) onPick(options.find((item) => item.id === id)!) }}>
      <DropdownMenuLabel>{label}</DropdownMenuLabel>
      {options.map((item) => <DropdownMenuRadioItem key={item.id} value={item.id}>{item.label[locale]}</DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
  )
}

/** The demo's host and setup, both picked in its menu. A phone's trigger says the host alone. */
function DemoMenu({ copy, locale }: { copy: DemoCopy; locale: Locale }) {
  const host = activeDemo.console.label[locale]
  const setup = activeDemo.setup.label[locale]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" data-slot="demo-menu" aria-label={`${copy.host}: ${host}. ${copy.setup}: ${setup}`} className="min-w-0 shrink font-normal">
          <span className="truncate">{host}<span className="@max-[30rem]/main:hidden">{" · "}{setup}</span></span>
          <ChevronDownIcon className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DemoOptions label={copy.host} options={consoles} value={activeDemo.console} locale={locale} onPick={(console) => openDemo({ console })} />
        <DropdownMenuSeparator />
        <DemoOptions label={copy.setup} options={setups} value={activeDemo.setup} locale={locale} onPick={(setup) => openDemo({ setup })} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** In-flow demo notice rendered in AppShell's notice slot, tracking the active app language. Always one line: its words shorten with the page, then the menu's cut. */
export function DemoNotice() {
  const [current] = useLocale()
  const copy = COPY[current]
  return (
    <ShellStrip
      slot="demo-banner"
      icon={<FlaskConicalIcon aria-hidden className="text-primary size-3.5 shrink-0" />}
      actions={
        <>
          <DemoMenu copy={copy} locale={current} />
          <Tip lines={[{ words: copy.reset }]}>
            <Button size="icon-sm" variant="outline" aria-label={copy.reset} onClick={() => openDemo()}><RotateCcwIcon /></Button>
          </Tip>
          <Tip lines={[{ words: copy.githubLabel }]} align="end">
            <Button asChild size="icon-sm" variant="outline"><ExternalLink href={REPO_URL} label={copy.githubLabel} icon={<GitHubMark />} /></Button>
          </Tip>
        </>
      }
    >
      <span className="text-foreground font-medium whitespace-nowrap">
        <span className="@max-row/main:hidden">{copy.title}</span>
        <span className="@row/main:hidden">{copy.short}</span>
      </span>
      <span className="@max-dock/main:hidden">{" · "}{copy.detail}</span>
    </ShellStrip>
  )
}
