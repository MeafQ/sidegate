/* The shell around every page: the sidebar's Nav, the top bar's marks and actions, and the content area pages lay out in.
 *
 * Slots: [sidebar | Menu sheet] [top bar: Menu, page title, WAN and UniFi marks, Add, theme] [content: `@container/main`].
 * Variant predicate: the viewport alone, the shell's own breakpoints: from `md:` the sidebar stands and the content is a rounded
 * card; narrower the Menu opens Nav in a sheet; from `sm:` the top bar's marks say their words beside them. Pages inside size
 * themselves on `@container/main`, never on the viewport.
 * Worst-case fit: the content is 7xl wide at most and scrolls on its own; at 360px the top bar keeps its marks to icons. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, Outlet, useLocation, useOutletContext } from "react-router"
import { useTheme } from "next-themes"
import { GlobeIcon, GlobeOffIcon, MenuIcon, MinusIcon, MonitorIcon, MoonIcon, RouterIcon, SettingsIcon, SunIcon, UnplugIcon, XIcon } from "lucide-react"
import { Button, buttonVariants } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { ActionCard, Fact, type Line } from "@/components/card"
import { NEW_GROUP, useGroupAdding } from "@/components/group-form"
import { Nav, useBoardTrouble, useListsTrouble, useStandings, worstOf } from "@/components/nav"
import { listAt, LISTS, routeAt } from "@/lib/slots"
import { useSourceAdding } from "@/components/source-details"
import { BLOCK_GAP } from "@/components/page"
import { RatingMark, TONE_TEXT, Toned } from "@/components/status"
import { UpdateMark } from "@/components/update"
import { focusBack, focusLost, focusQuietly } from "@/lib/focus"
import { clock } from "@/lib/format"
import { useLiveUpdates, useOffered, useView, type Connection } from "@/lib/queries"
import type { UnifiTrouble } from "@/lib/schema"
import { UNIFI_TROUBLES } from "@/lib/troubles"
import { useUpdateWatch } from "@/lib/use-update"
import { cn } from "@/lib/utils"

/** The WAN's globe in its colour while it is not up, and a cue on its corner that says the same by its shape, so the state never
 * rests on colour alone: a cross while down, a dash while unknown. */
const WAN_STATES = {
  down: { words: "Down", icon: <GlobeOffIcon aria-hidden className="text-destructive" />, cue: <XIcon aria-hidden className="text-destructive size-2! stroke-[4]" /> },
  unknown: { words: "Unknown", icon: <GlobeIcon aria-hidden className="text-warning" />, cue: <MinusIcon aria-hidden className="text-warning size-2! stroke-[4]" /> },
} as const

/** What the page shows while it has lost the daemon: kept in place, at half strength. */
const STALE = "opacity-50"

/** A top bar mark: an icon with no words, whose card, the page's Card, says them. It is a 28px square. */
const TOP_MARK = "min-w-7 items-center justify-center [&_svg]:size-4"

/** Nothing while the WAN is up, as UniFi's and the gateway's marks beside it. Down or unknown, its globe, whose card says the state;
 * down, which stops every client, it says so in words beside the globe too, where the bar has room. Gone while it had the keys, it
 * leaves them on the Theme button beside it. */
export function WanStatus({ wan, stale = false }: { wan: "up" | keyof typeof WAN_STATES; stale?: boolean }) {
  if (wan === "up") return null
  return <WanMark wan={wan} stale={stale} />
}

function WanMark({ wan, stale }: { wan: keyof typeof WAN_STATES; stale: boolean }) {
  const { words, icon, cue } = WAN_STATES[wan]
  const box = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    return () => {
      if (el?.contains(document.activeElement)) (el.nextElementSibling as HTMLElement | null)?.focus({ preventScroll: true })
    }
  }, [])
  return (
    <span ref={box} className="contents">
      <Fact label={`WAN ${words.toLowerCase()}`} lines={[{ name: "WAN", words }]} cue="box" className={cn(TOP_MARK, "transition-opacity", wan === "down" && "sm:flex-row sm:gap-2 sm:px-1.5", stale && STALE)}>
        <span className="relative inline-flex">
          {icon}
          <span data-slot="wan-cue" className="bg-background absolute -right-1 -bottom-1 flex size-2.5 items-center justify-center rounded-full">{cue}</span>
        </span>
        {wan === "down" && <span aria-hidden className="text-destructive text-xs font-medium whitespace-nowrap max-sm:hidden">WAN down</span>}
      </Fact>
    </span>
  )
}

