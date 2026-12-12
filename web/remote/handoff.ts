// What the relay's launcher (internal/relay/launcher/launcher.js) hands the app it loads, on window.__sidegateRemote, and the
// keys store the launcher leaves to the app: IndexedDB "sidegate-remote", store "keys", one non-extractable key pair per gateway id.
import type { KeyPair } from "./noise.ts"

/** A saved gateway, as the launcher's store "sites" keeps it. */
export interface Site {
  readonly id: string
  readonly name: string
  readonly noisePubkey: string
  readonly clTag: string
  readonly lastVersion: string
  readonly addedAt: string
}

export interface Handoff {
  /** The gateway this page runs; while pairing, the one the link names, not saved yet. */
  readonly site: Site
  readonly sites: readonly Site[]
  /** A pairing link's token id and token, base64url, and the name the device pairs under. */
  readonly pendingPair: { readonly tokenId: string; readonly token: string; readonly deviceName: string } | null
  readonly deviceName: string
  readonly relayOrigin: string
  readonly bundleVersion: string
  saveSite(site: Site): Promise<void>
  removeSite(id: string): Promise<void>
  switchSite(id: string): void
  openPicker(options?: { add?: boolean }): void
  showError(message: string): void
  /** The app is mounted: the launcher hides itself. */
  ready(): void
}

export function handoff(): Handoff | null {
  return (window as unknown as { __sidegateRemote?: Handoff }).__sidegateRemote ?? null
}

const DB = "sidegate-remote"
const DB_VERSION = 1

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains("sites")) db.createObjectStore("sites", { keyPath: "id" })
      if (!db.objectStoreNames.contains("keys")) db.createObjectStore("keys")
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function keys<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb()
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction("keys", mode)
      const req = run(tx.objectStore("keys"))
      tx.oncomplete = () => resolve(req ? req.result : undefined)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** This browser's key for a gateway: the private half a CryptoKey that never leaves WebCrypto. */
export async function loadKey(gatewayId: string): Promise<KeyPair | null> {
  const stored = (await keys<unknown>("readonly", (s) => s.get(gatewayId))) as KeyPair | undefined
  return stored && stored.privateKey instanceof CryptoKey && stored.publicKey instanceof Uint8Array ? stored : null
}

export const saveKey = (gatewayId: string, key: KeyPair) => keys("readwrite", (s) => s.put({ privateKey: key.privateKey, publicKey: key.publicKey }, gatewayId)).then(() => {})
export const deleteKey = (gatewayId: string) => keys("readwrite", (s) => s.delete(gatewayId)).then(() => {})
