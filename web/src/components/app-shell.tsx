/* The shell around every page: the sidebar's Nav, the top bar's marks and actions, and the content area pages lay out in.
 *
 * Slots: [sidebar | Menu sheet] [top bar: Menu, page title, WAN and UniFi marks, language, theme, UniFi] [content: `@container/main`].
 * Variant predicate: the viewport alone, the shell's own breakpoints: from `md:` the sidebar stands and the content is a rounded
 * card; narrower the Menu opens Nav in a sheet; from `sm:` the top bar's marks say their words beside them. Pages inside size
 * themselves on `@container/main`, never on the viewport.
 * Worst-case fit: the content is 7xl wide at most and scrolls on its own; at 320px the top bar keeps its marks to icons and the
 * title gives way. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, Outlet, useLocation, useOutletContext } from "react-router"
import { useTheme } from "next-themes"
import { GlobeIcon, GlobeOffIcon, HardDriveIcon, LanguagesIcon, LogInIcon, MenuIcon, MinusIcon, MonitorIcon, MoonIcon, RotateCcwIcon, RouterIcon, SettingsIcon, SunIcon, UnplugIcon, XIcon, type LucideIcon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ActionCard, ExternalLink, Fact, Tip, type Line } from "@/components/card"
import { BusyButton } from "@/components/commit"
import { NEW_GROUP, useGroupAdding } from "@/components/group-form"
import { Nav, useBoardTrouble, useListsTrouble, useStandings, worstOf } from "@/components/nav"
import { routeAt, RULE_PARAM, siteName } from "@/lib/slots"
import { useSourceAdding } from "@/components/source-details"
import { BLOCK_GAP } from "@/components/page"
import { ShellStrip } from "@/components/shell-strip"
import { RatingMark, TONE_TEXT, Toned } from "@/components/status"
import { dismiss, say } from "@/components/toast"
import { UpdateMark } from "@/components/update"
import { LANGUAGE, signIn, UNIFI_HOME } from "@/lib/api"
import { focusBack, focusLost, focusQuietly } from "@/lib/focus"
import { clock } from "@/lib/format"
import { LOCALES, t, type Locale } from "@/lib/i18n"
import { useLiveUpdates, useOffered, useView, type LiveUpdates } from "@/lib/queries"
import type { UnifiTrouble, View } from "@/lib/schema"
import { toastWhy, UNIFI_TROUBLES, unifiStanding, type Tone, type UnifiStanding } from "@/lib/troubles"
import { useLocale } from "@/lib/use-locale"
import { RecordingProvider } from "@/lib/use-recording"
import { useUpdateWatch } from "@/lib/use-update"
import { cn } from "@/lib/utils"

/** A top bar mark's cue on its corner, on a disc of the ground, that says its tone by its shape, so the state never rests on colour
 * alone: a cross for red, a dash for amber. */
const CUE_ICON = { bad: XIcon, warn: MinusIcon } as const satisfies Record<Tone, LucideIcon>
function CornerCue({ tone, slot, className }: { tone: Tone; slot: string; className?: string }) {
  const Icon = CUE_ICON[tone]
  return (
    <span data-slot={slot} className={cn("bg-background absolute -right-1 -bottom-1 flex size-2.5 items-center justify-center rounded-full", className)}>
      <Icon aria-hidden className={cn("size-2! stroke-[4]", TONE_TEXT[tone])} />
    </span>
  )
}

/** The WAN's globe in its tone's colour while it is not up, with its corner cue: down, red; unknown, amber. */
const WAN_STATES = {
  down: { get words() { return t("shell.wanState.down") }, tone: "bad" as Tone, icon: <GlobeOffIcon aria-hidden className="text-destructive" /> },
  unknown: { get words() { return t("shell.wanState.unknown") }, tone: "warn" as Tone, icon: <GlobeIcon aria-hidden className="text-warning" /> },
}

/** What the page shows while it has lost the daemon: kept in place, at half strength. */
const STALE = "opacity-50"

/** A top bar mark: an icon with no words, whose card, the page's Card, says them. It is a 28px square. */
const TOP_MARK = "min-w-7 items-center justify-center [&_svg]:size-4"

/** Nothing while the WAN is up, as UniFi's and the gateway's marks beside it. Down or unknown, its globe, whose card says the state;
 * down, which stops every client, it says so in words beside the globe too, where the bar has room. Gone while it had the keys, it
 * leaves them on the control beside it. */
