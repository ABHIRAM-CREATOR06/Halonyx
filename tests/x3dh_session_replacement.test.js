const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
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

// Minimal IndexedDB stub used by SignalProtocol.acceptSession / init / openSession.
// AcceptSession needs idb.loadOpkState() and idb.saveOpkState(); sessions are stored
// with a status ("pending" | "confirmed") to model persisted session state.
function makeStubIdb() {
  let opkState = { count: 0, keys: [], lastKeyId: 0 };
  const sessions = new Map(); // peerUsid -> { state, status }
  return {
    loadOpkState: async () => opkState,
    saveOpkState: async (state) => { opkState = state; },
    replenishPreKeysIfNecessary: async () => {},
    saveSession: async (peerUsid, state, status = "pending") => {
      sessions.set(peerUsid, { state, status });
    },
    loadSession: async (peerUsid) => {
      const record = sessions.get(peerUsid);
      return record ? { peerId: peerUsid, ratchetState: record.state, status: record.status } : null;
    },
    deleteSession: async (peerUsid) => { sessions.delete(peerUsid); },
    loadAllSessions: async () =>
      Array.from(sessions.entries()).map(([peerUsid, record]) => ({
        peerId: peerUsid,
        ratchetState: record.state,
        status: record.status,
      })),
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
  alice._sessionStatus = new Map();
  alice._acceptedEphemerals = new Map();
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
  bob._sessionStatus = new Map();
  bob._acceptedEphemerals = new Map();
  bob.userId = "bob";
  bob.token = "token-bob";
  bob._ready = true;
  bob.replenishPreKeysIfNecessary = async () => {};

  return { alice, bob, cryptoUtils, x3dh };
}

// The peer's decoded public-key bundle, for stubbing _fetchPeerBundle.
function peerBundle(protocol) {
  return {
    identityPublicBytes: protocol.identity.identityPublicBytes,
    signingPublicBytes: protocol.identity.signingPublicBytes,
    signedPreKeyPublicBytes: protocol.identity.signedPreKeyPublicBytes,
    signedPreKeySignature: protocol.identity.signedPreKeySignature,
  };
}

// Build an x3dh_init from `initiator` for `responderUsid` using a real
// DoubleRatchet, mirroring SignalProtocol.openSession. Leaves `initiator`
// with a pending session.
async function makeRealInit(initiator, responderUsid, responderBundle) {
  initiator._fetchPeerBundle = async () => responderBundle;
  return await initiator.openSession(responderUsid);
}

// Drive an incoming x3dh_init through the extracted app.js decision function,
// exactly as handleWSMessage does: ignore / accept / replace.
async function applyInitDecision(local, peerUsid, initMsg, decisionApi) {
  const hasSession = local.sessions.has(peerUsid);
  const isConfirmed = local.isSessionConfirmed(peerUsid);
  const decision = decisionApi.decideX3dhInit({
    hasSession,
    isConfirmed,
    myIdentityPublic: local.identity.identityPublicBytes,
    theirIdentityPublic: initMsg.senderIdentityPublic
      ? local.crypto.base64ToBuffer(initMsg.senderIdentityPublic)
      : null,
  });
  if (decision.action === "replace") {
    return await local.replaceSession(peerUsid, initMsg);
  }
  if (decision.action === "accept") {
    return await local.acceptSession(peerUsid, initMsg);
  }
  return { action: "ignored", reason: decision.reason, peerUsid };
}

// Simulate a reload: restore one peer's persisted session into a fresh
// SignalProtocol instance sharing the same IDB stub. The restored session
// keeps whatever status was persisted (pending by default).
async function reloadInstance(protocol, peerUsid) {
  const copy = Object.create(SignalProtocol.prototype);
  copy.crypto = protocol.crypto;
  copy.x3dh = protocol.x3dh;
  copy.idb = protocol.idb;
  copy.identity = protocol.identity;
  copy.sessions = new Map();
  copy._sessionMeta = new Map();
  copy._sessionStatus = new Map();
  copy._acceptedEphemerals = new Map();
  copy.userId = protocol.userId;
  copy.token = protocol.token;
  copy._ready = true;
  copy.replenishPreKeysIfNecessary = async () => {};
  const saved = await copy.idb.loadSession(peerUsid);
  if (saved) {
    const dr = new DoubleRatchet(copy.crypto);
    dr.restoreState(saved.ratchetState);
    copy.sessions.set(peerUsid, dr);
    copy._sessionStatus.set(peerUsid, saved.status || "pending");
  }
  return copy;
}

function compareBytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
  return a.length - b.length;
}

