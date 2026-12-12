// The two Noise handshakes of remote access, exactly as internal/noise runs them, on WebCrypto alone:
//
//   Noise_IK_25519_AESGCM_SHA256      <- s ... -> e, es, s, ss   <- e, ee, se
//   Noise_IKpsk2_25519_AESGCM_SHA256  <- s ... -> e, es, s, ss   <- e, ee, se, psk
//
// The device is the initiator; its static key is a non-extractable X25519 CryptoKey that only ever
// derives bits. In IKpsk2 the psk (the pairing token) is mixed at the end of the second message, so the
// gateway sees proof of the token only once the device's first transport message decrypts.

export type Pattern = "IK" | "IKpsk2"

type Bytes = Uint8Array<ArrayBuffer>

/** A static or ephemeral X25519 key: the private half stays inside WebCrypto. */
export interface KeyPair {
  privateKey: CryptoKey
  publicKey: Bytes
}

export const KEY_SIZE = 32
export const TAG_SIZE = 16
export const MAX_MESSAGE = 65535
export const MAX_PAYLOAD = MAX_MESSAGE - TAG_SIZE

export class NoiseError extends Error {
  constructor(message: string) {
    super(`noise: ${message}`)
    this.name = "NoiseError"
  }
}

const subtle = globalThis.crypto.subtle
const X25519 = { name: "X25519" }
const MAX_NONCE = 0xffff_ffff_ffff_ffffn

function bytes(from: Uint8Array): Bytes {
  return new Uint8Array(from)
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** A new key pair; production keys stay non-extractable. */
export async function generateKeyPair(extractable = false): Promise<KeyPair> {
  const pair = (await subtle.generateKey(X25519, extractable, ["deriveBits"])) as CryptoKeyPair
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)) }
}

// PKCS #8 for an X25519 private key is this fixed header and the 32 raw bytes (RFC 8410).
const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20])

/** Imports raw private key bytes, for test vectors and fixed keys; the public half comes from its JWK. */
export async function importKeyPair(raw: Uint8Array, extractable = false): Promise<KeyPair> {
  if (raw.length !== KEY_SIZE) throw new NoiseError("a private key is 32 bytes")
  const pkcs8 = concat(PKCS8_X25519, raw)
  const exportable = await subtle.importKey("pkcs8", pkcs8, X25519, true, ["deriveBits"])
  const jwk = await subtle.exportKey("jwk", exportable)
  const publicKey = base64urlDecode(jwk.x ?? "")
  const privateKey = extractable ? exportable : await subtle.importKey("pkcs8", pkcs8, X25519, false, ["deriveBits"])
  return { privateKey, publicKey }
}

function base64urlDecode(s: string): Bytes {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** X25519, refusing a malformed or low-order public key (an all-zero shared secret). */
async function dh(priv: CryptoKey, pub: Uint8Array): Promise<Bytes> {
  if (pub.length !== KEY_SIZE) throw new NoiseError("a public key is 32 bytes")
  let secret: Bytes
  try {
    const pk = await subtle.importKey("raw", bytes(pub), X25519, true, [])
    secret = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pk }, priv, 256))
  } catch {
    throw new NoiseError("invalid or low-order public key")
  }
  if (secret.every((b) => b === 0)) throw new NoiseError("invalid or low-order public key")
  return secret
}

