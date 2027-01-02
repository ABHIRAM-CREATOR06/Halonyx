# Halonyx — Data Threat Model

**Project:** Halonyx Secure Messaging Application
**Document Type:** Data Threat Analysis
**Date:** 2026-12-31

---

## 1. Overview

This document identifies and analyzes data threats applicable to the Halonyx secure messaging system. It covers threats to data confidentiality, integrity, availability, and authenticity across all layers — frontend (browser), backend (Node.js/Express), transport (WebSocket/UDP/HTTP), storage (SQLite databases), and the dependency supply chain. Each threat is mapped to its attack vector, affected components, severity, and recommended mitigations.

---

## 2. Assets and Data Classification

| Asset | Location | Sensitivity | Description |
|---|---|---|---|
| Plaintext USID | Client memory, JWT payload | **Critical** | 256-bit random identity token; grants full account access |
| Plaintext message content | Client memory, in-transit | **Critical** | Pre-encryption message text |
| Private identity key (IK) | Browser memory / IndexedDB | **Critical** | Long-term X25519 private key; compromises all future sessions |
| Signed pre-key private | Browser memory | **High** | X25519 private key; allows decryption of new sessions |
| One-time pre-key privates | Browser memory | **High** | Single-use ephemeral keys |
| Session / chain keys | Browser memory | **High** | Double Ratchet chain state; loss breaks forward secrecy |
| JWT token | `localStorage`, HTTP headers | **High** | Authentication credential; valid until server restart |
| Hashed USID | SQLite databases, WS wire | **Medium** | SHA-256(USID); used for routing; reversible if USID space is small |
| User email | `identity.db` | **Medium** | Personal identifier; GDPR/privacy-sensitive |
| User display name | `identity.db`, JWT, WS | **Low–Medium** | Non-secret but privacy-sensitive |
| Public key bundle | `keys.db`, `app.db`, API | **Low** | Public by design; integrity matters more than confidentiality |
| Mailbox messages (offline) | `app.db / mailbox` table | **High** | Stored unencrypted on server for offline delivery |
| UDP broadcast content | Network (plaintext UDP) | **High** | Emergency messages sent as cleartext over UDP |
| Group metadata & membership | Client `localStorage` / inside envelope | **High** | Group IDs, member lists, and names; kept client-side inside encrypted Signal envelopes; server blind |
| Sensitive credentials & PII | Client memory (pre-encryption) | **Critical** | API tokens, private keys, credit cards scanned and blocked by client DLP before envelope sealing |
| Third-party dependency code | `node_modules` | **Medium–High** | Transitive packages executing with full server/client privileges |
| Decrypted message content | Browser memory, application state, rendered DOM | **Critical** | Plaintext exists on the recipient endpoint after successful decryption |
| Notification content / previews | Browser notification APIs, operating-system notification center, synced devices | **High** | May expose message content outside the application window |
| Browser profile and local application state | IndexedDB, `localStorage`, browser profile and backups | **High** | May contain authentication state, encrypted history, key objects, and trust-state records |
| Endpoint observation interfaces | Accessibility APIs, screen capture, UI automation, local AI interfaces | **High** | Privileged or user-authorized endpoint features may observe rendered or otherwise exposed content |

---

## 3. Threat Categories and Detailed Analysis

### 3.1 Threat T-01 — Hardcoded JWT Secret

**Category:** Authentication / Credential Exposure
**STRIDE:** Spoofing, Elevation of Privilege
**Severity:** 🔴 Critical

**Description:**
`backend/server.js` contained:
```javascript
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key';
```
If the `JWT_SECRET` environment variable is not set (e.g., during development or a misconfigured deployment), the application fell back to the literal string `'your-secret-key'`. An attacker who knows this default can forge arbitrary JWT tokens for any `userId` and `usid`, gaining full authenticated access to the REST API and WebSocket server without credentials.

**Attack Vector:** Remote. The attacker crafts a JWT signed with `'your-secret-key'` and submits it to any authenticated endpoint (`/add-contact`, `/contacts`, `/pubkey`, etc.).

**Affected Components:** All authenticated REST endpoints, WebSocket `register` flow (indirectly via USID exposure in JWT).

**Impact:** Complete authentication bypass. Attacker can impersonate any user, read contact lists, inject contacts, and access public key bundles.

**Mitigation:** ✅ **Mitigated.** The fallback secret is now generated via `crypto.randomBytes(32).toString('hex')` at boot when `JWT_SECRET` is unset, replacing the hardcoded string. Production deployments should still set `JWT_SECRET` explicitly, since a randomly generated secret rotates on every restart and invalidates existing sessions.

---

### 3.2 Threat T-02 — Plaintext USID in JWT Payload

**Category:** Privacy / Information Disclosure
**STRIDE:** Information Disclosure
**Severity:** 🔴 Critical

**Description:**
The JWT token was created with:
```javascript
jwt.sign({ userId: row.id, usid }, JWT_SECRET)
```
The raw plaintext USID was embedded in the JWT payload. JWTs are Base64-encoded, not encrypted — anyone who can read the token (e.g., from `localStorage`, browser history, server logs, or a network MitM) obtains the plaintext USID. Since the USID is the master secret used to derive all other identifiers, its exposure nullifies the privacy model.

**Attack Vector:** Local (malicious browser extension, XSS) or network (traffic interception if HTTPS is absent).

**Affected Components:** `frontend/js/app.js` (`localStorage.getItem('usid')`), `backend/server.js` JWT creation.

**Impact:** Full identity compromise. Attacker can authenticate as the victim by using the USID to register a WebSocket connection or compute the hashed USID to impersonate the victim.

**Mitigation:** ✅ **Mitigated.** Tokens now carry `hashedUsid` instead of the raw USID (`jwt.sign({ userId, hashedUsid }, ...)`). All REST endpoint handlers reading `req.user.usid` were updated to `req.user.hashedUsid`.

---

### 3.3 Threat T-03 — Offline Mailbox Stores Messages in Plaintext

**Category:** Data at Rest / Confidentiality
**STRIDE:** Information Disclosure
**Severity:** 🔴 Critical

**Description:**
When a recipient was offline, the server stored the message in the `mailbox` table:
```javascript
const storeContent = content || '[encrypted message]';
db.run('INSERT INTO mailbox (..., content) VALUES (?, ?, ?)', [to, userHashedUsid, storeContent]);
```
If the client sent plaintext `content` (which it did in the non-E2EE fallback path), the server stored readable message text in SQLite. Any attacker with read access to `app.db` could read all queued messages for offline users.

**Attack Vector:** Physical database file access, SQL injection, or compromised server.

**Affected Components:** `mailbox` table in `backend/db/app.db`.

**Impact:** Mass message confidentiality breach for all users who were offline at the time of message sending. Defeats the end-to-end encryption model.

**Mitigation:** ✅ **Mitigated.** The offline message delivery logic now explicitly rejects any payload carrying a `content` field or missing an `encrypted` field. The mailbox table is strictly constrained to store only sender-marked ciphertext; unencrypted messages are dropped, and a warning is logged.

**Remaining:**
- SQLite encryption at rest (e.g., SQLCipher) not yet applied to the database file.
- Mailbox message TTL / automatic deletion policy not yet defined.

---

### 3.4 Threat T-04 — UDP Emergency Broadcast Is Unauthenticated and Plaintext

**Category:** Integrity / Spoofing / Information Disclosure
**STRIDE:** Spoofing, Tampering, Information Disclosure
**Severity:** 🔴 Critical

**Description:**
The UDP server on port 9000 accepted UDP datagrams and broadcast their content to all connected WebSocket clients. Without controls, any process on the same host (or network, if the UDP port was publicly reachable) could inject arbitrary emergency broadcast messages at any rate, causing alert flooding ("UDP spamming"). UDP source addresses can also be spoofed.

