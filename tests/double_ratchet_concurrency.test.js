const test = require("node:test");
const assert = require("node:assert/strict");
const CryptoUtils = require("../protocol/crypto_utils");
const DoubleRatchet = require("../protocol/double_ratchet");

test("DoubleRatchet.encrypt serializes concurrent calls on the same session", async (t) => {
  const cryptoUtils = new CryptoUtils();

  // Generate shared secret and key pairs for Alice and Bob
  const sharedSecret = cryptoUtils.generateRandomBytes(32);
  const aliceEk = await cryptoUtils.generateDhKeyPair();
  const bobEk = await cryptoUtils.generateDhKeyPair();

  // Initialize Alice's session (initiator)
  const aliceDr = new DoubleRatchet(cryptoUtils);
  await aliceDr.initialize(sharedSecret, bobEk.publicKeyBytes, true, aliceEk);

  // Initialize Bob's session (responder)
  const bobDr = new DoubleRatchet(cryptoUtils);
  await bobDr.initialize(sharedSecret, aliceEk.publicKeyBytes, false, bobEk);

  // Concurrency test: patch _kdfChainKey to pause between receiving chain key
  // and returning. This forces two encrypt() calls to interleave at the async
  // point, deriving keys from the same chain-key state. Without the fix, this
  // causes permanent ratchet desynchronization.
  const originalKdfChainKey = aliceDr._kdfChainKey.bind(aliceDr);
  let release1 = null;
  let release2 = null;
  const pause1 = new Promise((resolve) => { release1 = resolve; });
  const pause2 = new Promise((resolve) => { release2 = resolve; });
  let pauseCount = 0;

  aliceDr._kdfChainKey = async (chainKey) => {
    pauseCount++;
    if (pauseCount === 1) {
      await pause1;
    } else if (pauseCount === 2) {
      await pause2;
    }
    return originalKdfChainKey(chainKey);
  };

  // Start both encrypt calls concurrently
  const p1 = aliceDr.encrypt("message A");
  const p2 = aliceDr.encrypt("message B");

  // Wait for both to enter the paused state (on unfixed code, both pause;
  // on fixed code, only the first pauses while the second is queued)
  await new Promise((resolve) => setTimeout(resolve, 50));

  release1();
  release2();

  const [enc1, enc2] = await Promise.all([p1, p2]);

  // Both should decrypt correctly on Bob's side
  let decrypt1Ok = false;
  let decrypt2Ok = false;

  try {
    const dec1 = await bobDr.decrypt(enc1);
    assert.equal(dec1, "message A");
    decrypt1Ok = true;
  } catch (e) {
    // Expected to fail if desynced
  }

  try {
    const dec2 = await bobDr.decrypt(enc2);
    assert.equal(dec2, "message B");
    decrypt2Ok = true;
  } catch (e) {
    // Expected to fail if desynced
  }

  if (!decrypt1Ok || !decrypt2Ok) {
    console.log(`CONCURRENCY BUG REPRODUCED: decrypt1Ok=${decrypt1Ok}, decrypt2Ok=${decrypt2Ok}`);
  }

  assert.ok(decrypt1Ok, "First concurrent encrypt must decrypt correctly");
  assert.ok(decrypt2Ok, "Second concurrent encrypt must decrypt correctly");
});

test("DoubleRatchet.encrypt serializes concurrent calls across multiple messages", async (t) => {
  const cryptoUtils = new CryptoUtils();

  const sharedSecret = cryptoUtils.generateRandomBytes(32);
  const aliceEk = await cryptoUtils.generateDhKeyPair();
  const bobEk = await cryptoUtils.generateDhKeyPair();

  const aliceDr = new DoubleRatchet(cryptoUtils);
  await aliceDr.initialize(sharedSecret, bobEk.publicKeyBytes, true, aliceEk);

  const bobDr = new DoubleRatchet(cryptoUtils);
  await bobDr.initialize(sharedSecret, aliceEk.publicKeyBytes, false, bobEk);

  // Send 10 concurrent encrypt calls
  const messages = ["msg-0", "msg-1", "msg-2", "msg-3", "msg-4", "msg-5", "msg-6", "msg-7", "msg-8", "msg-9"];
  const promises = messages.map((msg) => aliceDr.encrypt(msg));

  const encrypted = await Promise.all(promises);

  // All message numbers should be unique
  const numbers = encrypted.map((e) => e.header.n);
  assert.equal(new Set(numbers).size, numbers.length, "All concurrent encrypts should have unique message numbers");

  // All should decrypt correctly on Bob's side
  for (let i = 0; i < encrypted.length; i++) {
    const decrypted = await bobDr.decrypt(encrypted[i]);
    assert.equal(decrypted, messages[i], `Message ${i} should decrypt correctly`);
  }
});