function WanStatus({ wan, stale = false }: { wan: "up" | keyof typeof WAN_STATES; stale?: boolean }) {
  if (wan === "up") return null
  return <WanMark wan={wan} stale={stale} />
}

function WanMark({ wan, stale }: { wan: keyof typeof WAN_STATES; stale: boolean }) {
  const { words, icon, tone } = WAN_STATES[wan]
  const box = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    return () => {
      if (el?.contains(document.activeElement)) (el.nextElementSibling as HTMLElement | null)?.focus({ preventScroll: true })
    }
  }, [])
  return (
    <span ref={box} className="contents">
      <Fact heard={t("shell.wanLabel", { state: words.toLowerCase() })} lines={[{ name: t("shell.wan"), words }]} cue="box" className={cn(TOP_MARK, "transition-opacity", wan === "down" && "sm:flex-row sm:gap-2 sm:px-1.5", stale && STALE)}>
        <span className="relative inline-flex">
          {icon}
          <CornerCue tone={tone} slot="wan-cue" />
        </span>
        {wan === "down" && <span aria-hidden className="text-destructive text-xs font-medium whitespace-nowrap max-sm:hidden">{t("shell.wanDown")}</span>}
      </Fact>
    </span>
  )
}

/** Nothing while connected. Disconnected, a strip under the top bar, outside the page it dims: either unreachable with Reconnect,
 * or signed out with Sign in. */
function ConnectionBanner({ connection, ...live }: LiveUpdates) {
  if (connection.kind === "connected") return null
  if (connection.kind === "signedOut") return <SignedOut status={connection.status} />
  return <Unreachable since={connection.since} {...live} />
}

/** Hands focus back to the page's heading when a connection banner leaves while holding focus. */
function useBannerFocusBack() {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    return () => {
      const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
      if (el?.contains(document.activeElement) && heading) focusQuietly(heading)
    }
  }, [])
  return box
}

/** The banner while the gateway is unreachable, with Reconnect. */
function Unreachable({ since, reconnect, reconnecting }: { since: string } & Omit<LiveUpdates, "connection">) {
  const box = useBannerFocusBack()
  return (
    <ShellStrip ref={box} slot="connection-banner" icon={<UnplugIcon aria-hidden className="text-warning size-3.5 shrink-0" />}
      actions={<BusyButton size="sm" variant="outline" className="shrink-0" busy={reconnecting} icon={<RotateCcwIcon />} onClick={reconnect}>{t("shell.reconnect")}</BusyButton>}>
      {t("shell.unreachableSince", { time: clock(since) })}
    </ShellStrip>
  )
}

/** The banner once UniFi's auth stops the stream (401/403), with Sign in. */
function SignedOut({ status }: { status: 401 | 403 }) {
  const box = useBannerFocusBack()
  return (
    <ShellStrip ref={box} slot="connection-banner" icon={<LogInIcon aria-hidden className="text-warning size-3.5 shrink-0" />}
      actions={<Button size="sm" variant="outline" className="shrink-0" onClick={signIn}><LogInIcon />{t("write.button.signIn")}</Button>}>
      {status === 401 ? t("shell.sessionExpired") : t("shell.unifiRefused")}
    </ShellStrip>
  )
}

/** The banner while the gateway's storage takes no write: since when, and what is paused. The daemon tries it again by itself. */
function StorageFaulted({ kind, since }: NonNullable<View["storageFault"]>) {
  return (
    <ShellStrip slot="storage-banner" icon={<HardDriveIcon aria-hidden className="text-warning size-3.5 shrink-0" />}>
      {t(`shell.storageFault.${kind}`, { time: clock(since) })} {t("shell.storageFaultPauses")}
    </ShellStrip>
  )
}

/** The id of Settings' UniFi part, where the UniFi mark's card leads. */
export const UNIFI_PART = "unifi"

/** UniFi's trouble, wherever it stands: a click opens its card, which names the trouble. A missing or refused key is fixed in
 * Settings, so its card holds Settings on its line, opening Settings at UniFi. UniFi not answering is fixed by nothing here, so its
 * card is a plain card of rows, as the daemon's mark's is: the trouble, and when UniFi last answered once it has since the daemon
 * started (`answered`). `disabled` is a control the trouble keeps from acting, as the board's Add box. */
