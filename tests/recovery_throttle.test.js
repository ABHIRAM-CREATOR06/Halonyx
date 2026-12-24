"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Loads the per-peer session-recovery throttling block from
// frontend/js/app.js (state + canAttemptRecovery / resetRecoveryAttempts /
// recoveryAttemptSnapshot) and runs it in an isolated vm context. It only
// depends on Map/String/Date and an injectable clock (`now`), so no DOM or
// crypto is required.
function loadRecoveryThrottling() {
  const source = fs.readFileSync(require.resolve("../frontend/js/app.js"), "utf8");
  const start = source.indexOf("// Per-peer session recovery throttling (O-3 / H-3)");
  const end = source.indexOf("async function recoverSession(peerUsid) {", start);
  assert.ok(start !== -1 && end !== -1 && end > start, "Could not locate recovery throttling block in app.js");
  const snippet = source.slice(start, end);

  const context = { Date, Map, String, console };
  vm.createContext(context);
  vm.runInContext(snippet, context);

  return {
    canAttemptRecovery: context.canAttemptRecovery,
    resetRecoveryAttempts: context.resetRecoveryAttempts,
    recoveryAttemptSnapshot: context.recoveryAttemptSnapshot,
  };
}

// Loads the recovery throttling block plus recoverSession() and runs them in a
// shared vm context with a controllable clock (Date.now) and stubbed
// collaborators (startX3dhSession, sessionRecoveryRequests,
// pendingEncryptedMessages, showSnackbar, console).
function loadRecoverSessionHarness() {
  const source = fs.readFileSync(require.resolve("../frontend/js/app.js"), "utf8");
  const throttleStart = source.indexOf("// Per-peer session recovery throttling (O-3 / H-3)");
  const recoverStart = source.indexOf("async function recoverSession(peerUsid) {", throttleStart);
  const recoverEnd = source.indexOf("async function handleWSMessage(data)", recoverStart);
  assert.ok(
    throttleStart !== -1 && recoverStart !== -1 && recoverEnd !== -1 && recoverEnd > recoverStart,
    "Could not locate recoverSession block in app.js",
  );
  const snippet = source.slice(throttleStart, recoverEnd);

  const sessionRecoveryRequests = new Map();
  const pendingEncryptedMessages = new Map();
  const clock = { now: 1_700_000_000_000 };
  let startX3dhSessionCalls = 0;
  let startX3dhSessionResult = true;

  const context = {
    // Sandboxed Date.now() reads the controllable clock so recoverSession's
    // internal canAttemptRecovery() default `now = Date.now()` is deterministic.
    Date: class {
      static now() {
        return clock.now;
      }
    },
    Map,
    String,
    console,
    Promise,
    sessionRecoveryRequests,
    pendingEncryptedMessages,
    showSnackbar: () => {},
    startX3dhSession: async () => {
      startX3dhSessionCalls += 1;
      return startX3dhSessionResult;
    },
  };
  vm.createContext(context);
  vm.runInContext(snippet, context);

  return {
    recoverSession: context.recoverSession,
    canAttemptRecovery: context.canAttemptRecovery,
    resetRecoveryAttempts: context.resetRecoveryAttempts,
    recoveryAttemptSnapshot: context.recoveryAttemptSnapshot,
    advanceClock: (ms) => { clock.now += ms; },
    setClock: (ms) => { clock.now = ms; },
    getStartX3dhSessionCalls: () => startX3dhSessionCalls,
    setStartX3dhSessionResult: (v) => { startX3dhSessionResult = v; },
  };
}

const T0 = 1_700_000_000_000; // fixed clock anchor (ms)

// ── canAttemptRecovery / resetRecoveryAttempts / recoveryAttemptSnapshot ── //

test("recovery throttle: allows attempts under the per-peer window limit", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const peer = "peer-alice";
  const results = [T0, T0 + 10_000, T0 + 20_000].map((now) => canAttemptRecovery(peer, now).allowed);
  assert.deepEqual(results, [true, true, true], "3 attempts spaced by cooldown are allowed");
});

test("recovery throttle: blocks attempts exceeding the max per window (limit)", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const peer = "peer-bob";
  const results = [T0, T0 + 10_000, T0 + 20_000, T0 + 30_000].map((now) => canAttemptRecovery(peer, now).allowed);
  assert.deepEqual(results, [true, true, true, false], "3 attempts allowed, 4th blocked at limit");
});

test("recovery throttle: returns 'limit' reason when blocked", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const peer = "peer-carol";
  [T0, T0 + 10_000, T0 + 20_000].forEach((now) => canAttemptRecovery(peer, now));
  const result = canAttemptRecovery(peer, T0 + 30_000);
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "limit");
});

test("recovery throttle: enforces cooldown between attempts", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const peer = "peer-dave";
  assert.equal(canAttemptRecovery(peer, T0).allowed, true, "first attempt allowed");
  // 5s later, within the 10s cooldown → suppressed.
  assert.equal(canAttemptRecovery(peer, T0 + 5_000).allowed, false, "attempt within cooldown suppressed");
  assert.equal(canAttemptRecovery(peer, T0 + 5_000).reason, "cooldown");
  // The cooldown rejection must not consume an attempt slot.
  assert.equal(canAttemptRecovery(peer, T0 + 10_000).allowed, true, "attempt after cooldown allowed");
});

test("recovery throttle: window expiry resets the counter", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const peer = "peer-erika";
  [T0, T0 + 10_000, T0 + 20_000].forEach((now) => canAttemptRecovery(peer, now));
  assert.equal(canAttemptRecovery(peer, T0 + 30_000).allowed, false, "still within window: blocked");
  // One millisecond past the 60s window: counter resets and the attempt is allowed.
  assert.equal(canAttemptRecovery(peer, T0 + 60_001).allowed, true, "after window expiry: allowed");
});

