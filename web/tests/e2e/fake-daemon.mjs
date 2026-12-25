// The simulated daemon (web/sim) over Node HTTP, serving a built page, for the e2e and contract tests.
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createFakeDaemon } from "../../sim/index.ts"

export * from "../../sim/index.ts"

const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".html": "text/html; charset=utf-8" }
/** As web.go's pagePolicy, so a page the gateway would refuse part of fails here too. */
const POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'"
/** As web.go's takesGzip. */
const takesGzip = (req) => {
  const [, weight] = (req.headers["accept-encoding"] ?? "").toLowerCase().split(",").map((coding) => coding.split(";").map((part) => part.trim())).find(([name]) => name === "gzip") ?? [null, "q=0"]
  return weight === undefined || Number(weight.replace(/^q=/, "")) > 0
}

/** On `port`, or on one the system picks, as its `url` says. It serves the page at `dist`, and from `serve(other)` to the next reset
 * the one at `other`, as a daemon of another build does. */
export function startFakeDaemon({ port = 0, dist, base }) {
  let page = dist
  /** Counts the resets, so a request whose body was still coming at one is dropped. */
  let resets = 0
  const core = createFakeDaemon({
    base,
    serveStatic(rel, req, res, entry) {
      const built = (name) => fs.statSync(path.join(page, name), { throwIfNoEntry: false })?.isFile() ?? false
      const deep = !built(rel)
      if (deep && /^assets(\/|$)/.test(rel)) {
        entry.status = 404
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
        return res.end("no such file\n")
      }
      const name = deep ? "index.html" : rel
      const packs = built(`${name}.gz`)
      const packed = packs && takesGzip(req)
      const ext = path.extname(name)
      entry.status = 200
      res.writeHead(200, {
        "Content-Type": TYPES[ext] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff",
        "Cache-Control": name.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
        ...(packs && { Vary: "Accept-Encoding" }), ...(packed && { "Content-Encoding": "gzip" }), ...(ext === ".html" && { "Content-Security-Policy": POLICY }),
      })
      res.end(fs.readFileSync(path.join(page, packed ? `${name}.gz` : name)))
    },
  })

  const http_ = http.createServer(async (req, res) => {
    const asked = resets
    let body = ""
    try {
      for await (const chunk of req) body += chunk
    } catch {
      return /* The page left before its request came whole, so there is nothing to answer. */
    }
    if (asked !== resets) return res.destroy()
    await core.handle(req, res, body)
  })

  return new Promise((resolve, reject) => {
    http_.once("error", reject)
    http_.listen(port, "127.0.0.1", () => resolve({
      ...core,
      dist,
      serve(other) { page = other },
      reset(...given) {
        page = dist
        resets++
        return core.reset(...given)
      },
      url: `http://127.0.0.1:${http_.address().port}${base}`,
      close: () => new Promise((done) => {
        core.dropEvents()
        http_.closeAllConnections()
        http_.close(() => done())
      }),
    }))
  })
}
