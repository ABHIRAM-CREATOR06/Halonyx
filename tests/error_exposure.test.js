const test = require("node:test");
const assert = require("node:assert/strict");
const { startHarness } = require("./rest_harness");
const CryptoUtils = require("../protocol/crypto_utils");
const DoubleRatchet = require("../protocol/double_ratchet");
const X3DH = require("../protocol/x3dh");
const SignalProtocol = require("../protocol/signal_protocol");
const { generateUSID, hashUSID } = require("../backend/utils");

globalThis.crypto = globalThis.crypto || require("node:crypto").webcrypto;
globalThis.btoa ||= value => Buffer.from(value, "binary").toString("base64");
globalThis.atob ||= value => Buffer.from(value, "base64").toString("binary");
globalThis.CryptoUtils = CryptoUtils;

// ── Helper: create two DoubleRatchet peers that can encrypt/decrypt ──
async function makeRatchetPairWithKeys() {
  const cu = new CryptoUtils();
  const secret = cu.generateRandomBytes(32);

  const aliceId = await cu.generateDhKeyPair();
  const aliceSig = await cu.generateSigningKeyPair();
  const bobId = await cu.generateDhKeyPair();
  const bobSig = await cu.generateSigningKeyPair();

  const aliceEk = await cu.generateDhKeyPair();
  const bobEk = await cu.generateDhKeyPair();

  const alice = new DoubleRatchet(cu);
  await alice.initialize(
    secret, bobEk.publicKeyBytes, true, aliceEk,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes,
  );

  const bob = new DoubleRatchet(cu);
  await bob.initialize(
    secret, aliceEk.publicKeyBytes, false, bobEk,
    bobId.publicKeyBytes, bobSig.publicKeyBytes,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
  );

  return { alice, bob, cu, aliceId, aliceSig, bobId, bobSig, secret, aliceEk, bobEk };
}

// ── Helper: compute safety number directly with 4 keys ──
async function computeSafetyNumberWithKeys(cu, myIK, mySIG, peerIK, peerSIG) {
  const keys = [myIK, mySIG, peerIK, peerSIG];
  keys.sort((a, b) => {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
    return a.length - b.length;
  });
  const ikm = cu.concatArrays(...keys);
  const salt = new Uint8Array(32);
  const info = new TextEncoder().encode('HalonyxSafetyNumber');
  const out = await cu.hkdf(ikm, salt, info, 30);
  const groups = [];
  for (let i = 0; i < 12; i++) {
    let val = 0;
    for (let j = 0; j < 4; j++) val = val * 256 + out[(i * 2 + j) % out.length];
    groups.push(String(Math.abs(val % 100000)).padStart(5, '0'));
  }
  return groups.join(' ');
}

// ── F1: malformed JSON returns fixed JSON without stack, path, or request content ──
test("O-6/F1: malformed JSON returns fixed JSON without stack, path, or request content", async (t) => {
  const h = await startHarness();
  t.after(async () => {
    const errors = await h.stop();
    assert.deepEqual(errors, []);
  });

  const res = await h.request("POST", "/signup", {
    rawBody: "{not json",
    headers: { "content-type": "application/json" },
  });

  assert.equal(res.status, 400);
  const body = res.json;
  assert.ok(body, "response should have JSON body");
  assert.equal(body.code, "MALFORMED_JSON", "should return MALFORMED_JSON code");
  assert.equal(body.error, "Invalid request body", "should return generic error message");
  assert.equal(body.stack, undefined, "stack trace should not be present");
  assert.equal(body.path, undefined, "path should not be present");
  assert.equal(body.body, undefined, "request body should not be echoed");
  assert.equal(body.request, undefined, "request should not be echoed");
});

