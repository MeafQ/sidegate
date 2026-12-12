import { copyFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

const WEB_ROOT = import.meta.dirname
const REPO_ROOT = path.resolve(WEB_ROOT, "..")
const OUT_DIR = path.resolve(WEB_ROOT, "dist-demo")
const base = process.env.BASE_PATH ?? "/sidegate/"

function demoHtml(): Plugin {
  const icon = path.resolve(WEB_ROOT, "public/apple-touch-icon.png")
  return {
    name: "sidegate-demo-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const uri = `data:image/png;base64,${readFileSync(icon).toString("base64")}`
        return html
          .replace('<title>sidegate</title>', '<title>sidegate — Interactive Demo</title>')
          .replace(' crossorigin="use-credentials"', '')
          .replace(/(<link rel="apple-touch-icon"[^>]*\shref=")[^"]*(")/, `$1${uri}$2`)
          .replace('<div id="root"></div>', '<div id="root"></div>\n    <div id="demo-badge"></div>')
          .replace('src="/src/main.tsx"', 'src="/demo/main.tsx"')
      },
    },
  }
}

function githubPagesFallback(): Plugin {
  return {
    name: "github-pages-spa-fallback",
    apply: "build",
    closeBundle() {
      copyFileSync(path.join(OUT_DIR, "index.html"), path.join(OUT_DIR, "404.html"))
      writeFileSync(path.join(OUT_DIR, ".nojekyll"), "")
    },
  }
}

export default defineConfig({
  root: WEB_ROOT,
  base,
  plugins: [react(), tailwindcss(), demoHtml(), githubPagesFallback()],
  resolve: { alias: { "@": path.resolve(WEB_ROOT, "src") } },
  server: { fs: { allow: [REPO_ROOT] } },
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
  },
})
