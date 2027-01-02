# Halonyx — Security Issues & Remediation Status

This document catalogs security issues identified during the Halonyx security audit, their affected code paths, root causes, attack scenarios, and remediation status.

---

## Table of Contents

1. [Fixed Issues](#fixed-issues)
2. [Open Issues](#open-issues)
3. [Hardening Recommendations](#hardening-recommendations)
4. [Task Backlog](#task-backlog)

---

## Fixed Issues

### F-1: Double Ratchet decrypt mutates ratchet state before AES-GCM authentication

| Field | Value |
|-------|-------|
| **Severity** | Critical |
| **Status** | Fixed |
| **Commit** | `3420df8 fix(crypto): preserve sessions on decrypt failure` |
| **Files** | `protocol/double_ratchet.js` |

#### Root cause

`DoubleRatchet.decrypt()` (line 144-164) performed the following operations **before** AES-GCM authentication at line 162:

1. `_dhRatchetReceive(dhPublicKeyBytes)` — mutated `rootKey`, `receivingChainKey`, `dhPrivateKey`, `dhPublicKeyBytes`, `sendingChainKey` (lines 153-154).
2. Advanced `receivingChainKey` via `_kdfChainKey()` (lines 159-160).

Only after these mutations did it call `this.crypto.decrypt(ciphertext, msgKey, iv, additionalData)` (line 162), which performs AES-GCM authentication. If authentication failed (throwing a `DOMException`), the ratchet state was already irreversibly corrupted.

#### Attack scenario

1. Attacker sends a forged or corrupted ciphertext over the WebSocket `message` path.
2. `decrypt()` mutates the receiving session's ratchet state before authentication.
3. AES-GCM rejects the unauthenticated ciphertext, but the session's chain keys and DH ratchet are already desynchronized from the peer.
4. The session is permanently unusable for decrypting subsequent legitimate messages from that peer.

#### Remediation

`decrypt()` now snapshots all mutable ratchet state before any mutation. On authentication failure (or any error), the original pre-decrypt state is restored before the error propagates. AES-GCM authentication now precedes state commitment.

#### Code change

```js
// Before (vulnerable):
if (isDifferentKey) {
  this._lastPeerRatchetKey = dhPublicKeyBytes;
  await this._dhRatchetReceive(dhPublicKeyBytes);  // mutates state before auth
}
if (!this.receivingChainKey) throw new Error('[DR] No receiving chain key');
const [msgKey, newCK] = await this._kdfChainKey(this.receivingChainKey);
this.receivingChainKey = newCK;  // mutates state before auth
const plaintext = await this.crypto.decrypt(ciphertext, msgKey, iv, additionalData);  // auth happens here

// After (fixed):
const snapshot = { ...all mutable state... };
try {
  // ... same mutations ...
  const plaintext = await this.crypto.decrypt(ciphertext, msgKey, iv, additionalData);
  return new TextDecoder().decode(plaintext);
} catch (e) {
  // Restore pre-decrypt state
  this.rootKey = snapshot.rootKey;
  // ... etc ...
  throw e;
}
```

---

### F-2: Decrypt failure automatically destroys established session

| Field | Value |
|-------|-------|
| **Severity** | Critical |
| **Status** | Fixed |
| **Commit** | `3420df8 fix(crypto): preserve sessions on decrypt failure` |
| **Files** | `frontend/js/app.js` |

#### Root cause

`handleWSMessage()` `case "message"` (lines 912-925) called `closeSession(from)` followed by `recoverSession(from)` on **any** `decrypt()` exception:

```js
} catch (e) {
  console.error("[E2EE] Decryption failed", e);
  await signalProtocol.closeSession(from);   // destroys established session
  void recoverSession(from);                   // forces fresh X3DH handshake
  displayContent = "[Encrypted message — secure session is refreshing...]";
}
```

`closeSession()` deletes the in-memory `DoubleRatchet` and the IndexedDB record. `recoverSession()` initiates a new X3DH handshake, meaning a single forged ciphertext caused complete session loss and forced renegotiation.

#### Attack scenario

1. Attacker sends one invalid ciphertext to a peer with an established session.
2. `decrypt()` throws (authentication failure).
3. `closeSession()` deletes the working session; `recoverSession()` starts a new X3DH exchange.
4. All subsequent messages to/from that peer fail until rekeying completes — denial of service.
5. Repeated invalid messages can repeatedly force session reinitialization and unnecessary key generation.

#### Remediation

Removed the automatic `closeSession()` / `recoverSession()` call. Invalid messages are now skipped with a placeholder display string, and the established session is preserved. Subsequent valid messages decrypt normally without unnecessary X3DH reinitialization.

#### Code change

```js
} catch (e) {
  console.error("[E2EE] Decryption failed; session preserved, message skipped", e);
  displayContent = "[Encrypted message — could not be decrypted]";
}
```

### O-4: X3DH tie-break can be abused to force session replacement

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Status** | Fixed |
| **Commit** | `5c43c61 fix(x3dh): identity-key tie-break for session replacement (#21)` |
| **Files** | `frontend/js/app.js`, `protocol/signal_protocol.js`, `protocol/idb_key_store.js`, `tests/x3dh_session_replacement.test.js` |

#### Description

The X3DH tie-break compared `localSessionId < data.sessionId` lexicographically, and on a lost tie-break `app.js` called `acceptSession()`, which returns `existing` and replaces nothing when a session already exists. With simultaneous initialization, both directions then failed with `DR_AUTH_FAILED` because each peer kept a session derived from a different ephemeral key. An attacker could force session replacement by sending an `x3dh_init` whose session ID compared greater than the victim's.

#### Policy (issue #21)

- Persist a session state, pending or confirmed. Pending means we sent an init and have received nothing valid. Confirmed means we accepted the peer's init or successfully decrypted from them.
- An incoming init never replaces a confirmed session; only a manual reset does. This closes the original abuse: an established session cannot be torn down by a forged `x3dh_init`.
- If pending, the init from the lower identity public key (byte order) wins. SessionId tie-breaking and the 10-second timer are removed; the comparison is deterministic and symmetric, so both peers reach the same winner.
- The replacement is derived and persisted before the old session is discarded; any failure leaves the old session unchanged.
- The loser re-encrypts and resends messages sent on the discarded session, without duplicates in the UI.
- Accepted ephemeral keys are persisted and repeats ignored, also after reset.
- A reset keeps pinned identity and signing keys; accepting changed keys is a separate, explicit user action.

#### Why this works

Both peers apply the same ordering to the same two identity public keys, so the lower-key peer wins on both sides and both converge on that peer's session. A confirmed session is never replaced, so a forged `x3dh_init` cannot disrupt an established handshake. Replacement is atomic (derive + persist before discard), so a failed replacement leaves the working pending session usable — there is no `DR_AUTH_FAILED` window.

#### Remediation

- `frontend/js/app.js`: `decideX3dhInit()` (pure, unit-tested) implements the pending/confirmed and identity-key tie-break decision, and the `x3dh_init` handler acts on it. `startX3dhSession()` no longer assigns a session ID or runs the 10-second timer. Replacing a pending session re-encrypts and resends messages sent on it (`resendMessagesOnNewSession`), updating history entries in place so nothing appears twice in the UI.
- `protocol/signal_protocol.js`: `acceptSession()` never replaces an existing session and ignores repeats of an accepted ephemeral key. New `replaceSession()` atomically replaces a pending session (derive + persist before discard; confirmed sessions are rejected). Sessions are persisted as pending or confirmed; a successful decrypt confirms a session; `closeSession()` keeps pinned identity and signing keys across a reset.
- `protocol/idb_key_store.js`: session records now persist the `pending`/`confirmed` status.
- `tests/x3dh_session_replacement.test.js`: 22 tests using real `SignalProtocol` instances cover both delivery orders, late delivery after a reload, exactly-once pre-convergence messages, confirmed-session protection, failed-accept usability, replay-after-reset, and changed-key-after-reset. All pass.

---

## Open Issues

### O-1: Skipped-key cache bounds can make very delayed messages unavailable

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Status** | Fixed |
| **Files** | `protocol/double_ratchet.js`, `protocol/signal_protocol.js` |

#### Description

Version 2 authenticated headers carry `pn` and `n`. The ratchet rejects gaps above `MAX_SKIP = 1000` per chain. Cached keys are capped at `MAX_CACHED_SKIPPED_KEYS = 2000`, expire after seven days, and are evicted oldest-first. Expiry runs while processing messages and serializing state. Keys are indexed by DH public key and message number, and are consumed only after successful authentication. Expired or evicted keys can make sufficiently delayed messages undecryptable. Ratchet state version 4 persists counters and cached keys in the existing IndexedDB session state; older versions are discarded on session loading and require session setup again. Skipped keys are not stored in localStorage.

#### Attack scenario

Delayed messages use cached keys indexed by DH public key and message number. The 1000 gap limit bounds work per chain; the 2000-entry cap bounds storage. Expired or evicted keys make sufficiently delayed messages undecryptable.

#### Recommended fix

Implemented a 1000-message per-chain gap limit, 2000-entry oldest-first cache bound, and seven-day expiry.

---

### O-2: No rate limiting on WebSocket message processing

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Status** | Fixed |
| **Files** | `frontend/js/app.js` (per-peer rate limiter + `handleWSMessage`) |

#### Description

`handleWSMessage()` processes `message` and `x3dh_init` WebSocket events with no per-peer rate limiting, message-count throttling, or cooldown. An attacker controlling a WebSocket client can flood the target peer with invalid ciphertexts or stale `x3dh_init` messages.

#### Attack scenario

1. Attacker opens a WebSocket connection as a registered user.
2. Sends a high volume of `message` events with forged ciphertexts to a target peer.
3. Each triggers `decrypt()` exceptions (even though sessions are now preserved, CPU is consumed on each attempted decrypt).
4. Combined with O-5, can force repeated `recoverSession()` calls and X3DH reinitialization.

#### Implemented fix

Added a per-peer fixed-window rate limiter in `frontend/js/app.js`, enforced inside `handleWSMessage()` **before** any cryptographic or session work:

- Separate fixed-window buckets per (peer, event type) for `message` and `x3dh_init`.
- `message`: 30 events per 10 s per peer (allows bursty direct and group chat); `x3dh_init`: 8 events per 60 s per peer (X3DH key agreement is expensive).
- Rate-limited frames are dropped before `signalProtocol.decrypt()`, `acceptSession()`, and `recoverSession()` — no decrypt, no queue, and no session recovery is triggered for a rejected frame.
- Replays of already-accepted pending messages (post-handshake) are exempt from rate limiting, so normal delivery is not broken by the window that bounded a flood.
- Rejected frames are dropped silently: only a truncated peer prefix (8 chars) and event type are logged. No message content, key, token, or session material is logged.
- Enforcement layer: **client-side**. The expensive crypto work runs on the client in `handleWSMessage()`, so that is where the victim's CPU is protected. (Server-side HTTP/emergency rate limits already exist for signup, key upload, and `emergency_broadcast`; the relay does not add per-peer `message`/`x3dh_init` limits because it faithfully forwards frames and cannot bound client CPU.)

#### Tests

`tests/peer_rate_limiter.test.js` — 7 tests covering limit boundaries, window expiry/reset, normal delivery, per-peer isolation, per-event-type isolation, and snapshot non-sensitivity.

---

### O-3: `recoverSession()` has no cooldown or max-attempt limit

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Status** | Fixed |
| **Files** | `frontend/js/app.js` (`recoverSession`, `markSessionEstablished`, `resetSecureSession`) |

#### Description

`recoverSession()` deduplicates concurrent recovery by peer (`sessionRecoveryRequests` Map) but had no:
- Cooldown period between recovery attempts
- Maximum attempt count
- Exponential backoff

After the deduplicated promise resolves, a new invalid message could immediately trigger another recovery.

#### Attack scenario

1. Attacker sends a stream of invalid `message` events to a peer with an established session.
2. Each invalid message that arrives when no recovery is in-flight triggers `recoverSession()`.
3. `recoverSession()` calls `startX3dhSession()`, which generates new X25519 key pairs and sends `x3dh_init` over WebSocket.
4. This causes unnecessary key generation, network traffic, and session churn.

#### Implemented fix

Added per-peer recovery throttling in `frontend/js/app.js`, enforced inside `recoverSession()` before `startX3dhSession()` runs:

- Separate fixed-window bucket per peer for recovery attempts: **3 attempts per 60 s per peer**, with a **10 s cooldown** between attempts within the window.
- The attempt counter increments on every recovery attempt (success or failure); once the limit is reached, automatic recovery is **suppressed** until the window expires or the user intervenes.
- A successful handshake (`markSessionEstablished`) resets the counter, so legitimate recovery remains available when genuinely needed and successful handshakes are not penalized.
- **Manual intervention unblocks:** the "Reset secure session" button (`resetSecureSession`) clears the recovery block, letting the user force a fresh handshake after the limit is reached.
- Concurrent in-flight recovery remains deduplicated by `sessionRecoveryRequests` (unchanged).
- Suppressed recoveries are logged with only a truncated peer prefix (8 chars) and the reason (`cooldown` / `limit`) — no message content, keys, tokens, or session material.

#### Tests

`tests/recovery_throttle.test.js` — 12 tests covering limit boundaries, cooldown enforcement, window expiry/reset, per-peer isolation, successful-handshake reset, snapshot non-sensitivity, in-flight deduplication, cooldown blocking of repeated recoveries, limit enforcement, and manual reset unblock.

---

### O-5: Persisted ratchet state corruption can survive reload

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Status** | Open |
| **Files** | `protocol/signal_protocol.js:422`, `protocol/double_ratchet.js:169` |

#### Description

`signal_protocol.decrypt()` persists ratchet state to IndexedDB after every successful decrypt (`await this.idb.saveSession(peerUsid, dr.getState())`). `_validateRatchetState()` checks structure (version, key lengths) but cannot detect logically corrupted state (e.g., advanced chain keys that don't match the peer).

On reload (`init()` → `loadAllSessions()` → `restoreState()`), the corrupted persisted state is restored, potentially persisting a broken session across browser restarts.

#### Attack scenario

1. A race condition or prior bug causes ratchet state to be persisted in a corrupted but structurally valid form.
2. User reloads the application.
3. `init()` restores the corrupted session from IndexedDB.
4. All subsequent messages fail to decrypt; user must manually clear session data.

#### Recommended fix

Add a "session generation" counter or hash to persisted state, and validate chain-key continuity against the peer's last known ratchet public key on restore. If validation fails, discard the persisted session and require rekeying.

---

### O-6: Error messages may leak cryptographic details

| Field | Value |
|-------|-------|
| **Severity** | Low |
| **Status** | Fixed |
| **Commit** | `af3e2ab fix(auth): require proof of possession for /signup and /connect email auth (issue #32)` |
| **Files** | `frontend/js/app.js`, `protocol/double_ratchet.js`, `protocol/signal_protocol.js`, `backend/server.js` |

#### Description

`/signup` and `/connect` accepted an email address alone with no proof of possession, allowing an attacker who knows a target's email to obtain a valid JWT for that account and impersonate them at the HTTP layer. Error messages also exposed internal ratchet state details (e.g., `[DR] No receiving chain key`, `[DR] Message counter was already consumed`) and full peer USIDs in some cases.

#### Fix

- `/signup` now requires a `password` field; stores a `scrypt` hash in a new `password_hash` column on `users_metadata`. Re-verification of an existing email requires the correct password.
- `/connect` (both USID and email paths) now requires proof of possession — a password or an existing session token. Token must bind to the same account.
- All Double Ratchet and X3DH errors use stable error codes (`DR_AUTH_FAILED`, `DR_COUNTER`, `X3DH_BAD_SIGNATURE`, etc.) instead of descriptive messages.
- Express error middleware returns fixed JSON (`{ code, error }`) with no stack traces, paths, or request content.
- User-facing messages are generic; message substring checks replaced with code checks.
- No keys, plaintext, tokens, full USIDs, or encrypted payloads are logged.

#### Code changes

- `backend/server.js`: Added Express error middleware that returns `{ code, error }` with no stack traces or request content. All error logging uses category-only messages.
- `frontend/js/app.js`: All crypto/error logging uses error codes instead of raw error objects. Message substring checks replaced with code checks.
- `protocol/double_ratchet.js`: Added `DR_Error` class with error codes (`DR_AUTH_FAILED`, `DR_COUNTER`, `DR_BAD_HEADER`, `DR_MALFORMED_STATE`). All throws use coded errors.
- `protocol/signal_protocol.js`: Added `X3DH_Error` class with error codes (`X3DH_BAD_SIGNATURE`, `X3DH_BAD_IDENTITY`, `X3DH_NO_KEY_BUNDLE`, etc.). All throws use coded errors. "No session with" errors no longer include full peer USID.

---

### F-3: Error exposure — error objects logged with sensitive content

| Field | Value |
|-------|-------|
| **Severity** | Low |
| **Status** | Fixed |
| **Commit** | `af3e2ab fix(auth): require proof of possession for /signup and /connect email auth (issue #32)` |
| **Files** | `frontend/js/app.js`, `backend/server.js`, `protocol/double_ratchet.js`, `protocol/signal_protocol.js` |

#### Description

Error handlers logged raw error objects, error messages, and stack traces, potentially exposing internal implementation details, session state, and peer USIDs to anyone with access to console logs.

#### Fix

- All error logging uses error codes (e.g., `DR_AUTH_FAILED`, `X3DH_BAD_SIGNATURE`, `UNKNOWN`) instead of error objects or messages.
- Express error middleware returns fixed JSON with no stack traces or request content.
- Frontend error handlers log category-only messages with error codes.

---

### F-4: `GET /keys/:hashedUsid` lacks authentication — key bundle can be spoofed

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Status** | Fixed |
| **Commit** | `bb3489e fix(auth): require authentication for GET /keys/:hashedUsid (fixes #35)` |
| **Files** | `backend/server.js` |

#### Description

`GET /keys/:hashedUsid` returned a peer's public key bundle with no authentication. An attacker controlling the relay could substitute their own key bundle for the victim's, causing Alice to run X3DH with the attacker's keys — full E2EE compromise. The endpoint accepted any request with no `Authorization` header.

#### Attack scenario

1. Attacker controls the relay or network between Alice and Bob.
2. When Alice fetches Bob's key bundle, the relay substitutes the attacker's identity and signed pre-key bundle.
3. Alice runs X3DH with the attacker's keys, establishing a session the attacker can decrypt.

**Impact:** Full compromise of E2EE confidentiality for the targeted conversation via key substitution.

#### Fix

Added `authenticate` middleware to `app.get("/keys/:hashedUsid", ...)` so only authenticated peers can fetch key bundles.

---

### F-5: Identity keys not bound into Double Ratchet AEAD

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Status** | Fixed |
| **Commit** | `0b72312 fix(auth): enforce per-peer rate limits for message and x3dh_init WebSocket events (fixes #42)` |
| **Files** | `frontend/js/app.js`, `protocol/double_ratchet.js`, `protocol/signal_protocol.js` |

#### Description

The Double Ratchet AEAD additional data covered only WebSocket header fields (ephemeral public key, counters, IV) — not the long-term identity or signing keys. If an attacker substituted either peer's identity or signing key during X3DH setup, they could establish a valid Double Ratchet session that both peers would accept, enabling a transparent man-in-the-middle attack.

#### Attack scenario

1. Attacker intercepts X3DH `x3dh_init` and substitutes their own identity public key and signing public key.
2. Responder derives a session key bound to the attacker's keys.
3. Responder's safety number check fails unless they manually compare — but most users won't notice.
4. Attacker reads and re-encrypts all messages transparently.

#### Fix

- Added `additionalData` to Double Ratchet: `AD = session_version(1 byte) || IK_A(32) || SIG_A(32) || IK_B(32) || SIG_B(32)` = 129 bytes, initiator's keys first.
- Every `x3dh_init` frame and every `message` frame now uses `AD || header` as the AEAD additional data.
- If either peer's identity or signing key changes, decryption fails — forcing re-verification via safety numbers.
- Header version bumped from 2 to 3; version 2 messages are rejected.
- Both sides derive identical AD during `X3DH.init()`, stored with ratchet state (version 5).

---

## Hardening Recommendations

| # | Recommendation | Priority |
|---|---------------|----------|
| H-1 | Bound skipped-key storage and per-chain derivation work (O-1 / T-26) | Implemented: 2000-entry oldest-first eviction, seven-day expiry, 1000 per-chain gap limit |
| H-2 | Add per-peer WebSocket message rate limiting (O-2) | High | Implemented: per-peer fixed-window rate limiter (30 msg/10s, 8 x3dh_init/60s per peer) in `frontend/js/app.js` |
| H-3 | Add recovery cooldown and max attempts (O-3) | Implemented: per-peer 3-attempt/60s window with 10s cooldown; successful handshake resets counter; manual "Reset secure session" unblocks |
| H-4 | Add session generation/integrity check on persisted state restore (O-5) | Medium |
| H-5 | Generic cryptographic error messages (O-6) | Low | Implemented: stable error codes (DR_AUTH_FAILED, DR_COUNTER, X3DH_BAD_SIGNATURE, etc.), Express error middleware returns fixed JSON, all error logging uses category-only codes |
| H-6 | Add `Rejected` error classification for auth failures vs. malformed messages (distinguish attack types) | Medium |

---

## Task Backlog

| ID | Description | Status |
|----|-------------|--------|
| T-1 | Complete full security audit report (5 confirmed findings from run-1 already exist in `security-audit/run-1/`) | Pending |
| T-2 | Implement O-1 (skipped-keys cap) | Complete |
| T-3 | Implement O-2 (WebSocket rate limiting) | Complete |
| T-4 | Implement O-3 (recovery cooldown) | Complete |
| T-5 | Implement O-4 (tie-break hardening) | Complete |
| T-6 | Implement O-5 (persisted state integrity) | Open |
| T-7 | Implement O-6 (generic error messages) | Complete |
| T-8 | Add skipped-key availability and exhaustion threat to `datathreat.md` | Complete (T-26) |

---

## Affected Files Summary

| File | Role |
|------|------|
| `protocol/double_ratchet.js` | Double Ratchet encrypt/decrypt - **F-1, O-1, O-6 fixed; F-5 fixed** |
| `frontend/js/app.js` | WebSocket message handling - **F-2, O-2, O-3 and O-4 fixed**; **F-4, F-5 fixed** |
| `protocol/signal_protocol.js` | Protocol coordinator - **F-3, F-4 fixed**; version 2 counters/AAD and version 4 session loading |
| `backend/server.js` | REST API and WebSocket server - **F-4 fixed** |
| `tests/decrypt_failure_resilience.test.js` | Decrypt failure and out-of-order delivery regressions |
| `tests/x3dh_opk_consumption.test.js` | Rate limiting and OPK consumption tests |
| `tests/error_exposure.test.js` | Error exposure tests for F-3, F-4, F-5 |
| `tests/x3dh_session_replacement.test.js` | X3DH session replacement / tie-break regressions (issue #21 / O-4) |
