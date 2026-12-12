// The remote page: the gateway's own UI, loaded by the relay's launcher, with every API call carried end to end through the tunnel.
// The launcher's CSP allows no inline style element, so sonner's styles, and what Radix would inject, come in the bundle's stylesheet.
import "sonner/dist/styles.css"
import "./remote.css"
import { mount } from "@/app"
import { say } from "@/components/toast"
import { updateControls } from "@/lib/api"
import { t } from "@/lib/i18n"
import type { Writes } from "@/lib/write"
import { deleteKey, handoff, loadKey, saveKey, type Handoff } from "./handoff.ts"
import { generateKeyPair, type KeyPair } from "./noise.ts"
import { installRemoteShim } from "./shim.ts"
import { copy, RemoteStrip, sayLocalOnly, stateStore } from "./strip.tsx"
import { Tunnel, type Hello } from "./tunnel.ts"

/** How long a pairing may take before it counts as failed. */
const PAIR_MS = 30_000
/** The release a reload last went for, so a gateway that keeps answering another never reloads the page in a loop. */
const RELOADED = "sidegate-remote:reloaded"

/** The mounted page's writes, once it is mounted. */
let writes: Writes | null = null

function reloadFor(h: Handoff, version: string): void {
  const mark = `${h.site.id}@${version}`
  try {
    if (sessionStorage.getItem(RELOADED) === mark) return
    sessionStorage.setItem(RELOADED, mark)
  } catch {
    return
  }
  const reload = () => window.location.reload()
  /* As the gateway's own page does over another release: a reload that would lose something of the reader's waits to be told. */
  if (writes?.unsaved()) say({ id: updateControls.release, mark: "ok", what: t("update.toast.updatedTo", { version }), why: t("update.toast.saveFirst"), muted: null, button: { word: t("update.toast.reload"), icon: "retry" }, stays: true }, reload)
  else reload()
}

/** The bundle runs the gateway's release: a later release in this tab may reload for it again. */
function matched(): void {
  try {
    sessionStorage.removeItem(RELOADED)
  } catch {
    // storage unavailable
  }
}

/** A pairing's new key and its site, stored before PAIR_CONFIRM spends the link's token, so storage that fails costs the link
 * nothing; it gives back what undoes them, putting back a key and site this browser already had. */
async function storeAhead(h: Handoff, key: KeyPair): Promise<() => Promise<void>> {
  const id = h.site.id
  const previous = await loadKey(id).catch(() => null)
  const known = h.sites.find((s) => s.id === id)
  const undo = async () => {
    await (previous ? saveKey(id, previous) : deleteKey(id)).catch(() => {})
    await (known ? h.saveSite(known) : h.removeSite(id)).catch(() => {})
  }
  try {
    await saveKey(id, key)
    await h.saveSite(h.site)
  } catch (error) {
    await undo()
    throw error
  }
  return undo
}

async function start(h: Handoff): Promise<void> {
  const pairing = h.pendingPair
  let key: KeyPair | null
  let undo: (() => Promise<void>) | null = null
  if (pairing) {
    try {
      key = await generateKeyPair()
    } catch {
      h.showError(copy().noX25519)
      return
    }
    try {
      undo = await storeAhead(h, key)
    } catch {
      h.showError(copy().storage)
      return
    }
  } else {
    try {
      key = await loadKey(h.site.id)
    } catch {
      h.showError(copy().storage)
      return
    }
  }
  if (!key) {
    h.showError(copy().noKey.replace("{name}", h.site.name))
    return
  }
  const store = stateStore({ kind: "connecting" })
  let confirm: { resolve: (hello: Hello) => void; reject: () => void } | null = null
  const confirmed = new Promise<Hello>((resolve, reject) => { confirm = { resolve, reject } })
  let saving = pairing !== null
  let newer: string | null = null
  const tunnel = new Tunnel({
    relayOrigin: h.relayOrigin,
    gatewayId: h.site.id,
    noisePubkey: h.site.noisePubkey,
    clTag: h.site.clTag,
    key,
    pair: pairing ? { tokenId: pairing.tokenId, token: pairing.token, name: pairing.deviceName } : undefined,
    bundleVersion: h.bundleVersion,
    onState: (state) => {
      store.set(state)
      if (state.kind === "unpaired" && state.pairing) confirm?.reject()
    },
    onHello: (hello, paired) => {
      if (hello.version === h.bundleVersion) matched()
      if (paired) confirm?.resolve(hello)
    },
    /* A pairing reloads only once the device is saved, or the reload would lose it. */
    onVersion: (version) => {
      newer = version
      if (!saving) reloadFor(h, version)
    },
  })
  installRemoteShim(tunnel, sayLocalOnly)
  tunnel.start()
  if (pairing) {
    const timer = setTimeout(() => confirm?.reject(), PAIR_MS)
    let hello: Hello
    try {
      hello = await confirmed
    } catch {
      tunnel.stop()
      await undo?.()
      h.showError(copy().pairFailed)
      return
    } finally {
      clearTimeout(timer)
    }
    /* Already stored: only the release the gateway runs is new, and the launcher reads it afresh anyway. */
    if (hello.version !== h.site.lastVersion) await h.saveSite({ ...h.site, lastVersion: hello.version }).catch(() => {})
    saving = false
    if (newer !== null) reloadFor(h, newer)
  }
  writes = mount({ notice: <RemoteStrip store={store} handoff={h} /> })
  h.ready()
}

const h = handoff()
if (h) {
  /* Whatever fails, the launcher's "Loading the app…" gives way to what did. */
  start(h).catch((error: unknown) => h.showError(copy().startFailed.replace("{error}", error instanceof Error ? error.message : String(error))))
} else document.body.textContent = copy().noLauncher