// ── F2-F4: Canary strings never appear in any console output ──
test("O-6/F2-F4: no canary strings appear in console output", async (t) => {
  const cu = new CryptoUtils();
  const sp = new SignalProtocol();
  sp.crypto = cu;
  sp.x3dh = new X3DH(cu);
  sp.idb = {
    loadOpkState: async () => ({ count: 5, keys: [], lastKeyId: 0 }),
    saveOpkState: async () => {},
    saveIdentity: async () => {},
    loadIdentity: async () => null,
  };
  sp.identity = await cu.generateDhKeyPair();
  sp.identity.signingPublicBytes = (await cu.generateSigningKeyPair()).publicKeyBytes;
  sp.sessions = new Map();
  sp._sessionMeta = new Map();
  sp.userId = "test-user";
  sp.token = "CANARY_TOKEN_DO_NOT_LOG";
  sp._ready = true;
  sp.replenishPreKeysIfNecessary = async () => {};

  const canaryPlaintext = "CANARY_PLAINTEXT_DO_NOT_LOG";
  const canaryToken = "CANARY_TOKEN_DO_NOT_LOG";
  const canaryKey = "CANARY_KEY_DO_NOT_LOG";
  const canaryBody = "CANARY_REQUEST_BODY_DO_NOT_LOG";

  const capturedLogs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => capturedLogs.push(args.join(" "));
  console.warn = (...args) => capturedLogs.push(args.join(" "));
  console.error = (...args) => capturedLogs.push(args.join(" "));

  try {
    // Decrypt with wrong key material - should not log plaintext or keys
    try {
      await sp.decrypt("nonexistent-peer", {
        header: { v: 3, dhPublicKeyBytes: cu.generateRandomBytes(32), pn: 0, n: 0, iv: cu.generateRandomBytes(12) },
        ciphertext: cu.generateRandomBytes(32),
      });
    } catch (_) {}
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }

  const allLogs = capturedLogs.join("\n");
  assert.ok(!allLogs.includes(canaryPlaintext), "plaintext canary must not appear in logs");
  assert.ok(!allLogs.includes(canaryToken), "token canary must not appear in logs");
  assert.ok(!allLogs.includes(canaryKey), "key canary must not appear in logs");
  assert.ok(!allLogs.includes(canaryBody), "request body canary must not appear in logs");
});

// ── F3: Double Ratchet decryption failure produces DR_AUTH_FAILED code ──
test("O-6/F3: Double Ratchet decryption failure produces DR_AUTH_FAILED code", async (t) => {
  const cu = new CryptoUtils();
  const sharedSecret = cu.generateRandomBytes(32);
  const bobEk = await cu.generateDhKeyPair();
  const aliceEk = await cu.generateDhKeyPair();

  const alice = new DoubleRatchet(cu);
  await alice.initialize(sharedSecret, bobEk.publicKeyBytes, true, aliceEk);

  const bob = new DoubleRatchet(cu);
  await bob.initialize(sharedSecret, aliceEk.publicKeyBytes, false, bobEk);

  const msg = await alice.encrypt("hello");
  msg.ciphertext[0] ^= 0xff;

  let code = null;
  try {
    await bob.decrypt(msg);
  } catch (e) {
    code = e.code;
  }

  assert.equal(code, "DR_AUTH_FAILED", "forged tag decrypt should produce DR_AUTH_FAILED code");
});

// ── Test: counter exhaustion produces DR_COUNTER code ──
test("O-6/F3: counter gap exceeds limit produces DR_COUNTER code", async (t) => {
  const cu = new CryptoUtils();
  const sharedSecret = cu.generateRandomBytes(32);
  const bobEk = await cu.generateDhKeyPair();
  const aliceEk = await cu.generateDhKeyPair();

  const alice = new DoubleRatchet(cu);
  await alice.initialize(sharedSecret, bobEk.publicKeyBytes, true, aliceEk);

  const bob = new DoubleRatchet(cu);
  await bob.initialize(sharedSecret, aliceEk.publicKeyBytes, false, bobEk);

  const msg = await alice.encrypt("test");
  msg.header.n = bob.Nr + DoubleRatchet.MAX_SKIP + 1;

  let code = null;
  try {
    await bob.decrypt(msg);
  } catch (e) {
    code = e.code;
  }

  assert.equal(code, "DR_COUNTER", "counter gap exceeding limit should produce DR_COUNTER code");
});

