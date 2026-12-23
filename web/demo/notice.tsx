import { FlaskConicalIcon, RotateCcwIcon } from "lucide-react"
import { ShellStrip } from "@/components/shell-strip"
import { ExternalLink } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"
import { activeDemo, consoles, openDemo, setups, type DemoOption } from "./presets"

const REPO_URL = "https://github.com/MeafQ/sidegate"

interface DemoCopy {
  title: string
  detail: string
  hostLabel: string
  setupLabel: string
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
    hostLabel: "Demo host",
    setupLabel: "Demo setup state",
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
    hostLabel: "Хост демо",
    setupLabel: "Состояние демо",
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

function DemoSelect({ slot, label, options, value, locale, onPick }: { slot: string; label: string; options: readonly DemoOption[]; value: DemoOption; locale: Locale; onPick: (option: DemoOption) => void }) {
  return (
    <Select value={value.id} onValueChange={(id) => onPick(options.find((item) => item.id === id)!)}>
      <SelectTrigger size="sm" className="text-foreground" data-slot={slot} aria-label={label}><SelectValue /></SelectTrigger>
      <SelectContent align="end">
        {options.map((item) => <SelectItem key={item.id} value={item.id}>{item.label[locale]}</SelectItem>)}
      </SelectContent>
    </Select>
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
          <DemoSelect slot="demo-console" label={copy.hostLabel} options={consoles} value={activeDemo.console} locale={current} onPick={(console) => openDemo({ console })} />
          <DemoSelect slot="demo-setup" label={copy.setupLabel} options={setups} value={activeDemo.setup} locale={current} onPick={(setup) => openDemo({ setup })} />
          <span className="flex items-center gap-x-1.5">
            <Button size="sm" variant="outline" onClick={() => openDemo()}>
              <RotateCcwIcon />
              {copy.reset}
            </Button>
            <Button asChild size="sm" variant="outline">
              <ExternalLink href={REPO_URL} label={copy.githubLabel}>{copy.github}</ExternalLink>
            </Button>
          </span>
        </>
      }
    >
      <span className="text-foreground font-medium">{copy.title}</span>
      <span className="max-md:hidden">{" · "}{copy.detail}</span>
    </ShellStrip>
  )
}
