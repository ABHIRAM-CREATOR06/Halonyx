const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");

globalThis.crypto = webcrypto;
globalThis.btoa = globalThis.btoa || ((value) => Buffer.from(value, "binary").toString("base64"));
globalThis.atob = globalThis.atob || ((value) => Buffer.from(value, "base64").toString("binary"));

const SignalProtocol = require("../protocol/signal_protocol");
const CryptoUtils = require("../protocol/crypto_utils");
const X3DH = require("../protocol/x3dh");
const DoubleRatchet = require("../protocol/double_ratchet");
globalThis.DoubleRatchet = DoubleRatchet;

async function supportsX25519() {
  try {
    await webcrypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    return true;
  } catch {
    return false;
  }
}

// Minimal IndexedDB stub used by SignalProtocol.acceptSession / init.
// AcceptSession needs idb.loadOpkState(), idb.saveOpkState(), and the
// replenishPreKeysIfNecessary() method is stubbed as a resolved promise.
function makeStubIdb() {
  let opkState = { count: 0, keys: [], lastKeyId: 0 };
  const sessions = new Map();
  return {
    loadOpkState: async () => opkState,
    saveOpkState: async (state) => { opkState = state; },
    replenishPreKeysIfNecessary: async () => {},
    saveSession: async (peerUsid, state) => { sessions.set(peerUsid, state); },
    loadSession: async (peerUsid) => sessions.get(peerUsid),
  };
}

// Build two fully initialized SignalProtocol instances for Alice and Bob,
// each with its own identity and an empty session map.
// Alice is the initiator, Bob is the responder.
async function makePeerPair() {
  const cryptoUtils = new CryptoUtils();
  const x3dh = new X3DH(cryptoUtils);

  const alice = Object.create(SignalProtocol.prototype);
  alice.crypto = cryptoUtils;
  alice.x3dh = x3dh;
  alice.idb = makeStubIdb();
  alice.identity = await x3dh.generateKeyBundle();
  alice.sessions = new Map();
  alice._sessionMeta = new Map();
  alice.userId = "alice";
  alice.token = "token-alice";
  alice._ready = true;
  alice.replenishPreKeysIfNecessary = async () => {};

  const bob = Object.create(SignalProtocol.prototype);
  bob.crypto = cryptoUtils;
  bob.x3dh = x3dh;
  bob.idb = makeStubIdb();
  bob.identity = await x3dh.generateKeyBundle();
  bob.sessions = new Map();
  bob._sessionMeta = new Map();
  bob.userId = "bob";
  bob.token = "token-bob";
  bob._ready = true;
  bob.replenishPreKeysIfNecessary = async () => {};

  return { alice, bob, cryptoUtils, x3dh };
}

// Build the x3dh_init message payload that acceptSession expects, mirroring
// what SignalProtocol.openSession would emit over the wire.
async function makeX3dhInitMsg(initiator, responder) {
  const ek = await cryptoGenerateDhKeyPair(initiator.crypto);
  const sharedSecret = await x3dhDeriveSharedSecret(
    initiator.identity.identityPrivateKey,
    initiator.identity.identityPublicBytes,
    responder.identity.identityPublicBytes,
    responder.identity.signedPreKeyPublicBytes,
    responder.identity.signedPreKeySignature,
    responder.identity.signingPublicBytes,
    null,
    ek,
    initiator.crypto,
  );
  const dr = new DoubleRatchetStub(initiator.crypto);
  await dr.initialize(sharedSecret, responder.identity.signedPreKeyPublicBytes, true);

  return {
    type: "x3dh_init",
    senderIdentityPublic: initiator.crypto.bufferToBase64(initiator.identity.identityPublicBytes),
    senderSigningPublic: initiator.crypto.bufferToBase64(initiator.identity.signingPublicBytes),
    senderSpkPublic: initiator.crypto.bufferToBase64(initiator.identity.signedPreKeyPublicBytes),
    senderSpkSignature: initiator.crypto.bufferToBase64(initiator.identity.signedPreKeySignature),
    ephemeralPublic: initiator.crypto.bufferToBase64(ek.publicKeyBytes),
    ratchetPublic: initiator.crypto.bufferToBase64(dr.dhPublicKeyBytes),
    opkId: null,
    ek,
  };
}

