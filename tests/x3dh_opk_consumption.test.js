const test = require("node:test");
const assert = require("node:assert/strict");
const CryptoUtils = require("../protocol/crypto_utils");
const X3DH = require("../protocol/x3dh");
const SignalProtocol = require("../protocol/signal_protocol");

globalThis.CryptoUtils = CryptoUtils;
globalThis.X3DH = X3DH;
globalThis.IDBKeyStore = class IDBKeyStore {};

test("O-42: rotateSignedPreKeyIfNecessary rotates SPK when interval elapsed", async (t) => {
  const cryptoUtils = new CryptoUtils();
  const x3dh = new X3DH(cryptoUtils);
  const protocol = new SignalProtocol();
  protocol.crypto = cryptoUtils;
  protocol.x3dh = x3dh;
  protocol.idb = {
    loadOpkState: async () => ({ count: 5, keys: [], lastKeyId: 0 }),
    saveOpkState: async () => {},
    saveIdentity: async () => {},
    loadIdentity: async () => protocol.identity,
  };
  protocol.identity = await x3dh.generateKeyBundle();
  protocol.sessions = new Map();
  bobProtocol.sessions = new Map();
  bobProtocol._sessionMeta = new Map();
  bobProtocol.userId = "bob";
  bobProtocol.token = "token-bob";
  bobProtocol._ready = true;
  bobProtocol.replenishPreKeysIfNecessary = async () => {};

  const originalSPK = protocol.identity.signedPreKeyPublicBytes;

  protocol.identity.signedPreKeyRotationAt = 0;

  await protocol.rotateSignedPreKeyIfNecessary();

  const newSPK = protocol.identity.signedPreKeyPublicBytes;
  assert.notEqual(newSPK, originalSPK, "SPK should have been rotated");
  assert.ok(protocol.identity.signedPreKeyRotationAt > 0, "Rotation timestamp should be set");
});

test("O-42: rotateSignedPreKeyIfNecessary does not rotate when within interval", async (t) => {
  const cryptoUtils = new CryptoUtils();
  const x3dh = new X3DH(cryptoUtils);
  const protocol = new SignalProtocol();
  protocol.crypto = cryptoUtils;
  protocol.x3dh = x3dh;
  protocol.idb = {
    loadOpkState: async () => ({ count: 5, keys: [], lastKeyId: 0 }),
    saveOpkState: async () => {},
    saveIdentity: async () => {},
    loadIdentity: async () => protocol.identity,
  };
  protocol.identity = await x3dh.generateKeyBundle();

  const originalSPK = protocol.identity.signedPreKeyPublicBytes;

  protocol.identity.signedPreKeyRotationAt = Date.now();

  const result = await protocol.rotateSignedPreKeyIfNecessary();
  assert.equal(result, false, "Rotation should not occur within interval");

  const newSPK = protocol.identity.signedPreKeyPublicBytes;
  assert.equal(newSPK, originalSPK, "SPK should not have rotated");
});

test("O-42: OPK is consumed when acceptSession succeeds", async (t) => {
  const cryptoUtils = new CryptoUtils();
  const x3dh = new X3DH(cryptoUtils);

  const aliceBundle = await x3dh.generateKeyBundle();
  const bobBundle = await x3dh.generateKeyBundle();

  const bobOpk = await cryptoUtils.generateDhKeyPair();
  let bobOpkState = { count: 1, keys: [{ id: 1, privateKey: bobOpk.privateKey }] };

  const bobProtocol = new SignalProtocol();
  bobProtocol.crypto = cryptoUtils;
  bobProtocol.x3dh = x3dh;
  bobProtocol.idb = {
    loadOpkState: async () => bobOpkState,
    saveOpkState: async (state) => { bobOpkState = state; },
    saveSession: async () => {},
    loadSession: async () => undefined,
    saveIdentity: async () => {},
    loadIdentity: async () => bobProtocol.identity,
  };
  bobProtocol.identity = bobBundle;
  bobProtocol.sessions = new Map();
  bobProtocol._sessionMeta = new Map();
  bobProtocol.userId = "bob";
  bobProtocol.token = "token-bob";
  bobProtocol._ready = true;
  bobProtocol.replenishPreKeysIfNecessary = async () => {};

  const bobOpkCountBefore = bobOpkState.keys.length;

  const initMessage = await x3dh.createInitialMessage(
    aliceBundle.identityPrivateKey,
    aliceBundle.identityPublicBytes,
    bobBundle.identityPublicBytes,
    bobBundle.signedPreKeyPublicBytes,
    bobBundle.signedPreKeySignature,
    bobBundle.signingPublicBytes,
    bobOpk.publicKeyBytes,
  );

  const initMsg = {
    type: "x3dh_init",
    senderIdentityPublic: cryptoUtils.bufferToBase64(aliceBundle.identityPublicBytes),
    senderSigningPublic: cryptoUtils.bufferToBase64(aliceBundle.signingPublicBytes),
    senderSpkPublic: cryptoUtils.bufferToBase64(aliceBundle.signedPreKeyPublicBytes),
    senderSpkSignature: cryptoUtils.bufferToBase64(aliceBundle.signedPreKeySignature),
    ephemeralPublic: cryptoUtils.bufferToBase64(initMessage.ephemeralPublicBytes),
    ratchetPublic: cryptoUtils.bufferToBase64(initMessage.ephemeralPublicBytes),
    opkId: initMessage.usedOpk ? 1 : null,
  };

  const accepted = await bobProtocol.acceptSession("alice", initMsg);
  assert.equal(accepted.status, "accepted");

  const opkStateAfter = await bobProtocol.idb.loadOpkState();
  assert.equal(opkStateAfter.count, bobOpkCountBefore - 1, "OPK count should decrease by 1 after successful handshake. Before: " + bobOpkCountBefore + ", After: " + opkStateAfter.count);

  assert.ok(
    !opkStateAfter.keys.some((k) => k.id === bobOpkState.keys[0].id),
    "OPK key should be removed after successful handshake"
  );
});
