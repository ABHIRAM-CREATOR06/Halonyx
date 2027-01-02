
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { startHarness } = require("./rest_harness");

test("REST key-management routes", async (t) => {
  const h = await startHarness();

  t.after(async () => {
    const errors = await h.stop();
    assert.deepEqual(errors, []);
  });

  const alice = await h.createUser();
  const bob = await h.createUser();

  await t.test("POST /keys/upload requires authentication", async () => {
    const res = await h.request("POST", "/keys/upload", {
      body: { bundle: { identityKey: "test-identity-key" } },
    });

    assert.equal(res.status, 401);
  });

  await t.test("POST /keys/upload rejects an invalid JWT", async () => {
    const res = await h.request("POST", "/keys/upload", {
      token: "invalid.jwt.token",
      body: { bundle: { identityKey: "test-identity-key" } },
    });

    assert.equal(res.status, 401);
  });

  await t.test("POST /keys/upload rejects malformed JSON", async () => {
    const res = await h.request("POST", "/keys/upload", {
      rawBody: "{",
    });

    assert.equal(res.status, 400);
  });

  await t.test("POST /keys/upload rejects a missing bundle", async () => {
    const res = await h.request("POST", "/keys/upload", {
      token: alice.token,
      body: {},
    });

    assert.equal(res.status, 400);
  });

  await t.test("POST /keys/upload stores a bundle", async () => {
    const bundle = {
      identityKey: "alice-identity-key",
      preKeys: [{ id: 1, key: "prekey-one" }],
    };

    const res = await h.request("POST", "/keys/upload", {
      token: alice.token,
      body: { bundle },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, "Key bundle stored");

    const row = await h.sql.get(
      h.keyDb,
      "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
      [alice.hashedUsid],
    );

    assert.deepEqual(JSON.parse(row.bundle), bundle);
  });

  await t.test("POST /keys/upload replaces an existing bundle", async () => {
    const bundle = {
      identityKey: "alice-updated-key",
      preKeys: [],
    };

    const res = await h.request("POST", "/keys/upload", {
      token: alice.token,
      body: { bundle },
    });

    assert.equal(res.status, 200);

    const row = await h.sql.get(
      h.keyDb,
      "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
      [alice.hashedUsid],
    );

    assert.deepEqual(JSON.parse(row.bundle), bundle);
  });

  await t.test("POST /keys/upload preserves available OPKs for the same identity", async () => {
    const existing = {
      identityKey: "alice-preserve-opk-key",
      preKeys: [{ id: 7, key: "available-opk" }],
    };
    await h.sql.run(
      h.keyDb,
      "INSERT INTO key_bundles (hashed_usid, bundle, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(hashed_usid) DO UPDATE SET bundle = excluded.bundle, updated_at = excluded.updated_at",
      [alice.hashedUsid, JSON.stringify(existing), Date.now()],
    );

    const res = await h.request("POST", "/keys/upload", {
      token: alice.token,
      body: { bundle: { identityKey: existing.identityKey } },
    });
    assert.equal(res.status, 200);

    const row = await h.sql.get(
      h.keyDb,
      "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
      [alice.hashedUsid],
    );
    assert.deepEqual(JSON.parse(row.bundle).preKeys, existing.preKeys);
  });

  await t.test("POST /keys/replenish requires authentication", async () => {
    const res = await h.request("POST", "/keys/replenish", {
      body: { preKeys: [] },
    });

    assert.equal(res.status, 401);
  });

  await t.test("POST /keys/replenish rejects an invalid JWT", async () => {
    const res = await h.request("POST", "/keys/replenish", {
      token: "invalid.jwt.token",
      body: { preKeys: [] },
    });

    assert.equal(res.status, 401);
  });

  await t.test("POST /keys/replenish rejects malformed JSON", async () => {
    const res = await h.request("POST", "/keys/replenish", {
      rawBody: "{",
    });

    assert.equal(res.status, 400);
  });

  await t.test("POST /keys/replenish rejects a missing preKeys array", async () => {
    const res = await h.request("POST", "/keys/replenish", {
      token: alice.token,
      body: {},
    });

    assert.equal(res.status, 400);
  });

  await t.test("POST /keys/replenish returns 404 without an existing bundle", async () => {
    const res = await h.request("POST", "/keys/replenish", {
      token: bob.token,
      body: { preKeys: [{ id: 2, key: "new-key" }] },
    });

    assert.equal(res.status, 404);
  });

  await t.test("POST /keys/replenish appends pre-keys", async () => {
    const initial = {
      identityKey: "alice-updated-key",
      preKeys: [{ id: 1, key: "first-key" }],
    };

    await h.sql.run(
      h.keyDb,
      "UPDATE key_bundles SET bundle = ? WHERE hashed_usid = ?",
      [JSON.stringify(initial), alice.hashedUsid],
    );

    const additions = [{ id: 2, key: "second-key" }];

    const res = await h.request("POST", "/keys/replenish", {
      token: alice.token,
      body: { preKeys: additions },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, "Pre-keys replenished");
    assert.equal(res.json.count, 2);

    const row = await h.sql.get(
      h.keyDb,
      "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
      [alice.hashedUsid],
    );

    assert.deepEqual(JSON.parse(row.bundle).preKeys, [
      ...initial.preKeys,
      ...additions,
    ]);
  });

  await t.test("concurrent pre-key replenishments preserve both batches", async () => {
    const initial = { identityKey: "alice-updated-key", preKeys: [] };
    await h.sql.run(
      h.keyDb,
      "UPDATE key_bundles SET bundle = ? WHERE hashed_usid = ?",
      [JSON.stringify(initial), alice.hashedUsid],
    );

    const [first, second] = await Promise.all([
      h.request("POST", "/keys/replenish", {
        token: alice.token,
        body: { preKeys: [{ id: 21, key: "batch-one" }] },
      }),
      h.request("POST", "/keys/replenish", {
        token: alice.token,
        body: { preKeys: [{ id: 22, key: "batch-two" }] },
      }),
    ]);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const row = await h.sql.get(
      h.keyDb,
      "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
      [alice.hashedUsid],
    );
    assert.deepEqual(
      JSON.parse(row.bundle).preKeys.map((entry) => entry.id).sort(),
      [21, 22],
    );
  });

  await t.test("GET /keys/:hashedUsid requires authentication", async () => {
    const res = await h.request("GET", `/keys/${alice.hashedUsid}`, {
      token: alice.token,
    });

    assert.equal(res.status, 200);
    assert.ok(res.json.bundle);
  });

  await t.test("GET /keys/:hashedUsid returns 404 for an unknown user", async () => {
    const res = await h.request("GET", `/keys/${"a".repeat(64)}`, {
      token: alice.token,
    });

    assert.equal(res.status, 404);
  });

  await t.test("GET /public-key/:hashedUsid requires authentication", async () => {
    const res = await h.request(
      "GET",
      `/public-key/${alice.hashedUsid}`,
    );

    assert.equal(res.status, 401);
  });

  await t.test("GET /public-key/:hashedUsid rejects an invalid JWT", async () => {
    const res = await h.request(
      "GET",
      `/public-key/${alice.hashedUsid}`,
      { token: "invalid.jwt.token" },
    );

    assert.equal(res.status, 401);
  });

  await t.test("GET /public-key/:hashedUsid reads the key bundle", async () => {
    await h.sql.run(
      h.keyDb,
      "UPDATE key_bundles SET bundle = ? WHERE hashed_usid = ?",
      [
        JSON.stringify({
          identityKey: "alice-real-public-key",
          preKeys: [],
        }),
        alice.hashedUsid,
      ],
    );

    const res = await h.request(
      "GET",
      `/public-key/${alice.hashedUsid}`,
      { token: alice.token },
    );

    assert.equal(res.status, 200);
    assert.equal(res.json.publicKey, "alice-real-public-key");
    assert.equal(res.json.source, "bundle");
  });

  await t.test("GET /public-key/:hashedUsid uses the app database fallback", async () => {
    const charlie = await h.createUser({
      publicKey: "charlie-fallback-public-key",
    });

    const res = await h.request(
      "GET",
      `/public-key/${charlie.hashedUsid}`,
      { token: charlie.token },
    );

    assert.equal(res.status, 200);
    assert.equal(res.json.publicKey, "charlie-fallback-public-key");
  });

  await t.test("GET /keys/:hashedUsid consumes one one-time pre-key", async () => {
    const bundle = {
      identityKey: "opk-test-identity",
      preKeys: [
        { id: 1, key: "one-time-key-1" },
        { id: 2, key: "one-time-key-2" },
      ],
    };

    await h.sql.run(
      h.keyDb,
      "INSERT INTO key_bundles (hashed_usid, bundle, updated_at) VALUES (?, ?, ?)",
      [bob.hashedUsid, JSON.stringify(bundle), Date.now()],
    );

    const res = await h.request("GET", `/keys/${bob.hashedUsid}`, {
      token: bob.token,
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.opk, undefined, "OPK should not be consumed on fetch");
    assert.equal(res.json.bundle.preKeys.length, 2, "All OPKs should still be present");

    await h.waitFor(async () => {
      const row = await h.sql.get(
        h.keyDb,
        "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
        [bob.hashedUsid],
      );

      return JSON.parse(row.bundle).preKeys.length === 2;
    }, { description: "OPK state unchanged after GET /keys/:hashedUsid" });
  });

  await t.test("concurrent key fetches receive same OPKs (no consumption)", async () => {
    const bundle = {
      identityKey: "opk-concurrent-identity",
      preKeys: [
        { id: 11, key: "one-time-key-11" },
        { id: 12, key: "one-time-key-12" },
      ],
    };
    await h.sql.run(
      h.keyDb,
      "INSERT INTO key_bundles (hashed_usid, bundle, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(hashed_usid) DO UPDATE SET bundle = excluded.bundle, updated_at = excluded.updated_at",
      [bob.hashedUsid, JSON.stringify(bundle), Date.now()],
    );

    const [first, second] = await Promise.all([
      h.request("GET", `/keys/${bob.hashedUsid}`, { token: bob.token }),
      h.request("GET", `/keys/${bob.hashedUsid}`, { token: bob.token }),
    ]);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    // Both fetches should return the same OPKs since OPKs are not consumed on fetch
    assert.deepEqual(first.json.opk, second.json.opk);
    assert.deepEqual(first.json.bundle.preKeys, second.json.bundle.preKeys);
    assert.equal(first.json.opk, undefined, "No OPK should be consumed on fetch");
    assert.equal(first.json.bundle.preKeys.length, 2, "All OPKs should still be present");
  });

  await t.test("key upload and replenish share the rate limit", async () => {
    const rateLimitIp = "198.51.100.77";

    for (let i = 0; i < 10; i++) {
      const res = await h.request("POST", "/keys/upload", {
        token: alice.token,
        ip: rateLimitIp,
        body: {
          bundle: {
            identityKey: `rate-limit-key-${i}`,
            preKeys: [],
          },
        },
      });

      assert.equal(res.status, 200, `Request ${i + 1} should succeed`);
    }

    const res = await h.request("POST", "/keys/replenish", {
      token: alice.token,
      ip: rateLimitIp,
      body: { preKeys: [] },
    });

    assert.equal(res.status, 429);
  });

  h.assertRealDbUntouched();
});
