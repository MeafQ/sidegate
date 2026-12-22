import { StrictMode, type ComponentType, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { createBrowserRouter, RouterProvider } from "react-router"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { ThemeProvider } from "next-themes"
import { Toasts } from "@/components/toast"
import { AppShell } from "@/components/app-shell"
import { NotFound, PageFailed } from "@/components/no-page"
import { pageQueryCache } from "@/components/page"
import { BASE } from "@/lib/api"
import { startLocale } from "@/lib/i18n"
import { reloadForCode, watchPageCode } from "@/lib/page-code"
import { chartCode } from "@/lib/queries"
import { LISTS, NEW_ROUTE } from "@/lib/slots"
import { installTransport, type ApiTransport } from "@/lib/transport"
import { useLocale } from "@/lib/use-locale"
import { startPage } from "@/lib/use-write"
import "./index.css"

/** Subscribes the routed page to locale changes so switching languages re-renders every page in place without remounting. */
function Localized({ Page }: { Page: ComponentType }) {
  useLocale()
  return <Page />
}

/** Each page's code, a file of its own that loads as the page is first opened. */
const PAGES = {
  dashboard: async () => (await import("@/pages/slots")).SlotsPage,
  servers: async () => (await import("@/pages/servers")).ServersPage,
  route: async () => (await import("@/pages/route")).RoutePage,
  newRoute: async () => (await import("@/pages/route")).NewRoutePage,
  lists: async () => (await import("@/pages/lists")).ListsPage,
  traffic: async () => (await import("@/pages/traffic")).TrafficPage,
  events: async () => (await import("@/pages/events")).EventsPage,
  settings: async () => (await import("@/pages/settings")).SettingsPage,
} satisfies Record<string, () => Promise<ComponentType>>

const page = (load: () => Promise<ComponentType>) => async () => ({ element: <Localized Page={await load()} /> })
const failed = <Localized Page={PageFailed} />

/** When the rest of the code is asked for, once the first page stands and its reads are out. */
const AHEAD_MS = 1_500

/** Loads every page's code and the chart's, one after another, so the page is whole while the gateway is out of reach, as a change to
 * it may make it. What fails here loads as it is opened. */
async function loadAhead(queryClient: QueryClient): Promise<void> {
  for (const load of Object.values(PAGES)) await load().catch(() => {})
  await queryClient.prefetchQuery(chartCode)
}

/** Draws the page, once its words and the code of the page it opens on are here. Its API goes over `transport`, the browser's unless
 * the demo page brings its own. */
export async function mount({ notice, transport }: { notice?: ReactNode; transport?: ApiTransport } = {}): Promise<void> {
  if (transport) installTransport(transport)
  watchPageCode()
  const queryClient = new QueryClient({
    queryCache: pageQueryCache(),
    defaultOptions: {
      queries: { staleTime: 2_000 },
    },
  })

  const router = createBrowserRouter([{
    element: <AppShell notice={notice} />,
    errorElement: failed,
    children: [{
      errorElement: failed,
      children: [
        { path: "/", lazy: page(PAGES.dashboard) },
        { path: "/servers", lazy: page(PAGES.servers) },
        { path: "/sources/:id", lazy: page(PAGES.servers) },
        { path: "/groups/:id", lazy: page(PAGES.servers) },
        { path: "/routes/:id", lazy: page(PAGES.route) },
        { path: NEW_ROUTE, lazy: page(PAGES.newRoute) },
        { path: LISTS, lazy: page(PAGES.lists) },
        { path: "/traffic", lazy: page(PAGES.traffic) },
        { path: "/events", lazy: page(PAGES.events) },
        { path: "/settings", lazy: page(PAGES.settings) },
        { path: "*", element: <Localized Page={NotFound} /> },
      ],
    }],
  }], { basename: BASE.replace(/\/$/, "") || "/" })

  startPage(queryClient, (route, state) => void router.navigate(route, { state }))

  const root = document.getElementById("root")
  if (!root) return
  try {
    await Promise.all([startLocale(), opened(router)])
  } catch (error) {
    reloadForCode()
    throw error
  }
  createRoot(root).render(
    <StrictMode>
      {/* a client-rendered page never runs next-themes' inline script; as a data block React doesn't warn about it */}
      <ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange scriptProps={{ type: "application/json" }}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
          <Toasts />
        </QueryClientProvider>
      </ThemeProvider>
    </StrictMode>,
  )
  setTimeout(() => void loadAhead(queryClient), AHEAD_MS)
}

/** Settles once `router` has the code of the page it opens on, or that code failed, which its error page then says. */
const opened = (router: ReturnType<typeof createBrowserRouter>) => new Promise<void>((done) => {
  if (router.state.initialized) return done()
  const stop = router.subscribe(({ initialized }) => {
    if (!initialized) return
    stop()
    done()
  })
})
