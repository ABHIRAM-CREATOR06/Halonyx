# Halonyx Cryptographic Audit

A whitepaper on the Signal Protocol (X3DH + Double Ratchet) end-to-end encrypted messaging implementation

**Date:** December 2026  
**Scope:** `protocol/`, `backend/server.js` key/auth endpoints, `frontend/js/app.js` WebSocket handling

---

## Abstract

I reviewed the Halonyx cryptography — the Signal Protocol implementation in `protocol/`, the key/auth endpoints in `backend/server.js`, and the WebSocket message handling in `frontend/js/app.js`. This is a static code review; I didn't modify anything and I didn't run the test suite as part of this analysis. The principles and review techniques were discussed with a teammate and informed by feedback from the r/crypto, r/privacy, r/askprivacy, r/AskNetsec, r/netsec, and r/DigitalPrivacy communities.

Bottom line up front: the active E2EE path follows the *shape* of Signal and fails closed on decryption errors, but it is **not** a faithful Signal implementation. There are custom KDF details (missing domain separation), a custom tie-break, unauthenticated key-bundle fetch enabling key substitution and OPK exhaustion, session/pre-key state mutated before authentication completes, no signed pre-key rotation, and safety numbers that exist but aren't enforced. On top of that, `/connect` and `/signup` issue tokens for an email alone — a critical authentication problem independent of the E2EE layer.

---

## 1. What I looked at

- `protocol/cryptoUtils.js` — AES-GCM, HMAC-SHA-256, HKDF-SHA-256, X25519, Ed25519
- `protocol/x3dh.js` — X3DH key exchange (initiator and responder)
- `protocol/double_ratchet.js` — Double Ratchet encrypt/decrypt with skipped-message keys
- `protocol/envelope.js` — Message envelope construction (v: 1)
- `protocol/signal_protocol.js` — E2EE coordinator, session management, encrypt/decrypt, safety numbers
- `protocol/idb_key_store.js` — IndexedDB persistence for keys and sessions
- `protocol/session.js` and `protocol/key_management.js` — legacy session/key code, loaded by `index.html`
- `backend/server.js` — signup, connect, key upload/replenish/fetch, public keys, WebSocket server, mailbox
- `frontend/js/app.js` — WebSocket message handling (`handleWSMessage`), session recovery, rate limiting

**Threat model:** The attacker controls the relay and network — read, drop, replay, reorder, alter, inject — and has full source code. Endpoints are uncompromised unless a finding concerns key compromise.

---

## 2. Verdicts at a glance

| # | Principle | Verdict | One-line summary |
|---|-----------|---------|------------------|
| 1 | Kerckhoffs / Shannon's maxim | PASS | Security rests on keys; caveats: JWT secret and UDP bridge constant |
| 2 | Schneier's Law | UNVERIFIED | No independent review; claims rest on author and internal tests |
| 3 | Don't roll your own crypto | FAIL | Custom tie-break, missing KDF domain separation, unsigned binding gaps |
| 4 | Dolev-Yao attacker | FAIL | Unauthenticated key-bundle fetch; OPK exhaustion; key substitution |
| 5 | Horton principle | FAIL | Identity keys not in AEAD; signing key not bound to identity key |
| 6 | Cryptographic doom principle | FAIL | Pre-key deleted and session saved before authentication |
| 7 | Key separation | PASS | Each key has one purpose (active code) |
| 8 | Nonce & key uniqueness | FAIL | Concurrent encrypt calls reuse one message key |
| 9 | Fail closed | FAIL | State saved before authentication; JWTs never expire |
| 10 | Forward secrecy / PCS | FAIL | Signed pre-key never rotated |

---

## 3. What needs fixing first (priority order)

### P1 — Critical: `/connect` and `/signup` issue tokens for an email alone

`backend/server.js` — `/signup` and `/connect` both accept an email address, look up or create a `hashed_usid`, and issue a JWT binding that email to a USID. An attacker who knows or guesses a target's email gets a valid JWT for that account, no secrets required. They can then impersonate the user at the HTTP layer and pull key bundles.

**Fix:** Require proof of possession before binding an email to a USID and issuing a token — email confirmation, USID plus password, or an existing session token.

### P2 — Critical: Handshakes delete a pre-key and save a session before anything authenticates

`protocol/signal_protocol.js` — `acceptSession` removes the one-time pre-key from local state and persists it (`saveOpkState`) before the shared secret is derived. A malformed X3DH init can consume a pre-key without ever establishing a valid session, feeding pre-key exhaustion and forcing 3-DH fallback.

**Fix:** Derive and authenticate the shared secret first. Only mutate and persist pre-key state after successful derivation.

### P3 — Critical: The tie-break closes the old session before the new one succeeds

`frontend/js/app.js` — The X3DH tie-break calls `signalProtocol.closeSession(from)` *before* `acceptSession` returns. If the replacement handshake fails, the victim has no session. If it succeeds under attacker control, the attacker's session replaces the victim's.