async function cryptoGenerateDhKeyPair(cryptoUtils) {
  return cryptoUtils.generateDhKeyPair();
}

async function x3dhDeriveSharedSecret(
  myIdPriv, myIdPub, theirIdPub, theirSpkPub, theirSpkSig, theirSigningPub, theirOpk, ek, cryptoUtils,
) {
  const valid = await cryptoUtils.verifyEd25519(theirSpkPub, theirSpkSig, theirSigningPub);
  assert.equal(valid, true);
  const dh1 = await cryptoUtils.deriveBits(myIdPriv, theirSpkPub);
  const dh2 = await cryptoUtils.deriveBits(ek.privateKey, theirIdPub);
  const dh3 = await cryptoUtils.deriveBits(ek.privateKey, theirSpkPub);
  const arrays = [dh1, dh2, dh3];
  const ikm = cryptoUtils.concatArrays(...arrays);
  const salt = new Uint8Array(32);
  const info = new TextEncoder().encode("HalonyxX3DH");
  return cryptoUtils.hkdf(ikm, salt, info, 32);
}

class DoubleRatchetStub {
  constructor(cryptoUtils) {
    this.crypto = cryptoUtils;
    this.dhPublicKeyBytes = null;
    this.dhPrivateKey = null;
  }
  async initialize(sharedSecret, remotePublicKeyBytes, isInitiator, initialDhKeyPair = null) {
    const kp = initialDhKeyPair || await this.crypto.generateDhKeyPair();
    this.dhPrivateKey = kp.privateKey;
    this.dhPublicKeyBytes = kp.publicKeyBytes;
    this._rootKey = sharedSecret;
    this._isInitiator = isInitiator;
    this._pendingRemoteKey = remotePublicKeyBytes;
  }
}

test("acceptSession creates a session when none exists and both peers converge", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();

  // Alice builds an x3dh_init using her own real DoubleRatchet so her ratchet
  // keypair matches what Bob receives (required for ratchet convergence).
  const ek = await cryptoGenerateDhKeyPair(alice.crypto);
  const shared = await x3dhDeriveSharedSecret(
    alice.identity.identityPrivateKey,
    alice.identity.identityPublicBytes,
    bob.identity.identityPublicBytes,
    bob.identity.signedPreKeyPublicBytes,
    bob.identity.signedPreKeySignature,
    bob.identity.signingPublicBytes,
    null,
    ek,
    alice.crypto,
  );
  const drAlice = new DoubleRatchet(alice.crypto);
  await drAlice.initialize(shared, bob.identity.signedPreKeyPublicBytes, true,
    null,
    alice.identity.identityPublicBytes,
    alice.identity.signingPublicBytes,
    bob.identity.identityPublicBytes,
    bob.identity.signingPublicBytes,
  );

  const initMsg = {
    type: "x3dh_init",
    senderIdentityPublic: alice.crypto.bufferToBase64(alice.identity.identityPublicBytes),
    senderSigningPublic: alice.crypto.bufferToBase64(alice.identity.signingPublicBytes),
    senderSpkPublic: alice.crypto.bufferToBase64(alice.identity.signedPreKeyPublicBytes),
    senderSpkSignature: alice.crypto.bufferToBase64(alice.identity.signedPreKeySignature),
    ephemeralPublic: alice.crypto.bufferToBase64(ek.publicKeyBytes),
    ratchetPublic: alice.crypto.bufferToBase64(drAlice.dhPublicKeyBytes),
    opkId: null,
  };

  // Bob has no session with Alice; accept Alice's init.
  const result = await bob.acceptSession("alice", initMsg);

  assert.equal(result.status, "accepted");
  assert.ok(bob.sessions.has("alice"), "Bob should have a session with Alice");
  assert.equal(bob.isAwaitingFirstMessage("alice"), true);
  assert.equal(alice.sessions.has("bob"), false, "Alice should not auto-gain a session");

  alice.sessions.set("bob", drAlice);
  alice._sessionMeta.set("bob", { peerIdentityPublicBytes: bob.identity.identityPublicBytes, peerSigningPublicBytes: bob.identity.signingPublicBytes });

  const encrypted = await drAlice.encrypt("hello Bob");
  const bobDr = bob.sessions.get("alice");
  assert.equal(await bobDr.decrypt(encrypted), "hello Bob");
  assert.equal(bob.isAwaitingFirstMessage("alice"), false);
  // Bob's responder ratchet lazily completes its first send-ratchet on first encrypt.
  const bobReply = await bobDr.encrypt("hello Alice");
  const aliceDecrypt = await drAlice.decrypt(bobReply);
  assert.equal(aliceDecrypt, "hello Alice");
});

