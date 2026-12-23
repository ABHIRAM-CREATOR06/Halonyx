const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
globalThis.crypto = webcrypto;
globalThis.btoa ||= value => Buffer.from(value, 'binary').toString('base64');
globalThis.atob ||= value => Buffer.from(value, 'base64').toString('binary');
const CryptoUtils = require('../protocol/crypto_utils');
const DoubleRatchet = require('../protocol/double_ratchet');
globalThis.CryptoUtils = CryptoUtils;
globalThis.X3DH = require('../protocol/x3dh');
globalThis.IDBKeyStore = class { async saveSession() {} };
const SignalProtocol = require('../protocol/signal_protocol');

test('SignalProtocol wire header survives JSON serialization and decrypts', async t => {
  try { await webcrypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']); }
  catch { return t.skip('Node WebCrypto in this environment does not support X25519'); }
  const cu = new CryptoUtils(), secret = webcrypto.getRandomValues(new Uint8Array(32)), bkp = await cu.generateDhKeyPair();
  const aliceRatchet = new DoubleRatchet(cu), bobRatchet = new DoubleRatchet(cu);
  await aliceRatchet.initialize(secret, bkp.publicKeyBytes, true);
  await bobRatchet.initialize(secret, aliceRatchet.dhPublicKeyBytes, false, bkp);
  const alice = new SignalProtocol(), bob = new SignalProtocol();
  alice.sessions.set('bob', aliceRatchet); bob.sessions.set('alice', bobRatchet);
  const encoded = await alice.encrypt('bob', 'wire round trip');
  const decoded = JSON.parse(JSON.stringify(encoded));
  assert.deepEqual(Object.keys(decoded.header).sort(), ['dhPublicKeyBytes', 'iv', 'n', 'pn', 'v']);
  assert.equal(await bob.decrypt('alice', decoded), 'wire round trip');
});

test('SignalProtocol rejects absent or malformed version and counters', async () => {
  const sp = new SignalProtocol(); sp.sessions.set('peer', new DoubleRatchet(new CryptoUtils()));
  for (const header of [
    { dhPublicKeyBytes: '', iv: '', n: 0, pn: 0 },
    { v: 2, dhPublicKeyBytes: '', iv: '', n: -1, pn: 0 },
    { v: 2, dhPublicKeyBytes: '', iv: '', n: 0, pn: 1.5 },
  ]) await assert.rejects(() => sp.decrypt('peer', { header, ciphertext: '' }), /Malformed/);
});
