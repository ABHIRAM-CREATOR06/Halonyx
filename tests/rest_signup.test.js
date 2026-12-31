
const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { startHarness, TEST_JWT_SECRET } = require("./rest_harness");
const { hashUSID } = require("../backend/utils");

test("REST signup route", async (t) => {
  const h = await startHarness();

  t.after(async () => {
    const errors = await h.stop();
    assert.deepEqual(errors, []);
  });

  await t.test("rejects a missing name", async () => {
    const res = await h.request("POST", "/signup", {
      body: { email: "missing-name@example.com", password: "secret123" },
    });

    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { error: "Name is required" });
  });

  await t.test("rejects a missing or invalid email", async () => {
    for (const email of [undefined, "invalid-email"]) {
      const res = await h.request("POST", "/signup", {
        body: { name: "Alice", email, password: "secret123" },
      });

      assert.equal(res.status, 400);
      assert.deepEqual(res.json, { error: "Valid email is required" });
    }
  });

  await t.test("rejects a missing password", async () => {
    const res = await h.request("POST", "/signup", {
      body: { name: "Alice", email: "nopassword@example.com" },
    });

    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { error: "Password is required" });
  });

  await t.test("creates a new account and returns a valid token", async () => {
    const res = await h.request("POST", "/signup", {
      body: {
        name: "Alice",
        email: "alice-signup@example.com",
        publicKey: "alice-test-public-key",
        password: "secret123",
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, "Account created");
    assert.ok(res.json.usid);
    assert.ok(res.json.token);

    const payload = jwt.verify(res.json.token, TEST_JWT_SECRET);

    assert.equal(typeof payload.userId, "number");
    assert.equal(payload.hashedUsid, res.json.usid);

    const metadata = await h.sql.get(
      h.idDb,
      "SELECT name, email, hashed_usid, password_hash FROM users_metadata WHERE email = ?",
      ["alice-signup@example.com"],
    );

    assert.equal(metadata.name, "Alice");
    assert.equal(metadata.email, "alice-signup@example.com");
    assert.equal(metadata.hashed_usid, res.json.usid);
    assert.ok(metadata.password_hash, "password hash should be stored");

    const user = await h.sql.get(
      h.db,
      "SELECT public_key_bundle FROM users WHERE hashed_usid = ?",
      [res.json.usid],
    );

    assert.deepEqual(JSON.parse(user.public_key_bundle), {
      identityKey: "alice-test-public-key",
    });
  });

  await t.test("re-verifies an existing email and keeps its identity", async () => {
    const existing = await h.createUser({
      name: "Original Alice",
      email: "existing-alice@example.com",
      password: "originalPass",
    });

    // Wrong password should be rejected
    const wrongRes = await h.request("POST", "/signup", {
      body: {
        name: "Updated Alice",
        email: "existing-alice@example.com",
        password: "wrongPass",
      },
    });
    assert.equal(wrongRes.status, 401);
    assert.deepEqual(wrongRes.json, { error: "Invalid password" });

    const res = await h.request("POST", "/signup", {
      body: {
        name: "Updated Alice",
        email: "existing-alice@example.com",
        password: "originalPass",
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, "Identity re-verified");
    assert.equal(res.json.usid, existing.hashedUsid);

    const payload = jwt.verify(res.json.token, TEST_JWT_SECRET);

    assert.equal(payload.userId, existing.userId);
    assert.equal(payload.hashedUsid, existing.hashedUsid);

    const metadata = await h.sql.get(
      h.idDb,
      "SELECT name, hashed_usid FROM users_metadata WHERE email = ?",
      ["existing-alice@example.com"],
    );

    assert.equal(metadata.name, "Updated Alice");
    assert.equal(metadata.hashed_usid, existing.hashedUsid);
  });

  await t.test("rejects signup for an account whose password_hash is NULL", async () => {
    // An account exists with no password hash (pre-migration / legacy).
    const noPass = await h.sql.run(
      h.idDb,
      "INSERT INTO users_metadata (name, email, hashed_usid, password_hash) VALUES (?, ?, ?, ?)",
      ["NoPass User", "nopass@example.com", hashUSID("nopass-usid"), null],
    );
    await h.sql.run(
      h.db,
      "INSERT INTO users (hashed_usid, public_key_bundle) VALUES (?, ?)",
      [hashUSID("nopass-usid"), JSON.stringify({ identityKey: "pk" })],
    );

    // Claiming it with a new password must be rejected.
    const res = await h.request("POST", "/signup", {
      body: {
        name: "Claimed User",
        email: "nopass@example.com",
        password: "newPass123",
      },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(res.json, { error: "Account has no password set; cannot claim" });

    // The account must remain unclaimed.
    const metadata = await h.sql.get(
      h.idDb,
      "SELECT password_hash FROM users_metadata WHERE email = ?",
      ["nopass@example.com"],
    );
    assert.equal(metadata.password_hash, null);
  });

  await t.test("rejects a non-string password", async () => {
    for (const password of [123, true, null, {}, []]) {
      const res = await h.request("POST", "/signup", {
        body: { name: "NonString", email: "nonstring@example.com", password },
      });
      assert.equal(res.status, 400, `password ${JSON.stringify(password)} should be rejected`);
      assert.equal(res.json.error, "Password must be a string");
    }
  });

  await t.test("rejects a password below the minimum length", async () => {
    const res = await h.request("POST", "/signup", {
      body: { name: "Short", email: "short@example.com", password: "short" },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "Password must be at least 8 characters");
  });

  await t.test("token contains an expiry (exp) claim", async () => {
    const res = await h.request("POST", "/signup", {
      body: {
        name: "Expiry",
        email: "expiry@example.com",
        password: "expiryPass123",
      },
    });
    assert.equal(res.status, 200);
    const payload = jwt.verify(res.json.token, TEST_JWT_SECRET);
    assert.ok(payload.exp, "token should have an expiry claim");
    assert.ok(payload.exp > Math.floor(Date.now() / 1000), "expiry should be in the future");
  });

  await h.assertRealDbUntouched();
});
