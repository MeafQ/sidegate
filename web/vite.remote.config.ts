// The remote page: the gateway's UI as the relay's launcher loads it, from /app/v/<version>/. Every file it emits is named
// remote[.-]…, the only names a relay serves, in one flat folder: one script, one stylesheet, the Inter fonts it references
// relatively, and remote.json, which lists them with their SRI hashes for the launcher. Flags are inlined, so nothing else is fetched.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { mergeConfig, type Plugin, type ResolvedConfig } from "vite"
import baseConfig from "./vite.config.ts"

const WEB_ROOT = import.meta.dirname
const OUT = path.resolve(WEB_ROOT, "dist-remote")
const ASSET = /^remote[.-][a-zA-Z0-9._-]+$/
/** The page's own base on a gateway, which the launcher gives the app on the relay too. Files load relative to the script. */
const APP_BASE = "/sidegate/"

/** The release this build is for: a tag such as v0.4.0, or dev. */
const version = process.env.REMOTE_VERSION ?? "dev"
if (version !== "dev" && !/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`REMOTE_VERSION ${version} is neither a release tag nor dev`)

/** Each flag a data: URI in the script, where the gateway's build keeps them as files. */
function inlineFlags(): Plugin {
  return {
    name: "sidegate-remote-inline-flags",
    enforce: "pre",
    load(id) {
      const m = /^(.*\/circle-flags\/flags\/[a-z0-9_-]+\.svg)\?url&no-inline$/.exec(id)
      if (!m) return null
      return `export default ${JSON.stringify(`data:image/svg+xml;base64,${readFileSync(m[1]).toString("base64")}`)}`
    },
  }
}

/** Tailwind scans web/src for the page's classes; the remote strip's are scanned too, without touching web/src/index.css. */
function scanRemote(): Plugin {
  const css = path.resolve(WEB_ROOT, "src/index.css")
  return {
    name: "sidegate-remote-tailwind-source",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?")[0] !== css) return null
      return `${code}\n@source "../remote";\n`
    },
  }
}

const sri = (file: string) => `sha384-${createHash("sha384").update(readFileSync(file)).digest("base64")}`

/** Writes remote.json and refuses a build with any file a relay wouldn't serve. */
function remoteManifest(): Plugin {
  let outDir = OUT
  return {
    name: "sidegate-remote-manifest",
    apply: "build",
    configResolved(config: ResolvedConfig) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const files = readdirSync(outDir).filter((f) => f !== "remote.json").sort()
      const bad = files.filter((f) => !ASSET.test(f))
      if (bad.length > 0) throw new Error(`remote build: ${bad.join(", ")} isn't a name a relay serves`)
      const scripts = files.filter((f) => f.endsWith(".js"))
      if (scripts.length !== 1) throw new Error(`remote build: one script expected, found ${scripts.join(", ") || "none"}`)
      const at = (f: string) => path.join(outDir, f)
      const manifest = {
        version,
        entry: scripts[0],
        entryIntegrity: sri(at(scripts[0])),
        styles: files.filter((f) => f.endsWith(".css")).map((file) => ({ file, integrity: sri(at(file)) })),
        files: ["remote.json", ...files],
      }
      writeFileSync(at("remote.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    },
  }
}

/* Ahead of the page's own plugins, so Tailwind reads the added source and no flag is made a file first. */
export default mergeConfig({ ...baseConfig, plugins: [inlineFlags(), scanRemote(), ...(baseConfig.plugins ?? [])] }, {
  base: "./",
  publicDir: false,
  define: { "import.meta.env.BASE_URL": JSON.stringify(APP_BASE) },
  plugins: [remoteManifest()],
  build: {
    outDir: OUT,
    emptyOutDir: true,
    assetsDir: "",
    cssCodeSplit: false,
    modulePreload: false,
    copyPublicDir: false,
    /* One script by design: the launcher loads exactly one, under its hash. */
    chunkSizeWarningLimit: 4096,
    rolldownOptions: {
      input: path.resolve(WEB_ROOT, "remote/main.tsx"),
      preserveEntrySignatures: false,
      output: {
        codeSplitting: false,
        entryFileNames: "remote-[hash].js",
        chunkFileNames: "remote-[hash].js",
        assetFileNames: "remote-[name]-[hash][extname]",
      },
    },
  },
})