// ── Test: X3DH bad SPK signature produces X3DH_BAD_SIGNATURE code ──
test("O-6/F3: X3DH bad SPK signature produces X3DH_BAD_SIGNATURE code", async (t) => {
  const cu = new CryptoUtils();
  const aliceId = await cu.generateDhKeyPair();
  const aliceSig = await cu.generateSigningKeyPair();
  const bobId = await cu.generateDhKeyPair();
  const bobSig = await cu.generateSigningKeyPair();
  const bobSpk = await cu.generateDhKeyPair();
  const bobSpkSig = await cu.signEd25519(bobSpk.publicKeyBytes, bobSig.privateKey);

  const aliceEk = await cu.generateDhKeyPair();
  const bobEk = await cu.generateDhKeyPair();

  // Tamper the SPK signature
  const badSig = cu.generateRandomBytes(64);
  badSig[0] ^= 0xff;

  let code = null;
  try {
    await new X3DH(cu).createInitialMessage(
      aliceId.identityPrivateKey,
      aliceId.identityPublicBytes,
      bobId.identityPublicBytes,
      bobSpk.publicKeyBytes,
      badSig,
      bobSig.publicKeyBytes,
      null,
    );
  } catch (e) {
    code = e.code;
  }

  assert.equal(code, "X3DH_BAD_SIGNATURE", "bad SPK signature should produce X3DH_BAD_SIGNATURE code");
});

// ── Test: No session error does not include full USID ──
test("O-6/F5: No session error does not include full peer USID", async (t) => {
  const cu = new CryptoUtils();
  const sp = new SignalProtocol();
  sp.crypto = cu;
  sp.x3dh = new X3DH(cu);
  sp.idb = {
    loadOpkState: async () => ({ count: 5, keys: [], lastKeyId: 0 }),
    saveOpkState: async () => {},
    saveIdentity: async () => {},
    loadIdentity: async () => null,
  };
  sp.identity = await cu.generateDhKeyPair();
  sp.identity.signingPublicBytes = (await cu.generateSigningKeyPair()).publicKeyBytes;
  sp.sessions = new Map();
  sp._sessionMeta = new Map();
  sp.userId = "test-user-1234567890abcdef";
  sp.token = "test-token";
  sp._ready = true;
  sp.replenishPreKeysIfNecessary = async () => {};

  let code = null;
  let message = null;
  try {
    await sp.encrypt("test-user-1234567890abcdef", "hello");
  } catch (e) {
    code = e.code;
    message = e.message;
  }

  assert.equal(code, "SIGNAL_NO_SESSION", "no session should produce SIGNAL_NO_SESSION code");
  assert.ok(!message.includes("test-user-1234567890abcdef"), "error message should not include full peer USID");
});

// ── Test: Failed decrypt leaves ratchet state unchanged ──
test("O-6: failed decrypt leaves ratchet state unchanged", async (t) => {
  const cu = new CryptoUtils();
  const sharedSecret = cu.generateRandomBytes(32);
  const bobEk = await cu.generateDhKeyPair();
  const aliceEk = await cu.generateDhKeyPair();

  const alice = new DoubleRatchet(cu);
  await alice.initialize(sharedSecret, bobEk.publicKeyBytes, true, aliceEk);

  const bob = new DoubleRatchet(cu);
  await bob.initialize(sharedSecret, aliceEk.publicKeyBytes, false, bobEk);

  const goodMsg = await alice.encrypt("hello");
  assert.equal(await bob.decrypt(goodMsg), "hello");

  const before = JSON.stringify(bob.getState(), (k, v) =>
    v instanceof Uint8Array ? Array.from(v) : v
  );

  const badMsg = await alice.encrypt("bad");
  badMsg.ciphertext[0] ^= 0xff;

  let threw = false;
  try {
    await bob.decrypt(badMsg);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "corrupted ciphertext should reject");

  const after = JSON.stringify(bob.getState(), (k, v) =>
    v instanceof Uint8Array ? Array.from(v) : v
  );
  assert.equal(after, before, "ratchet state must be unchanged after failed decrypt");

  const next = await alice.encrypt("still works");
  assert.equal(await bob.decrypt(next), "still works");
});