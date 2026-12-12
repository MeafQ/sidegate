// Checks a remote page build before a release ships it or CI passes it. Usage: node scripts/check-remote.mjs DIR VERSION
// Every file is one a relay serves under /app/v/VERSION/ (its name and extension as internal/relay/app.go takes them),
// remote.json says VERSION and lists exactly the files there are, and each hash the launcher checks is the file's own.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

const [dir, version] = process.argv.slice(2)
if (!dir || !version) {
  console.error("usage: node scripts/check-remote.mjs DIR VERSION")
  process.exit(2)
}
const ASSET = /^remote[.-][a-zA-Z0-9._-]+$/
const SERVED = new Set([".json", ".js", ".css", ".woff2", ".svg", ".png", ".webmanifest"])
const problems = []
const files = readdirSync(dir).sort()
for (const f of files) {
  if (!ASSET.test(f) || f.includes("..") || !SERVED.has(path.extname(f))) problems.push(`${f} isn't a file a relay serves`)
}
const sri = (f) => `sha384-${createHash("sha384").update(readFileSync(path.join(dir, f))).digest("base64")}`
let manifest = null
try {
  manifest = JSON.parse(readFileSync(path.join(dir, "remote.json"), "utf8"))
} catch (error) {
  problems.push(`remote.json doesn't read: ${error.message}`)
}
if (manifest) {
  if (manifest.version !== version) problems.push(`remote.json says ${manifest.version}, not ${version}`)
  const listed = [...(manifest.files ?? [])].sort()
  if (JSON.stringify(listed) !== JSON.stringify(files)) problems.push(`remote.json lists ${listed.join(" ")}, the folder holds ${files.join(" ")}`)
  const checked = [{ file: manifest.entry, integrity: manifest.entryIntegrity }, ...(manifest.styles ?? [])]
  if (typeof manifest.entry !== "string" || !manifest.entry.endsWith(".js")) problems.push("remote.json names no script")
  for (const { file, integrity } of checked) {
    if (!files.includes(file)) problems.push(`remote.json names ${file}, which isn't there`)
    else if (sri(file) !== integrity) problems.push(`${file}'s hash isn't the one remote.json gives`)
  }
}
if (problems.length > 0) {
  for (const p of problems) console.error(`check-remote: ${p}`)
  process.exit(1)
}
