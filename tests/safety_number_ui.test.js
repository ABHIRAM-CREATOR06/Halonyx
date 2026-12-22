"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

if (!globalThis.crypto) globalThis.crypto = webcrypto;
globalThis.btoa = globalThis.btoa || ((value) => Buffer.from(value, "binary").toString("base64"));
globalThis.atob = globalThis.atob || ((value) => Buffer.from(value, "base64").toString("binary"));

const CryptoUtils = require("../protocol/crypto_utils");
globalThis.CryptoUtils = CryptoUtils;
globalThis.X3DH = function X3DHStub() {};
globalThis.IDBKeyStore = function IDBKeyStoreStub() {};
const SignalProtocol = require("../protocol/signal_protocol");

function loadUiSafetyNumberHarness({ myKey, sessionPeerKey = null, fetchResponse = null, storedSN = null }) {
  const source = fs.readFileSync(require.resolve("../frontend/js/app.js"), "utf8");
  const start = source.indexOf("async function generateOrLoadIdentityKeyPair()");
  const end = source.indexOf("/** Mark the current peer as verified */");
  assert.ok(start !== -1 && end !== -1, "Could not locate safety number functions in app.js");
  const snippet = source.slice(start, end);

  const protocol = Object.create(SignalProtocol.prototype);
  protocol.crypto = new CryptoUtils();
  protocol.identity = { identityPublicBytes: myKey };
  protocol._sessionMeta = sessionPeerKey
    ? new Map([["peer-hash", { peerIdentityPublicBytes: sessionPeerKey }]])
    : new Map();

  const snackbars = [];
  const dialogs = [];
  let fetchCalls = 0;
  const storage = new Map();
  if (storedSN !== null) storage.set("sn:peer-hash", storedSN);

  const elements = {
    "verify-safety-btn": { disabled: false, textContent: "Verify Safety Numbers" },
    "sn-grid": { innerHTML: "" },
    "sn-change-warning": {
      hidden: true,
      classList: {
        add(cls) { if (cls === "hidden") elements["sn-change-warning"].hidden = true; },
        remove(cls) { if (cls === "hidden") elements["sn-change-warning"].hidden = false; },
      },
    },
  };

  const context = {
    SignalProtocol,
    signalProtocol: protocol,
    currentChatUsid: "peer-hash",
    myUsid: "my-hash",
    myHashedUsid: null,
    currentSafetyNumber: null,
    Uint8Array,
    Map,
    encodeURIComponent,
    console,
    escapeHTML: (s) => s,
    updateVerifiedBadge: () => {},
    showSnackbar: (msg, type) => snackbars.push({ msg, type }),
    showDialog: (id) => dialogs.push(id),
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, v),
    },
    document: {
      getElementById: (id) => elements[id] || null,
    },
    authFetch: async () => {
      fetchCalls++;
      if (!fetchResponse) return { ok: false };
      return fetchResponse;
    },
  };

  vm.createContext(context);
  vm.runInContext(snippet, context);

  return {
    context,
    protocol,
    snackbars,
    dialogs,
    elements,
    storage,
    getFetchCalls: () => fetchCalls,
  };
}

function makeKey(fill) {
  return new Uint8Array(32).fill(fill);
}

test("showSafetyNumbers matches SignalProtocol.computeSafetyNumber and renders 12 groups across 4 rows", async () => {
  const cryptoUtils = new CryptoUtils();
  const aliceKey = makeKey(1);
  const bobKey = makeKey(2);
  const bobB64 = cryptoUtils.bufferToBase64(bobKey);

  const expected = await (() => {
    const p = Object.create(SignalProtocol.prototype);
    p.crypto = cryptoUtils;
    p.identity = { identityPublicBytes: aliceKey };
    p._sessionMeta = new Map([["peer-hash", { peerIdentityPublicBytes: bobKey }]]);
    return p.computeSafetyNumber("peer-hash");
  })();

  const alice = loadUiSafetyNumberHarness({
    myKey: aliceKey,
    fetchResponse: { ok: true, json: async () => ({ publicKey: bobB64, source: "bundle" }) },
  });
  await alice.context.showSafetyNumbers();

  const bob = loadUiSafetyNumberHarness({
    myKey: bobKey,
    fetchResponse: { ok: true, json: async () => ({ publicKey: cryptoUtils.bufferToBase64(aliceKey), source: "bundle" }) },
  });
  await bob.context.showSafetyNumbers();

  assert.equal(alice.context.currentSafetyNumber, expected);
  assert.equal(bob.context.currentSafetyNumber, expected);
  assert.equal(alice.dialogs[0], "safety-numbers-dialog");
  assert.equal((alice.elements["sn-grid"].innerHTML.match(/class="sn-row"/g) || []).length, 4);
  assert.equal((alice.elements["sn-grid"].innerHTML.match(/class="sn-group"/g) || []).length, 12);
});

test("showSafetyNumbers prefers active session peer identity key over server fetch", async () => {
  const cryptoUtils = new CryptoUtils();
  const aliceKey = makeKey(1);
  const realBobKey = makeKey(2);
  const swappedKey = makeKey(9);

  const h = loadUiSafetyNumberHarness({
    myKey: aliceKey,
    sessionPeerKey: realBobKey,
    fetchResponse: { ok: true, json: async () => ({ publicKey: cryptoUtils.bufferToBase64(swappedKey), source: "bundle" }) },
  });

  await h.context.showSafetyNumbers();

  const expected = await h.protocol.computeSafetyNumber("peer-hash");
  assert.equal(h.getFetchCalls(), 0);
  assert.equal(h.context.currentSafetyNumber, expected);
});

test("showSafetyNumbers rejects legacy P-256 fallback rows and malformed keys", async () => {
  const hFallback = loadUiSafetyNumberHarness({
    myKey: makeKey(1),
    fetchResponse: { ok: true, json: async () => ({ publicKey: "04abcdef", source: "users" }) },
  });
  await hFallback.context.showSafetyNumbers();
  assert.equal(hFallback.dialogs.length, 0);
  assert.equal(hFallback.snackbars[0].type, "warn");

  const hShort = loadUiSafetyNumberHarness({
    myKey: makeKey(1),
    fetchResponse: { ok: true, json: async () => ({ publicKey: Buffer.from([1, 2, 3]).toString("base64"), source: "bundle" }) },
  });
  await hShort.context.showSafetyNumbers();
  assert.equal(hShort.dialogs.length, 0);
  assert.equal(hShort.snackbars[0].type, "error");
});

test("showSafetyNumbers warns when stored safety number differs (e.g. upgrading from legacy 30-digit format)", async () => {
  const cryptoUtils = new CryptoUtils();
  const bobKey = makeKey(2);

  const h = loadUiSafetyNumberHarness({
    myKey: makeKey(1),
    storedSN: "12345 67890 11111\n22222 33333 44444",
    fetchResponse: { ok: true, json: async () => ({ publicKey: cryptoUtils.bufferToBase64(bobKey), source: "bundle" }) },
  });
  await h.context.showSafetyNumbers();

  assert.equal(h.elements["sn-change-warning"].hidden, false);
  assert.equal(h.snackbars[0].type, "warn");
  assert.equal(h.storage.get("sn:peer-hash"), h.context.currentSafetyNumber);
});