// Loads the pure X3DH incoming-init decision function from app.js so the
// decision logic is tested in one place (the app.js source of truth) rather
// than being copied into the tests.
function loadX3dhDecision() {
  const source = fs.readFileSync(require.resolve("../frontend/js/app.js"), "utf8");
  const start = source.indexOf("// >>> X3DH incoming-init decision (testable)");
  const end = source.indexOf("// <<< X3DH incoming-init decision");
  assert.ok(start !== -1 && end !== -1 && end > start, "Could not locate X3DH decision block in app.js");
  const snippet = source.slice(start, end);
  const context = { Uint8Array, console };
  vm.createContext(context);
  vm.runInContext(snippet, context);
  return { decideX3dhInit: context.decideX3dhInit, compareUint8Arrays: context.compareUint8Arrays };
}

// ── Pure decision function (issue #21 / O-4) ──────────────────────────────

test("X3DH decision: confirmed session ignores every incoming init", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const myKey = new Uint8Array([1, 2, 3]);
  const theirKey = new Uint8Array([4, 5, 6]);
  for (const actionInput of [{ hasSession: true, isConfirmed: true }, { hasSession: true, isConfirmed: true }]) {
    const decision = decideX3dhInit({
      ...actionInput,
      myIdentityPublic: myKey,
      theirIdentityPublic: theirKey,
    });
    assert.equal(decision.action, "ignore", "confirmed session must ignore the init");
  }
});

test("X3DH decision: pending session, lower identity key keeps it (won tie-break)", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const myKey = key32(1);  // lower
  const theirKey = key32(2);
  const decision = decideX3dhInit({
    hasSession: true,
    isConfirmed: false,
    myIdentityPublic: myKey,
    theirIdentityPublic: theirKey,
  });
  assert.equal(decision.action, "ignore", "pending session with lower key wins, init ignored");
});

test("X3DH decision: pending session, higher identity key replaces (lost tie-break)", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const myKey = key32(2); // higher
  const theirKey = key32(1);
  const decision = decideX3dhInit({
    hasSession: true,
    isConfirmed: false,
    myIdentityPublic: myKey,
    theirIdentityPublic: theirKey,
  });
  assert.equal(decision.action, "replace", "pending session with higher key loses, replaced");
});

test("X3DH decision: pending session, equal identity keys replaces deterministically", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const key = key32(1);
  const decision = decideX3dhInit({
    hasSession: true,
    isConfirmed: false,
    myIdentityPublic: key,
    theirIdentityPublic: key,
  });
  assert.equal(decision.action, "replace", "equal keys: deterministic replace");
});

test("X3DH decision: pending session, uncomparable keys ignores the init", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const myKey = key32(1);
  const decision = decideX3dhInit({
    hasSession: true,
    isConfirmed: false,
    myIdentityPublic: myKey,
    theirIdentityPublic: null,
  });
  assert.equal(decision.action, "ignore", "missing peer key: keep local session, do not replace");
});

test("X3DH decision: pending session, non-32-byte keys ignored as malformed", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const decision = decideX3dhInit({
    hasSession: true,
    isConfirmed: false,
    myIdentityPublic: new Uint8Array([1, 2, 3]),
    theirIdentityPublic: new Uint8Array([4, 5, 6]),
  });
  assert.equal(decision.action, "ignore", "non-32-byte keys: keep local session, do not replace");
});

// 32-byte identity key with the given first byte (rest zero), for byte-order tests.
function key32(firstByte) {
  const k = new Uint8Array(32);
  k[0] = firstByte;
  return k;
}

test("X3DH decision: no local session accepts the peer init", () => {
  const { decideX3dhInit } = loadX3dhDecision();
  const decision = decideX3dhInit({
    hasSession: false,
    isConfirmed: false,
    myIdentityPublic: new Uint8Array([1, 2, 3]),
    theirIdentityPublic: new Uint8Array([4, 5, 6]),
  });
  assert.equal(decision.action, "accept", "no local session: accept the peer init");
});

