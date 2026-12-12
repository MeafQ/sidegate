import { FlaskConicalIcon, RotateCcwIcon } from "lucide-react"
import { ShellStrip } from "@/components/app-shell"
import { ExternalLink } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import { BASE } from "@/lib/api"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"

const REPO_URL = "https://github.com/MeafQ/sidegate"

interface DemoCopy {
  title: string
  detail: string
  reset: string
  github: string
  githubLabel: string
  unifiWhat: string
  unifiWhy: string
}

const COPY: Record<Locale, DemoCopy> = {
  en: {
    title: "Interactive demo",
    detail: "Changes stay in your browser.",
    reset: "Reset",
    github: "GitHub",
    githubLabel: "Open sidegate on GitHub",
    unifiWhat: "Not part of the demo",
    unifiWhy: "On a gateway, this opens UniFi.",
  },
  ru: {
    title: "Интерактивное демо",
    detail: "Изменения сохраняются только в браузере.",
    reset: "Сбросить",
    github: "GitHub",
    githubLabel: "Открыть sidegate на GitHub",
    unifiWhat: "Не входит в демо",
    unifiWhy: "На шлюзе здесь открывается UniFi.",
  },
}

const DEMO_UNIFI_TOAST = "demo:unifi" as ControlKey

/** Shows a localized toast when a demo visitor clicks a gateway-only UniFi link. */
export function sayDemoUnavailable(): void {
  const copy = COPY[getLocale()]
  say({ id: DEMO_UNIFI_TOAST, mark: "warning", what: copy.unifiWhat, why: copy.unifiWhy, muted: null, stays: false, button: null }, () => {})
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
          <Button size="sm" variant="outline" onClick={() => window.location.assign(BASE)}>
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
      <span className="max-sm:hidden">{" · "}{copy.detail}</span>
    </ShellStrip>
  )
}