test("recovery throttle: peers are tracked independently", () => {
  const { canAttemptRecovery } = loadRecoveryThrottling();
  const victim = "peer-victim";
  const innocent = "peer-innocent";
  [T0, T0 + 10_000, T0 + 20_000].forEach((now) => canAttemptRecovery(victim, now));
  assert.equal(canAttemptRecovery(victim, T0 + 30_000).allowed, false, "victim is blocked at limit");
  // The innocent peer is unaffected (separate bucket).
  assert.equal(canAttemptRecovery(innocent, T0).allowed, true, "innocent peer allowed");
  assert.equal(canAttemptRecovery(innocent, T0 + 10_000).allowed, true, "innocent peer second attempt allowed");
});

test("recovery throttle: successful handshake resets the counter", () => {
  const { canAttemptRecovery, resetRecoveryAttempts } = loadRecoveryThrottling();
  const peer = "peer-frank";
  [T0, T0 + 10_000, T0 + 20_000].forEach((now) => canAttemptRecovery(peer, now));
  assert.equal(canAttemptRecovery(peer, T0 + 30_000).allowed, false, "blocked at limit before reset");
  // A successful handshake (markSessionEstablished) resets the counter.
  resetRecoveryAttempts(peer);
  assert.equal(canAttemptRecovery(peer, T0 + 30_000).allowed, true, "allowed after handshake reset");
});

test("recovery throttle: snapshot exposes only truncated peer prefixes, no session material", () => {
  const { canAttemptRecovery, recoveryAttemptSnapshot } = loadRecoveryThrottling();
  const peer = "0xaaaa1111bbbb2222cccc3333dddd4444eeee5555";
  canAttemptRecovery(peer, T0);
  const snap = recoveryAttemptSnapshot();
  const key = Object.keys(snap).find((k) => k.startsWith("0xaaaa11"));
  assert.ok(key, "snapshot should contain an entry for the peer");
  assert.equal(snap[key].attempts, 1);
  assert.equal(snap[key].blocked, false);
  assert.equal(snap[key].windowMs, 60_000);
  assert.equal(snap[key].cooldownMs, 10_000);
  // The full peer USID must not appear verbatim in the snapshot key.
  assert.notEqual(key, peer);
  assert.ok(key.length <= 20, "snapshot keys must be truncated peer prefixes");
  // No session material is stored in the snapshot.
  assert.equal(Object.keys(snap).length, 1);
});

// ── recoverSession integration ── //

test("recoverSession: deduplicates concurrent in-flight recovery requests", async () => {
  const { recoverSession, setClock, getStartX3dhSessionCalls } = loadRecoverSessionHarness();
  setClock(T0);
  const peer = "peer-grace";
  const p1 = recoverSession(peer);
  const p2 = recoverSession(peer);
  const p3 = recoverSession(peer);
  await Promise.all([p1, p2, p3]);
  // Only one startX3dhSession should have been triggered (in-flight dedup).
  assert.equal(getStartX3dhSessionCalls(), 1, "concurrent recovery requests share one in-flight attempt");
});

test("recoverSession: repeated rapid recoveries are blocked by cooldown", async () => {
  const { recoverSession, setClock, getStartX3dhSessionCalls } = loadRecoverSessionHarness();
  setClock(T0);
  const peer = "peer-heidi";
  // First attempt allowed (counter 1), the next two arrive within the 10s
  // cooldown and are suppressed before startX3dhSession is reached again.
  await recoverSession(peer);
  await recoverSession(peer);
  await recoverSession(peer);
  assert.equal(getStartX3dhSessionCalls(), 1, "only the first rapid recovery triggers startX3dhSession");
});

test("recoverSession: repeated failed recoveries reach the attempt limit", async () => {
  const { recoverSession, advanceClock, setStartX3dhSessionResult, getStartX3dhSessionCalls } = loadRecoverSessionHarness();
  const peer = "peer-ivan";
  setStartX3dhSessionResult(false); // every recovery attempt fails
  // 3 attempts allowed, each spaced by the 10s cooldown.
  await recoverSession(peer);
  advanceClock(10_000);
  await recoverSession(peer);
  advanceClock(10_000);
  await recoverSession(peer);
  assert.equal(getStartX3dhSessionCalls(), 3, "exactly 3 recovery attempts allowed");
  // The 4th attempt hits the max-attempt limit; startX3dhSession not called again.
  await recoverSession(peer);
  assert.equal(getStartX3dhSessionCalls(), 3, "4th attempt suppressed at limit");
});

test("recoverSession: manual reset unblocks recovery after the limit", async () => {
  const { recoverSession, advanceClock, setStartX3dhSessionResult, resetRecoveryAttempts, getStartX3dhSessionCalls } = loadRecoverSessionHarness();
  const peer = "peer-judy";
  setStartX3dhSessionResult(false);
  // Exhaust the limit.
  await recoverSession(peer);
  advanceClock(10_000);
  await recoverSession(peer);
  advanceClock(10_000);
  await recoverSession(peer);
  assert.equal(getStartX3dhSessionCalls(), 3, "limit reached");
  assert.equal(await recoverSession(peer) === undefined, true, "4th recoverSession returns early (suppressed)");
  assert.equal(getStartX3dhSessionCalls(), 3, "still 3 attempts after suppression");
  // Manual intervention (Reset secure session) clears the block.
  resetRecoveryAttempts(peer);
  await recoverSession(peer);
  assert.equal(getStartX3dhSessionCalls(), 4, "manual reset unblocks a new recovery attempt");
});
