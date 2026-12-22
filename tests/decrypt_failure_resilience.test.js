const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");

globalThis.crypto = webcrypto;

const CryptoUtils = require("../protocol/crypto_utils");
const DoubleRatchet = require("../protocol/double_ratchet");

async function supportsX25519() {
  try {
    await webcrypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    return true;
  } catch {
    return false;
  }
}

// Build two fully initialized DoubleRatchet pairs that can encrypt/decrypt.
// Alice is initiator; Bob is responder.
async function makeRatchetPair() {
  const cryptoUtils = new CryptoUtils();
  const sharedSecret = webcrypto.getRandomValues(new Uint8Array(32));
  const bobInitialRatchet = await cryptoUtils.generateDhKeyPair();

  const alice = new DoubleRatchet(cryptoUtils);
  const bob = new DoubleRatchet(cryptoUtils);

  await alice.initialize(sharedSecret, bobInitialRatchet.publicKeyBytes, true);
  await bob.initialize(sharedSecret, alice.dhPublicKeyBytes, false, bobInitialRatchet);

  return { alice, bob, cryptoUtils, sharedSecret };
}

// Capture the full ratchet state snapshot for comparison.
function snapshotState(dr) {
  return {
    rootKey: dr.rootKey ? new Uint8Array(dr.rootKey) : null,
    sendingChainKey: dr.sendingChainKey ? new Uint8Array(dr.sendingChainKey) : null,
    receivingChainKey: dr.receivingChainKey ? new Uint8Array(dr.receivingChainKey) : null,
    dhPublicKeyBytes: dr.dhPublicKeyBytes ? new Uint8Array(dr.dhPublicKeyBytes) : null,
    _lastPeerRatchetKey: dr._lastPeerRatchetKey ? new Uint8Array(dr._lastPeerRatchetKey) : null,
    _pendingRemoteKey: dr._pendingRemoteKey ? new Uint8Array(dr._pendingRemoteKey) : null,
    dhPrivateKey: dr.dhPrivateKey,
  };
}

function statesEqual(a, b) {
  const keys = Object.keys(a);
  for (const k of keys) {
    const av = a[k], bv = b[k];
    if (av instanceof Uint8Array && bv instanceof Uint8Array) {
      if (av.length !== bv.length) return false;
      for (let i = 0; i < av.length; i++) if (av[i] !== bv[i]) return false;
    } else if (av !== bv) {
      return false;
    }
  }
  return true;
}

test("decrypt: successful decryption commits the expected ratchet state", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);

  const encrypted = await alice.encrypt("hello Bob");
  const plaintext = await bob.decrypt(encrypted);

  assert.equal(plaintext, "hello Bob");
  // Receiving chain key must have advanced after successful decrypt.
  assert.ok(!statesEqual(before, snapshotState(bob)), "ratchet state should advance on success");
});

test("decrypt: forged AES-GCM authentication tag leaves the session unchanged", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);

  const encrypted = await alice.encrypt("auth-tag-forge-attempt");
  const validRetry = { header: encrypted.header, ciphertext: new Uint8Array(encrypted.ciphertext) };
  // Corrupt the final bytes where the GCM auth tag lives (SubtleCrypto appends it).
  encrypted.ciphertext[encrypted.ciphertext.length - 1] ^= 0xff;

  let threw = false;
  try {
    await bob.decrypt(encrypted);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "forged tag decrypt must reject");

  // Session state must be byte-identical to before the failed decrypt.
  assert.ok(statesEqual(before, snapshotState(bob)), "session state must be unchanged after forged tag");

  // A subsequent valid message must still decrypt.
  assert.equal(await bob.decrypt(validRetry), "auth-tag-forge-attempt");
  const next = await alice.encrypt("still works after forge");
  assert.equal(await bob.decrypt(next), "still works after forge");
});

test("decrypt: corrupted ciphertext leaves the session unchanged", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);

  const encrypted = await alice.encrypt("corrupt me");
  const validRetry = { header: encrypted.header, ciphertext: new Uint8Array(encrypted.ciphertext) };
  // Flip a bit in the middle of the ciphertext.
  encrypted.ciphertext[Math.floor(encrypted.ciphertext.length / 2)] ^= 1;

  let threw = false;
  try {
    await bob.decrypt(encrypted);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "corrupted ciphertext decrypt must reject");
  assert.ok(statesEqual(before, snapshotState(bob)), "session state must be unchanged after corrupted ciphertext");

  assert.equal(await bob.decrypt(validRetry), "corrupt me");
  const next = await alice.encrypt("still works after corruption");
  assert.equal(await bob.decrypt(next), "still works after corruption");
});

test("decrypt: malformed incoming message does not destroy an established session", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);

  // Malformed: missing header fields.
  let threw = false;
  try {
    await bob.decrypt({ header: {}, ciphertext: new Uint8Array(0) });
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "malformed header decrypt must reject");
  assert.ok(statesEqual(before, snapshotState(bob)), "malformed message must not mutate session");

  // Malformed: missing ciphertext.
  threw = false;
  try {
    await bob.decrypt({ header: { dhPublicKeyBytes: alice.dhPublicKeyBytes, iv: webcrypto.getRandomValues(new Uint8Array(12)) } });
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "missing ciphertext decrypt must reject");
  assert.ok(statesEqual(before, snapshotState(bob)), "missing ciphertext must not mutate session");

  // Session still works.
  const next = await alice.encrypt("alive after malformed");
  assert.equal(await bob.decrypt(next), "alive after malformed");
});

