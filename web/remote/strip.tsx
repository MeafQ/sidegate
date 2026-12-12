import { useSyncExternalStore } from "react"
import { ArrowLeftRightIcon, PlusIcon, ShieldCheckIcon, ShieldOffIcon, UnplugIcon } from "lucide-react"
import { ShellStrip } from "@/components/app-shell"
import { Fact } from "@/components/card"
import { say } from "@/components/toast"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { getLocale, type Locale } from "@/lib/i18n"
import { useLocale } from "@/lib/use-locale"
import type { ControlKey } from "@/lib/write"
import { deleteKey, type Handoff } from "./handoff.ts"
import type { TunnelState } from "./tunnel.ts"

interface RemoteCopy {
  secure: string
  secureTip: string
  connecting: string
  offline: string
  unpaired: string
  switchGateway: string
  addGateway: string
  forget: string
  unifiWhat: string
  unifiWhy: string
  noKey: string
  noX25519: string
  storage: string
  startFailed: string
  pairFailed: string
  noLauncher: string
}

export const COPY: Record<Locale, RemoteCopy> = {
  en: {
    secure: "End-to-end encrypted",
    secureTip: "The relay carries this session but can't read it",
    connecting: "Connecting…",
    offline: "Gateway offline",
    unpaired: "This browser is no longer paired",
    switchGateway: "Switch gateway",
    addGateway: "Add gateway",
    forget: "Forget",
    unifiWhat: "Only on the local gateway",
    unifiWhy: "UniFi settings open from the gateway's own page.",
    noKey: "This browser has no key for {name}. Pair it again with a new link from the gateway.",
    noX25519: "This browser can't make the key remote access needs (WebCrypto X25519). Update it, or use a current Safari, Chrome, Edge or Firefox.",
    storage: "This browser's storage can't be read or written, so it can't keep its key. Private browsing or full storage can cause this.",
    startFailed: "The app didn't start: {error}",
    pairFailed: "Pairing didn't finish: the link was used already, expired, or the gateway refused it. Make a new link and try again.",
    noLauncher: "Open Sidegate from the relay's page.",
  },
  ru: {
    secure: "Сквозное шифрование",
    secureTip: "Ретранслятор передаёт сеанс, но не может его прочитать",
    connecting: "Подключение…",
    offline: "Шлюз не в сети",
    unpaired: "Этот браузер больше не подключён",
    switchGateway: "Сменить шлюз",
    addGateway: "Добавить шлюз",
    forget: "Забыть",
    unifiWhat: "Только на самом шлюзе",
    unifiWhy: "Настройки UniFi открываются со страницы шлюза.",
    noKey: "У этого браузера нет ключа для {name}. Подключите его заново новой ссылкой со шлюза.",
    noX25519: "Этот браузер не умеет создавать ключ для удалённого доступа (WebCrypto X25519). Обновите его или откройте в актуальном Safari, Chrome, Edge или Firefox.",
    storage: "Хранилище этого браузера недоступно для чтения или записи, поэтому ключ не сохранить. Так бывает в приватном режиме или при заполненном хранилище.",
    startFailed: "Приложение не запустилось: {error}",
    pairFailed: "Подключение не завершилось: ссылка уже использована, истекла или шлюз её отклонил. Создайте новую ссылку и попробуйте снова.",
    noLauncher: "Откройте Sidegate со страницы ретранслятора.",
  },
}

export const copy = (): RemoteCopy => COPY[getLocale()]

const UNIFI_TOAST = "remote:unifi" as ControlKey

/** Says that a UniFi link leads nowhere here: only the gateway's own page reaches UniFi. */
export function sayLocalOnly(): void {
  const words = copy()
  say({ id: UNIFI_TOAST, mark: "warning", what: words.unifiWhat, why: words.unifiWhy, muted: null, stays: false, button: null }, () => {})
}

/** The tunnel's state for React. */
export function stateStore(initial: TunnelState) {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set: (next: TunnelState) => {
      state = next
      for (const l of listeners) l()
    },
    subscribe: (l: () => void) => {
      listeners.add(l)
      return () => { listeners.delete(l) }
    },
  }
}

export type StateStore = ReturnType<typeof stateStore>

function StateIcon({ state }: { state: TunnelState }) {
  switch (state.kind) {
    case "ready": return <ShieldCheckIcon aria-hidden className="text-success size-3.5 shrink-0" />
    case "connecting": return <Spinner role={undefined} aria-label={undefined} aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
    case "gatewayDown": return <UnplugIcon aria-hidden className="text-warning size-3.5 shrink-0" />
    case "unpaired": return <ShieldOffIcon aria-hidden className="text-destructive size-3.5 shrink-0" />
  }
}

/** The remote page's strip under the top bar: which gateway this is and how its session stands, and the way to another. */
export function RemoteStrip({ store, handoff }: { store: StateStore; handoff: Handoff }) {
  const [current] = useLocale()
  const words = COPY[current]
  const state = useSyncExternalStore(store.subscribe, store.get, store.get)
  const name = handoff.site.name
  const status = state.kind === "ready" ? words.secure : state.kind === "connecting" ? words.connecting : state.kind === "gatewayDown" ? words.offline : words.unpaired
  const forget = async () => {
    await deleteKey(handoff.site.id).catch(() => {})
    await handoff.removeSite(handoff.site.id).catch(() => {})
    handoff.openPicker()
  }
  return (
    <ShellStrip
      slot="remote-strip"
      icon={<StateIcon state={state} />}
      actions={
        <>
          {state.kind === "unpaired" && <Button size="sm" variant="outline" onClick={() => void forget()}>{words.forget}</Button>}
          {/* Under 40rem the words go, and the buttons keep them as their names. */}
          <Button size="sm" variant="outline" aria-label={words.switchGateway} onClick={() => handoff.openPicker()}>
            <ArrowLeftRightIcon /><span className="max-sm:hidden">{words.switchGateway}</span>
          </Button>
          <Button size="sm" variant="outline" aria-label={words.addGateway} onClick={() => handoff.openPicker({ add: true })}>
            <PlusIcon /><span className="max-sm:hidden">{words.addGateway}</span>
          </Button>
        </>
      }
    >
      <span className="text-foreground font-medium">{name}</span>
      {" · "}
      {state.kind === "ready" ? <Fact lines={[{ words: words.secureTip }]} side="bottom" className="inline-flex min-h-0 align-middle">{status}</Fact> : <span>{status}</span>}
    </ShellStrip>
  )
}