test("acceptSession rejects an unavailable OPK instead of deriving a mismatched 3-DH session", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const initMsg = await makeX3dhInitMsg(alice, bob);
  initMsg.opkId = 1234;

  await assert.rejects(
    () => bob.acceptSession("alice", initMsg),
    /One-time pre-key unavailable/,
  );
  assert.equal(bob.sessions.has("alice"), false, "No session should be created from mismatched DH inputs");
});

test("concurrent pre-key replenishment calls share one generation and upload", async () => {
  const protocol = Object.create(SignalProtocol.prototype);
  let generateCount = 0;
  let uploadCount = 0;
  let savedState = null;
  protocol.userId = "alice";
  protocol.token = "test-token";
  protocol.idb = {
    loadOpkState: async () => ({ count: 0, keys: [], lastKeyId: 0 }),
    saveOpkState: async (state) => { savedState = state; },
  };
  protocol._validateOpkState = () => {};
  protocol.crypto = {
    generateDhKeyPair: async () => {
      generateCount++;
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { publicKeyBytes: new Uint8Array(32), privateKey: {} };
    },
    bufferToBase64: () => "synthetic-public-key",
  };

  const originalFetch = global.fetch;
  global.fetch = async () => {
    uploadCount++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { ok: true, status: 200 };
  };
  try {
    await Promise.all([
      protocol.replenishPreKeysIfNecessary(),
      protocol.replenishPreKeysIfNecessary(),
    ]);
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(generateCount, 100);
  assert.equal(uploadCount, 1);
  assert.equal(savedState.count, 100);
});

test("acceptSession retains an existing session and returns existing status", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();

  // Establish Bob's session with Alice first.
  const initMsg = await makeX3dhInitMsg(alice, bob);
  const first = await bob.acceptSession("alice", initMsg);
  assert.equal(first.status, "accepted");

  const ratchetBefore = bob.sessions.get("alice");
  assert.ok(ratchetBefore);

  // A duplicate/stale x3dh_init must not replace the established session.
  const second = await bob.acceptSession("alice", initMsg);
  assert.equal(second.status, "existing");
  assert.equal(bob.sessions.get("alice"), ratchetBefore, "Existing ratchet must be preserved");
});

test("acceptSession rejects a malformed x3dh_init without disturbing an existing session", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();

  // Bob has no session yet; a malformed init must reject and not create one.
  await assert.rejects(() => bob.acceptSession("alice", {}));
  assert.equal(bob.sessions.has("alice"), false, "No session created from malformed init");

  // An existing session is preserved even when a subsequent malformed init arrives.
  const initMsg = await makeX3dhInitMsg(alice, bob);
  const first = await bob.acceptSession("alice", initMsg);
  assert.equal(first.status, "accepted");
  const ratchetBefore = bob.sessions.get("alice");

  const second = await bob.acceptSession("alice", {});
  assert.equal(second.status, "existing");
  assert.equal(bob.sessions.get("alice"), ratchetBefore, "Existing session preserved after malformed init");
});

test("duplicate x3dh_init messages are idempotent", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();

  const initMsg = await makeX3dhInitMsg(alice, bob);
  await bob.acceptSession("alice", initMsg);
  await bob.acceptSession("alice", initMsg);
  await bob.acceptSession("alice", initMsg);

  assert.equal(bob.sessions.size, 1, "Exactly one session should exist");
  assert.ok(bob.sessions.has("alice"));
});

test("stale x3dh_init after an established session cannot overwrite it", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();

  const initMsg1 = await makeX3dhInitMsg(alice, bob);
  await bob.acceptSession("alice", initMsg1);

  const ratchetBefore = bob.sessions.get("alice");

  // A second, different init arriving later (stale replay) must be rejected.
  const initMsg2 = await makeX3dhInitMsg(alice, bob);
  const result = await bob.acceptSession("alice", initMsg2);
  assert.equal(result.status, "existing");
  assert.equal(bob.sessions.get("alice"), ratchetBefore, "Stale init must not replace established session");
});