**Attack Vector:** Local (any process on the server) or remote (if firewall does not block port 9000). UDP source addresses can be spoofed.

**Affected Components:** `backend/server.js` UDP server, `emergency_broadcast` WebSocket handler.

**Impact:** An attacker could send mass fake emergency alerts to all users, causing panic or phishing. High-frequency UDP spam could also exhaust server resources.

**Mitigation:** ✅ **Fully mitigated** via multi-layered UDP anti-spam controls:
- ✅ UDP server bound to `127.0.0.1` — external network access blocked.
- ✅ Secret token (`INTERNAL_UDP_SECRET`) validated on every UDP message before broadcast.
- ✅ **`RateBucket` rate limiter** with sliding-window algorithm applied at two levels:
  - **Per-IP limit:** 1 message per 30 seconds per source IP address.
  - **Global limit:** Maximum 5 messages per 60 seconds across all sources.
- ✅ **Auto-ban:** IPs exceeding the rate limit 5 times are banned for 5 minutes (300 seconds).
- ✅ **Payload size cap:** UDP packets exceeding 512 bytes are rejected before parsing.
- ✅ **Content validation:** Empty/missing content rejected; content truncated to 200 characters max.
- ✅ **`from` field sanitization:** Sender identifier truncated to 64 characters.
- ✅ **WS→UDP bridge rate limit:** Each authenticated user limited to 1 emergency broadcast per 60 seconds; banned for 5 minutes after 3 violations.
- ✅ **Registration enforcement:** Unregistered WebSocket clients cannot trigger emergency broadcasts.
- ✅ **Comprehensive logging:** All rejections (rate-limited, oversized, unauthorized, malformed) are logged with source IP/port.

---

### 3.5 Threat T-05 — No Rate Limiting on Any Endpoint

**Category:** Availability / Abuse
**STRIDE:** Denial of Service
**Severity:** 🟠 High

**Description:**
Without rate limiting, an attacker can:
- Flood `POST /signup` to enumerate valid email addresses (via timing differences in `row` vs. `null` responses).
- Exhaust SQLite write capacity by spamming contact additions or signups.
- Fill the `mailbox` table with garbage messages targeting an offline user.
- Create thousands of WebSocket connections to exhaust server memory.
- Spam emergency broadcasts via UDP or WebSocket.

**Attack Vector:** Remote, unauthenticated (for `/signup`) or authenticated (for `/add-contact`, `/contacts`, emergency broadcasts).

**Affected Components:** All REST endpoints, WebSocket server, UDP server, `mailbox` table.

**Impact:** Service unavailability, database bloat, denial of service for legitimate users.

**Mitigation:**
- ✅ `express-rate-limit` applied to `POST /signup` (5 requests per 5 minutes per IP) and `POST /keys/upload` / `POST /keys/replenish` (10 requests per 5 minutes per IP).
- ✅ UDP rate limiting via `RateBucket`: per-IP (1/30s) + global (5/min) with auto-ban after 5 violations.
- ✅ WS emergency broadcast rate limiting: 1 per 60 seconds per user with auto-ban after 3 violations.
- ✅ Client-side per-peer rate limiting on incoming WebSocket `message` (30/10 s) and `x3dh_init` (8/60 s) events in `frontend/js/app.js`, enforced before any cryptographic or session work; dropped frames are logged with only a truncated peer prefix — no plaintext, keys, or tokens.
- ⚠️ Remaining: Mailbox size cap per recipient not yet enforced.
- ⚠️ Remaining: WebSocket connection limits per IP not yet implemented (server-side per-IP limit; the client-side per-peer limiter above is defense-in-depth and does not replace it).

---

### 3.6 Threat T-06 — Email Address Enumeration via Signup Endpoint

**Category:** Privacy / Information Disclosure
**STRIDE:** Information Disclosure
**Severity:** 🟠 High

**Description:**
`POST /signup` returns different responses and has different response times depending on whether an email already exists:
- Existing email → `UPDATE` path (slightly slower, message: `"Identity re-verified"`)
- New email → `INSERT` path (message: `"Account created"`)

An attacker can probe the endpoint with candidate email addresses and determine which are registered by observing the response message or timing.

**Attack Vector:** Remote, unauthenticated.

**Affected Components:** `POST /signup`, `identity.db`.

**Impact:** Reveals which email addresses have Halonyx accounts, enabling targeted phishing or social engineering.

**Mitigation:**
- Return a uniform response regardless of whether the email exists (e.g., `"Check your email for your access token"`).
- Add consistent artificial delay to equalize response times.
- Require email verification before revealing registration status.

**Status:** ⚠️ Unmitigated.

---

### 3.7 Threat T-07 — SQL Injection via Unvalidated USID Input

**Category:** Injection / Data Integrity
**STRIDE:** Tampering, Information Disclosure
**Severity:** 🟠 High

**Description:**
Most database queries use parameterized statements, which is good. However, the USID and email inputs receive only basic validation:
```javascript
if (!email || !email.includes('@')) ...
if (!usid || usid.trim() === '') ...
```
No format validation enforces that the USID is a 64-character hex string. If any code path uses string interpolation instead of prepared statements, malformed USIDs could inject SQL. Additionally, the `cleanup-duplicates` endpoint builds a `WHERE id IN (...)` clause dynamically:
```javascript
const placeholders = toDelete.map(() => '?').join(',');
db.run(`DELETE FROM contacts WHERE user_id = ? AND id IN (${placeholders})`, ...)
```
While this specific instance is safe (integer IDs, parameterized), the pattern is fragile and must be audited carefully.

**Attack Vector:** Remote, authenticated (for most USID inputs) or unauthenticated (`/signup` email).

**Affected Components:** All SQL-touching endpoints.

**Impact:** Data exfiltration, data corruption, or authentication bypass if parameterization is ever bypassed.

**Mitigation:**
- Validate USID format: `if (!/^[0-9a-f]{64}$/.test(usid))` before any DB query.
- Validate email with a proper RFC 5322 regex or a library like `validator.js`.
- Audit all dynamic SQL construction; enforce a linting rule against string-interpolated queries.

**Status:** ⚡ Partially mitigated.

---

### 3.8 Threat T-08 — WebSocket Identity Hijacking (Unauthenticated Registration)

**Category:** Authentication / Spoofing
**STRIDE:** Spoofing
**Severity:** 🟠 High

**Description:**
WebSocket registration requires only a USID in the `register` message. No JWT or session token is checked:
```javascript
if (data.type === 'register') {
    const { usid } = data;
    const hashed = hashUSID(usid);
    idDb.get('SELECT name FROM users_metadata WHERE hashed_usid = ?', [hashed], ...);
}
```
If an attacker obtains another user's plaintext USID (via T-02 or other leakage), they can open a WebSocket connection and register as that user. The legitimate user's messages would then be delivered to the attacker's socket.

**Attack Vector:** Remote. Requires knowledge of the target's plaintext USID.

**Affected Components:** WebSocket `register` handler, `clients` Map.

**Impact:** Message interception. Attacker receives all messages intended for the victim until the victim reconnects and re-registers, evicting the attacker's socket.

**Mitigation:**
- ✅ Required a valid JWT token in the WebSocket `register` message payload (`token` field).
- ✅ Validated the token server-side with `jwt.verify(token, JWT_SECRET)` and extracted `decoded.hashedUsid`. Registration is strictly bound to the authenticated identity from the verified token.
- ✅ Completely removed acceptance of raw or unauthenticated hashed USIDs in the `register` handler.
- ✅ Gracefully disconnects superseded connections for the same identity to prevent split-brain sessions.

**Status:** ✅ Mitigated.

---

### 3.9 Threat T-09 — Missing HTTPS / TLS Enforcement

**Category:** Transport Security
**STRIDE:** Information Disclosure, Tampering
**Severity:** 🟠 High