function UnifiCard({ trouble, answered, label, className, disabled, children }: { trouble: UnifiTrouble; answered: string | null; label: string; className?: string; disabled?: boolean; children: ReactNode }) {
  const { tone, words } = UNIFI_TROUBLES[trouble]
  const named: Line = { name: "UniFi", words, drawn: <Toned tone={tone}>{words}</Toned> }
  if (trouble === "notAnswering") {
    const last = answered && clock(answered)
    return (
      <Fact lines={last ? [named, { name: t("shell.lastAnswered"), words: last }] : [named]} heard={last ? t("shell.lastAnsweredLabel", { label, time: last }) : label} cue="box" className={className} disabled={disabled}>
        {children}
      </Fact>
    )
  }
  return (
    <ActionCard label={label} lines={[named]} className={className} disabled={disabled}
      action={<Button asChild size="sm" variant="outline" className="shrink-0"><Link to={{ pathname: "/settings", hash: UNIFI_PART }}><SettingsIcon />{t("nav.settings")}</Link></Button>}>
      {children}
    </ActionCard>
  )
}

/** The UniFi mark's words beside its router, where the bar has room, as WAN down's are. */
const UNIFI_SAID: Record<UnifiTrouble, string> = {
  get noKey() { return t("shell.unifiSaid.noKey") },
  get keyRefused() { return t("shell.unifiSaid.keyRefused") },
  get notAnswering() { return t("shell.unifiSaid.notAnswering") },
}

/** In trouble, a router in the trouble's colour, whose card is UniFi's, and from 640px the
 * trouble in words beside it; narrower, where its words hide, its corner cue says its tone by its shape, as the WAN's does. */
function UnifiMark({ standing, stale = false }: { standing: UnifiStanding; stale?: boolean }) {
  if (standing.kind !== "trouble") return null
  const { trouble, lastWorked } = standing
  const { tone, words } = UNIFI_TROUBLES[trouble]
  return (
    <UnifiCard trouble={trouble} answered={lastWorked} label={t("shell.unifiLabel", { words })} className={cn(TOP_MARK, "transition-opacity sm:flex-row sm:gap-2 sm:px-1.5", stale && STALE)}>
      <span className="relative inline-flex">
        <RouterIcon aria-hidden className={TONE_TEXT[tone]} />
        <CornerCue tone={tone} slot="unifi-cue" className="sm:hidden" />
      </span>
      <span aria-hidden className={cn("text-xs font-medium whitespace-nowrap max-sm:hidden", TONE_TEXT[tone])}>{UNIFI_SAID[trouble]}</span>
    </UnifiCard>
  )
}

/** The page's language. One whose words don't load leaves the page in its own and says so, with Reload, which opens it in the one
 * picked. */