// ── Protocol-level: simultaneous initialization ───────────────────────────

test("simultaneous X3DH init converges to working messaging in both delivery orders", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const dec = loadX3dhDecision();
  const orders = [
    ["alice", "bob"], // alice's init delivered to bob first
    ["bob", "alice"], // bob's init delivered to alice first
  ];

  for (const [firstSender, secondSender] of orders) {
    const { alice, bob } = await makePeerPair();
    const aliceBundle = peerBundle(alice);
    const bobBundle = peerBundle(bob);

    alice._fetchPeerBundle = async () => bobBundle;
    bob._fetchPeerBundle = async () => aliceBundle;

    // Both initiate simultaneously → both pending.
    const aliceInit = await alice.openSession("bob");
    const bobInit = await bob.openSession("alice");
    assert.ok(alice.isSessionPending("bob"), "alice pending after openSession");
    assert.ok(bob.isSessionPending("alice"), "bob pending after openSession");

    // Deliver the inits in this order, applying the decision on each side.
    if (firstSender === "alice") {
      await applyInitDecision(bob, "alice", aliceInit, dec);
      await applyInitDecision(alice, "bob", bobInit, dec);
    } else {
      await applyInitDecision(alice, "bob", bobInit, dec);
      await applyInitDecision(bob, "alice", aliceInit, dec);
    }

    // Exactly one shared session per side; messaging works both ways.
    assert.ok(alice.sessions.has("bob"), "alice has a session with bob");
    assert.ok(bob.sessions.has("alice"), "bob has a session with alice");

    const aToB = await alice.encrypt("bob", "hello from alice");
    assert.equal(await bob.decrypt("alice", aToB), "hello from alice");

    const bToA = await bob.encrypt("alice", "hello from bob");
    assert.equal(await alice.decrypt("bob", bToA), "hello from bob");

    // Both sides are now confirmed (a successful decrypt confirms a session).
    assert.ok(alice.isSessionConfirmed("bob"), "alice confirmed after decrypting");
    assert.ok(bob.isSessionConfirmed("alice"), "bob confirmed after decrypting");
  }
});

test("simultaneous X3DH init converges when both inits arrive late after a reload", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const dec = loadX3dhDecision();
  const { alice, bob } = await makePeerPair();
  const aliceBundle = peerBundle(alice);
  const bobBundle = peerBundle(bob);

  alice._fetchPeerBundle = async () => bobBundle;
  bob._fetchPeerBundle = async () => aliceBundle;

  // Both initiate (pending) and the inits are delayed (e.g. offline mailbox).
  const aliceInit = await alice.openSession("bob");
  const bobInit = await bob.openSession("alice");

  // Simulate a reload on both devices: sessions restored from IDB, still pending.
  const aliceAfterReload = await reloadInstance(alice, "bob");
  const bobAfterReload = await reloadInstance(bob, "alice");
  assert.ok(aliceAfterReload.isSessionPending("bob"), "restored alice session is pending");
  assert.ok(bobAfterReload.isSessionPending("alice"), "restored bob session is pending");

  // Late delivery of both inits converges identically to the non-reload case.
  await applyInitDecision(bobAfterReload, "alice", aliceInit, dec);
  await applyInitDecision(aliceAfterReload, "bob", bobInit, dec);

  const aToB = await aliceAfterReload.encrypt("bob", "hello after reload");
  assert.equal(await bobAfterReload.decrypt("alice", aToB), "hello after reload");
  const bToA = await bobAfterReload.encrypt("alice", "reply after reload");
  assert.equal(await aliceAfterReload.decrypt("bob", bToA), "reply after reload");
  assert.ok(aliceAfterReload.isSessionConfirmed("bob"));
  assert.ok(bobAfterReload.isSessionConfirmed("alice"));
});

