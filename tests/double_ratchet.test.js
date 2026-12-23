const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
globalThis.crypto = webcrypto;
globalThis.btoa ||= value => Buffer.from(value, 'binary').toString('base64');
globalThis.atob ||= value => Buffer.from(value, 'base64').toString('binary');
const CryptoUtils = require('../protocol/crypto_utils');
const DoubleRatchet = require('../protocol/double_ratchet');
async function supportsX25519() { try { await webcrypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']); return true; } catch { return false; } }
async function makePair() {
  const cu = new CryptoUtils(), secret = webcrypto.getRandomValues(new Uint8Array(32)), bkp = await cu.generateDhKeyPair();
  const alice = new DoubleRatchet(cu), bob = new DoubleRatchet(cu);
  await alice.initialize(secret, bkp.publicKeyBytes, true); await bob.initialize(secret, alice.dhPublicKeyBytes, false, bkp);
  return { alice, bob };
}
const snapshot = dr => JSON.stringify(dr.getState(), (k, v) => v instanceof Uint8Array ? Array.from(v) : v);

test('messages in one chain can arrive out of order and consumed skipped messages cannot replay', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  const { alice, bob } = await makePair(); const msgs = [];
  for (let i = 0; i < 4; i++) msgs.push(await alice.encrypt(`m${i}`));
  assert.equal(await bob.decrypt(msgs[3]), 'm3'); assert.equal(await bob.decrypt(msgs[1]), 'm1');
  const before = snapshot(bob); await assert.rejects(() => bob.decrypt(msgs[1])); assert.equal(snapshot(bob), before);
  assert.equal(await bob.decrypt(msgs[0]), 'm0'); assert.equal(await bob.decrypt(msgs[2]), 'm2');
});

test('delayed messages from an old chain decrypt after a DH ratchet step', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  const { alice, bob } = await makePair(); const old1 = await alice.encrypt('old1'), old2 = await alice.encrypt('old2');
  assert.equal(await bob.decrypt(old1), 'old1');
  const reply = await bob.encrypt('reply'); assert.equal(await alice.decrypt(reply), 'reply');
  const newer = await alice.encrypt('new chain'); assert.equal(await bob.decrypt(newer), 'new chain');
  assert.equal(await bob.decrypt(old2), 'old2');
});

test('tampered n and pn reject without changing complete state', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  for (const field of ['n', 'pn']) {
    const { alice, bob } = await makePair(); const msg = await alice.encrypt('auth'); msg.header[field]++;
    const before = snapshot(bob); await assert.rejects(() => bob.decrypt(msg)); assert.equal(snapshot(bob), before);
  }
});

test('MAX_SKIP succeeds and MAX_SKIP plus one rejects without mutation', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  for (const gap of [DoubleRatchet.MAX_SKIP, DoubleRatchet.MAX_SKIP + 1]) {
    const { alice, bob } = await makePair(); let target;
    for (let i = 0; i <= gap; i++) target = await alice.encrypt(String(i));
    const before = snapshot(bob);
    if (gap === DoubleRatchet.MAX_SKIP) assert.equal(await bob.decrypt(target), String(gap));
    else { await assert.rejects(() => bob.decrypt(target), /gap exceeds/); assert.equal(snapshot(bob), before); }
  }
});

test('total skipped-key cap evicts oldest and expiry is applied on processing and serialization', async () => {
  const dr = new DoubleRatchet(new CryptoUtils()), dh = new Uint8Array(32), key = new Uint8Array(32);
  const originalNow = Date.now; let now = 10; Date.now = () => now;
  try {
    for (let i = 0; i < DoubleRatchet.MAX_CACHED_SKIPPED_KEYS + 1; i++) dr._cache(dh, i, key);
    assert.equal(dr.skippedKeys.size, DoubleRatchet.MAX_CACHED_SKIPPED_KEYS); assert.equal(dr.skippedKeys.has(dr._keyId(dh, 0)), false);
    now += DoubleRatchet.SKIPPED_KEY_TTL_MS; assert.equal(dr.getState().skippedKeys.length, 0);
  } finally { Date.now = originalNow; }
});

test('getState and restoreState preserve skipped message keys; old states reject', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  const { alice, bob } = await makePair(); const a = await alice.encrypt('a'), b = await alice.encrypt('b');
  assert.equal(await bob.decrypt(b), 'b'); const restored = new DoubleRatchet(bob.crypto); restored.restoreState(bob.getState());
  assert.equal(await restored.decrypt(a), 'a'); assert.throws(() => restored.restoreState({ version: 3 }), /Unsupported/);
});

test('tampered ciphertext leaves state intact', async t => {
  if (!(await supportsX25519())) return t.skip('Node WebCrypto in this environment does not support X25519');
  const { alice, bob } = await makePair(), msg = await alice.encrypt('x'); msg.ciphertext[0] ^= 1;
  const before = snapshot(bob); await assert.rejects(() => bob.decrypt(msg)); assert.equal(snapshot(bob), before);
});
