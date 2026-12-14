import { StrictMode, type ComponentType, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { createBrowserRouter, RouterProvider } from "react-router"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { ThemeProvider } from "next-themes"
import { Toasts } from "@/components/toast"
import { AppShell } from "@/components/app-shell"
import { pageQueryCache } from "@/components/page"
import { BASE } from "@/lib/api"
import { useLocale } from "@/lib/use-locale"
import { installTransport, type ApiTransport } from "@/lib/transport"
import { startPage } from "@/lib/use-write"
import type { Writes } from "@/lib/write"
import { EventsPage } from "@/pages/events"
import { TrafficPage } from "@/pages/traffic"
import { NotFound } from "@/components/slot-board"
import { ListsPage } from "@/pages/lists"
import { ServersPage } from "@/pages/servers"
import { SlotsPage } from "@/pages/slots"
import { SettingsPage } from "@/pages/settings"
import { NewRoutePage, RoutePage } from "@/pages/route"
import { LISTS, NEW_ROUTE } from "@/lib/slots"
import "./index.css"

/** Subscribes the routed page to locale changes so switching languages re-renders every page in place without remounting. */
function Localized({ Page }: { Page: ComponentType }) {
  useLocale()
  return <Page />
}

/** Renders the page, and gives its one store of writes: what it holds unsaved. Its API goes over `transport`, the browser's unless
 * the demo page brings its own. */
export function mount({ notice, transport }: { notice?: ReactNode; transport?: ApiTransport } = {}): Writes {
  if (transport) installTransport(transport)
  const queryClient = new QueryClient({
    queryCache: pageQueryCache(),
    defaultOptions: {
      queries: { staleTime: 2_000 },
    },
  })

  const router = createBrowserRouter([{
    element: <AppShell notice={notice} />,
    children: [
      { path: "/", element: <Localized Page={SlotsPage} /> },
      { path: "/servers", element: <Localized Page={ServersPage} /> },
      { path: "/sources/:id", element: <Localized Page={ServersPage} /> },
      { path: "/groups/:id", element: <Localized Page={ServersPage} /> },
      { path: "/routes/:id", element: <Localized Page={RoutePage} /> },
      { path: NEW_ROUTE, element: <Localized Page={NewRoutePage} /> },
      { path: LISTS, element: <Localized Page={ListsPage} /> },
      { path: "/traffic", element: <Localized Page={TrafficPage} /> },
      { path: "/events", element: <Localized Page={EventsPage} /> },
      { path: "/settings", element: <Localized Page={SettingsPage} /> },
      { path: "*", element: <Localized Page={NotFound} /> },
    ],
  }], { basename: BASE.replace(/\/$/, "") || "/" })

  /* Clear the /login return-bounce loop guard once Sidegate actually boots. */
  try { sessionStorage.removeItem("sidegate:bounce") } catch {}

  const writes = startPage(queryClient, (route, state) => void router.navigate(route, { state }))

  const root = document.getElementById("root")
  if (root) {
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
  }
  return writes
}