/** Nothing while connected. Disconnected, the unplug mark, whose card names since when. */
export function ConnectionMark({ connection }: { connection: Connection }) {
  if (connection.kind === "connected") return null
  const since = clock(connection.since)
  return (
    <Fact label={`Gateway unreachable since ${since}`} lines={[{ name: "Offline since", words: since }]} cue="box" className={TOP_MARK}>
      <UnplugIcon aria-hidden className="text-warning" />
    </Fact>
  )
}

/** The id of Settings' UniFi part, where the UniFi mark's card leads. */
export const UNIFI_PART = "unifi"

/** UniFi's trouble, wherever it stands: a click opens its card, which names the trouble. A missing or refused key is fixed in
 * Settings, so its card holds Settings on its line, opening Settings at UniFi. UniFi not answering is fixed by nothing here, so its
 * card is a plain card of rows, as the daemon's mark's is: the trouble, and when UniFi last answered once it has since the daemon
 * started (`answered`). `disabled` is a control the trouble keeps from acting, as the board's Add box. */
export function UnifiCard({ trouble, answered, label, className, disabled, children }: { trouble: UnifiTrouble; answered: string | null; label: string; className?: string; disabled?: boolean; children: ReactNode }) {
  const { tone, words } = UNIFI_TROUBLES[trouble]
  const named: Line = { name: "UniFi", words, drawn: <Toned tone={tone}>{words}</Toned> }
  if (trouble === "notAnswering") {
    const last = answered && clock(answered)
    return (
      <Fact lines={last ? [named, { name: "Last answered", words: last }] : [named]} label={last ? `${label}. Last answered ${last}` : label} cue="box" className={className} disabled={disabled}>
        {children}
      </Fact>
    )
  }
  return (
    <ActionCard label={label} lines={[named]} className={className} disabled={disabled}
      action={<Button asChild size="sm" variant="outline" className="shrink-0"><Link to={{ pathname: "/settings", hash: UNIFI_PART }}><SettingsIcon />Settings</Link></Button>}>
      {children}
    </ActionCard>
  )
}

/** The UniFi mark's words beside its router, where the bar has room, as WAN down's are. */
const UNIFI_SAID = { noKey: "UniFi: No API key", keyRefused: "UniFi: Key refused", notAnswering: "UniFi not answering" } as const satisfies Record<UnifiTrouble, string>

/** Nothing while UniFi can make VPN Clients. In trouble, a router in the trouble's colour, whose card is UniFi's, and from 640px the
 * trouble in words beside it. */
export function UnifiMark({ trouble, answered, stale = false }: { trouble: UnifiTrouble | null; answered: string | null; stale?: boolean }) {
  if (trouble === null) return null
  const { tone, words } = UNIFI_TROUBLES[trouble]
  return (
    <UnifiCard trouble={trouble} answered={answered} label={`UniFi: ${words}`} className={cn(TOP_MARK, "transition-opacity sm:flex-row sm:gap-2 sm:px-1.5", stale && STALE)}>
      <RouterIcon aria-hidden className={TONE_TEXT[tone]} />
      <span aria-hidden className={cn("text-xs font-medium whitespace-nowrap max-sm:hidden", TONE_TEXT[tone])}>{UNIFI_SAID[trouble]}</span>
    </UnifiCard>
  )
}