**Description:**
The server is configured to listen on HTTP (`http.createServer(app)`) on port 3000 with no TLS. WebSocket connections use `ws://` (unencrypted) rather than `wss://`. While message content is end-to-end encrypted, metadata — hashed USIDs, timestamps, contact lookups, public key bundles, JWT tokens — is transmitted in cleartext. An adversary on the network path can perform:
- Passive surveillance of communication metadata.
- Active MitM to inject or replay API responses.
- JWT theft from HTTP headers.

**Attack Vector:** Network (same LAN, ISP, or any on-path attacker).

**Affected Components:** All HTTP REST endpoints, WebSocket connections, static file serving.

**Impact:** Metadata leakage (who communicates with whom, when), JWT theft, public key bundle tampering (enabling MITM of E2EE sessions).

**Mitigation:**
- ✅ Added Caddy service (`caddy:alpine`) to `docker-compose.yml` for self-hosters with automated TLS certificate management and HTTP to HTTPS redirection.
- ✅ Configured `Caddyfile` with `Strict-Transport-Security` (HSTS), reverse proxying to `halonyx:3000`, and WebSocket upgrade support.
- ✅ Restricted application container port to `127.0.0.1:3000` to prevent unencrypted public access.
- ✅ Mitigated in production deployment via edge TLS termination (Render) and self-hosted deployments via Caddy reverse proxy.

**Status:** ✅ Mitigated.

---

### 3.10 Threat T-10 — Private Keys Stored in Browser localStorage (Persistence Risk)

**Category:** Key Material Exposure
**STRIDE:** Information Disclosure
**Severity:** 🟠 High

**Description:**
The frontend uses `localStorage` for the JWT token and USID (`localStorage.getItem('token')`, `localStorage.getItem('usid')`). The Signal Protocol private keys may also be persisted for session resumption. `localStorage` is accessible to any JavaScript running on the same origin, making it a target for XSS attacks. Additionally, it persists across browser restarts and is often included in browser backups or sync.

**Attack Vector:** XSS, malicious browser extensions, physical access to device, browser sync compromise.

**Affected Components:** `frontend/js/app.js` state management.

**Impact:** Private key exfiltration, persistent unauthorized access.

**Mitigation:**
- Store JWT in an `HttpOnly` cookie to prevent JavaScript access.
- Store private key material in the non-extractable Web Crypto API (`extractable: false`) and never serialize it to localStorage.
- Implement an idle timeout that clears sensitive state from memory.
- **Note:** Partially mitigated. Signal Protocol private keys are stored as non-exportable `CryptoKey` objects in IndexedDB. JWT and USID in `localStorage` remain an issue.

**Status:** ⚡ Partially mitigated.

---

### 3.11 Threat T-11 — Missing Content Security Policy (XSS Risk)

**Category:** Injection
**STRIDE:** Tampering, Information Disclosure
**Severity:** 🟠 High

**Description:**
The server has no Content Security Policy (CSP) header. The frontend loads protocol scripts via `/protocol/*` dynamically. Without a CSP, any XSS vulnerability in the SPA would allow injected scripts to access `localStorage` (JWT, USID), intercept WebSocket messages, and exfiltrate cryptographic key material.

**Attack Vector:** Reflected or stored XSS in user-controlled input fields (display name, message content rendered via `innerHTML`).

**Affected Components:** `frontend/index.html`, `frontend/js/app.js`, message rendering (`renderMessages()`).

**Impact:** Full session hijack, private key exfiltration, message interception.