test("message sent before convergence decrypts exactly once after convergence", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  // Alice initiates and sends a message before the session converges.
  const aliceInit = await alice.openSession("bob");
  assert.ok(alice.isSessionPending("bob"));
  const pre = await alice.encrypt("bob", "pre-convergence message");

  // Bob has no session yet and cannot decrypt.
  assert.equal(bob.sessions.has("alice"), false);

  // Convergence: Bob accepts Alice's init (they now share Alice's session).
  const result = await bob.acceptSession("alice", aliceInit);
  assert.equal(result.status, "accepted");

  // The pre-convergence message arrives and decrypts exactly once.
  assert.equal(await bob.decrypt("alice", pre), "pre-convergence message");
  await assert.rejects(
    () => bob.decrypt("alice", pre),
    /counter was already consumed/,
    "a consumed message counter cannot be replayed"
  );
});

// ── Protocol-level: confirmed session protection ──────────────────────────

test("confirmed session survives duplicate, stale and new inits", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  const aliceInit = await alice.openSession("bob");
  const first = await bob.acceptSession("alice", aliceInit);
  assert.equal(first.status, "accepted");

  // A message decrypts → the receiver is confirmed; a reply decrypt → both.
  const m1 = await alice.encrypt("bob", "first message");
  assert.equal(await bob.decrypt("alice", m1), "first message");
  assert.ok(bob.isSessionConfirmed("alice"));
  const m1Reply = await bob.encrypt("alice", "first reply");
  assert.equal(await alice.decrypt("bob", m1Reply), "first reply");
  assert.ok(alice.isSessionConfirmed("bob"));
  assert.ok(bob.isSessionConfirmed("alice"));

  const ratchetBefore = bob.sessions.get("alice");

  // Duplicate init.
  const duplicate = await bob.acceptSession("alice", aliceInit);
  assert.equal(duplicate.status, "existing");
  // Stale init (brand new ephemeral, replayed later).
  const stale = await makeRealInit(alice, "bob", bobBundle);
  const second = await bob.acceptSession("alice", stale);
  assert.equal(second.status, "existing");
  // Brand-new init from the same peer.
  const fresh = await makeRealInit(alice, "bob", bobBundle);
  const third = await bob.acceptSession("alice", fresh);
  assert.equal(third.status, "existing");

  // The confirmed session is untouched and still works.
  assert.equal(bob.sessions.get("alice"), ratchetBefore, "confirmed session preserved");
  const m2 = await alice.encrypt("bob", "after inits");
  assert.equal(await bob.decrypt("alice", m2), "after inits");
});

test("replaceSession rejects a confirmed session", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  const aliceInit = await alice.openSession("bob");
  await bob.acceptSession("alice", aliceInit); // bob confirmed
  assert.ok(bob.isSessionConfirmed("alice"));

  const newInit = await makeRealInit(alice, "bob", bobBundle);
  await assert.rejects(
    () => bob.replaceSession("alice", newInit),
    /cannot be replaced/,
    "a confirmed session cannot be replaced by an incoming init"
  );
  assert.ok(bob.sessions.has("alice"), "confirmed session intact");
  assert.ok(bob.isSessionConfirmed("alice"));
});

// ── Protocol-level: pending session replacement (tie-break) ───────────────

test("pending session is replaced by the lower identity key, atomically", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const aliceBundle = peerBundle(alice);
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;
  bob._fetchPeerBundle = async () => aliceBundle;

  const aliceInit = await alice.openSession("bob");
  const bobInit = await bob.openSession("alice");
  assert.ok(alice.isSessionPending("bob") && bob.isSessionPending("alice"));

  const cmp = compareBytes(alice.identity.identityPublicBytes, bob.identity.identityPublicBytes);
  assert.notEqual(cmp, 0, "test assumes distinct identity keys");
  const loser = cmp < 0 ? bob : alice; // higher identity key loses
  const winner = cmp < 0 ? alice : bob;
  const winnerInit = cmp < 0 ? aliceInit : bobInit;
  const loserBefore = loser.sessions.get(winner.userId);

  const result = await loser.replaceSession(winner.userId, winnerInit);
  assert.equal(result.status, "accepted");
  assert.ok(loser.isSessionConfirmed(winner.userId), "replacement is confirmed");
  assert.notEqual(loser.sessions.get(winner.userId), loserBefore, "old pending session discarded");

  // Both sides share the winner's session: messaging works both ways.
  const winnerToLoser = await winner.encrypt(loser.userId, "converged message");
  assert.equal(await loser.decrypt(winner.userId, winnerToLoser), "converged message");
  const loserToWinner = await loser.encrypt(winner.userId, "reply");
  assert.equal(await winner.decrypt(loser.userId, loserToWinner), "reply");
});

