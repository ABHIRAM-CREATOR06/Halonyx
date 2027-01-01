const test = require("node:test");
const assert = require("node:assert/strict");
const CryptoUtils = require("../protocol/crypto_utils");
const DoubleRatchet = require("../protocol/double_ratchet");

globalThis.crypto = globalThis.crypto || require("node:crypto").webcrypto;
globalThis.btoa ||= value => Buffer.from(value, 'binary').toString('base64');
globalThis.atob ||= value => Buffer.from(value, 'base64').toString('binary');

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

// ── Test 1: Changing any one of the four bound keys fails decryption ──
test("DR-37: changing any one of the four bound keys fails decryption", async (t) => {
  const { alice, bob, cu, aliceId, aliceSig, bobId, bobSig, secret, aliceEk, bobEk } =
    await makeRatchetPairWithKeys();

  const msg = await alice.encrypt("hello");
  assert.equal(await bob.decrypt(msg), "hello", "baseline decrypt must succeed");

  // Tamper: different Bob identity key
  const bobId2 = await cu.generateDhKeyPair();
  const bob2 = new DoubleRatchet(cu);
  await bob2.initialize(
    secret, aliceEk.publicKeyBytes, false, bobEk,
    bobId2.publicKeyBytes, bobSig.publicKeyBytes,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
  );
  let decrypted = false;
  try {
    await bob2.decrypt(msg);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "decrypt with wrong Bob identity key must fail");

  // Tamper: different Bob signing key
  const bobSig2 = await cu.generateSigningKeyPair();
  const bob3 = new DoubleRatchet(cu);
  await bob3.initialize(
    secret, aliceEk.publicKeyBytes, false, bobEk,
    bobId.publicKeyBytes, bobSig2.publicKeyBytes,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
  );
  decrypted = false;
  try {
    await bob3.decrypt(msg);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "decrypt with wrong Bob signing key must fail");

  // Tamper: different Alice identity key
  const aliceId2 = await cu.generateDhKeyPair();
  const alice2 = new DoubleRatchet(cu);
  await alice2.initialize(
    secret, bobEk.publicKeyBytes, true, aliceEk,
    aliceId2.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes,
  );
  const msg2 = await alice2.encrypt("hello2");
  decrypted = false;
  try {
    await bob.decrypt(msg2);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "decrypt with wrong Alice identity key must fail");

  // Tamper: different Alice signing key
  const aliceSig2 = await cu.generateSigningKeyPair();
  const alice3 = new DoubleRatchet(cu);
  await alice3.initialize(
    secret, bobEk.publicKeyBytes, true, aliceEk,
    aliceId.publicKeyBytes, aliceSig2.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes,
  );
  const msg3 = await alice3.encrypt("hello3");
  decrypted = false;
  try {
    await bob.decrypt(msg3);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "decrypt with wrong Alice signing key must fail");
});

test("DR-37: changing any one of the four bound keys changes the safety number", async (t) => {
  const cu = new CryptoUtils();
  const aliceId = await cu.generateDhKeyPair();
  const aliceSig = await cu.generateSigningKeyPair();
  const bobId = await cu.generateDhKeyPair();
  const bobSig = await cu.generateSigningKeyPair();

  const snBaseline = await computeSafetyNumberWithKeys(cu,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes);

  // Change Bob identity key
  const bobId2 = await cu.generateDhKeyPair();
  const snChanged1 = await computeSafetyNumberWithKeys(cu,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId2.publicKeyBytes, bobSig.publicKeyBytes);
  assert.notEqual(snBaseline, snChanged1, "changing Bob identity key must change safety number");

  // Change Bob signing key
  const bobSig2 = await cu.generateSigningKeyPair();
  const snChanged2 = await computeSafetyNumberWithKeys(cu,
    aliceId.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId.publicKeyBytes, bobSig2.publicKeyBytes);
  assert.notEqual(snBaseline, snChanged2, "changing Bob signing key must change safety number");

  // Change Alice identity key
  const aliceId2 = await cu.generateDhKeyPair();
  const snChanged3 = await computeSafetyNumberWithKeys(cu,
    aliceId2.publicKeyBytes, aliceSig.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes);
  assert.notEqual(snBaseline, snChanged3, "changing Alice identity key must change safety number");

  // Change Alice signing key
  const aliceSig2 = await cu.generateSigningKeyPair();
  const snChanged4 = await computeSafetyNumberWithKeys(cu,
    aliceId.publicKeyBytes, aliceSig2.publicKeyBytes,
    bobId.publicKeyBytes, bobSig.publicKeyBytes);
  assert.notEqual(snBaseline, snChanged4, "changing Alice signing key must change safety number");
});

// ── Test 2: Saved and restored sessions keep the same AD ──
test("DR-37: saved and restored sessions keep the same AD", async (t) => {
  const { alice, bob } = await makeRatchetPairWithKeys();

  const msg = await alice.encrypt("persist test");
  assert.equal(await bob.decrypt(msg), "persist test");

  // Save and restore Bob's state
  const state = bob.getState();
  const bobRestored = new DoubleRatchet(bob.crypto);
  bobRestored.restoreState(state);

  const msg2 = await alice.encrypt("after restore");
  assert.equal(await bobRestored.decrypt(msg2), "after restore", "decrypt after restore must work");
});

// ── Test 3: Out-of-order and skipped messages still decrypt ──
test("DR-37: out-of-order and skipped messages still decrypt with identity binding", async (t) => {
  const { alice, bob } = await makeRatchetPairWithKeys();

  const msgs = [];
  for (let i = 0; i < 5; i++) msgs.push(await alice.encrypt(`msg${i}`));

  // Out of order
  assert.equal(await bob.decrypt(msgs[4]), "msg4");
  assert.equal(await bob.decrypt(msgs[1]), "msg1");
  assert.equal(await bob.decrypt(msgs[0]), "msg0");
  assert.equal(await bob.decrypt(msgs[3]), "msg3");
  assert.equal(await bob.decrypt(msgs[2]), "msg2");
});

// ── Test 4: Failed decrypt leaves ratchet state unchanged ──
test("DR-37: failed decrypt leaves ratchet state unchanged", async (t) => {
  const { alice, bob } = await makeRatchetPairWithKeys();

  const msg = await alice.encrypt("tamper test");
  const before = JSON.stringify(bob.getState(), (k, v) => v instanceof Uint8Array ? Array.from(v) : v);

  // Tamper ciphertext
  msg.ciphertext[0] ^= 0x01;
  let decrypted = false;
  try {
    await bob.decrypt(msg);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "tampered ciphertext must fail decryption");

  const after = JSON.stringify(bob.getState(), (k, v) => v instanceof Uint8Array ? Array.from(v) : v);
  assert.equal(after, before, "ratchet state must be unchanged after failed decrypt");

  // Valid message still works after failed attempt
  const msg2 = await alice.encrypt("still works");
  assert.equal(await bob.decrypt(msg2), "still works");
});

// ── Test 5: Version 2 message is rejected ──
test("DR-37: version 2 message is rejected", async (t) => {
  const { alice, bob } = await makeRatchetPairWithKeys();

  const msg = await alice.encrypt("version test");
  // Force header version to 2 (old)
  msg.header.v = 2;

  let decrypted = false;
  try {
    await bob.decrypt(msg);
    decrypted = true;
  } catch (e) {
    decrypted = false;
  }
  assert.ok(!decrypted, "version 2 message must be rejected");
});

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