function ModeToggle() {
  const { theme, setTheme } = useTheme()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" aria-label="Theme" className="relative shrink-0">
          <SunIcon className="scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
          <MoonIcon className="absolute scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
          <DropdownMenuRadioItem value="light"><SunIcon />Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark"><MoonIcon />Dark</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system"><MonitorIcon />System</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Shell = { add: () => void; newGroup: ReturnType<typeof useGroupAdding> }
/** Opens the Add dialog, which the shell owns so the list and any page can start one. */
export const useAdd = () => useOutletContext<Shell>().add
/** Makes a group through the shell's one maker, for Save as group. */
export const useNewGroup = () => useOutletContext<Shell>().newGroup

/** The app's name, as its list's heading says it. */
const APP = "sidegate"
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

/** Where the keys go on a page they arrived at with nothing: the API key's field, at UniFi while there is no key, or else the page's
 * heading, which takes them only for this. A page that focuses something of its own, as a new draft's name, keeps it; while a
 * closing sheet or dialog still holds them, they wait for it to go. The first page the app opens on is left alone, so Skip to
 * content stays the first stop. */
function useArrivalFocus(at: string, noKey: boolean) {
  const first = useRef(true)
  const wantsKey = useRef(noKey)
  useEffect(() => { wantsKey.current = noKey })
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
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

const TITLES: [RegExp, string][] = [[/^\/$/, "Dashboard"], [/^\/servers$/, "All servers"], [/^\/sources\//, "Source"], [/^\/groups\//, "Group"], [/^\/routes\//, "Route"], [/^\/route\/new$/, "New route"], [/^\/rulesets$/, "Rulesets"], [/^\/rulesets\//, "Ruleset"], [/^\/events$/, "Events"], [/^\/settings$/, "Settings"]]

/** The list on the left, and the page it opens on the right. On a phone the list is a sheet. */
export function AppShell() {
  const { pathname, hash } = useLocation()
  const view = useView()
  const connection = useLiveUpdates()
  useUpdateWatch()
  const offered = useOffered()
  const stale = connection.kind === "disconnected"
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
  /* A new page starts at its top, or at the part its address names. */
  useEffect(() => {
    const part = hash ? document.getElementById(hash.slice(1)) : null
    if (part) part.scrollIntoView({ block: "start" })
    else scroller.current?.scrollTo({ top: 0 })
  }, [pathname, hash])
  useArrivalFocus(`${pathname}${hash}`, view.data?.unifiTrouble === "noKey")
  const { rows, standings } = useStandings()
  /* An address that names no source, group, route or list the view holds is no page, as an address the page doesn't have. */
  const named = !view.data || !/^\/(sources|groups|routes|rulesets)\//.test(pathname) || pathname === NEW_GROUP
    || rows.some((r) => r.to === pathname) || view.data.routes.some((sr) => routeAt(sr.id) === pathname) || view.data.lists.some((l) => listAt(l.id) === pathname)
  const title = (named && TITLES.find(([path]) => path.test(pathname))?.[1]) || "Not found"
  /* The tab says the page, by the name of what it is of where it is one, after the Dashboard's bare name. */
  const entity = named ? (rows.find((r) => r.to === pathname)?.name ?? view.data?.routes.find((sr) => routeAt(sr.id) === pathname)?.name ?? view.data?.lists.find((l) => listAt(l.id) === pathname)?.name) : undefined
  const tab = pathname === "/" ? APP : `${entity ?? title} · ${APP}`
  /* A ruleset's page sits under Rulesets, a press away; Sources, Groups and Routes show their kind alone, as their headings hold their name. */
  const crumb = !named ? null : /^\/rulesets\//.test(pathname) ? { words: "Rulesets", to: LISTS } : null
  useEffect(() => { document.title = tab }, [tab])
  const lists = useListsTrouble()
  const board = useBoardTrouble()
  const worst = worstOf(standings, [...lists, ...board.troubles])
  const nav = (reveal: typeof worst, beside = false) => <div className={cn("h-full transition-opacity", stale && STALE)}><Nav onAdd={adding.open} reveal={reveal} beside={beside} /></div>

  return (
    <div className="bg-sidebar text-sidebar-foreground flex h-svh">
      {/* The keyboard's first stop, shown only while it has the keys: past the list, to the page. */}
      <a href={`#${CONTENT}`} className={cn(buttonVariants({ variant: "outline" }), "bg-background fixed top-2 left-2 z-50 transition-none not-focus:sr-only")}
        onClick={(e) => { e.preventDefault(); skipToContent() }}>Skip to content</a>
      <aside className="w-64 shrink-0 max-md:hidden">{nav(null, true)}</aside>
      <Sheet open={menu} onOpenChange={setMenu}>
        {/* It opens on the page it was opened over, as its link stands in the list. Closed with no other page opened, it gives the keys
            back to Menu; a page opened from it keeps the focus it takes, its heading or a new group's name. */}
        <SheetContent ref={sheet} side="left" className="bg-sidebar w-72 p-0"
          onOpenAutoFocus={(e) => {
            openedOver.current = window.location.pathname
            const at = sheet.current?.querySelector<HTMLElement>("a[aria-current=page]") ?? sheet.current?.querySelector<HTMLElement>("nav a, a[href]")
            if (!at) return
            e.preventDefault()
            at.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            const stayed = window.location.pathname === openedOver.current
            openedOver.current = null
            const at = document.activeElement
            if (stayed && menuButton.current && (focusLost() || (at !== null && sheet.current?.contains(at)))) focusBack(menuButton.current, { preventScroll: true })
          }}>
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Pages, sources, groups, and routes</SheetDescription>
          {/* Following a link closes the sheet, so the page it opened is in sight. */}
          <div className="contents" onClick={(e) => { if (e.target instanceof Element && e.target.closest("a")) setMenu(false) }}>{nav(worst)}</div>
        </SheetContent>
      </Sheet>
      <main data-slot="main" className="bg-background text-foreground flex min-w-0 flex-1 flex-col overflow-hidden md:m-2 md:ml-0 md:rounded-xl md:shadow-sm">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
          {/* Folded away, the list still says its worst dot, and opens where that dot first stands. A newer release's mark has the other
              corner, on a disc of the ground that cuts it out of the lines. */}
          <Button ref={menuButton} variant="ghost" size="icon" className="relative -ml-2 md:hidden" aria-label={offered ? `Menu, update to ${offered.version}` : "Menu"} onClick={() => setMenu(true)}>
            <MenuIcon />
            {offered && <span className="bg-background absolute right-0.5 bottom-0.5 flex size-3 items-center justify-center rounded-full"><UpdateMark version={offered.version} className="size-2.5" /></span>}
            {worst && <RatingMark rating={worst} className="absolute top-1 right-1 size-1.5" />}
          </Button>
          <h1 className="max-w-lg truncate text-base font-semibold outline-none" title={crumb ? entity ?? title : undefined}>
            {crumb && (
              <span className="text-muted-foreground font-normal">
                {crumb.to ? <Link to={crumb.to} className="hover:text-foreground rounded-sm focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset">{crumb.words}</Link> : crumb.words} /{" "}
              </span>
            )}
            {crumb ? entity ?? title : title}
          </h1>
          <span className="ml-auto flex items-center gap-2">
            <ConnectionMark connection={connection} />
            {view.data && <UnifiMark trouble={view.data.unifiTrouble} answered={view.data.unifi.acceptedAt} stale={stale} />}
            {view.data && <WanStatus wan={view.data.wan} stale={stale} />}
            <ModeToggle />
          </span>
        </header>
        {/* While a toast is shown the content has room under it as tall as the toasts (`Toasts` sets --toast-room). */}
        <div ref={scroller} id={CONTENT} data-scroller className="outline-none @container/main flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
          {/* Out of date while the gateway is unreachable, what the page shows is dimmed, all but a failed read's card (index.css). */}
          <div data-stale={stale || undefined} className={cn("mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 pt-4 pb-[max(1rem,var(--toast-room,0px))] text-xs/relaxed *:transition-opacity md:pt-6 md:pb-[max(1.5rem,var(--toast-room,0px))] lg:px-6", BLOCK_GAP)}>
            <Outlet context={{ add: adding.open, newGroup } satisfies Shell} />
          </div>
        </div>
      </main>
      {adding.dialog}
    </div>
  )
}
