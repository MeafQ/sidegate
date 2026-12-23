import { ChevronDownIcon, FlaskConicalIcon, RotateCcwIcon } from "lucide-react"
import { ShellStrip } from "@/components/shell-strip"
import { ExternalLink } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"
import { activeDemo, consoleOf, consoles, openDemo } from "./presets"

const REPO_URL = "https://github.com/MeafQ/sidegate"

interface DemoCopy {
  title: string
  detail: string
  presetLabel: string
  hosts: string
  setup: string
  noKey: string
  fresh: string
  reset: string
  github: string
  githubLabel: string
  unifiWhat: string
  unifiWhy: string
  releaseWhat: string
  releaseWhy: string
}

const COPY: Record<Locale, DemoCopy> = {
  en: {
    title: "Interactive demo",
    detail: "Changes stay in your browser.",
    presetLabel: "Demo preset",
    hosts: "Hosts",
    setup: "Setup states",
    noKey: "No API key",
    fresh: "Fresh setup",
    reset: "Reset",
    github: "GitHub",
    githubLabel: "Open sidegate on GitHub",
    unifiWhat: "Not part of the demo",
    unifiWhy: "On a gateway, this opens UniFi.",
    releaseWhat: "Simulated release",
    releaseWhy: "The demo uses sample versions.",
  },
  ru: {
    title: "Интерактивное демо",
    detail: "Изменения сохраняются только в браузере.",
    presetLabel: "Сценарий демо",
    hosts: "Хосты",
    setup: "Состояние настройки",
    noKey: "Без API-ключа",
    fresh: "Чистая установка",
    reset: "Сбросить",
    github: "GitHub",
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

const SETUP_STATES = ["noKey", "fresh"] as const

/** Picks the demo's host and setup states. The trigger names the host and counts the states on. */
function DemoMenu({ copy, locale }: { copy: DemoCopy; locale: Locale }) {
  const host = activeDemo.console.label[locale]
  const on = SETUP_STATES.filter((state) => activeDemo[state])
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" data-slot="demo-console" aria-label={`${copy.presetLabel}: ${[host, ...on.map((state) => copy[state])].join(", ")}`}>
          {host}
          {on.length > 0 && <span className="text-muted-foreground tabular-nums">+{on.length}</span>}
          <ChevronDownIcon data-icon="inline-end" className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-56">
        <DropdownMenuLabel>{copy.hosts}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={activeDemo.console.id} onValueChange={(id) => {
          if (id !== activeDemo.console.id) openDemo({ console: consoleOf(id) })
        }}>
          {consoles.map((item) => <DropdownMenuRadioItem key={item.id} value={item.id}>{item.label[locale]}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{copy.setup}</DropdownMenuLabel>
        {SETUP_STATES.map((state) => (
          <DropdownMenuCheckboxItem key={state} checked={activeDemo[state]} onCheckedChange={(checked) => openDemo({ [state]: checked })}>{copy[state]}</DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** In-flow demo notice rendered in AppShell's notice slot, tracking the active app language. */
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
          <Button size="sm" variant="outline" onClick={() => openDemo()}>
            <RotateCcwIcon />
            {copy.reset}
          </Button>
          <Button asChild size="sm" variant="outline">
            <ExternalLink href={REPO_URL} label={copy.githubLabel}>{copy.github}</ExternalLink>
          </Button>
        </>
      }
    >
      <span className="text-foreground font-medium">{copy.title}</span>
      <span className="max-lg:hidden">{" · "}{copy.detail}</span>
    </ShellStrip>
  )
}
