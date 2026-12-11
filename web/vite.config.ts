import { readFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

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

export default defineConfig({
  base,
  plugins: [react(), tailwindcss(), inlineTouchIcon()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
})