**Fix:** Close the old session only after `acceptSession` resolves successfully; keep both sessions until convergence is confirmed.

---

## 4. Detailed findings

### 1. Kerckhoffs / Shannon's maxim — PASS

Security depends on keys, not secret algorithms. The E2EE path uses X25519 DH, Ed25519 signing, AES-GCM message keys, and HKDF/HMAC chain/root keys. Private keys stay as non-exported `CryptoKey` objects — they're never serialized as raw bytes.

**Caveats:** `JWT_SECRET` is a server shared secret for auth tokens. The sentinel string `"placeholder-public-key"` is used as a security decision point. The WS→UDP emergency bridge hardcodes `token: "INTERNAL_UDP_SECRET"`. These are infrastructure/auth secrets, not E2EE keys, but they violate strict Kerckhoffs.

**Fix:** Rotate `JWT_SECRET` and `INTERNAL_UDP_SECRET` via environment variables. Replace `"placeholder-public-key"` with an explicit null check.

---

### 2. Schneier's Law — UNVERIFIED

I can't confirm this is secure because there's no independent review. Comments like "Fixed Implementation" and "Bug N fix" in `protocol/x3dh.js` are self-assertions. No one has compared this against official Signal test vectors, and there's no fuzzing or formal verification. The test suite passes (310 tests), but that only shows the code does what the author expects — not that it matches Signal.

**Fix:** Get an independent cryptographic review. Add test vectors and property-based tests.

---

### 3. Don't roll your own crypto — FAIL

There are several departures from the specified Signal constructions:

**Missing domain separation in the X3DH KDF.** The shared-secret derivation concatenates DH outputs directly into HKDF without the Signal-specified `0xFF` prefix (`protocol/x3dh.js:146–151`).

**Custom simultaneous-init tie-break.** The code compares `localSessionId < data.sessionId` lexicographically (`frontend/js/app.js:1305–1324`). Session IDs are client-generated, so an attacker can generate UUIDs until one compares greater than the victim's and force the victim to replace its established session.

**Identity keys not in AEAD.** The Double Ratchet header AAD (`protocol/double_ratchet.js:63–70`) covers header fields but not the sender identity key. The per-message AEAD doesn't authenticate who the sender claims to be.

**Signing key not bound to the identity key.** The Ed25519 signing key is generated independently and never cryptographically bound to the X25519 identity key (`protocol/x3dh.js:38–58`). An attacker who substitutes one key can present a mismatched pair.

**Fix:** Add domain separation to the X3DH KDF; reject `x3dh_init` when an established session already exists; bind identity keys into the AEAD; cryptographically bind the signing key to the identity key.

---

### 4. Dolev-Yao attacker — FAIL

The attacker controls the relay/network: read, drop, replay, reorder, alter, inject.

**Key substitution via unauthenticated key-bundle fetch.** `GET /keys/:hashedUsid` (`backend/server.js:651`) has no authentication middleware. The frontend fetches `/keys/:peerUsid` with no `Authorization` header (`protocol/signal_protocol.js:252`). The relay can return the attacker's bundle instead of Bob's, and Alice runs X3DH with the attacker's identity key.

**OPK exhaustion → forced 3-DH downgrade.** `GET /keys/:hashedUsid` does `bundle.preKeys.shift()` (`backend/server.js:666`), consuming an OPK on every fetch with no auth and no endpoint-specific rate limit. The frontend recovery path (`app.js:1159–1165`) triggers this fetch repeatedly. Once server OPKs are drained, legitimate initiators fall back to 3-DH (`signal_protocol.js:289–297`).

**Replay and unknown key share.** `x3dh_init` replay after a session exists returns `{status: "existing"}` and preserves the session — safe. Replay before a session consumes an OPK or fails — bounded. Double Ratchet message replay is rejected by consumed-message-number checks. Unknown key share is mitigated only by out-of-band safety-number verification, which isn't enforced.

**Fix:** Authenticate `GET /keys/:hashedUsid`; stop auto-consuming OPKs on fetch or rate-limit the endpoint; enforce safety-number verification before sending.

---

### 5. Horton principle — FAIL

Not everything that affects meaning is authenticated:

**Identity keys aren't in the AEAD data.** The Double Ratchet header AAD covers header fields but not the sender identity key. The per-message AEAD doesn't authenticate sender identity.

**The signing key isn't bound to the identity key.** The Ed25519 signing key is generated independently and never cryptographically bound to the X25519 identity key. An attacker who substitutes one key can present a mismatched identity/signing pair.

Identity binding happens at session creation, not per-message. This is acceptable given per-session keys, but the gap feeds into Principle 4 (key substitution via unauthenticated `/keys/:hashedUsid`).

**Fix:** Include identity keys in the AEAD associated data; cryptographically bind the signing key to the identity key (e.g., sign the identity key, or derive both from one seed).

---

### 6. Cryptographic doom principle — FAIL

Something is acted on before authentication:

**Pre-key deleted and session saved before authentication.** In `signal_protocol.acceptSession`, the one-time pre-key is removed from local state and persisted to IndexedDB before the shared secret is derived. A malformed X3DH init can destroy a pre-key without establishing a valid session.

**Old session closed before the new one succeeds.** The tie-break path in `app.js` closes the old session before `acceptSession` returns. If the replacement handshake fails, the victim has no session; if it succeeds under attacker control, the attacker's session replaces the victim's.

**Fix:** Derive and authenticate the shared secret first; mutate and persist pre-key state only after successful derivation. Close the old session only after `acceptSession` resolves successfully.

---

### 7. Key separation — PASS

Each key in the active code has one purpose:

- Identity X25519 → X3DH DH1 only
- Signing Ed25519 → SPK signature only (never DH)
- Signed pre-key X25519 → X3DH DH1/DH3 only
- Ephemeral X25519 → X3DH DH2/DH3/DH4, then initial Double Ratchet DH key
- Chain/root keys → derived with distinct `info` labels (`'HalonyxX3DH'`, `'HalonyxRatchet'`, `'HalonyxSafetyNumber'`)
- Ed25519 is never used for X25519 DH and vice versa

**Caveat:** Dead code in `protocol/key_management.js` uses the identity key for HMAC signing — wrong key, wrong primitive — but it's not on the active path.

---

### 8. Nonce and key uniqueness — FAIL

Concurrent `encrypt` calls on the same Double Ratchet session reuse one message key. `DoubleRatchet.encrypt` mutates `this.Ns` and `this.sendingChainKey` without a lock and contains `await` points. Two concurrent calls interleave and derive keys from the same chain-key state, labeling them with different message numbers. `decrypt` has a serialization queue (`_decryptQueue`) but `encrypt` doesn't.

**Fix:** Add a per-session encrypt mutex/queue mirroring `_decryptQueue`. It serializes encrypts — tiny latency cost, no security downside.

---

### 9. Fail closed — FAIL

Decrypt errors restore ratchet state and rethrow — no plaintext fallback. The relay rejects plaintext message content.

**But:** session and pre-key state is saved before authentication completes (Principle 6), so a handshake failure can leave mutated state persisted. And JWTs are issued with **no expiration** — `jwt.sign({userId, hashedUsid}, JWT_SECRET)` with no `expiresIn`. A stolen token grants permanent access until the secret is rotated.

**Fix:** Add `expiresIn` to JWTs; rotate `JWT_SECRET` on compromise; persist handshake state only after authentication.

---

### 10. Forward secrecy / PCS — FAIL

**Forward secrecy holds.** Chain keys derive one-way; ephemeral X3DH and OPK keys are deleted after use; compromise of current state doesn't reveal past messages.

**Post-compromise security does not.** The sender doesn't rotate its DH key on every `encrypt` — it reuses `this.dhPublicKeyBytes` until `_dhRatchetReceive` occurs. Future messages stay decryptable until the peer replies with a new DH key.

**The signed pre-key is never rotated.** No rotation path exists in `protocol/` or `backend/`. A long-lived signed pre-key means one identity-key compromise lets an attacker impersonate the user indefinitely across all new sessions.

**Stolen key → exposure:**

| Stolen material | Past messages | Future messages |
|-----------------|---------------|-----------------|
| Current chain key | Safe | Exposed until next DH ratchet |
| Identity + signed pre-key | Safe (`EKa` deleted) | Attacker impersonates the user |
| Ephemeral X3DH key | N/A (deleted) | N/A |

**Fix:** Rotate signed pre-keys periodically; optionally rotate the sender's DH key every N messages.

---

## 5. Legacy / unverified code

`protocol/session.js` and `protocol/key_management.js` are loaded by `frontend/index.html`. They contain apparent bugs (`createInitialMessage` called with the wrong argument shape; SPK signed with the identity key via HMAC; `Math.random()` key IDs), but their actual role in the running app couldn't be confirmed in this review. Marked **UNVERIFIED** pending integration testing.

---

## 6. What I didn't check

- Deep trace of `handleWSMessage()` beyond the findings above
- IndexedDB same-origin / XSS beyond the `extractable: true` private-key observation
- Transport-layer TLS/WSS (deployment concern)
- Correctness of the browser/Node Web Crypto implementation (relied upon, not audited)
- Rate-limiter effectiveness beyond the findings above
- Running the test suite as part of this review (tests are author-written; separately, `npm test` reports 310 pass, 0 fail)

---

## Bottom line

The active E2EE path follows the *shape* of Signal and fails closed on decryption errors, but it's not a faithful Signal implementation. Custom KDF details, a custom tie-break, unauthenticated key-bundle fetch, state mutated before authentication, no signed pre-key rotation, and unenforced safety numbers. Plus `/connect` and `/signup` issue tokens for an email alone — a critical authentication failure independent of the E2EE layer.

---

*End of whitepaper*
