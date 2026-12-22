import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { gzipSync } from "node:zlib"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import type { Plugin, UserConfig } from "vite"

// The daemon serves the page under https://<gateway>/<name>/. BASE_PATH is that prefix, with both slashes. Its
// default is the daemon's DefaultBasePath, and a Go test checks the two agree.
const base = process.env.BASE_PATH ?? "/sidegate/"

/** The home-screen icon, inlined into the built page's link as a data URI, so adding the page to a home screen needs no fetch of
 * it. The file stays in public/, which the manifest's icons and a direct fetch still read. */
function inlineTouchIcon(): Plugin {
  const icon = path.resolve(import.meta.dirname, "public/apple-touch-icon.png")
  return {
    name: "inline-apple-touch-icon",
    apply: "build",
    transformIndexHtml(html) {
      const uri = `data:image/png;base64,${readFileSync(icon).toString("base64")}`
      const out = html.replace(/(<link rel="apple-touch-icon"[^>]*\shref=")[^"]*(")/, `$1${uri}$2`)
      if (out === html) throw new Error("index.html has no apple-touch-icon link to inline")
      return out
    },
  }
}

const gzip = (data: string | Uint8Array) => gzipSync(data, { level: 9 })

/** Writes `name.gz` beside each built file of text, which the daemon sends a browser that takes gzip. */
function gzipped(): Plugin {
  let outDir = ""
  return {
    name: "gzip-built-files",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    writeBundle() {
      for (const file of readdirSync(outDir, { recursive: true, encoding: "utf8" })) {
        if (!/\.(?:js|css|html|svg|webmanifest)$/.test(file)) continue
        const at = path.join(outDir, file)
        const data = readFileSync(at)
        const packed = gzip(data)
        if (packed.length < data.length) writeFileSync(`${at}.gz`, packed)
      }
    },
  }
}

/** The most one script may weigh as written, and the most the page loads before it draws, gzipped: its entry, what that imports and
 * their styles. */
const MOST_KB = { script: 500, firstLoad: 400 }

/** Fails a build that outgrows `MOST_KB`, as a library drawn into the first load would make it. */
function sized(): Plugin {
  return {
    name: "check-built-size",
    apply: "build",
    generateBundle(_, bundle) {
      const over = (what: string, bytes: number, most: number) => {
        if (bytes > most * 1000) this.error(`${what} is ${Math.ceil(bytes / 1000)} kB, over ${most} kB (MOST_KB in vite.config.ts)`)
      }
      const chunk = (name: string) => {
        const file = bundle[name]
        return file?.type === "chunk" ? file : null
      }
      const first = new Set<string>()
      const add = (name: string) => {
        const file = chunk(name)
        if (first.has(name) || !file) return
        first.add(name)
        file.imports.forEach(add)
        for (const style of file.viteMetadata?.importedCss ?? []) first.add(style)
      }
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type !== "chunk") continue
        over(name, Buffer.byteLength(file.code), MOST_KB.script)
        if (file.isEntry) add(name)
      }
      const sent = [...first].reduce((sum, name) => {
        const file = bundle[name]
        return sum + gzip(file.type === "chunk" ? file.code : file.source).length
      }, 0)
      over("The page's first load, gzipped,", sent, MOST_KB.firstLoad)
    },
  }
}

/** What the page and its demo are both built with. No file is asked for by a `modulepreload` link: WebKit keeps one that failed for as
 * long as the tab lives, so a load the network broke off would stay blank however often it is reloaded. */
export const shared = {
  base,
  plugins: [react(), tailwindcss(), inlineTouchIcon()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  build: { modulePreload: false },
} satisfies UserConfig

export default { ...shared, plugins: [...shared.plugins, gzipped(), sized()] } satisfies UserConfig
