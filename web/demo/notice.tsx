import { FlaskConicalIcon, RotateCcwIcon } from "lucide-react"
import { ShellStrip } from "@/components/shell-strip"
import { ExternalLink } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { BASE } from "@/lib/api"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"
// @ts-expect-error untyped e2e mjs seed shared with .preview.mjs
import { DEMO_CONSOLES } from "../tests/e2e/demo-seed.mjs"

const REPO_URL = "https://github.com/MeafQ/sidegate"
const CONSOLES = DEMO_CONSOLES as readonly { id: string; label: Record<Locale, string> }[]

interface DemoCopy {
  title: string
  detail: string
  consoleLabel: string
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
    consoleLabel: "Simulated console",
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
    consoleLabel: "Консоль в демо",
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

function currentConsole(): string {
  const param = new URLSearchParams(window.location.search).get("console")
  return CONSOLES.some((c) => c.id === param) ? param! : CONSOLES[0].id
}

function consoleUrl(pathname: string, id: string): string {
  const url = new URL(pathname, window.location.origin)
  if (id !== CONSOLES[0].id) url.searchParams.set("console", id)
  return `${url.pathname}${url.search}`
}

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

/** In-flow demo notice rendered in AppShell's notice slot, tracking the active app language. */
export function DemoNotice() {
  const [current] = useLocale()
  const copy = COPY[current]
  const active = currentConsole()
  return (
    <ShellStrip
      slot="demo-banner"
      icon={<FlaskConicalIcon aria-hidden className="text-primary size-3.5 shrink-0" />}
      actions={
        <>
          <Select value={active} onValueChange={(next) => window.location.assign(consoleUrl(window.location.pathname, next))}>
            <SelectTrigger size="sm" aria-label={copy.consoleLabel} data-slot="demo-console" className="w-auto max-w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              {CONSOLES.map((item) => (
                <SelectItem key={item.id} value={item.id}>{item.label[current]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" onClick={() => window.location.assign(consoleUrl(BASE, active))}>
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