**Mitigation:**
- ✅ Added strict Content Security Policy (CSP) header in `backend/server.js` and `Caddyfile`: `default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self' ws: wss: https://cdn.jsdelivr.net wss://tracker.openwebtorrent.com wss://tracker.webtorrent.dev wss://tracker.files.fm:7073 wss://tracker.btorrent.xyz; object-src 'none'; base-uri 'self'; form-action 'self'`.
- ✅ Added defensive transport headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`.
- ✅ Audited and hardened all DOM writes in `frontend/js/app.js`: removed inline JavaScript string interpolation in `onclick` handlers (`copyMessageById`, `downloadFileByMsgId`, `openMagnetByMsgId` look up state safely in memory), sanitized emergency banner author strings, escaped safety number grid entries, and hardened `escapeHTML` and `escapeAttr` against null/undefined and special characters.

**Status:** ✅ Mitigated.

---

### 3.12 Threat T-12 — SHA-256 Hashed USID Is a Weak Pseudonym

**Category:** Privacy / Anonymity
**STRIDE:** Information Disclosure
**Severity:** 🟡 Medium

**Description:**
The USID is a 256-bit random value, so its SHA-256 hash is computationally irreversible. However, the hashed USID is used as a routing identifier on the wire and stored in the database. If an attacker can observe network traffic (see T-09) they can build a social graph of who communicates with whom based on hashed USIDs, even without decrypting message content. Hashed USIDs are also returned verbatim from `GET /contacts`.

**Attack Vector:** Network traffic analysis, database read access.

**Affected Components:** WebSocket message routing, `GET /contacts` response, `contacts` table.

**Impact:** Communication metadata leakage — attacker learns the contact graph without reading message content.

**Mitigation:**
- Use per-session ephemeral routing tokens instead of persistent hashed USIDs on the WebSocket wire.
- Do not return contact hashed USIDs directly from `GET /contacts`; return opaque client-side names.
- Consider onion-style routing or mix-net for metadata protection.

**Status:** ⚡ Partially mitigated.

---

### 3.13 Threat T-13 — No Message Persistence / Audit Integrity

**Category:** Integrity / Non-Repudiation
**STRIDE:** Repudiation
**Severity:** 🟡 Medium

**Description:**
Messages are relayed in real-time and deleted from the mailbox after delivery. There is no server-side message log. While this protects privacy, it also means there is no audit trail for abuse (e.g., harassment).

**Attack Vector:** Any authenticated user.

**Affected Components:** WebSocket message handler, UDP broadcast handler.

**Impact:** Inability to investigate abuse, harassment, or false emergency alerts.

**Mitigation:**
- ✅ Emergency broadcast events are now logged with sender hashed USID (truncated), source IP/port, timestamp, and delivery count.
- ✅ All rate-limit violations, bans, oversized payloads, and unauthorized attempts are logged with source identifiers.
- ✅ Emergency broadcasts are rate-limited per user (1/60s) with auto-ban after 3 violations.
- ⚠️ Remaining: Formal append-only audit log file (separate from stdout) not yet implemented.

**Status:** ⚡ Partially mitigated.

---

### 3.14 Threat T-14 — Denial of Service via Mailbox Flooding

**Category:** Availability
**STRIDE:** Denial of Service
**Severity:** 🟡 Medium

**Description:**
Any authenticated user can send unlimited messages to an offline recipient. Each message is inserted into the `mailbox` table with no size or count cap. An attacker can fill the SQLite database (and thus disk) by sending millions of messages to a target user's hashed USID.

**Attack Vector:** Remote, authenticated.

**Affected Components:** `mailbox` table, `app.db` disk storage.

**Impact:** Disk exhaustion causing server crash; reconnect storm as victim flushes a massive mailbox.

**Mitigation:**
- ✅ Enforced a per-recipient mailbox cap (`MAILBOX_CAP = 200`). When a recipient's mailbox reaches the limit, excess messages are dropped and an explicit error (`"Recipient mailbox is full (cap reached)"`) is returned to the sender.
- ✅ Implemented 7-day TTL auto-expiry (`timestamp < datetime('now', '-7 days')`), automatically purging expired offline messages on message insertion and during registration mailbox flush.
- ✅ Added SQLite indices `idx_mailbox_recipient` and `idx_mailbox_timestamp` to optimize lookups and pruning.

**Status:** ✅ Mitigated.

---

### 3.15 Threat T-15 — Public Key Bundle Tampering (MITM on E2EE Setup)

**Category:** Integrity / Key Authenticity
**STRIDE:** Tampering, Spoofing
**Severity:** 🟠 High

**Description:**
When Alice fetches Bob's public key to initiate X3DH, she calls `GET /pubkey/:hashedUsid`. The server returns the bundle from `keys.db` or `app.db`. There is no mechanism to verify that the returned public key is authentic — no certificate pinning, no out-of-band fingerprint verification, and no signed record linking the key to the identity. A compromised server or MitM attacker can substitute a different public key, causing Alice to establish an E2EE session with the attacker instead of Bob.

**Attack Vector:** Compromised server, network MitM (see T-09).

**Affected Components:** `GET /pubkey/:hashedUsid`, X3DH initiator flow in `frontend/js/app.js`.

**Impact:** Complete E2EE bypass. All messages Alice sends to Bob go to the attacker who can read and re-encrypt them for Bob, performing a transparent MitM.

**Mitigation:**
- Implement safety number / key fingerprint display for out-of-band verification (as done in Signal).
- Have users sign their public key with their identity key and verify the signature client-side before using the bundle.
- Use a transparency log (key server with append-only audit) to detect key substitution.
- **Note:** Safety Numbers UI implemented — allows out-of-band fingerprint verification. Formal pre-key signature verification (Ed25519) not yet wired into X3DH verification step.
- **Note:** GET /keys/:hashedUsid now requires authentication (authenticate middleware), preventing an unauthenticated relay from substituting key bundles. Fetching a peer's key bundle requires a valid JWT bound to the caller's account.
- **Note:** OPKs are no longer consumed on GET /keys/:hashedUsid fetch — OPKs are only consumed when acceptSession succeeds, preventing an attacker from draining a peer's OPK pool by repeatedly fetching their key bundle.
- Identity keys and signing keys are now bound into the Double Ratchet AEAD additional data, so tampering with peer identity keys causes decryption failure.
- **Note:** GET /keys/:hashedUsid now requires authentication (authenticate middleware), preventing an unauthenticated relay from substituting key bundles. Fetching a peer's key bundle requires a valid JWT bound to the caller's account.

**Status:** ⚡ Partially mitigated.

---

### 3.16 Threat T-16 — WebRTC / WebTorrent IP Leak & Public STUN/TURN Metadata Exposure

**Category:** Privacy / Information Disclosure
**STRIDE:** Information Disclosure
**Severity:** 🟠 High

**Description:**
WebTorrent uses WebRTC for peer-to-peer data channels. This requires STUN/TURN servers for NAT traversal and public trackers (e.g., `openwebtorrent.com`) for peer discovery. Connecting to public trackers and third-party TURN servers (e.g., `openrelay.metered.ca`) leaks user IP addresses and metadata to those providers. Additionally, establishing a direct P2P connection exposes the user's public IP address to the peer they are communicating with, bypassing the privacy guarantees of the central server.

**Attack Vector:** Network observation by peer or third-party infrastructure providers.

**Affected Components:** `frontend/js/app.js` (WebTorrent initialization and tracker config).

**Impact:** Deanonymization. An attacker communicating with a victim can discover their real IP address. Third-party STUN/TURN/Tracker providers can log when users are online and potentially their metadata.

**Mitigation:**
- Host a private, self-hosted TURN server (e.g., Coturn) to prevent metadata leaks to third parties.
- Host a private WebTorrent tracker.
- Warn users via UI that P2P file transfers expose their IP address to the recipient.

**Status:** ⚠️ Unmitigated.

---

### 3.17 Threat T-17 — OPK Exhaustion / X3DH Fallback

**Category:** Cryptographic Weakness / Forward Secrecy
**STRIDE:** Information Disclosure
**Severity:** 🟠 High

**Description:**
One-time pre-keys (OPKs) are consumed every time a new peer initiates a session. If a user receives many first-messages without coming online to replenish their OPK pool, the pool drains. Once empty, the X3DH protocol falls back to a weaker 3-DH initialization that lacks full forward secrecy if the signed pre-key is compromised.

**Attack Vector:** An attacker deliberately opens many sessions to exhaust the OPK pool, or normal heavy usage drains the pool, leaving the user vulnerable to forward-secrecy degradation on subsequent connections.

**Affected Components:** `protocol/signal_protocol.js`, `backend/server.js` (Key bundle storage).

**Impact:** Loss of optimal forward secrecy for new sessions established after OPKs run out.

**Mitigation:** ✅ **Mitigated.** Client-side OPK count monitoring implemented via IndexedDB. Automated OPK replenishment (`POST /keys/replenish`) triggers when the pool drops below a safe threshold (e.g., 20 keys).

---

### 3.18 Threat T-18 — Vulnerable Transitive Dependencies

**Category:** Supply Chain / Dependency Risk
**STRIDE:** Varies by dependency (Denial of Service, Tampering, Information Disclosure)
**Severity:** 🟠 High

**Description:**
An `npm audit` run reports 22 known vulnerabilities across the dependency tree (2 low, 4 moderate, 16 high). These are introduced transitively through `sqlite3` (via `node-gyp` → `tar` / `make-fetch-happen` → `@tootallnate/once`), `webtorrent` (via `bittorrent-tracker` → `ip`), and directly through `nodemailer`, `express` / `body-parser` (via `qs`), `ws`, `minimatch`, `path-to-regexp`, `picomatch`, and `brace-expansion`. Several are ReDoS (regular-expression denial-of-service) vectors in glob/route-matching libraries; `ip` has an SSRF miscategorization bug; `ws` has an uninitialized-memory disclosure issue and a fragment-based memory-exhaustion DoS; `nodemailer` has multiple SMTP command-injection and SSRF issues (relevant only if the mail-sending code path is exercised in production).

**Attack Vector:** Varies per CVE. Several are remotely triggerable via crafted input to routing (`path-to-regexp`, `qs`) or glob matching (`minimatch`, `picomatch`). The `ws` issues are directly reachable by any WebSocket peer, which is significant given `ws` is Halonyx's live message-relay transport.

**Affected Components:** Backend dependency tree — `sqlite3`, `webtorrent`, `express`, `ws`, build tooling (`node-gyp`, `tar`, `make-fetch-happen`).

**Impact:** Ranges from build-tool-only exposure with no runtime impact (the `node-gyp` / `tar` chain, only active during `npm install`) to directly reachable runtime denial-of-service (`ws`, since it is the live transport library through which all messages are relayed).

**Mitigation:**
- Run `npm audit fix` (no `--force`) to resolve the six non-breaking-change vulnerabilities (`brace-expansion`, `minimatch`, `path-to-regexp`, `picomatch`, `qs`, `ws`) with no compatibility risk.
- Schedule the three breaking-change upgrades (`sqlite3` → 6.0.1, `webtorrent` → new major, `nodemailer` → 9.0.3) as a deliberate, tested migration rather than an automatic `--force` fix, since these touch core storage, file-transfer, and mail code paths.
- CI (Halonyx CI workflow) runs `npm audit --audit-level=high` on every push/PR as a non-blocking step, so new vulnerabilities remain visible without blocking merges over pre-existing dependency debt.

**Status:** ⚡ Partially mitigated (visibility via CI; 6 of 9 non-`node-gyp`-chain issues fixable non-breaking; breaking-change upgrades pending).

### 3.19 Threat T-19 — Missing WebSocket Origin Validation (Defense-in-Depth Gap)

**Category:** Authentication / Spoofing
**STRIDE:** Spoofing
**Severity:** 🟡 Medium

**Description:**
The WebSocket server does not validate the `Origin` header on the upgrade handshake. Any page — including one hosted on an entirely unrelated origin — can open a raw WebSocket connection directly to the Halonyx server. Because the `register` flow currently depends on possessing a secret value (the plaintext USID; see T-08) rather than a same-origin cookie, a page on another origin cannot itself read that secret via script (same-origin policy blocks cross-origin `localStorage` access), so this is not a classic full cross-site WebSocket hijack in the cookie-session sense. It remains a defense-in-depth gap: an attacker's page can open unrestricted connections, probe server behavior toward unregistered sockets, and reach unauthenticated message paths without any origin restriction.

**Attack Vector:** Cross-origin script running in a victim's browser, connecting directly to the WS endpoint.

**Affected Components:** WebSocket upgrade handler in `backend/server.js`.

**Impact:** Low-to-moderate in isolation (same-origin policy prevents secret exfiltration on its own), but compounds any future authentication change that comes to rely on browser-supplied context (e.g., cookies) instead of an explicit secret in the message payload — and removes a layer of defense that costs little to add now.

**Mitigation:**
- Validate the `Origin` header on the WS upgrade request against an explicit allowlist of trusted origins.
- If T-08's proposed JWT-based registration fix is implemented, ensure the JWT is only ever accepted from the message payload — never from a cookie — preserving the current secret-in-payload model that already limits this threat's severity.

**Status:** ⚠️ Unmitigated.

---

### 3.20 Threat T-20 — Client-Side Trust Anchor Tampering (Safety Number Suppression)

**Category:** Integrity / Key Authenticity
**STRIDE:** Tampering
**Severity:** 🟠 High

**Description:**
The last-verified Safety Number for each contact is stored in the browser's `localStorage` (see T-10) and compared against the freshly computed value on each session to detect key substitution — this comparison is Halonyx's primary user-facing defense against the server-side MITM described in T-15. `localStorage` is fully writable by any same-origin script. An attacker with an XSS foothold (T-11), a malicious browser extension, or transient physical/device access can silently overwrite the stored safety number to match a freshly substituted key, suppressing the key-change warning entirely — without the user ever seeing a mismatch.

**Attack Vector:** XSS (T-11), malicious browser extension, or local device access, exercised alongside an active key-substitution attack (T-15). Not exploitable on its own — this threat defeats the *detection* mechanism, not the underlying key exchange.

**Affected Components:** `frontend/js/app.js` Safety Number storage and comparison logic.

**Impact:** Defeats the Safety Number mechanism specifically. A user could be shown a "keys match" state, or no warning at all, while actually communicating with a substituted identity — silently negating the one control designed to catch exactly that.

**Mitigation:**
- Do not rely solely on unauthenticated `localStorage` for trust-state; consider binding the stored safety-number record to a value derived from non-exportable key material, so a plain overwrite cannot forge a valid "verified" state.
- ✅ Fixing T-11 (CSP) and DOM write auditing closes the most likely delivery path (XSS) for this attack.
- Supported manual out-of-band verification with grouped safety numbers and fingerprint comparison dialog.

**Status:** ⚡ Partially mitigated.

---

### 3.21 Threat T-21 — Plaintext Client-Side Message History in localStorage

**Category:** Confidentiality / Local Storage Security
**STRIDE:** Information Disclosure
**Severity:** 🟠 High

**Description:**
Prior implementations stored decrypted message transcript logs in unencrypted browser `localStorage` (`messageHistory:${myUsid}`). Anyone with physical access to the device, local file system access, or an XSS vulnerability (T-11) could read the entire plain-text conversation history directly from browser storage, bypassing E2EE protections at rest on the client device.

**Attack Vector:** Local device extraction, malicious browser extensions, or XSS execution reading `localStorage`.

**Affected Components:** `frontend/js/app.js` (`saveMessageHistoryAsync`, `loadMessageHistoryAsync`).

**Impact:** Compromise of local message confidentiality at rest on the client browser.

**Mitigation:**
- Implemented client-side AES-256-GCM encryption for stored message history.
- Dynamic key derivation via Web Crypto API `crypto.subtle.digest('SHA-256', usid)` to derive a 256-bit symmetric encryption key per user identity.
- Encrypted envelope payload format (`{ v: 1, enc: "<hex>", iv: "<hex>" }`) using a unique, cryptographically random 12-byte initialization vector (IV) for every write operation.
- Automatic non-destructive migration of unencrypted legacy local history records into AES-256-GCM encrypted format upon application launch.

**Status:** ✅ **Mitigated.** Client message history in `localStorage` is fully encrypted at rest using Web Crypto AES-256-GCM.

---

### 3.22 Threat T-22 — Group Metadata Leakage & Cross-Session Compromise

**Category:** Confidentiality / Multi-Party Cryptographic Isolation  
**STRIDE:** Information Disclosure, Tampering  
**Severity:** 🟠 High  

**Description:**  
Group messaging architectures frequently introduce vulnerabilities by centralizing group membership lists, admin roles, or channel identities on the server. Furthermore, implementations using a single shared symmetric key risk catastrophic compromise: if one member's key is extracted, all past and future group transcripts across all participants are breached. If the server manages group state, server compromises expose group rosters and social graph topology.

**Attack Vector:** Server-side database dump, network eavesdropping on group control messages, or client compromise of a single group member.

**Affected Components:** `frontend/js/groups.js`, `protocol/envelope.js`, `backend/server.js`.

**Impact:** Exposure of group participant rosters, eavesdropping on multi-party discussions, and loss of cryptographic forward secrecy across group conversations.

**Mitigation:**
- Implemented **Signal Groups v1 pairwise Double Ratchet fan-out** (`frontend/js/groups.js`).
- **Complete Server Blindness:** The backend server (`backend/server.js`) maintains **zero database tables and zero awareness of groups**. Group creation, membership updates, and discovery happen exclusively inside client-side encrypted payloads.
- **Cryptographic Isolation:** Every group message is encrypted into $N-1$ unique ciphertexts using the sender's individual Double Ratchet session with each group recipient. A compromise of one peer session does not expose messages to or from any other peer.
- **Metadata Shielding:** Group IDs, channel names, and member rosters are embedded inside the `v: 1` Signal envelope (`group: { id, name, members, action }`) before ratchet encryption.
- **Decentralized Auto-Discovery:** Group invitations (`action: 'join'`) and updates are discovered and registered client-side upon decrypting the envelope, eliminating central directory dependencies.

**Status:** ✅ **Mitigated.** Multi-party group communication maintains strict pairwise Double Ratchet isolation and complete server blindness.

---

### 3.23 Threat T-23 — Accidental Credential Exfiltration & Data Loss (DLP Bypass)

**Category:** Data Loss / Secret Exfiltration  
**STRIDE:** Information Disclosure  
**Severity:** 🟠 High  

**Description:**  
Users frequently paste sensitive development credentials, production cloud keys, internal tokens, private cryptographic keys, or payment information into messaging channels during operational incidents. Once encrypted and sent across the Double Ratchet channel, these secrets become indelibly recorded in recipient conversation logs and offline mailboxes.

**Attack Vector:** User error, developer copy-paste of environment variables, or automated clipboard script exfiltration.

**Affected Components:** `frontend/js/dlp.js`, `frontend/js/app.js` (`sendMessage`, `sendGroupMessage`).

**Impact:** Exposure of high-privilege credentials (AWS root/IAM keys, GitHub PATs, Slack bot tokens, SSH private keys) or payment card details (PCI-DSS violation) across chat history.

**Mitigation:**
- Implemented an **Enterprise Client-Side DLP Engine** (`frontend/js/dlp.js`) executing strictly *before* `SignalProtocol.encryptMessage()`.
- **Pre-Encryption Interception:** Message payloads are scanned prior to envelope serialization and encryption. If a rule triggers, transmission is blocked client-side.
- **High-Fidelity Regex Detection:**
  - AWS Access Key IDs (`AKIA[0-9A-Z]{16}`)
  - GitHub Personal Access Tokens (`ghp_[a-zA-Z0-9]{36}`, `gho_`, `github_pat_`)
  - Slack Bot/User Tokens (`xox[baprs]-[0-9a-zA-Z-]{10,72}`)
  - Cryptographic Private Keys (`-----BEGIN (RSA|EC|OPENSSH|PGP) PRIVATE KEY-----`)
  - Generic High-Entropy API Secrets (Hex 32-64 chars, Base64 tokens)
- **PCI-DSS Credit Card Validation:** Detects Visa, MasterCard, and American Express numbers and validates against the **Luhn algorithm (Mod-10 checksum)** to prevent false positives while blocking genuine card leaks.
- **Configurable Policy Enforcement:** Supports hard `BLOCK` (aborts send and presents UI modal) and `WARN` (requests explicit confirmation).
- **Masked Audit Trail:** Violations are recorded in `localStorage` audit history using masked rule tags (`[REDACTED-DLP: <Rule>]`), guaranteeing that audit logs never become a secondary secret exposure vector.

**Status:** ✅ **Mitigated.** Pre-encryption DLP engine intercepts and blocks sensitive tokens and card data before cryptographic transmission.

---

### 3.24 Threat T-24 — Markdown Rendering Cross-Site Scripting

**Category:** Client-Side Injection / Integrity
**STRIDE:** Tampering, Elevation of Privilege
**Severity:** High

Untrusted Markdown may contain hostile HTML or unsafe links. Messages are parsed only after decryption; marked HTML output is escaped and DOMPurify applies explicit tag, attribute, and URI allowlists before insertion. Plain text remains escaped.

**Status:** Mitigated; review the renderer and pinned builds when upgrading dependencies.

---

### 3.25 Threat T-25 — Remote Markdown Image IP Leakage

**Category:** Privacy / Information Disclosure
**STRIDE:** Information Disclosure
**Severity:** Medium

Remote Markdown images can disclose the recipient's IP address and request metadata. Image syntax is rendered as a visible link/placeholder and image elements are excluded by the sanitizer, so display never loads a remote image.

**Status:** Mitigated; opening an external link still contacts its destination.

---

### 3.26 Threat T-26 — Skipped Ratchet Key Exhaustion and Delayed Message Loss

**Category:** Availability / Abuse
**STRIDE:** Denial of Service, Tampering
**Severity:** Medium

**Description:**
The Double Ratchet retains message keys so authenticated messages can be decrypted when they arrive out of order. Without limits, large message-number gaps or many skipped keys can consume CPU and memory. Expiring or evicting cached keys can also prevent legitimate delayed messages from decrypting.

**Attack Vector:** An authenticated peer sends messages with large counters or advances across ratchet chains while earlier messages are delayed. Delivery delays can also cause cached keys to expire.

**Affected Components:** `protocol/double_ratchet.js`, `protocol/signal_protocol.js`, and IndexedDB ratchet session state.

**Impact:** Per-message KDF work and skipped-key storage are bounded. Messages whose keys expire or are evicted become undecryptable, and old-version sessions require setup again.

**Mitigation:**
- Version 2 headers authenticate `v`, DH public key, `pn`, `n`, and IV as canonical AES-GCM associated data.
- Reject per-chain gaps above 1000 messages.
- Cache at most 2000 skipped keys, evicting oldest entries first; expire entries after seven days.
- Consume cached keys only after successful authentication. Persist counters and skipped keys in version 4 IndexedDB session state; discard older sessions and require session setup.

**Status:** Mitigated with a delivery-availability tradeoff: sufficiently delayed messages may no longer decrypt.

---

### 3.27 Threat T-27 — OS-Level AI Agents and Privileged Endpoint Interfaces

**Category:** Endpoint Confidentiality / Information Disclosure  
**STRIDE:** Information Disclosure  
**Severity:** 🟠 High

**Description:**
End-to-end encryption protects message content while it is being transported and while it remains encrypted on the server. It does not prevent access to plaintext after the recipient's client decrypts and renders a message. Depending on the operating system, device configuration, permissions, and user authorization, endpoint features such as AI assistants, accessibility services, screen-reading interfaces, screen capture, and UI automation may observe content displayed by Halonyx or otherwise exposed to the application environment.

This is an endpoint confidentiality risk, not a break of the underlying encryption. The presence of an AI feature does not by itself mean it can read every application. Actual access depends on the platform's permission model, the specific interface used, and whether the relevant component is trusted, authorized, or compromised. A sufficiently privileged or compromised operating system may still access plaintext that the application must display.

**Attack Vector:** Local endpoint access through a privileged or user-authorized AI assistant, accessibility service, screen-capture interface, UI automation feature, compromised OS component, or another process with sufficient permissions.

**Affected Components:** Decryption and message-rendering paths in `frontend/js/app.js`; browser DOM and JavaScript memory; operating-system accessibility and screen-capture interfaces; notification and background-state handling.

**Impact:** Message content visible on the recipient's device may be summarized, extracted, captured, or exposed to another service or person even though network traffic and server-side mailbox contents remain encrypted.

**Mitigation:**
- ⚠️ **Not yet formally assessed.** Document which endpoint interfaces can observe Halonyx content on each supported platform.
- Use generic notification content by default; do not include message bodies in notification payloads unless the user explicitly enables previews.
- Minimize plaintext retention in JavaScript state and the DOM; avoid logging message content or decrypted payloads.
- Conceal sensitive application content when the app enters a background or locked state where the platform and application type support it.
- Provide session-locking and logout behavior that clears application-managed plaintext state.
- For native clients, assess platform controls such as Android `FLAG_SECURE`; do not assume a browser-based client can enforce equivalent protection against OS-level capture.
- Explain the limits of endpoint protections: a sufficiently privileged or compromised OS can access content that is displayed or processed on the device.

**Status:** ⚠️ Not formally assessed. The protections above are proposed controls unless separately verified in the implementation.

**Plaintext Exposure Surface (PES) assessment:**

PES is a proposed analysis method for identifying where plaintext exists throughout the message lifecycle. It does not claim that every exposure can be eliminated; its purpose is to minimize, constrain, and test the locations where plaintext is handled.

| Lifecycle stage | Expected plaintext exposure | Security consideration |
|---|---|---|
| Message composition | Browser input state / client memory | Avoid unnecessary copies and persistence |
| Pre-encryption processing | JavaScript runtime / client-side DLP | Scan before encryption; do not log scanned secrets |
| Encryption | Web Crypto input buffers and application state | Limit retention of plaintext inputs and outputs |
| Network transmission | No plaintext should be transmitted | Verify that transport carries encrypted envelopes |
| Server mailbox | No plaintext should be stored | Validate encrypted envelope structure server-side |
| Recipient decryption | Browser memory / Web Crypto output | Plaintext necessarily exists on the recipient endpoint |
| Message rendering | Application state and DOM | Minimize rendered copies and use safe rendering paths |
| Notifications | Browser and OS notification subsystem | Use generic previews by default |
| Background state | Browser and OS-managed process state | Conceal content where supported; define idle-lock behavior |
| Session termination | Application-managed memory and persistent storage | Clear app state; do not claim guaranteed physical memory erasure |

**Proposed PES checks:**
- **PES-01 — Log review:** Confirm that application and server logs do not contain plaintext messages, credentials, or decrypted payloads.
- **PES-02 — Mailbox review:** Confirm that offline mailbox records contain only validated encrypted envelopes.
- **PES-03 — Notification review:** Confirm that notification payloads do not contain message bodies by default.
- **PES-04 — Background review:** Verify content concealment behavior on each supported client/platform where such controls are available.
- **PES-05 — Session termination review:** Verify that logout/session termination clears application-managed message state and pending plaintext references.
- **PES-06 — Persistence review:** Check that decrypted message content is not written to unintended browser storage, caches, diagnostics, or crash reports.
- **PES-07 — Rendering review:** Test message rendering and other untrusted-content paths for XSS and unintended plaintext exposure.

**PES Status:** Proposed assessment framework. These checks must be run and recorded before describing the corresponding controls as implemented or verified.

---

### 3.28 Threat T-28 — Browser Extensions and Injected Same-Origin Scripts

**Category:** Endpoint Security / Information Disclosure  
**STRIDE:** Information Disclosure, Tampering, Elevation of Privilege  
**Severity:** 🟠 High

**Description:**
Browser extensions with sufficiently broad permissions, injected scripts, compromised dependencies, or successful same-origin script execution may observe decrypted message content while it is being processed or rendered. Non-exportable Web Crypto keys reduce the ability to extract key material, but they do not prevent JavaScript running in the application's trusted origin from invoking permitted cryptographic operations or reading plaintext returned by decryption.

This threat is related to the XSS exposure documented in T-11 and the client-side storage risks documented in T-10 and T-20, but focuses on the ability of an extension or injected script to observe plaintext in the active application context.

**Attack Vector:** Malicious or compromised browser extension, compromised third-party script/dependency, or successful same-origin script injection.

**Affected Components:** Browser execution context; `frontend/js/app.js`; Web Crypto API calls; message-rendering DOM; browser extension permission boundary.

**Impact:** Decrypted messages may be read or exfiltrated from the active client. An attacker may also interfere with application behavior or suppress security warnings.

**Mitigation:**
- Keep third-party scripts and dependencies to the minimum required; review and pin dependency versions.
- Continue CSP enforcement and DOM-write auditing under T-11; remove permissive script policies where feasible and compatible.
- Avoid placing plaintext in global variables, debug output, or unnecessary long-lived application state.
- Document the risk of extensions with broad site access and recommend reviewing extension permissions.
- Test XSS and dependency-compromise scenarios, including whether injected same-origin code can access plaintext or invoke application crypto operations.

**Status:** ⚡ Partially addressed by the CSP and DOM hardening described in T-11. Extension-level and compromised-dependency exposure has not been independently assessed.

---

### 3.29 Threat T-29 — Plaintext Persistence in Browser Memory, DOM, and Application State

**Category:** Endpoint Confidentiality / Local Data Exposure  
**STRIDE:** Information Disclosure  
**Severity:** 🟠 High

**Description:**
Decrypted messages must exist in plaintext on the recipient endpoint to be displayed. Copies may remain in JavaScript objects, UI state, DOM nodes, browser-managed memory, debugging tools, crash diagnostics, or other application-managed caches after a message is no longer visible. Clearing a UI element does not guarantee immediate physical erasure from process memory because memory allocation and garbage collection are managed by the runtime.

This threat concerns unintended persistence and excess copies of decrypted content. It is distinct from the encrypted-at-rest message-history control described in T-21.

**Attack Vector:** Local device or browser-profile access, malicious extension, XSS, debugging/diagnostic access, or compromised endpoint software.

**Affected Components:** `frontend/js/app.js`; message state and rendering functions; browser memory and DOM; diagnostics and crash-reporting paths.

**Impact:** A person or process with sufficient access to the browser or device may recover message content after it has been removed from the visible conversation.

**Mitigation:**
- Minimize the number and lifetime of plaintext copies held in application-managed state.
- Do not write decrypted content to console logs, telemetry, crash reports, or diagnostic records.
- Clear message state and remove rendered message nodes on logout/session termination.
- Review clipboard behavior and avoid copying plaintext automatically.
- Define idle-lock and session-expiry behavior for unattended devices.
- Document that JavaScript garbage collection does not guarantee secure physical memory erasure.

**Status:** ⚠️ Not formally assessed. Application-level clearing and plaintext-retention behavior require verification.

---

### 3.30 Threat T-30 — Notification Preview and Notification-History Leakage

**Category:** Endpoint Privacy / Information Disclosure  
**STRIDE:** Information Disclosure  
**Severity:** 🟠 High

**Description:**
If message bodies or identifying conversation details are included in notification payloads, they may be displayed outside the Halonyx application. Depending on device and account settings, previews may appear on lock screens, desktop notification centers, wearable devices, or synchronized notification histories. These surfaces may be visible to people or services that do not have access to the unlocked Halonyx application.

**Attack Vector:** Physical observation of a device, access to notification history, paired wearable or desktop device, or an endpoint service that receives notification content.

**Affected Components:** Browser notification APIs; notification payload construction in the frontend; operating-system notification center and connected devices.

**Impact:** Disclosure of message content or conversation metadata without compromising the E2EE transport or server storage.

**Mitigation:**
- Use generic notification text by default and exclude message bodies from notification payloads.
- If previews are supported, make them an explicit user-controlled setting with a clear privacy warning.
- Review notification behavior on each supported browser and operating system.
- Ensure logout and account-switching flows do not leave stale conversation content in application-generated notifications where cancellation is supported.

**Status:** ⚠️ Not formally assessed. Generic-by-default notification behavior is a proposed mitigation until verified.

---

### 3.31 Threat T-31 — Browser Profile, Local Backup, and Persistent Session Exposure

**Category:** Local Storage / Endpoint Confidentiality  
**STRIDE:** Information Disclosure, Spoofing  
**Severity:** 🟠 High

**Description:**
Browser profiles and local backups may retain application data such as IndexedDB records, `localStorage` values, encrypted message history, authentication tokens, and trust-state records. A person or process with access to the browser profile, device backups, or a synchronized browser environment may obtain these records or use a still-valid session. Encryption of message history at rest, as described in T-21, does not by itself protect authentication credentials or prevent use of an active session.

**Attack Vector:** Physical device access, malware, browser-profile extraction, backup exposure, browser synchronization compromise, or access to a shared operating-system account.

**Affected Components:** Browser profile storage; IndexedDB; `localStorage`; session/token handling; encrypted local message history.

**Impact:** Exposure of persistent application data or unauthorized use of a session, potentially allowing an attacker to access account functionality without breaking message encryption.

**Mitigation:**
- Define retention and deletion behavior for local application data and expired sessions.
- Provide a clear logout/session-revocation path and verify that revoked sessions are rejected server-side.
- Review which authentication values must persist in browser storage and reduce their lifetime and exposure where feasible.
- Document browser-profile and device-backup risks for self-hosted users.
- For future native clients, assess platform-provided secure storage rather than assuming browser storage has equivalent protections.

**Status:** ⚡ Partially addressed by encrypted local message history under T-21. Browser-profile, backup, and persistent-session exposure requires further assessment.

---

## 4. Threat Summary Matrix

| ID | Threat | Severity | Component | Status |
|---|---|---|---|---|
| T-01 | Hardcoded JWT secret fallback | 🔴 Critical | `server.js` | ✅ Mitigated |
| T-02 | Plaintext USID in JWT payload | 🔴 Critical | `server.js`, `app.js` | ✅ Mitigated |
| T-03 | Mailbox stores plaintext messages | 🔴 Critical | `mailbox` table | ✅ Mitigated |
| T-04 | Unauthenticated UDP broadcast / UDP spamming | 🔴 Critical | UDP server, WS bridge | ✅ Mitigated |
| T-05 | No rate limiting | 🟠 High | All endpoints | ⚡ Partially mitigated |
| T-06 | Email enumeration via signup | 🟠 High | `POST /signup` | ⚠️ Unmitigated |
| T-07 | SQL injection / weak input validation | 🟠 High | All DB queries | ⚡ Partially mitigated |
| T-08 | WebSocket unauthenticated registration | 🟠 High | WS `register` handler | ✅ Mitigated |
| T-09 | Missing HTTPS / TLS | 🟠 High | Full stack | ✅ Mitigated |
| T-10 | Private keys in localStorage | 🟠 High | `app.js` | ⚡ Partially mitigated |
| T-11 | Missing CSP / XSS risk | 🟠 High | Frontend | ✅ Mitigated |
| T-12 | Hashed USID metadata leakage | 🟡 Medium | WS wire, DB | ⚡ Partially mitigated |
| T-13 | No audit trail for abuse | 🟡 Medium | WS / UDP handlers | ⚡ Partially mitigated |
| T-14 | Mailbox flooding (DoS) | 🟡 Medium | `mailbox` table | ✅ Mitigated |
| T-15 | Public key tampering (MITM E2EE) | 🟠 High | `GET /pubkey`, X3DH | ⚡ Partially mitigated |
| T-16 | WebRTC / WebTorrent IP Leak | 🟠 High | WebTorrent / TURN | ⚠️ Unmitigated |
| T-17 | OPK Exhaustion / X3DH Fallback | 🟠 High | `signal_protocol.js` | ✅ Mitigated |
| T-18 | Vulnerable transitive dependencies (npm audit) | 🟠 High | Dependency tree | ⚡ Partially mitigated |
| T-19 | Missing WebSocket Origin validation | 🟡 Medium | WS upgrade handler | ⚠️ Unmitigated |
| T-20 | Client-side trust anchor tampering (Safety Number suppression) | 🟠 High | `app.js`, `localStorage` | ⚡ Partially mitigated |
| T-21 | Plaintext Client-Side Message History in `localStorage` | 🟠 High | `app.js`, `localStorage` | ✅ Mitigated |
| T-22 | Group Metadata Leakage & Cross-Session Compromise | 🟠 High | `groups.js`, `envelope.js` | ✅ Mitigated |
| T-23 | Accidental Credential Exfiltration & Data Loss (DLP Bypass) | 🟠 High | `dlp.js`, `app.js` | ✅ Mitigated |
| T-26 | Skipped ratchet key exhaustion and delayed message loss | Medium | `protocol/` | Mitigated with bounded delayed-message availability |
| T-27 | OS-level AI agents and privileged endpoint interfaces | 🟠 High | Browser / endpoint interfaces | ⚠️ Not formally assessed |
| T-28 | Browser extensions and injected same-origin scripts | 🟠 High | Browser execution context | ⚡ Partially addressed; not independently assessed |
| T-29 | Plaintext persistence in browser memory, DOM, and application state | 🟠 High | `app.js`, DOM, browser memory | ⚠️ Not formally assessed |
| T-30 | Notification preview and notification-history leakage | 🟠 High | Browser / OS notifications | ⚠️ Not formally assessed |
| T-31 | Browser profile, local backup, and persistent session exposure | 🟠 High | Browser profile / local storage | ⚡ Partially addressed; further assessment required |


---

## 5. Prioritized Remediation Roadmap

### Phase 1 — Critical Fixes (Before Any Production Deployment)

1. ~~**T-01:** Enforce `JWT_SECRET` via environment variable; fail at startup if absent.~~ (Mitigated)
2. ~~**T-02:** Remove USID from JWT payload; derive it server-side from `userId`.~~ (Mitigated via hashedUsid in JWT payload)
3. ~~**T-03:** Ensure only ciphertext is ever stored in `mailbox`; never store `content` field.~~ (Mitigated)
4. ~~**T-04:** Bind UDP to `127.0.0.1`; add HMAC authentication to UDP messages; add rate limiting + auto-ban.~~ (Mitigated via secret token, RateBucket per-IP/global rate limiting, auto-ban, payload size/content validation)
5. ~~**T-09:** Deploy behind an Nginx/Caddy TLS reverse proxy; enforce HTTPS.~~ (Mitigated via Caddy service in docker-compose.yml and Caddyfile)

### Phase 2 — High Priority (Within First Sprint Post-Launch)

6. ~~**T-08:** Require JWT verification in WebSocket `register` message.~~ (Mitigated via JWT verification in WS register)
7. ~~**T-05 (partial):** Add rate limiting to signup, key upload, UDP, and WS emergency endpoints.~~ (Mitigated: `express-rate-limit` on signup/key endpoints; `RateBucket` on UDP + WS emergency; plus client-side per-peer rate limiting on incoming WebSocket `message`/`x3dh_init` events in `app.js`)
7b. **T-05 (remaining):** Add WebSocket connection limits per IP.
8. **T-10:** Use `HttpOnly` cookies for JWT; use non-extractable Web Crypto keys.
9. ~~**T-11:** Add CSP headers; audit all `innerHTML` usage.~~ (Mitigated via Express & Caddy CSP headers, DOM sanitization, safe ID lookups)
10. **T-15:** Implement safety number UI for key fingerprint verification.
11. **T-18 (partial):** Run `npm audit fix` to resolve the six non-breaking dependency vulnerabilities (`brace-expansion`, `minimatch`, `path-to-regexp`, `picomatch`, `qs`, `ws`) — no compatibility risk, immediate action.
12. ~~**T-20:** Bind the stored Safety Number to non-exportable key material rather than trusting a plain `localStorage` value; closing T-11 (CSP) also removes this threat's most likely delivery path.~~ (Partially mitigated via T-11 CSP and DOM write sanitization)

### Phase 3 — Medium Priority (Ongoing Hardening)

13. **T-06:** Uniform signup response regardless of email existence.
14. **T-07:** Add strict USID and email format validation before all DB queries.
15. ~~**T-14:** Enforce mailbox size cap (200 messages per recipient) and TTL auto-expiry.~~ (Mitigated via 200 message limit and 7-day TTL auto-cleanup)
16. ~~**T-13 (partial):** Log emergency broadcast events with sender identity and delivery count.~~ (Mitigated via console logging with source identification)
16b. **T-13 (remaining):** Implement formal append-only audit log file separate from stdout.
17. **T-12:** Investigate ephemeral routing tokens to reduce metadata linkability.
18. **T-18 (remaining):** Plan and test the three breaking-change dependency upgrades (`sqlite3` → 6.0.1, `webtorrent` → latest major, `nodemailer` → 9.0.3) as a deliberate migration.
19. **T-19:** Add an `Origin` allowlist check to the WebSocket upgrade handler.

20. **T-27:** Assess OS-level AI, accessibility, screen-capture, and UI-automation exposure on supported platforms; record platform-specific limits and test results.
21. **T-28:** Review extension permissions, third-party scripts, dependency exposure, and same-origin plaintext access paths.
22. **T-29:** Audit plaintext lifetime in application state, DOM, logs, diagnostics, and session termination behavior.
23. **T-30:** Verify generic notification content by default and document preview controls on supported platforms.
24. **T-31:** Review browser-profile persistence, local backups, token lifetime, logout, and server-side session revocation.
25. **PES:** Run and record PES-01 through PES-07 checks before marking endpoint confidentiality controls as verified.
---

*Generated: 2026-06-30*
*Last Updated: 2026-12-27 — added T-27 through T-31 for endpoint plaintext exposure, OS-level AI and privileged interfaces, browser extensions, notification previews, and browser-profile persistence; added the proposed Plaintext Exposure Surface (PES) assessment and checks. Existing threat numbering and top-level document structure retained.*

## Security Disclaimer

This threat model represents the current security analysis of Halonyx at the time of writing.
While the system implements multiple security mechanisms inspired by modern encrypted messaging protocols, no software system can be considered completely secure.

Threats, mitigations, and architectural assumptions documented here are subject to change as the project evolves. Security analysis is an ongoing process involving continuous review, testing, benchmarking, and hardening.

Halonyx is currently an academic and research-oriented project and has not undergone independent cryptographic or professional security auditing.

### Message Reactions

Reactions are encrypted envelopes relayed through the same message path as chat text. The relay cannot distinguish a reaction or read its sender or target from ciphertext. Reactions leak timing and delivery counts to the same degree as messages. Sender identity comes from the authenticated session; target IDs and emojis are validated locally. The emoji allowlist and payload validation limit abuse, and pending reactions have a small cap and short TTL.
