// `npm run dev`: the page from Vite on port 8438, its API on the fake daemon seeded with a full gateway.
// PREVIEW_PORT and PREVIEW_API_PORT move the two, so checkouts can run side by side; 0 is a port the system picks.
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import { seedDemo } from "../../sim/demo-seed.ts"
import { pinClock, startFakeDaemon } from "./fake-daemon.mjs"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const DIST = fileURLToPath(new URL("./.dist-preview/", import.meta.url))

const PORT = Number(process.env.PREVIEW_PORT ?? 8438)
const API_PORT = Number(process.env.PREVIEW_API_PORT ?? 5392)
const BASE = "/sidegate/"
const NOW = Date.parse("2026-12-04T20:00:00Z")

process.env.BASE_PATH = BASE
const daemon = await startFakeDaemon({ port: API_PORT, dist: DIST, base: BASE })
/* PREVIEW_EMPTY=1 opens on a gateway with no lists and no routes, the first run. */
pinClock(NOW)
seedDemo(daemon, { nowMs: NOW, empty: Boolean(process.env.PREVIEW_EMPTY) })

const favicon = await readFile(new URL("../../public/favicon.svg", import.meta.url), "utf8").catch(() => "<svg xmlns='http://www.w3.org/2000/svg'/>")
const vite = await createServer({
  root: ROOT, base: BASE, clearScreen: false,
  server: { host: "0.0.0.0", port: PORT, strictPort: true, proxy: { [`${BASE}api`]: { target: new URL(daemon.url).origin, changeOrigin: true } } },
  plugins: [{
    name: "lan-routes",
    configureServer: (server) => {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/sidegate") { res.writeHead(308, { Location: "/sidegate/" }); return res.end() }
        if (req.url === "/favicon.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml" }); return res.end(favicon) }
        next()
      })
    },
  }],
})
await vite.listen()
console.log(`page on http://127.0.0.1:${vite.httpServer.address().port}${BASE}`)