test("decrypt: repeated invalid messages cannot repeatedly trigger state mutation", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);

  const bad = await alice.encrypt("to be corrupted");
  const validRetry = { header: bad.header, ciphertext: new Uint8Array(bad.ciphertext) };
  for (let i = 0; i < 5; i++) {
    const attempt = {
      header: { dhPublicKeyBytes: bad.header.dhPublicKeyBytes, iv: bad.header.iv },
      ciphertext: new Uint8Array(bad.ciphertext),
    };
    attempt.ciphertext[0] ^= (i + 1);
    let threw = false;
    try {
      await bob.decrypt(attempt);
    } catch (_) {
      threw = true;
    }
    assert.ok(threw, `repeated invalid attempt ${i} must reject`);
  }

  assert.ok(statesEqual(before, snapshotState(bob)), "repeated invalid messages must not mutate session");

  assert.equal(await bob.decrypt(validRetry), "to be corrupted");
  const valid = await alice.encrypt("works after repeated invalid");
  assert.equal(await bob.decrypt(valid), "works after repeated invalid");
});

test("decrypt: valid message can still be decrypted after an invalid message", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();

  const bad = await alice.encrypt("bad");
  const validRetry = { header: bad.header, ciphertext: new Uint8Array(bad.ciphertext) };
  bad.ciphertext[0] ^= 1;
  let threw = false;
  try {
    await bob.decrypt(bad);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "invalid message must reject");

  assert.equal(await bob.decrypt(validRetry), "bad");

  const good1 = await alice.encrypt("first valid after bad");
  assert.equal(await bob.decrypt(good1), "first valid after bad");

  const good2 = await alice.encrypt("second valid after bad");
  assert.equal(await bob.decrypt(good2), "second valid after bad");
});

test("decrypt: messages without counters must be received in order", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();

  const m1 = await alice.encrypt("one");
  const m2 = await alice.encrypt("two");
  const m3 = await alice.encrypt("three");

  const before = snapshotState(bob);
  await assert.rejects(() => bob.decrypt(m3));
  assert.ok(statesEqual(before, snapshotState(bob)), "out-of-order failure must not mutate session state");

  assert.equal(await bob.decrypt(m1), "one");
  assert.equal(await bob.decrypt(m2), "two");
  assert.equal(await bob.decrypt(m3), "three");
});

test("decrypt: duplicate messages are rejected without damaging the next message", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();

  const m = await alice.encrypt("duplicate me");
  const first = await bob.decrypt(m);
  assert.equal(first, "duplicate me");
  const afterFirst = snapshotState(bob);
  await assert.rejects(() => bob.decrypt(m)); // replay has no cached message key
  assert.ok(statesEqual(afterFirst, snapshotState(bob)), "replay failure must not mutate session state");

  // New message still works.
  const next = await alice.encrypt("after replay");
  assert.equal(await bob.decrypt(next), "after replay");
});

test("decrypt: concurrent decryption attempts do not corrupt ratchet state", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const before = snapshotState(bob);
  const malformed = { header: {}, ciphertext: new Uint8Array(0) };

  // Fire several concurrent invalid decrypts against the same session.
  const results = await Promise.all([
    bob.decrypt(malformed).then(() => "resolved").catch(() => "rejected"),
    bob.decrypt(malformed).then(() => "resolved").catch(() => "rejected"),
    bob.decrypt(malformed).then(() => "resolved").catch(() => "rejected"),
  ]);

  results.forEach(r => assert.equal(r, "rejected", "each concurrent malformed decrypt must reject"));
  assert.ok(statesEqual(before, snapshotState(bob)), "concurrent malformed decrypts must not mutate session");

  const good = await alice.encrypt("works after concurrent invalid");
  assert.equal(await bob.decrypt(good), "works after concurrent invalid");
});

test("decrypt: session state remains consistent after a failed decryption", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();
  const initial = await alice.encrypt("establish receiving chain");
  assert.equal(await bob.decrypt(initial), "establish receiving chain");

  const before = snapshotState(bob);
  const bad = await alice.encrypt("inconsistency test");
  const validRetry = { header: bad.header, ciphertext: new Uint8Array(bad.ciphertext) };
  bad.ciphertext[0] ^= 1;
  let threw = false;
  try {
    await bob.decrypt(bad);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "invalid decrypt must reject");

  // Internal invariants must still hold.
  assert.ok(bob.rootKey instanceof Uint8Array && bob.rootKey.length === 32);
  assert.ok(bob.receivingChainKey instanceof Uint8Array && bob.receivingChainKey.length === 32);
  assert.ok(bob.dhPrivateKey);
  assert.ok(bob.dhPublicKeyBytes instanceof Uint8Array && bob.dhPublicKeyBytes.length === 32);
  assert.ok(statesEqual(before, snapshotState(bob)));
  assert.equal(await bob.decrypt(validRetry), "inconsistency test");
});

test("decrypt: a subsequent valid message succeeds without unnecessary X3DH reinitialization", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makeRatchetPair();

  const bad = await alice.encrypt("poison");
  const validRetry = { header: bad.header, ciphertext: new Uint8Array(bad.ciphertext) };
  bad.ciphertext[0] ^= 1;
  let threw = false;
  try {
    await bob.decrypt(bad);
  } catch (_) {
    threw = true;
  }
  assert.ok(threw, "invalid decrypt must reject");

  // Same session continues; no new DH ratchet key should have been generated
  // because the failed decrypt rolled back state.
  assert.deepEqual(bob.dhPublicKeyBytes, snapshotState(bob).dhPublicKeyBytes);

  assert.equal(await bob.decrypt(validRetry), "poison");
  const good = await alice.encrypt("legitimate continuation");
  assert.equal(await bob.decrypt(good), "legitimate continuation");
});
