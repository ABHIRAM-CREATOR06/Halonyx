const { test } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { startHarness, TEST_JWT_SECRET } = require("./rest_harness");
const { hashUSID } = require("../backend/utils");

test("POST /connect", async (t) => {
  const h = await startHarness();
  const alice = await h.createUser({ name: "Alice", password: "alicePass123" });

  t.after(async () => {
    const errors = await h.stop();
    assert.deepEqual(errors, []);
  });

  await t.test("rejects missing or invalid credentials", async () => {
    for (const body of [{}, { usid: "", email: "" }, { email: "invalid" }]) {
      const res = await h.request("POST", "/connect", { body });
      assert.equal(res.status, 400);
    }
  });

  await t.test("connects using the canonical hashed USID requires a password", async () => {
    // USID-based connect without any proof of possession must be rejected.
    const noPass = await h.request("POST", "/connect", {
      body: { usid: alice.hashedUsid },
    });
    assert.equal(noPass.status, 401);
    assert.deepEqual(noPass.json, { error: "Authentication required: provide password or session token" });

    // With the correct password it works.
    const res = await h.request("POST", "/connect", {
      body: { usid: alice.hashedUsid, password: "alicePass123" },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, "Connected successfully");
    assert.equal(res.json.usid, alice.hashedUsid);
    assert.equal(res.json.name, alice.name);
    assert.equal(res.json.email, alice.email);

    const payload = jwt.decode(res.json.token);
    assert.equal(payload.userId, alice.userId);
    assert.equal(payload.hashedUsid, alice.hashedUsid);
  });

  await t.test("connects using USID with wrong password is rejected", async () => {
    const res = await h.request("POST", "/connect", {
      body: { usid: alice.hashedUsid, password: "wrongPass" },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(res.json, { error: "Invalid password" });
  });

  await t.test("connects using USID with valid session token", async () => {
    const token = h.mintToken({ userId: alice.userId, hashedUsid: alice.hashedUsid });
    const res = await h.request("POST", "/connect", {
      body: { usid: alice.hashedUsid },
      headers: { authorization: `Bearer ${token}` },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.usid, alice.hashedUsid);
  });

  await t.test("connects using legacy raw USID with null password_hash is rejected", async () => {
    const rawUsid = "legacy-connect-test-usid";
    const hashedUsid = hashUSID(rawUsid);

    // Legacy account with no password hash.
    await h.sql.run(
      h.idDb,
      `INSERT INTO users_metadata (name, email, hashed_usid, password_hash)
       VALUES (?, ?, ?, ?)`,
      ["Legacy User", "legacy@example.com", hashedUsid, null],
    );

    // No password → rejected.
    const noPass = await h.request("POST", "/connect", {
      body: { usid: rawUsid },
    });
    assert.equal(noPass.status, 401);

    // A password cannot be set on a NULL-password_hash account via connect.
    const withPass = await h.request("POST", "/connect", {
      body: { usid: rawUsid, password: "newPass123" },
    });
    assert.equal(withPass.status, 401);
    assert.deepEqual(withPass.json, { error: "Account has no password set; cannot claim" });
  });

  await t.test("connects using email with correct password", async () => {
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email, password: "alicePass123" },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.usid, alice.hashedUsid);
    assert.equal(res.json.email, alice.email);
  });

  await t.test("connects using email with wrong password is rejected", async () => {
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email, password: "wrongPass" },
    });

    assert.equal(res.status, 401);
    assert.deepEqual(res.json, { error: "Invalid password" });
  });

  await t.test("connects using email without password or token is rejected", async () => {
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email },
    });

    assert.equal(res.status, 401);
  });

  await t.test("connects using email with valid session token", async () => {
    const token = h.mintToken({ userId: alice.userId, hashedUsid: alice.hashedUsid });
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email },
      headers: { authorization: `Bearer ${token}` },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.usid, alice.hashedUsid);
  });

  await t.test("connects using email with token for different account is rejected", async () => {
    const bob = await h.createUser({ name: "Bob", password: "bobPass123" });
    const bobToken = h.mintToken({ userId: bob.userId, hashedUsid: bob.hashedUsid });
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email },
      headers: { authorization: `Bearer ${bobToken}` },
    });

    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { error: "Token does not match this account" });
  });

  await t.test("connect route is rate-limited per IP", async () => {
    const ip = "198.51.100.50";
    let limited = false;
    for (let i = 0; i < 15; i += 1) {
      const res = await h.request("POST", "/connect", {
        ip,
        body: { email: "nonexistent@example.com", password: "rateLimitPass123" },
      });
      if (res.status === 429) {
        limited = true;
        break;
      }
      assert.equal(res.status, 404, `unexpected status ${res.status} on attempt ${i}`);
    }
    assert.ok(limited, "connect route should rate-limit after repeated attempts");
  });

  await t.test("token contains an expiry (exp) claim", async () => {
    const res = await h.request("POST", "/connect", {
      body: { email: alice.email, password: "alicePass123" },
    });
    assert.equal(res.status, 200);
    const payload = jwt.verify(res.json.token, TEST_JWT_SECRET);
    assert.ok(payload.exp, "token should have an expiry claim");
    assert.ok(payload.exp > Math.floor(Date.now() / 1000), "expiry should be in the future");
  });

  await t.test("returns 404 for an unknown USID", async () => {
    const res = await h.request("POST", "/connect", {
      body: { usid: "unknown-user-id" },
    });

    assert.equal(res.status, 404);
  });

  await t.test("returns 404 for an unknown email", async () => {
    const res = await h.request("POST", "/connect", {
      body: { email: "unknown@example.com" },
    });

    assert.equal(res.status, 404);
  });

  await h.assertRealDbUntouched();
});