test("failed accept leaves the pending session usable", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  await alice.openSession("bob"); // alice pending
  assert.ok(alice.isSessionPending("bob"));

  // Bob's init with a tampered SPK signature; alice attempts replacement and fails.
  const badInit = await makeRealInit(bob, "alice", peerBundle(alice));
  const tamperedSig = new Uint8Array(bob.identity.signedPreKeySignature);
  tamperedSig[0] ^= 1;
  badInit.senderSpkSignature = alice.crypto.bufferToBase64(tamperedSig);

  await assert.rejects(() => alice.replaceSession("bob", badInit), /signature invalid/);

  // Any failure leaves the old session unchanged: the pending session is usable.
  assert.ok(alice.sessions.has("bob"), "pending session survives failed replace");
  assert.ok(alice.isSessionPending("bob"));
  const enc = await alice.encrypt("bob", "pending session still works");
  assert.ok(enc, "pending session can encrypt");
});

// ── Protocol-level: reset semantics ───────────────────────────────────────

test("replayed init is ignored after a reset (accepted ephemeral keys retained)", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  const aliceInit = await alice.openSession("bob");
  await bob.acceptSession("alice", aliceInit); // bob confirmed; alice's ephemeral recorded
  assert.ok(bob.isSessionConfirmed("alice"));

  // Manual reset clears the session but keeps pinned keys and accepted ephemerals.
  await bob.closeSession("alice");
  assert.equal(bob.sessions.has("alice"), false);

  // Replaying the same init (same ephemeral key) is ignored; no session resurrected.
  const result = await bob.acceptSession("alice", aliceInit);
  assert.equal(result.status, "existing");
  assert.equal(bob.sessions.has("alice"), false, "replayed init did not resurrect a session");
});

test("changed peer key is still rejected after a reset (pinned keys retained)", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob, cryptoUtils, x3dh } = await makePeerPair();
  const bobBundle = peerBundle(bob);
  alice._fetchPeerBundle = async () => bobBundle;

  const aliceInit = await alice.openSession("bob");
  await bob.acceptSession("alice", aliceInit); // bob confirms, pins alice's identity + signing keys
  assert.ok(bob.isSessionConfirmed("alice"));

  // Manual reset: session cleared, pinned keys retained.
  await bob.closeSession("alice");
  assert.equal(bob.sessions.has("alice"), false);

  // A new init from an attacker with a different identity key (fresh ephemeral).
  const evil = Object.create(SignalProtocol.prototype);
  evil.crypto = cryptoUtils;
  evil.x3dh = x3dh;
  evil.idb = makeStubIdb();
  evil.identity = await x3dh.generateKeyBundle();
  evil.sessions = new Map();
  evil._sessionMeta = new Map();
  evil._sessionStatus = new Map();
  evil._acceptedEphemerals = new Map();
  evil.userId = "evil";
  evil.token = "token-evil";
  evil._ready = true;
  evil.replenishPreKeysIfNecessary = async () => {};
  evil._fetchPeerBundle = async () => bobBundle;
  const evilInit = await evil.openSession("alice"); // new ephemeral, evil's identity key

  await assert.rejects(
    () => bob.acceptSession("alice", evilInit),
    /identity/,
    "changed peer identity key is rejected after reset"
  );
  assert.equal(bob.sessions.has("alice"), false, "no session created from changed key");
});

// ── Existing acceptSession behaviour (regression) ─────────────────────────

test("acceptSession creates a session when none exists and both peers converge", async (t) => {
  if (!(await supportsX25519())) return t.skip("Node WebCrypto in this environment does not support X25519");

  const { alice, bob } = await makePeerPair();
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
  const tamperedSig = new Uint8Array(alice.identity.signedPreKeySignature);
  tamperedSig[0] ^= 1;
  const badMsg = {
    ...initMsg,
    senderSpkSignature: cryptoUtils.bufferToBase64(tamperedSig),
  };

  await assert.rejects(() => bob.acceptSession("alice", badMsg), /signature invalid/);
  assert.equal(bob.sessions.has("alice"), false, "No session created when SPK signature is invalid");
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
  const dr = new DoubleRatchet(initiator.crypto);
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
