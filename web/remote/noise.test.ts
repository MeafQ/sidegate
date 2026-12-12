import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { CipherState, generateKeyPair, importKeyPair, Initiator, NoiseError, Responder, Session, type KeyPair, type Pattern } from "./noise.ts"

// The vectors internal/noise replays too.
interface Vector {
  protocol_name: string
  init_prologue: string
  init_static: string
  init_ephemeral: string
  init_remote_static: string
  init_psks?: string[]
  resp_prologue: string
  resp_static: string
  resp_ephemeral: string
  resp_psks?: string[]
  handshake_hash: string
  messages: Array<{ payload: string; ciphertext: string }>
}
const { vectors } = JSON.parse(readFileSync(new URL("../../internal/noise/testdata/vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] }

const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16))
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")
const PATTERNS: Record<string, Pattern> = { Noise_IK_25519_AESGCM_SHA256: "IK", Noise_IKpsk2_25519_AESGCM_SHA256: "IKpsk2" }
const text = (s: string) => new TextEncoder().encode(s)
const allow = () => {}

describe("vectors", () => {
  test("cover both patterns", () => {
    assert.deepEqual(new Set(vectors.map((v) => PATTERNS[v.protocol_name])), new Set(["IK", "IKpsk2"]))
  })
  for (const v of vectors) {
    test(v.protocol_name, async () => {
      const pattern = PATTERNS[v.protocol_name]
      // The device's static key is non-extractable, as in production.
      const initStatic = await importKeyPair(unhex(v.init_static))
      assert.equal(initStatic.privateKey.extractable, false)
      const ini = await Initiator.create({
        pattern,
        prologue: unhex(v.init_prologue),
        s: initStatic,
        rs: unhex(v.init_remote_static),
        psk: v.init_psks ? unhex(v.init_psks[0]) : undefined,
        e: await importKeyPair(unhex(v.init_ephemeral)),
      })
      let authorized = ""
      const res = await Responder.create({
        pattern,
        prologue: unhex(v.resp_prologue),
        s: await importKeyPair(unhex(v.resp_static)),
        psk: v.resp_psks ? unhex(v.resp_psks[0]) : undefined,
        e: await importKeyPair(unhex(v.resp_ephemeral)),
        authorize: (rs) => {
          authorized = hex(rs)
        },
      })
      const [m1, m2, ...transport] = v.messages
      const msg1 = await ini.writeMessage1(unhex(m1.payload))
      assert.equal(hex(msg1), m1.ciphertext)
      const read1 = await res.readMessage1(msg1)
      assert.equal(hex(read1.payload), m1.payload)
      assert.equal(authorized, hex(initStatic.publicKey))
      const { message: msg2, session: resSession } = await res.writeMessage2(unhex(m2.payload))
      assert.equal(hex(msg2), m2.ciphertext)
      const read2 = await ini.readMessage2(msg2)
      assert.equal(hex(read2.payload), m2.payload)
      const iniSession = read2.session
      assert.equal(hex(iniSession.handshakeHash), v.handshake_hash)
      assert.equal(hex(resSession.handshakeHash), v.handshake_hash)
      for (const [i, m] of transport.entries()) {
        const [send, recv] = i % 2 === 0 ? [iniSession, resSession] : [resSession, iniSession]
        const ct = await send.encrypt(unhex(m.payload))
        assert.equal(hex(ct), m.ciphertext)
        assert.equal(hex(await recv.decrypt(ct)), m.payload)
      }
    })
  }
})

interface Pair {
  gw: KeyPair
  dev: KeyPair
  psk: Uint8Array
}

async function newPair(): Promise<Pair> {
  return { gw: await generateKeyPair(), dev: await generateKeyPair(), psk: new Uint8Array(32).fill(7) }
}

async function handshake(p: Pair, pattern: Pattern): Promise<{ ini: Session; res: Session }> {
  const psk = pattern === "IKpsk2" ? p.psk : undefined
  const ini = await Initiator.create({ pattern, s: p.dev, rs: p.gw.publicKey, psk })
  const res = await Responder.create({ pattern, s: p.gw, psk, authorize: allow })
  await res.readMessage1(await ini.writeMessage1(text("hello")))
  const { message, session } = await res.writeMessage2()
  const { session: iniSession } = await ini.readMessage2(message)
  assert.deepEqual(iniSession.remoteStatic, p.gw.publicKey)
  assert.deepEqual(session.remoteStatic, p.dev.publicKey)
  return { ini: iniSession, res: session }
}

describe("handshake", () => {
  test("generated device keys are non-extractable", async () => {
    const k = await generateKeyPair()
    assert.equal(k.privateKey.extractable, false)
    assert.deepEqual(k.privateKey.usages, ["deriveBits"])
    assert.equal(k.publicKey.length, 32)
  })

  test("both patterns round-trip in both directions", async () => {
    for (const pattern of ["IK", "IKpsk2"] as const) {
      const { ini, res } = await handshake(await newPair(), pattern)
      for (let i = 0; i < 4; i++) {
        assert.equal(new TextDecoder().decode(await res.decrypt(await ini.encrypt(text(`up ${i}`)))), `up ${i}`)
        assert.equal(new TextDecoder().decode(await ini.decrypt(await res.encrypt(text(`down ${i}`)))), `down ${i}`)
      }
    }
  })

  test("wrong psk fails message 2 and the handshake stays failed", async () => {
    const p = await newPair()
    const ini = await Initiator.create({ pattern: "IKpsk2", s: p.dev, rs: p.gw.publicKey, psk: new Uint8Array(32).fill(1) })
    const res = await Responder.create({ pattern: "IKpsk2", s: p.gw, psk: p.psk })
    await res.readMessage1(await ini.writeMessage1())
    const { message } = await res.writeMessage2()
    await assert.rejects(ini.readMessage2(message), /failed to authenticate/)
    await assert.rejects(ini.readMessage2(message), /out of order or after a failure/)
  })

  test("tampered message 1 and message 2 are refused", async () => {
    for (const pattern of ["IK", "IKpsk2"] as const) {
      const p = await newPair()
      const psk = pattern === "IKpsk2" ? p.psk : undefined
      for (const at of [0, 40, 85]) {
        const ini = await Initiator.create({ pattern, s: p.dev, rs: p.gw.publicKey, psk })
        const res = await Responder.create({ pattern, s: p.gw, psk, authorize: allow })
        const m1 = await ini.writeMessage1(text("payload"))
        m1[at] ^= 1
        await assert.rejects(res.readMessage1(m1), NoiseError)
        await assert.rejects(res.writeMessage2(), /out of order or after a failure/)
      }
      const ini = await Initiator.create({ pattern, s: p.dev, rs: p.gw.publicKey, psk })
      const res = await Responder.create({ pattern, s: p.gw, psk, authorize: allow })
      await res.readMessage1(await ini.writeMessage1())
      const { message } = await res.writeMessage2(text("x"))
      message[message.length - 1] ^= 1
      await assert.rejects(ini.readMessage2(message), /failed to authenticate/)
    }
  })

  test("a message for another gateway's key is refused", async () => {
    const p = await newPair()
    const other = await generateKeyPair()
    const ini = await Initiator.create({ pattern: "IK", s: p.dev, rs: other.publicKey })
    const res = await Responder.create({ pattern: "IK", s: p.gw, authorize: allow })
    await assert.rejects(res.readMessage1(await ini.writeMessage1()), /failed to authenticate/)
  })

  test("authorize refusing the peer ends the handshake", async () => {
    const p = await newPair()
    let saw: Uint8Array | undefined
    const ini = await Initiator.create({ pattern: "IK", s: p.dev, rs: p.gw.publicKey })
    const res = await Responder.create({
      pattern: "IK",
      s: p.gw,
      authorize: (rs) => {
        saw = rs
        throw new Error("not paired")
      },
    })
    await assert.rejects(res.readMessage1(await ini.writeMessage1()), /not paired/)
    assert.deepEqual(saw, p.dev.publicKey)
    await assert.rejects(res.writeMessage2(), /out of order/)
    await assert.rejects(Responder.create({ pattern: "IK", s: p.gw }), /needs authorize/)
    await assert.rejects(Initiator.create({ pattern: "IKpsk2", s: p.dev, rs: p.gw.publicKey, psk: new Uint8Array(5) }), /32-byte psk/)
  })

  test("low-order keys are refused", async () => {
    const p = await newPair()
    const low = new Uint8Array(32)
    low[0] = 1
    for (const rs of [new Uint8Array(32), low]) {
      const ini = await Initiator.create({ pattern: "IK", s: p.dev, rs })
      await assert.rejects(ini.writeMessage1(), /low-order/)
    }
    const ini = await Initiator.create({ pattern: "IK", s: p.dev, rs: p.gw.publicKey })
    const m1 = await ini.writeMessage1()
    m1.fill(0, 0, 32)
    const res = await Responder.create({ pattern: "IK", s: p.gw, authorize: allow })
    await assert.rejects(res.readMessage1(m1), /low-order/)
  })
})

describe("session", () => {
  test("a decrypt failure closes the session", async () => {
    const { ini, res } = await handshake(await newPair(), "IK")
    const good = await ini.encrypt(text("one"))
    await res.decrypt(good)
    await assert.rejects(res.decrypt(good), /failed to authenticate/)
    assert.equal(res.closed, true)
    await assert.rejects(res.decrypt(await ini.encrypt(text("two"))), /session closed/)
    await assert.rejects(res.encrypt(text("x")), /session closed/)
  })

  test("a short message closes the session", async () => {
    const { res } = await handshake(await newPair(), "IKpsk2")
    await assert.rejects(res.decrypt(new Uint8Array(3)), /too short/)
    assert.equal(res.closed, true)
  })

  test("the nonce never wraps", async () => {
    const [sender, receiver] = await nearExhaustion()
    const ct = await sender.encrypt(text("last"))
    assert.equal(new TextDecoder().decode(await receiver.decrypt(ct)), "last")
    await assert.rejects(sender.encrypt(text("wrap")), /nonce exhausted/)
    assert.equal(sender.closed, true)
    await assert.rejects(receiver.decrypt(ct), /nonce exhausted/)
    assert.equal(receiver.closed, true)
  })

  test("concurrent encrypts take nonces in call order", async () => {
    const { ini, res } = await handshake(await newPair(), "IKpsk2")
    // Large and small interleaved, so a later small one would finish first if they ran together.
    const sizes = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 60_000 : 1))
    const cts = await Promise.all(sizes.map((n, i) => ini.encrypt(new Uint8Array(n).fill(i))))
    for (const [i, ct] of cts.entries()) assert.equal((await res.decrypt(ct))[0], i)
  })

  test("an encrypt queued behind a failure finds the session closed", async () => {
    const [sender] = await nearExhaustion()
    const [last, wrap, after] = await Promise.allSettled([sender.encrypt(text("a")), sender.encrypt(text("b")), sender.encrypt(text("c"))])
    assert.equal(last.status, "fulfilled")
    assert.match(String((wrap as PromiseRejectedResult).reason), /nonce exhausted/)
    assert.match(String((after as PromiseRejectedResult).reason), /session closed/)
  })

  test("a decrypt queued behind a forged message never yields plaintext", async () => {
    const { ini, res } = await handshake(await newPair(), "IKpsk2")
    const forged = await ini.encrypt(text("zero"))
    forged[0] ^= 0x80
    const genuine = await ini.encrypt(text("one"))
    // Both before either settles: the second must not run on its own nonce while the first fails.
    const [first, second] = await Promise.allSettled([res.decrypt(forged), res.decrypt(genuine)])
    assert.equal(first.status, "rejected")
    assert.equal(second.status, "rejected", "plaintext leaked from behind a forged message")
    assert.match(String((second as PromiseRejectedResult).reason), /session closed/)
    assert.equal(res.closed, true)
    assert.equal(res.confirmed, false)
  })

  test("the initiator is confirmed at once, the responder by the first transport message", async () => {
    for (const pattern of ["IK", "IKpsk2"] as const) {
      const { ini, res } = await handshake(await newPair(), pattern)
      assert.equal(ini.confirmed, true, pattern)
      assert.equal(res.confirmed, false, pattern)
      await ini.decrypt(await res.encrypt(text("early")))
      assert.equal(res.confirmed, false, `${pattern}: its own send confirms nothing`)
      await res.decrypt(await ini.encrypt(text("proof")))
      assert.equal(res.confirmed, true, pattern)
    }
  })

  test("the nonce counter is not on the public surface", () => {
    assert.equal("n" in new CipherState(), false)
  })
})

/** A sender and receiver one nonce from exhaustion, on the same key. */
async function nearExhaustion(): Promise<[Session, Session]> {
  const key = new Uint8Array(32).fill(9)
  const states = await Promise.all([0, 1, 2, 3].map(async () => {
    const c = new CipherState()
    await c.initializeKey(key, 0xffff_ffff_ffff_fffen)
    return c
  }))
  const empty = new Uint8Array(32)
  return [new Session(states[0], states[1], empty, empty, true), new Session(states[2], states[3], empty, empty, false)]
}
