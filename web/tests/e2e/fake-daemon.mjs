// Node HTTP wrapper around fake-daemon-core.mjs for e2e and contract tests.
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createFakeDaemon } from "./fake-daemon-core.mjs"

export * from "./fake-daemon-core.mjs"

const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".html": "text/html" }

/** On `port`, or on one the system picks, as its `url` says. */
export function startFakeDaemon({ port = 0, dist, base }) {
  const core = createFakeDaemon({
    base,
    serveStatic(rel, res, entry) {
      const file = path.join(dist, rel)
      if (rel && fs.existsSync(file) && fs.statSync(file).isFile()) {
        entry.status = 200
        res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" })
        return res.end(fs.readFileSync(file))
      }
      entry.status = 200
      res.writeHead(200, { "Content-Type": "text/html" })
      res.end(fs.readFileSync(path.join(dist, "index.html")))
    },
  })

  const http_ = http.createServer(async (req, res) => {
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return /* The page left before its request came whole, so there is nothing to answer. */
    }
    await core.handle(req, res, body)
  })

  return new Promise((resolve) => {
    http_.listen(port, "127.0.0.1", () => resolve({
      ...core,
      url: `http://127.0.0.1:${http_.address().port}${base}`,
      close: () => new Promise((done) => {
        core.closeSse()
        http_.closeAllConnections()
        http_.close(() => done())
      }),
    }))
  })
}
