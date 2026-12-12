import { copyFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { mergeConfig, type Plugin, type ResolvedConfig } from "vite"
import baseConfig from "./vite.config.ts"

const WEB_ROOT = import.meta.dirname
const REPO_ROOT = path.resolve(WEB_ROOT, "..")

function mustReplace(html: string, pattern: string | RegExp, replacement: string, label: string): string {
  const next = html.replace(pattern, replacement)
  if (next === html) throw new Error(`demoHtml: index.html has no ${label} to rewrite`)
  return next
}

function demoHtml(): Plugin {
  return {
    name: "sidegate-demo-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        let out = html
        out = mustReplace(out, "<title>sidegate</title>", "<title>sidegate — Interactive Demo</title>", "title")
        out = mustReplace(out, ' crossorigin="use-credentials"', "", "manifest crossorigin attribute")
        out = mustReplace(out, 'src="/src/main.tsx"', 'src="/demo/main.tsx"', "entry script")
        return out
      },
    },
  }
}

function githubPagesFallback(): Plugin {
  let outDir = ""
  return {
    name: "github-pages-spa-fallback",
    apply: "build",
    configResolved(config: ResolvedConfig) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      copyFileSync(path.join(outDir, "index.html"), path.join(outDir, "404.html"))
      writeFileSync(path.join(outDir, ".nojekyll"), "")
    },
  }
}

export default mergeConfig(baseConfig, {
  plugins: [demoHtml(), githubPagesFallback()],
  server: { fs: { allow: [REPO_ROOT] } },
  build: {
    outDir: path.resolve(WEB_ROOT, "dist-demo"),
    emptyOutDir: true,
  },
})