async function sha256(data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle.digest("SHA-256", bytes(data)))
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Bytes> {
  const k = await subtle.importKey("raw", bytes(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await subtle.sign("HMAC", k, bytes(data)))
}

/** The framework's HKDF: HMAC-SHA256 with the chaining key, n chained outputs (RFC 5869, no info). */
async function hkdf(ck: Uint8Array, ikm: Uint8Array, n: 2 | 3): Promise<Bytes[]> {
  const temp = await hmac(ck, ikm)
  const out: Bytes[] = []
  let prev: Bytes = new Uint8Array(0)
  for (let i = 1; i <= n; i++) {
    prev = await hmac(temp, concat(prev, Uint8Array.of(i)))
    out.push(prev)
  }
  return out
}

/** 4 zero bytes and the counter, big-endian. */
function nonce(n: bigint): Bytes {
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setBigUint64(4, n)
  return iv
}

/** The framework's CipherState: one direction's key and nonce counter. */
export class CipherState {
  #key: CryptoKey | undefined
  #n = 0n

  /** Starts the nonce at n, 0 but for tests that begin near exhaustion. */
  async initializeKey(k: Uint8Array, n = 0n): Promise<void> {
    this.#key = await subtle.importKey("raw", bytes(k), { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
    this.#n = n
  }

  get hasKey(): boolean {
    return this.#key !== undefined
  }

  /** Takes the nonce before the first await, so calls in order use nonces in order. */
  async encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Promise<Bytes> {
    if (!this.#key) return bytes(plaintext)
    if (this.#n === MAX_NONCE) throw new NoiseError("nonce exhausted")
    const iv = nonce(this.#n++)
    return new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes(ad), tagLength: 128 }, this.#key, bytes(plaintext)))
  }

  async decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Promise<Bytes> {
    if (!this.#key) return bytes(ciphertext)
    if (this.#n === MAX_NONCE) throw new NoiseError("nonce exhausted")
    const iv = nonce(this.#n++)
    try {
      return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: bytes(ad), tagLength: 128 }, this.#key, bytes(ciphertext)))
    } catch {
      throw new NoiseError("message failed to authenticate")
    }
  }
}

class SymmetricState {
  cs = new CipherState()
  ck: Bytes = new Uint8Array(32)
  h: Bytes = new Uint8Array(32)

  async initialize(protocolName: string): Promise<void> {
    const name = new TextEncoder().encode(protocolName)
    if (name.length <= 32) {
      this.h = new Uint8Array(32)
      this.h.set(name)
    } else {
      this.h = await sha256(name)
    }
    this.ck = bytes(this.h)
  }

  async mixKey(ikm: Uint8Array): Promise<void> {
    const [ck, k] = await hkdf(this.ck, ikm, 2)
    this.ck = ck
    await this.cs.initializeKey(k)
  }

  async mixHash(data: Uint8Array): Promise<void> {
    this.h = await sha256(concat(this.h, data))
  }

  async mixKeyAndHash(ikm: Uint8Array): Promise<void> {
    const [ck, h, k] = await hkdf(this.ck, ikm, 3)
    this.ck = ck
    await this.mixHash(h)
    await this.cs.initializeKey(k)
  }

  async encryptAndHash(plaintext: Uint8Array): Promise<Bytes> {
    const ct = await this.cs.encryptWithAd(this.h, plaintext)
    await this.mixHash(ct)
    return ct
  }

  async decryptAndHash(ciphertext: Uint8Array): Promise<Bytes> {
    const pt = await this.cs.decryptWithAd(this.h, ciphertext)
    await this.mixHash(ciphertext)
    return pt
  }

  async split(): Promise<[CipherState, CipherState]> {
    const [k1, k2] = await hkdf(this.ck, new Uint8Array(0), 2)
    const c1 = new CipherState()
    const c2 = new CipherState()
    await c1.initializeKey(k1)
    await c2.initializeKey(k2)
    return [c1, c2]
  }
}

/**
 * A finished handshake's transport. A failure to decrypt, or a nonce run out, closes it for good.
 * Encrypts run one at a time in call order, and so do decrypts, so concurrent callers can neither
 * reorder nonces nor get plaintext from behind a failure.
 */
export class Session {
  #send: CipherState
  #recv: CipherState
  #closed = false
  #confirmed: boolean
  #sending: Promise<unknown> = Promise.resolve()
  #receiving: Promise<unknown> = Promise.resolve()
  readonly handshakeHash: Bytes
  /** The peer's static key; on the responder, proven only once confirmed. */
  readonly remoteStatic: Bytes

  constructor(send: CipherState, recv: CipherState, handshakeHash: Bytes, remoteStatic: Bytes, confirmed: boolean) {
    this.#send = send
    this.#recv = recv
    this.handshakeHash = handshakeHash
    this.remoteStatic = remoteStatic
    this.#confirmed = confirmed
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * Whether the peer has proven the session's keys: at once on the initiator, which decrypted message 2;
   * on the responder only once a transport message from the initiator decrypts.
   */
  get confirmed(): boolean {
    return this.#confirmed
  }

  close(): void {
    this.#closed = true
  }

  encrypt(plaintext: Uint8Array): Promise<Bytes> {
    const copy = bytes(plaintext)
    const out = this.#sending.then(() => this.#encrypt(copy))
    this.#sending = out.catch(() => {})
    return out
  }

  /** Call in the order messages arrive: each takes the next nonce. */
  decrypt(ciphertext: Uint8Array): Promise<Bytes> {
    const copy = bytes(ciphertext)
    const out = this.#receiving.then(() => this.#decrypt(copy))
    this.#receiving = out.catch(() => {})
    return out
  }

  async #encrypt(plaintext: Bytes): Promise<Bytes> {
    if (this.#closed) throw new NoiseError("session closed by an earlier failure")
    if (plaintext.length > MAX_PAYLOAD) throw new NoiseError("message too long")
    try {
      return await this.#send.encryptWithAd(new Uint8Array(0), plaintext)
    } catch (err) {
      this.#closed = true
      throw err
    }
  }

  async #decrypt(ciphertext: Bytes): Promise<Bytes> {
    if (this.#closed) throw new NoiseError("session closed by an earlier failure")
    if (ciphertext.length < TAG_SIZE || ciphertext.length > MAX_MESSAGE) {
      this.#closed = true
      throw new NoiseError("message too short or too long")
    }
    try {
      const plaintext = await this.#recv.decryptWithAd(new Uint8Array(0), ciphertext)
      this.#confirmed = true
      return plaintext
    } catch (err) {
      this.#closed = true
      throw err
    }
  }
}

const PROTOCOL_NAME: Record<Pattern, string> = {
  IK: "Noise_IK_25519_AESGCM_SHA256",
  IKpsk2: "Noise_IKpsk2_25519_AESGCM_SHA256",
}

interface Common {
  pattern: Pattern
  prologue?: Uint8Array
  /** This side's static key. */
  s: KeyPair
  /** The 32-byte pairing token, for IKpsk2 only. */
  psk?: Uint8Array
  /** A fixed ephemeral key, for test vectors only. */
  e?: KeyPair
}

/** Shared state and the step counter a failure ends for good. */
class Handshake {
  sym = new SymmetricState()
  pattern: Pattern
  s: KeyPair
  e: KeyPair | undefined
  rs: Bytes = new Uint8Array(32)
  re: Bytes = new Uint8Array(32)
  psk: Bytes | undefined
  fixedE: KeyPair | undefined
  step = 0
  failed = false

  constructor(opts: Common) {
    if (opts.pattern !== "IK" && opts.pattern !== "IKpsk2") throw new NoiseError("unknown pattern")
    if (opts.pattern === "IKpsk2") {
      if (opts.psk?.length !== KEY_SIZE) throw new NoiseError("IKpsk2 needs a 32-byte psk")
      this.psk = bytes(opts.psk)
    } else if (opts.psk !== undefined) {
      throw new NoiseError("IK takes no psk")
    }
    if (opts.s.publicKey.length !== KEY_SIZE) throw new NoiseError("a static key is required")
    this.pattern = opts.pattern
    this.s = opts.s
    this.fixedE = opts.e
  }

  async init(prologue: Uint8Array | undefined, preMessageS: Uint8Array): Promise<void> {
    await this.sym.initialize(PROTOCOL_NAME[this.pattern])
    await this.sym.mixHash(prologue ?? new Uint8Array(0))
    await this.sym.mixHash(preMessageS)
  }

  /** Runs one step; any throw fails the handshake for good. */
  async run<T>(step: number, body: () => Promise<T>): Promise<T> {
    if (this.failed || this.step !== step) {
      this.failed = true
      throw new NoiseError("handshake step out of order or after a failure")
    }
    this.failed = true
    const out = await body()
    this.failed = false
    this.step++
    return out
  }

  async newEphemeral(): Promise<KeyPair> {
    this.e = this.fixedE ?? (await generateKeyPair())
    return this.e
  }

  /** The `e` token: in a psk handshake the public ephemeral also feeds MixKey. */
  async mixE(pub: Uint8Array): Promise<void> {
    await this.sym.mixHash(pub)
    if (this.pattern === "IKpsk2") await this.sym.mixKey(pub)
  }

  async mixDH(priv: CryptoKey, pub: Uint8Array): Promise<void> {
    await this.sym.mixKey(await dh(priv, pub))
  }

  async session(initiator: boolean): Promise<Session> {
    const [c1, c2] = await this.sym.split()
    return initiator ? new Session(c1, c2, this.sym.h, this.rs, true) : new Session(c2, c1, this.sym.h, this.rs, false)
  }
}

export interface InitiatorOptions extends Common {
  /** The gateway's static public key. */
  rs: Uint8Array
}

export class Initiator {
  #h: Handshake

  private constructor(h: Handshake) {
    this.#h = h
  }

  static async create(opts: InitiatorOptions): Promise<Initiator> {
    if (opts.rs.length !== KEY_SIZE) throw new NoiseError("remote static key must be 32 bytes")
    const h = new Handshake(opts)
    h.rs = bytes(opts.rs)
    await h.init(opts.prologue, h.rs)
    return new Initiator(h)
  }

  /** `-> e, es, s, ss` and the encrypted payload. */
  writeMessage1(payload: Uint8Array = new Uint8Array(0)): Promise<Bytes> {
    const h = this.#h
    return h.run(0, async () => {
      if (32 + 48 + payload.length + TAG_SIZE > MAX_MESSAGE) throw new NoiseError("message too long")
      const e = await h.newEphemeral()
      await h.mixE(e.publicKey)
      await h.mixDH(e.privateKey, h.rs)
      const encS = await h.sym.encryptAndHash(h.s.publicKey)
      await h.mixDH(h.s.privateKey, h.rs)
      const ct = await h.sym.encryptAndHash(payload)
      return concat(e.publicKey, encS, ct)
    })
  }

  /** `<- e, ee, se` (and `psk`): the gateway's payload and the session. */
  readMessage2(msg: Uint8Array): Promise<{ payload: Bytes; session: Session }> {
    const h = this.#h
    return h.run(1, async () => {
      if (msg.length < 32 + TAG_SIZE || msg.length > MAX_MESSAGE) throw new NoiseError("message too short or too long")
      const e = h.e as KeyPair
      h.re = bytes(msg.subarray(0, 32))
      await h.mixE(h.re)
      await h.mixDH(e.privateKey, h.re)
      await h.mixDH(h.s.privateKey, h.re)
      if (h.psk) await h.sym.mixKeyAndHash(h.psk)
      const payload = await h.sym.decryptAndHash(msg.subarray(32))
      return { payload, session: await h.session(true) }
    })
  }
}

export interface ResponderOptions extends Common {
  /**
   * Sees the initiator's static key once it is decrypted and `ss` is mixed, before message 2 is built;
   * a throw ends the handshake. IK requires it; IKpsk2 calls it when set.
   */
  authorize?: (remoteStatic: Bytes) => void | Promise<void>
}

export class Responder {
  #h: Handshake
  #authorize: ResponderOptions["authorize"]

  private constructor(h: Handshake, authorize: ResponderOptions["authorize"]) {
    this.#h = h
    this.#authorize = authorize
  }

  static async create(opts: ResponderOptions): Promise<Responder> {
    if (opts.pattern === "IK" && !opts.authorize) throw new NoiseError("an IK responder needs authorize")
    const h = new Handshake(opts)
    await h.init(opts.prologue, h.s.publicKey)
    return new Responder(h, opts.authorize)
  }

  /** `-> e, es, s, ss`: the initiator's payload and static key, once authorize has accepted it. */
  readMessage1(msg: Uint8Array): Promise<{ payload: Bytes; remoteStatic: Bytes }> {
    const h = this.#h
    return h.run(0, async () => {
      if (msg.length < 32 + 48 + TAG_SIZE || msg.length > MAX_MESSAGE) throw new NoiseError("message too short or too long")
      h.re = bytes(msg.subarray(0, 32))
      await h.mixE(h.re)
      await h.mixDH(h.s.privateKey, h.re)
      h.rs = await h.sym.decryptAndHash(msg.subarray(32, 80))
      await h.mixDH(h.s.privateKey, h.rs)
      const payload = await h.sym.decryptAndHash(msg.subarray(80))
      if (this.#authorize) await this.#authorize(bytes(h.rs))
      return { payload, remoteStatic: bytes(h.rs) }
    })
  }

  /** `<- e, ee, se` (and `psk`) and the encrypted payload. */
  writeMessage2(payload: Uint8Array = new Uint8Array(0)): Promise<{ message: Bytes; session: Session }> {
    const h = this.#h
    return h.run(1, async () => {
      if (32 + payload.length + TAG_SIZE > MAX_MESSAGE) throw new NoiseError("message too long")
      const e = await h.newEphemeral()
      await h.mixE(e.publicKey)
      await h.mixDH(e.privateKey, h.re)
      await h.mixDH(e.privateKey, h.rs)
      if (h.psk) await h.sym.mixKeyAndHash(h.psk)
      const ct = await h.sym.encryptAndHash(payload)
      return { message: concat(e.publicKey, ct), session: await h.session(false) }
    })
  }
}
