"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Loads the per-peer rate limiter block from frontend/js/app.js and runs it in
// an isolated vm context. The limiter only depends on Map/String/Date and an
// injectable clock (`now`), so no DOM or crypto is required.
function loadRateLimiter() {
  const source = fs.readFileSync(require.resolve("../frontend/js/app.js"), "utf8");
  const start = source.indexOf("// Per-peer WebSocket rate limiting");
  const end = source.indexOf("function professionalMarkdownEnabled()", start);
  assert.ok(start !== -1 && end !== -1 && end > start, "Could not locate rate limiter block in app.js");
  const snippet = source.slice(start, end);

  const context = {
    Date,
    Map,
    String,
    console,
  };
  vm.createContext(context);
  vm.runInContext(snippet, context);

  return {
    isPeerRateLimited: context.isPeerRateLimited,
    peerRateSnapshot: context.peerRateSnapshot,
  };
}

const NOW = 1_700_000_000_000; // fixed clock anchor (ms)

test("peer rate limiter: allows messages under the per-peer window limit", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const peer = "peer-alice";
  let rejected = 0;
  for (let i = 0; i < 30; i += 1) {
    if (isPeerRateLimited(peer, "message", NOW)) rejected += 1;
  }
  assert.equal(rejected, 0, "30 messages within the window must all be allowed");
});

test("peer rate limiter: rejects messages exceeding the per-peer window limit", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const peer = "peer-bob";
  let allowed = 0;
  let rejected = 0;
  for (let i = 0; i < 40; i += 1) {
    if (isPeerRateLimited(peer, "message", NOW)) rejected += 1; else allowed += 1;
  }
  assert.equal(allowed, 30, "exactly 30 messages allowed per window");
  assert.equal(rejected, 10, "messages above the limit must be rejected");
});

test("peer rate limiter: window expiry resets the counter", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const peer = "peer-carol";
  // Exhaust the window at time NOW.
  for (let i = 0; i < 30; i += 1) isPeerRateLimited(peer, "message", NOW);
  assert.equal(isPeerRateLimited(peer, "message", NOW), true, "still within window: rejected");
  // One millisecond past the window: counter resets and the event is allowed.
  assert.equal(isPeerRateLimited(peer, "message", NOW + 10_001), false, "after window expiry: allowed");
});

test("peer rate limiter: peers are tracked independently", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const victim = "peer-victim";
  const innocent = "peer-innocent";
  // Flood the victim to the limit.
  for (let i = 0; i < 30; i += 1) isPeerRateLimited(victim, "message", NOW);
  assert.equal(isPeerRateLimited(victim, "message", NOW), true, "victim is rate-limited");
  // The innocent peer is unaffected (separate bucket).
  assert.equal(isPeerRateLimited(innocent, "message", NOW), false, "innocent peer still allowed");
  assert.equal(isPeerRateLimited(innocent, "message", NOW), false, "second innocent message still allowed");
});

test("peer rate limiter: message and x3dh_init use separate buckets", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const peer = "peer-dave";
  // Exhaust the message bucket.
  for (let i = 0; i < 30; i += 1) isPeerRateLimited(peer, "message", NOW);
  assert.equal(isPeerRateLimited(peer, "message", NOW), true, "message bucket exhausted");
  // x3dh_init still has its own bucket (lower cap).
  let x3dhAllowed = 0;
  for (let i = 0; i < 8; i += 1) {
    if (!isPeerRateLimited(peer, "x3dh_init", NOW)) x3dhAllowed += 1;
  }
  assert.equal(x3dhAllowed, 8, "x3dh_init has an independent bucket");
  assert.equal(isPeerRateLimited(peer, "x3dh_init", NOW), true, "x3dh_init bucket exhausted after 8");
});

test("peer rate limiter: x3dh_init has a lower cap than messages", () => {
  const { isPeerRateLimited } = loadRateLimiter();
  const peer = "peer-erika";
  let allowed = 0;
  let rejected = 0;
  for (let i = 0; i < 12; i += 1) {
    if (isPeerRateLimited(peer, "x3dh_init", NOW)) rejected += 1; else allowed += 1;
  }
  assert.equal(allowed, 8, "exactly 8 x3dh_init allowed per window");
  assert.equal(rejected, 4, "x3dh_init above the cap must be rejected");
});

test("peer rate limiter: snapshot exposes only truncated peer prefixes, no content", () => {
  const { isPeerRateLimited, peerRateSnapshot } = loadRateLimiter();
  const peer = "0xaaaa1111bbbb2222cccc3333dddd4444eeee5555";
  isPeerRateLimited(peer, "message", NOW);
  const snap = peerRateSnapshot();
  const key = Object.keys(snap).find((k) => k.startsWith("0xaaaa11"));
  assert.ok(key, "snapshot should contain an entry for the peer");
  assert.equal(snap[key].hits, 1);
  assert.equal(snap[key].windowMs, 10_000);
  // The full peer USID must not appear verbatim in the snapshot key.
  assert.notEqual(key, peer);
  assert.ok(key.length <= 20, "snapshot keys must be truncated peer prefixes");
  // No message contents, keys, or tokens are stored in the snapshot.
  assert.equal(Object.keys(snap).length, 1);
});
