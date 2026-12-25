// Servers in pasted text: share links, a Clash document's proxies, and Xray's or sing-box's outbounds, as far as the page's checks need
// Go's catalogue to read them.
import { plain } from "./names.ts"
import type { EntryRefused, Pasted, PastedItem, PastedServer } from "./types.ts"

type Protocol = PastedServer["protocol"]
const LINK_PROTOCOLS = new Map<string, Protocol>([["vless", "vless"], ["vmess", "vmess"], ["trojan", "trojan"], ["ss", "shadowsocks"], ["hysteria2", "hysteria2"], ["hy2", "hysteria2"]])
const OUTBOUND_PROTOCOLS = new Map<string, Protocol>([...LINK_PROTOCOLS, ["shadowsocks", "shadowsocks"], ["socks", "socks"], ["http", "http"], ["hysteria", "hysteria2"]])
const HELPERS = ["freedom", "blackhole", "dns", "direct", "block", "selector", "urltest", "loopback"]

/** One entry: a server under its config's name, or why Go reads none in it. */
type Entry = ({ config: string; refused?: undefined } & Omit<PastedServer, "key">) | { refused: EntryRefused }
const refuse = (code: EntryRefused["code"], field: string): Entry => ({ refused: { code, field } })

const readLink = (line: string): Entry => {
  const scheme = /^([a-z0-9+.-]+):\/\//i.exec(line)?.[1].toLowerCase()
  if (!scheme) return refuse("malformed_entry", "scheme")
  const protocol = LINK_PROTOCOLS.get(scheme)
  if (!protocol) return refuse("unsupported_protocol", scheme)
  const packed = scheme === "ss" || scheme === "vmess"
  if (!URL.canParse(line)) return refuse("malformed_entry", packed ? "payload" : "uri")
  const url = new URL(line)
  if (!url.port) return refuse("malformed_entry", packed ? "payload" : "port")
  if (!url.hostname || !url.username) return refuse("malformed_entry", "uri")
  if (["allowInsecure", "insecure"].some((flag) => url.searchParams.get(flag) === "1")) return refuse("insecure_tls", "allowInsecure")
  const config = plain(decodeURIComponent(url.hash.slice(1)))
  return { config, protocol, label: config || url.hostname, host: url.hostname, port: Number(url.port), secret: `${url.username}:${url.password}`, text: line }
}

/** Where an outbound goes, as Xray and sing-box each spell it. */
interface Target { address?: string; port?: number | string; password?: string; users?: { id?: string }[] }
interface Outbound {
  protocol?: string
  type?: string
  tag?: string
  settings?: Target & { vnext?: Target[]; servers?: Target[] }
  server?: string
  server_port?: number | string
  password?: string
  uuid?: string
}
interface Config { remarks?: string; outbounds?: Outbound[] }

/** One outbound of Xray or sing-box JSON, null for one that is no server, or why Go reads no server in it. */
const readOutbound = (o: Outbound, remarks?: string): Entry | null => {
  const kind = String(o?.protocol ?? o?.type ?? "").toLowerCase()
  if (!kind || HELPERS.includes(kind)) return null
  const protocol = OUTBOUND_PROTOCOLS.get(kind)
  if (!protocol) return refuse("unsupported_protocol", kind)
  const at: Target = o.settings?.vnext?.[0] ?? o.settings?.servers?.[0] ?? o.settings ?? {}
  const host = at.address ?? o.server ?? ""
  const port = Number(at.port ?? o.server_port ?? 0)
  if (!host || !port) return refuse("malformed_entry", host ? "port" : "address")
  const text = JSON.stringify({ ...(remarks && { remarks }), outbounds: [o] }, null, 2)
  /* Xray's config goes by its remarks, and a sing-box outbound is a config of its own. */
  return { config: remarks || (o.type ? o.tag : "") || "", protocol, label: remarks || o.tag || host, host, port, secret: at.password ?? at.users?.[0]?.id ?? o.password ?? o.uuid ?? "", text }
}

/** One proxy of a Clash document, its fields as lines or in braces. */
const readProxy = (block: string): Entry => {
  const fields: Record<string, string | undefined> = Object.fromEntries([...block.matchAll(/([\w-]+):[ \t]+("[^"]*"|[^,}\n]+)/g)].map(([, key, value]) => [key, value.trim().replace(/^"|"$/g, "")]))
  const { name = "", type = "", server: host = "", port = "0", password, uuid } = fields
  const protocol = OUTBOUND_PROTOCOLS.get(type)
  if (!protocol) return refuse("unsupported_protocol", type)
  return { config: name, protocol, label: name || host, host, port: Number(port), secret: password ?? uuid ?? "", text: `proxies:\n${block}` }
}

/** What each entry of pasted text is: a share link a line, a Clash document's proxies, or the outbounds of Xray or sing-box JSON (a
 * config, a list of configs, or one outbound alone). Null for any other text. */
const pastedEntries = (text: string): Entry[] | null => {
  if (/^[[{]/.test(text)) {
    let doc: unknown
    try { doc = JSON.parse(text) } catch { return null }
    if (doc === null || typeof doc !== "object") return null
    const configs = Array.isArray(doc) ? doc : "outbounds" in doc ? [doc] : [{ outbounds: [doc] }]
    if (configs.some((c) => c === null || typeof c !== "object")) return null
    return configs.flatMap((c: Config) => (Array.isArray(c.outbounds) ? c.outbounds : []).map((o) => readOutbound(o, c.remarks))).filter((entry) => entry !== null)
  }
  const proxies = /^proxies:(.*(?:\n[ \t-].*)*)/m.exec(text)?.[1]
  if (proxies !== undefined) return proxies.split(/^(?=[ \t]*- )/m).filter((block) => block.trimStart().startsWith("- ")).map((block) => readProxy(block.trimEnd()))
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"))
  return lines.some((line) => line.includes("://")) ? lines.map(readLink) : null
}

/** Pasted text as Go reads it, or null for text that is no list of servers: each server once, by its first entry, with its own text as
 * Go's Entry.Raw; the config each entry is, by the place of its server in `servers` or why it has none; and Go's word of each it
 * refused. */
export const readPasted = (text: string): Pasted | null => {
  const entries = pastedEntries(text.trim())
  if (entries === null) return null
  const servers: PastedServer[] = []
  const configs = entries.map((read): Pasted["configs"][number] => {
    if (read.refused) return { name: "", refused: read.refused }
    const { config, protocol, label, host, port, secret, text: own } = read
    const key = `${protocol}://${secret}@${host}:${port}`
    const at = servers.findIndex((other) => other.key === key)
    return { name: config, server: at < 0 ? servers.push({ key, protocol, label, host, port, secret, text: own }) - 1 : at }
  })
  return { servers, configs, diagnostics: configs.flatMap(({ refused }, entry) => (refused ? [{ entry, ...refused }] : [])) }
}

/** Go's GET api/sources/{id}/text: every server's text as one document where they are of one format, else an Xray config each. */
export const pastedText = (items: PastedItem[]): string => {
  const entries = items.map((i) => i.entry)
  const docs = entries.filter((e) => e.text.startsWith("{")).map((e) => JSON.parse(e.text) as Config)
  if (entries.length <= 1 || docs.length === 0) return entries.map((e) => e.text).join("\n")
  if (docs.length === entries.length && docs.every((doc) => !doc.remarks)) return JSON.stringify({ outbounds: docs.flatMap((doc) => doc.outbounds) }, null, 2)
  return JSON.stringify(entries.map(({ label, protocol, host, port }) => ({ remarks: label, outbounds: [{ protocol, settings: { address: host, port } }] })), null, 2)
}
