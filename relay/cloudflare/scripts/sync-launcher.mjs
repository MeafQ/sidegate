// Writes src/launcher.ts from internal/relay/launcher, the launcher both relays serve:
//   node relay/cloudflare/scripts/sync-launcher.mjs
// test/relay.test.ts fails while the two differ by a byte.
import { readdirSync, readFileSync, writeFileSync } from "node:fs"

const dir = new URL("../../../internal/relay/launcher/", import.meta.url)
const names = readdirSync(dir).sort()
const entries = names.map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(readFileSync(new URL(name, dir), "utf8"))},`)
writeFileSync(
  new URL("../src/launcher.ts", import.meta.url),
  `// Generated from internal/relay/launcher by scripts/sync-launcher.mjs; edit those files and run it again.\n` +
    `export const LAUNCHER_FILES: Readonly<Record<string, string>> = {\n${entries.join("\n")}\n}\n`,
)