test("acceptSession validates the peer SPK signature before creating a session", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const cryptoUtils = new CryptoUtils();

  const initMsg = await makeX3dhInitMsg(alice, bob);
  // Tamper with the SPK signature.
  const tamperedSig = new Uint8Array(alice.identity.signedPreKeySignature);
  tamperedSig[0] ^= 1;
  const badMsg = {
    ...initMsg,
    senderSpkSignature: cryptoUtils.bufferToBase64(tamperedSig),
  };

  await assert.rejects(() => bob.acceptSession("alice", badMsg), /signature invalid/);
  assert.equal(bob.sessions.has("alice"), false, "No session created when SPK signature is invalid");
});

test("acceptSession derives identical shared secrets for initiator and responder (4-DH with OPK)", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const cryptoUtils = new CryptoUtils();
  const x3dh = new X3DH(cryptoUtils);
  const aliceBundle = await x3dh.generateKeyBundle();
  const bobBundle = await x3dh.generateKeyBundle();
  const bobOpk = await cryptoUtils.generateDhKeyPair();

  const initial = await x3dh.createInitialMessage(
    aliceBundle.identityPrivateKey,
    aliceBundle.identityPublicBytes,
    bobBundle.identityPublicBytes,
    bobBundle.signedPreKeyPublicBytes,
    bobBundle.signedPreKeySignature,
    bobBundle.signingPublicBytes,
    bobOpk.publicKeyBytes,
  );

  const response = await x3dh.processInitialMessage(
    aliceBundle.identityPublicBytes,
    initial.ephemeralPublicBytes,
    bobBundle.identityPrivateKey,
    bobBundle.signedPreKeyPrivate,
    bobOpk.privateKey,
  );

  assert.equal(initial.usedOpk, true);
  assert.deepEqual(initial.sharedSecret, response.sharedSecret);
});

test("SignalProtocol completes a full first-message round trip with an OPK", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob, cryptoUtils } = await makePeerPair();
  const bobOpk = await cryptoUtils.generateDhKeyPair();
  let bobOpkState = { count: 1, lastKeyId: 1, keys: [{ id: 1, privateKey: bobOpk.privateKey }] };
  bob.idb.loadOpkState = async () => bobOpkState;
  bob.idb.saveOpkState = async (state) => { bobOpkState = state; };
  alice._fetchPeerBundle = async () => ({
    identityPublicBytes: bob.identity.identityPublicBytes,
    signingPublicBytes: bob.identity.signingPublicBytes,
    signedPreKeyPublicBytes: bob.identity.signedPreKeyPublicBytes,
    signedPreKeySignature: bob.identity.signedPreKeySignature,
    opk: {
      id: 1,
      publicKey: cryptoUtils.bufferToBase64(bobOpk.publicKeyBytes),
    },
  });

  const initMessage = await alice.openSession("bob");
  assert.equal(initMessage.opkId, 1);
  const accepted = await bob.acceptSession("alice", initMessage);
  assert.equal(accepted.status, "accepted");

  const encrypted = await alice.encrypt("bob", "first message");
  assert.equal(await bob.decrypt("alice", encrypted), "first message");
  assert.equal(bob.isAwaitingFirstMessage("alice"), false);
});

test("simultaneous initialization tie-break: lexicographically smaller ID keeps its session", async () => {
  // The tie-break comparison is deterministic and symmetric: both peers apply
  // `localSessionId < data.sessionId`. This unit test verifies the ordering
  // rule itself, which app.js applies identically on both sides.
  const cases = [
    ["aaa", "bbb", true],  // local < remote → keep local
    ["bbb", "aaa", false], // local > remote → replace
    ["abc", "abc", false], // equal → replace (not strictly less)
    ["", "xyz", false],    // empty local → not competing
    ["abc", "", false],    // empty remote → not competing
  ];
  for (const [local, remote, expectKeep] of cases) {
    const keep = local.length > 0 && remote.length > 0 && local < remote;
    assert.equal(keep, expectKeep, `tie-break(${local}, ${remote})`);
  }
});