function LanguageMenu() {
  const [locale, setLocale] = useLocale()
  const [open, setOpen] = useState(false)
  const [instant, setInstant] = useState(false)
  return (
    <DropdownMenu open={open} onOpenChange={(next) => { if (next) setInstant(false); setOpen(next) }}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" data-slot="locale-toggle" data-control={LANGUAGE} aria-label={t("shell.language")} className="shrink-0">
          <LanguagesIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={cn(instant && "data-closed:animate-none")}>
        <DropdownMenuRadioGroup value={locale} onValueChange={(v) => {
          const next = v as Locale
          if (next === locale) return
          /* Skip the close zoom animation while the whole page swaps language so the closing menu never stutters mid-frame. */
          setInstant(true)
          setOpen(false)
          dismiss(LANGUAGE)
          setLocale(next).catch(() => say({
            id: LANGUAGE, mark: "danger", what: LOCALES.find((l) => l.code === next)!.nativeName, why: toastWhy(t("page.failedToLoad")), muted: null,
            button: { word: t("page.reload"), icon: "retry" }, stays: true,
          }, () => window.location.reload()))
        }}>
          {LOCALES.map((item) => (
            <DropdownMenuRadioItem key={item.code} value={item.code}>
              <span className="flex flex-1 items-center justify-between gap-4">
                <span>{item.nativeName}</span>
                <span className="text-muted-foreground font-mono text-2xs uppercase">{item.code}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ModeToggle() {
  const { theme, setTheme } = useTheme()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" aria-label={t("shell.theme")} className="relative shrink-0">
          <SunIcon className="scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
          <MoonIcon className="absolute scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
          <DropdownMenuRadioItem value="light"><SunIcon />{t("shell.theme.light")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark"><MoonIcon />{t("shell.theme.dark")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system"><MonitorIcon />{t("shell.theme.system")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Shell = { add: ReturnType<typeof useSourceAdding>["open"]; newGroup: ReturnType<typeof useGroupAdding> }
/** Opens the Add dialog, which the shell owns so the list and any page can start one. */
export function useAdd(onAdded?: () => boolean) {
  const open = useOutletContext<Shell>().add
  return () => open(onAdded)
}
/** Makes a group through the shell's one maker, for Save as group. */
export const useNewGroup = () => useOutletContext<Shell>().newGroup

/** The app's name, as its list's heading says it. */
const APP = "sidegate"
/** Status-bar tint for light/dark themes, matching --background in index.css. */
const THEME_COLORS = { dark: "#0a0a0a", light: "#ffffff" } as const
/** The page's content, where Skip to content leads. */
const CONTENT = "main-content"

/** Gives the keys to the page's content, which takes them only for this, so a click on its ground still leaves them on the page. */
function skipToContent() {
  const content = document.getElementById(CONTENT)
  if (!content) return
  content.tabIndex = -1
  content.addEventListener("blur", () => content.removeAttribute("tabindex"), { once: true })
  content.focus({ preventScroll: true })
}

/** Where the keys go on a page they arrived at with nothing: the API key's field, at UniFi while there is no key or it is refused, or else the page's
 * heading, which takes them only for this. A page that focuses something of its own, as a new draft's name, keeps it; while a
 * closing sheet or dialog still holds them, they wait for it to go. The first page the app opens on is left alone, so Skip to
 * content stays the first stop, as is one whose address names a part the page takes them to itself (`linked`). */
function useArrivalFocus(at: string, keyless: boolean, linked: boolean) {
  const first = useRef(true)
  const wantsKey = useRef(keyless)
  const named = useRef(linked)
  useEffect(() => {
    wantsKey.current = keyless
    named.current = linked
  })
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    if (named.current) return
    const wait = { frames: 60, raf: 0 }
    const again = () => { if (--wait.frames >= 0) wait.raf = requestAnimationFrame(look) }
    function look() {
      if (!focusLost()) {
        if (document.activeElement?.closest('[data-state="closed"], [data-state="open"][role=dialog]')) again()
        return
      }
      if (at.endsWith(`#${UNIFI_PART}`) && wantsKey.current) {
        const key = document.getElementById(UNIFI_KEY)
        if (key) key.focus({ preventScroll: true })
        else again()
        return
      }
      const heading = document.querySelector<HTMLElement>("[data-slot=main] h1")
      if (heading) focusQuietly(heading)
    }
    wait.raf = requestAnimationFrame(look)
    return () => cancelAnimationFrame(wait.raf)
  }, [at])
}

/** The API key's field, which Settings' UniFi part holds. */
const UNIFI_KEY = "unifi-key"

const TITLES: readonly [RegExp, () => string][] = [
  [/^\/$/, () => t("shell.title.dashboard")],
  [/^\/servers$/, () => t("shell.title.servers")],
  [/^\/sources\//, () => t("shell.title.source")],
  [/^\/groups\//, () => t("shell.title.group")],
  [/^\/routes\//, () => t("shell.title.route")],
  [/^\/route\/new$/, () => t("shell.title.newRoute")],
  [/^\/rulesets$/, () => t("shell.title.rulesets")],
  [/^\/traffic$/, () => t("shell.title.traffic")],
  [/^\/events$/, () => t("shell.title.events")],
  [/^\/settings$/, () => t("shell.title.settings")],
]

/** The list on the left, and the page it opens on the right. On a phone the list is a sheet. */
export function AppShell({ notice }: { notice?: ReactNode } = {}) {
  useLocale()
  const { resolvedTheme } = useTheme()
  useEffect(() => {
    const color = resolvedTheme === "light" ? THEME_COLORS.light : THEME_COLORS.dark
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color)
  }, [resolvedTheme])
  const { pathname, hash, search, key } = useLocation()
  const updateJump = hash === "#updates" ? key : null
  const view = useView()
  const live = useLiveUpdates()
  const { connection } = live
  useUpdateWatch()
  const offered = useOffered()
  const stale = connection.kind !== "connected"
  const adding = useSourceAdding()
  const newGroup = useGroupAdding()
  /* The sheet is open on the page it was opened over, so a page opened from it, a new group's draft too, is in sight. */
  const [menuAt, setMenuAt] = useState<string | null>(null)
  const menu = menuAt === pathname
  const setMenu = (open: boolean) => setMenuAt(open ? pathname : null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  /* The address the sheet opened over, so its close knows whether it led to another page. */
  const openedOver = useRef<string | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  /* A new page starts at its top, or at the part its address names, before the page's own effects: one that draws at once scrolls to
   * the row its address opens. A route's rule it names (`?rule=`) the route's page scrolls to and focuses itself, as it draws, so the
   * shell leaves both alone. */
  const linked = new URLSearchParams(search).has(RULE_PARAM)
  const linkedNow = useRef(linked)
  useLayoutEffect(() => { linkedNow.current = linked })
  useLayoutEffect(() => {
    if (linkedNow.current) return
    const part = hash ? document.getElementById(hash.slice(1)) : null
    if (part) part.scrollIntoView({ block: "start" })
    else scroller.current?.scrollTo({ top: 0 })
  }, [pathname, hash, updateJump])
  const unifiTrouble = view.data?.unifiTrouble
  useArrivalFocus(`${pathname}${hash}`, unifiTrouble === "noKey" || unifiTrouble === "keyRefused", linked)
  const { rows, standings } = useStandings()
  /* An address that names no source, group, route or list the view holds is no page, as an address the page doesn't have. */
  const named = !view.data || !/^\/(sources|groups|routes)\//.test(pathname) || pathname === NEW_GROUP
    || rows.some((r) => r.to === pathname) || view.data.routes.some((sr) => routeAt(sr.id) === pathname)
  const title = (named && TITLES.find(([path]) => path.test(pathname))?.[1]()) || t("shell.title.notFound")
  /* Two consoles can have the same default hostname. Keep the address in the tab as well. */
  const entity = named ? (rows.find((r) => r.to === pathname)?.name ?? view.data?.routes.find((sr) => routeAt(sr.id) === pathname)?.name) : undefined
  const site = siteName(view.data)
  const tab = pathname === "/" ? `${site} · ${APP}` : `${site} · ${entity ?? title} · ${APP}`
  useEffect(() => { document.title = tab }, [tab])
  const lists = useListsTrouble()
  const board = useBoardTrouble()
  const worst = worstOf(standings, [...lists, ...board])
  const nav = <div className={cn("h-full transition-opacity", stale && STALE)}><Nav onAdd={() => adding.open()} /></div>

  return (
    <RecordingProvider>
    <div className="bg-background md:bg-sidebar text-sidebar-foreground flex h-svh overflow-hidden">
      {/* The keyboard's first stop, shown only while it has the keys: past the list, to the page. */}
      <a href={`#${CONTENT}`} className={cn(buttonVariants({ variant: "outline" }), "bg-background fixed top-2 left-2 z-50 transition-none not-focus:sr-only")}
        onClick={(e) => { e.preventDefault(); skipToContent() }}>{t("shell.skipToContent")}</a>
      <aside className="w-64 shrink-0 max-md:hidden">{nav}</aside>
      <Sheet open={menu} onOpenChange={setMenu}>
        {/* It opens on the page it was opened over, as its link stands in the list. Closed with no other page opened, it gives the keys
            back to Menu; a page opened from it keeps the focus it takes, its heading or a new group's name. */}
        <SheetContent ref={sheet} side="left" className="bg-sidebar p-0 data-[side=left]:w-72 data-[side=left]:max-w-[calc(100%-3rem)]"
          onOpenAutoFocus={(e) => {
            openedOver.current = window.location.pathname
            const current = sheet.current?.querySelector<HTMLElement>("a[aria-current=page]")
            const at = current ?? sheet.current?.querySelector<HTMLElement>("nav a, a[href]")
            if (!at) return
            e.preventDefault()
            if (current) current.scrollIntoView({ block: "nearest" })
            at.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            const stayed = window.location.pathname === openedOver.current
            openedOver.current = null
            const at = document.activeElement
            if (stayed && menuButton.current && (focusLost() || (at !== null && sheet.current?.contains(at)))) focusBack(menuButton.current, { preventScroll: true })
          }}>
          <SheetTitle className="sr-only">{t("shell.menu")}</SheetTitle>
          <SheetDescription className="sr-only">{t("shell.menuDescription")}</SheetDescription>
          {/* Following a link closes the sheet, so the page it opened is in sight. */}
          <div className="contents" onClick={(e) => { if (e.target instanceof Element && e.target.closest("a")) setMenu(false) }}>{nav}</div>
        </SheetContent>
      </Sheet>
      {/* Its bottom stays clear of a phone's home indicator, so a page's DraftBar and its end stand above it. */}
      <main data-slot="main" className="@container/main bg-background text-foreground [--shell-x:--spacing(4)] lg:[--shell-x:--spacing(6)] flex min-w-0 flex-1 flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] md:m-2 md:ml-0 md:rounded-xl md:shadow-sm">
        <header className="bg-background sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b px-(--shell-x)">
          {/* Folded away, the list still says its worst dot. A newer release's mark has the other
              corner, on a disc of the ground that cuts it out of the lines. */}
          <Button ref={menuButton} variant="ghost" size="icon" className="relative -ml-2 shrink-0 md:hidden" aria-haspopup="dialog" aria-expanded={menu}
            aria-description={worst ? t(worst === "bad" ? "shell.menuError" : "shell.menuWarning") : undefined}
            aria-label={offered ? t("shell.menuUpdate", { version: offered.version }) : t("shell.menu")} onClick={() => setMenu(true)}>
            <MenuIcon />
            {offered && <span className="bg-background absolute right-0.5 bottom-0.5 flex size-3 items-center justify-center rounded-full"><UpdateMark version={offered.version} className="size-2.5" /></span>}
            {worst && <RatingMark rating={worst} className="absolute top-1 right-1 size-1.5" />}
          </Button>
          <h1 className="max-w-lg truncate text-base font-semibold outline-none">{title}</h1>
          <span className="ml-auto flex items-center gap-2">
            {view.data && <UnifiMark standing={unifiStanding(view.data)} stale={stale} />}
            {view.data && <WanStatus wan={view.data.wan} stale={stale} />}
            <LanguageMenu />
            <ModeToggle />
            <Tip lines={[{ words: site }]} align="end">
              <Button asChild variant="outline" className="shrink-0">
                <ExternalLink href={UNIFI_HOME} label={t("shell.openUnifi")} aria-description={site}><span className="max-sm:hidden">UniFi</span></ExternalLink>
              </Button>
            </Tip>
          </span>
        </header>
        {notice}
        <ConnectionBanner {...live} />
        {/* What the page says of the gateway is old while it is unreachable, and its own banner says so. */}
        {connection.kind === "connected" && view.data?.storageFault && <StorageFaulted {...view.data.storageFault} />}
        {/* While a toast or sticky DraftBar is shown, scroll-padding keeps keyboard focus clear above both, and bottom padding keeps
            the page's end above toasts (`Toasts` sets --toast-room, `DraftBar` sets --draft-bar-room). */}
        {/* The same floating scrollbar as the sidebar leaves the full width for the page. Radix's measuring wrapper
            fills short pages and grows with long ones without imposing a table's intrinsic width. */}
        <ScrollArea className="min-h-0 flex-1" viewportProps={{
          ref: scroller, id: CONTENT, "data-scroller": true,
          className: "relative overscroll-contain scroll-pb-[calc(var(--draft-bar-room,0px)+var(--toast-room,0px))] [&>div]:flex! [&>div]:min-h-full text-xs/relaxed",
        }}>
          {/* Out of date while the gateway is unreachable, what the page shows is dimmed, all but a failed read's card (index.css). */}
          {/* The page's insets, the shell's to set by the viewport as its own edges are: `--page-x` at its sides, `--page-y` at its top and
              bottom and between its blocks (`BLOCK_GAP`). What reaches out to the page's edges, as `DraftBar`, reads them. */}
          <div data-stale={stale || undefined} className={cn("mx-auto flex w-full min-w-0 max-w-7xl flex-1 flex-col [--page-x:var(--shell-x)] [--page-y:--spacing(4)] px-(--page-x) pt-(--page-y) pb-[max(var(--page-y),var(--toast-room,0px))] *:transition-opacity md:[--page-y:--spacing(6)]", BLOCK_GAP)}>
            <Outlet context={{ add: adding.open, newGroup } satisfies Shell} />
          </div>
        </ScrollArea>
      </main>
      {adding.dialog}
    </div>
    </RecordingProvider>
  )
}
