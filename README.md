<div align="center">

<p align="center">
  <img src="assets/Halonyx-github-banner.png" alt="Halonyx Banner" width="100%" />
</p>


**Self-hostable E2EE Messenger · Signal Protocol (X3DH + Double Ratchet), implemented from scratch**

[![CI](https://img.shields.io/github/actions/workflow/status/ABHIRAM-CREATOR06/Halonyx/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/ABHIRAM-CREATOR06/Halonyx/actions)
[![Node.js](https://img.shields.io/badge/Node.js-20%20%7C%2022%20%7C%2024-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org)
[![Signal Protocol](https://img.shields.io/badge/Signal%20Protocol-X3DH%20%2B%20Double%20Ratchet-2c6bed?style=flat)](https://signal.org/docs/)
[![AES-256-GCM](https://img.shields.io/badge/Encryption-AES--256--GCM-critical?style=flat)](https://csrc.nist.gov/publications/detail/sp/800-38d/final)
[![WebTorrent](https://img.shields.io/badge/File%20Transfer-WebTorrent%20P2P-orange?style=flat&logo=bittorrent&logoColor=white)](https://webtorrent.io)
[![Safety Numbers](https://img.shields.io/badge/MITM%20Protection-Safety%20Numbers-success?style=flat)](https://signal.org/blog/safety-number-updates/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPLv3-blue.svg)](https://github.com/ABHIRAM-CREATOR06/Halonyx/blob/main/LICENSE)
[![Docker Ready](https://img.shields.io/badge/Docker-Ready-2496ED?style=flat&logo=docker&logoColor=white)](#running-with-docker)
[![Security Audit](https://img.shields.io/badge/Security%20Audit-Cloudflare%20Security%20Suite-F38020?style=flat&logo=cloudflare&logoColor=white)](specification_docs/audit.md)
[![Live](https://img.shields.io/badge/Live-halonyx.onrender.com-blueviolet?style=flat)](https://halonyx.onrender.com)

[Live Demo](https://halonyx.onrender.com) · [Simulator](#interactive-simulator) · [Security Audit](specification_docs/audit.md) · [Threat Model](specification_docs/security_docs/datathreat.md) · [Benchmarks](specification_docs/benchmark/benchmark-guide.md) · [Policy Brief](specification_docs/compliance_doc/encryption-policy-brief.md)

</div>

---

## Also by the Developers of Halonyx

<div align="center"> <a href="https://github.com/ABHIRAM-CREATOR06/Atlas">
<img src="https://img.shields.io/badge/ATLAS-Explore%20Repository-2563EB?style=for-the-badge&logo=github&logoColor=white" alt="Atlas — Explore Repository">
</a>
&nbsp;&nbsp;
<a href="https://github.com/ABHIRAM-CREATOR06/Halonyx-Web">
  <img src="https://img.shields.io/badge/HALONYX--WEB-Explore%20Repository-7C3AED?style=for-the-badge&logo=github&logoColor=white" alt="Halonyx-Web — Explore Repository">
</a>
&nbsp;&nbsp;
<a href="https://github.com/ABHIRAM-CREATOR06/pulse">
  <img src="https://img.shields.io/badge/Pulse-Explore%20Repository-626262?style=for-the-badge&logo=github&logoColor=white" alt="Pulse — Explore Repository">
</a>  


<sub>More projects by the developer of Halonyx</sub>

</div>

---

Halonyx is a self-hostable, end-to-end encrypted messenger built on the **Signal Protocol** — implemented from scratch rather than wrapped around `libsignal`. Every message is encrypted client-side with X3DH + Double Ratchet before it ever reaches the server; the relay only ever sees ciphertext. Files move directly peer-to-peer over **WebTorrent (BitTorrent over WebRTC )**, so the server is never in the data path for transfers either. **Safety Numbers** close the one gap E2EE alone can't: a compromised or malicious server substituting keys during setup.

It's a final-year project built as a deep, from-first-principles exploration of applied cryptography and is not a production messenger. The [threat model](specification_docs/security_docs/datathreat.md) and [compliance brief](specification_docs/compliance_doc/encryption-policy-brief.md) below are written with that honesty in mind.

---

## Features

- **USID Identity** — 256-bit pseudonymous identifier; no username or phone number required

- **End-to-End Encryption** — full Signal Protocol: X3DH key exchange + Double Ratchet on every message

- **Forward Secrecy** — per-message ephemeral keys; past messages stay safe even if current keys are compromised

- **Post-Compromise Security** — DH ratchet step on every reply; session heals automatically after a breach

- **Safety Numbers** — 60-digit fingerprint of both parties' identity keys; detects MITM key substitution out-of-band

- **Key Change Detection** — automatic warning when a contact's identity key changes between sessions

- **P2P File Transfer** — files shared via WebTorrent (BitTorrent over WebRTC); server is never in the data path

- **Live Transfer Stats** — real-time upload/download speed, progress bar, and seeding ratio per torrent

- **Offline Mailbox** — messages to offline peers are queued server-side and flushed on reconnect; at-most-once delivery

- **Real-Time Delivery** — WebSocket messaging with queued-message status indicator (clock icon on undelivered messages)

- **E2EE Group Messaging** — Signal Protocol Pairwise Double Ratchet fan-out architecture; multi-party encrypted channels with automatic group discovery, dynamic member management, and zero server-side group knowledge

- **Security controls powered by Aegisus Security Engine** — client-side DLP and security rules with pre-encryption inspection for Cloud/API keys, payment cards, and PII; plus custom rules, local threat indicators (domains, IPv4 addresses, and SHA-256 hashes), a local audit log, and a searchable security knowledge base

- **Slack-Style Threading Slide-over** — recursive root resolution tracing nested replies to the root conversation starter, participant metadata counters, in-thread composer, and real-time DLP inspection for both direct and group chats

- **Beeper-Style Replies** — E2EE inline quote-replies, hover action bars, composer reply preview, jump-to-original with pulse highlight, and thread chain slide-over panel

- **Encrypted Message Reactions** — allowlisted emoji reactions in chats and threads, carried inside the E2EE envelope

- **Professional Markdown Mode** — encrypted Markdown formatting with sanitized GFM rendering, live preview, and remote-image blocking

- **Dual Database Isolation** — identity metadata and operational data in separate SQLite databases, linked only by `SHA-256(USID)`

- **Emergency Broadcast** — UDP-bridged system-wide alert reachable from any connected client

- **Web Audio Notifications** — send and receive sounds synthesized via Web Audio API; no audio files required

- **Dark / Light Theme** — fully adaptive UI with smooth transitions

- **Contact Management** — add by USID, remove, search, duplicate auto-cleanup

- **Rate Limiting** — per-IP rate limits on signup and key upload endpoints (`express-rate-limit` v8); per-peer rate limits on incoming WebSocket `message` and `x3dh_init` events enforced client-side before any cryptographic or session work

- **Interactive Simulator** — a browser-based "How Halonyx Works" explainer that walks through X3DH and the Double Ratchet step by step

---

## Getting Started

Markdown messages carry `fmt: "md"` inside the encrypted envelope only. Messages without `fmt` remain plain text for legacy clients.

**Prerequisites:** Node.js 20.17+, 22, or 24 (matches the CI matrix; SQLite native bindings require Node 20.17 or newer)

```bash
git clone https://github.com/ABHIRAM-CREATOR06/Halonyx.git
cd Halonyx
npm install
npm start        # production
npm run dev      # development (auto-reload via nodemon )
```

Open [**http://localhost:3000**](http://localhost:3000). On Windows, run `scripts/setup.bat` (or `scripts/start_server.bat` / `scripts/start_server.sh` on Unix/macOS ).

**Contributing, or setting up on Windows, Linux or macOS?** See the [development setup guide](CONTRIBUTING.md#development-setup) for native-build prerequisites, running the tests, and troubleshooting for `sqlite3` and ports 3000/9000.

### Running with Docker

You can run Halonyx in a container using Docker or Docker Compose:

**Using Docker Compose (Recommended):**

```bash
docker compose up -d --build
```

**Using Docker CLI:**

```bash
docker build -t halonyx .
docker run -d -p 3000:3000 -v halonyx-data:/app/backend/db --name halonyx-app halonyx
```

Open [**http://localhost:3000**](http://localhost:3000) once the container is running. Database state is persisted in the Docker volume.

SQLite uses WAL mode. Do not back up a live volume by copying only the `.db` files: recent committed pages may still be in matching `-wal` files. Use a consistent SQLite backup, or quiesce writers and checkpoint before a raw copy; if copying while the application is running, include each database and its `-wal`/`-shm` sidecars together. `synchronous=FULL` also depends on the storage device honoring flush requests.

### Running the tests

```bash
npm test                 # full suite (node --test )
npm run test:x25519      # X3DH + Double Ratchet crypto core only
```

CI runs the full suite plus the X25519 protocol tests on Node 20, 22, and 24 on every push and PR, and fails the build outright if the X25519 tests get skipped instead of actually passing — a stale WebCrypto shim silently reporting green isn't allowed to pass. A native-binding sanity check for `sqlite3` runs first, and `npm audit` runs non-blocking on top.

### Interactive Simulator

Open `simulator/index.html` directly in a browser for a standalone, dependency-free walkthrough of the protocol — no server required. It's the fastest way to understand X3DH and the Double Ratchet without reading the source.

---

## Architecture

Two isolated SQLite databases prevent cross-correlation of identity and operational data. Only `SHA-256(USID)` links them — plaintext identity is never stored anywhere.

```
Client (Browser)
  └── HTTPS / WSS
        └── Express REST API  :3000
            WebSocket Server  :3000
            UDP Broadcast     :9000
                  │
          ┌───────┴──────────────┐
       identity.db            app.db          keys.db
    (name · email ·         (users ·        (public key
     hashed_usid)          contacts ·        bundles)
                             mailbox)

File Transfers
  └── WebTorrent (BitTorrent over WebRTC)
        └── Direct peer-to-peer — server not involved
```

### Key Bundle Storage

Each user uploads a public key bundle on registration. The bundle is stored in `keys.db` and served via authenticated REST endpoints. It is used for:

- **X3DH session initialisation** — recipient's pre-key bundle fetched before first message

- **Safety Number computation** — identity public key (P-256) fetched to derive the 60-digit verification fingerprint

```
Registration:
  Client generates P-256 identity key pair
  └── POST /keys/upload        → stores full X3DH bundle in keys.db
  └── POST /update-pubkey      → stores identity public key in app.db (for safety numbers)

Opening a chat:
  Client fetches peer bundle
  └── GET /keys/:hashedUsid    → returns pre-key bundle for X3DH

Verifying identity:
  Client fetches peer identity key
  └── GET /public-key/:hashedUsid → returns identity public key hex for safety number computation
```

### Offline Mailbox

When a recipient is offline the server stores the encrypted message payload in a `mailbox` table. On their next WebSocket reconnect, all queued messages are flushed and immediately deleted — ensuring at-most-once delivery with no permanent server retention.

```
Sender → Server (recipient offline)
  └── INSERT INTO mailbox (encrypted payload)   ← stored, never dropped
  └── { type: "queued" }                         ← sender sees clock icon

Recipient reconnects → Server
  └── SELECT * FROM mailbox WHERE recipient = ?
  └── forward each message via WebSocket
  └── DELETE FROM mailbox WHERE recipient = ?
```

### P2P File Transfer (WebTorrent)

Files are never uploaded to the Halonyx server. Instead:

1. Sender **seeds** the file using WebTorrent — BitTorrent running entirely in the browser via WebRTC

1. A **magnet URI** is sent to the recipient through the encrypted message channel

1. Recipient's browser **leeches** directly from the sender over WebRTC data channels

1. Public trackers (`openwebtorrent.com`, `webtorrent.dev`) handle peer discovery only — they never see file contents

1. NAT traversal is supported via **STUN** and **TURN** servers (e.g., `openrelay.metered.ca`), so P2P connections succeed even behind strict firewalls or symmetric NATs

1. Live upload speed, download speed, progress percentage, and seeding ratio are displayed in real time

#### File inspection and safe saving

Halonyx inspects files locally before seeding them or offering them for saving:

1. **Format integrity:** for recognized formats, detected signatures are compared with the filename extension and declared MIME type. SVG is rejected, and PNG, JPEG, GIF, and WebP files must have valid structure and no unexpected trailing bytes. Misleading image double extensions are rejected.
2. **Image parsing:** raster images are decoded in a DOM-free worker and limited to 40 million pixels. Halonyx does not render file previews.
3. **Signature scanning:** YARA-X WebAssembly scans file bytes using the 167 rules in the pinned community snapshot. The scanner runs on the sender's and recipient's devices; file contents are not sent to the Halonyx server.
4. **Safe handling:** files over 64 MiB fail closed because scanning requires the full file in memory. A clean result is best-effort detection, not a guarantee that a file is safe. Compound archives are scanned as raw bytes and are not expanded for nested-file scanning. Halonyx never launches files; the recipient must explicitly choose **Save**, which uses `application/octet-stream`.

The ruleset source, license, commit, and update date are recorded in [`frontend/security/ruleset.json`](frontend/security/ruleset.json). The rules are pinned and do not update automatically.

```
Sender Browser                        Recipient Browser
  └── WebTorrent.seed(file)  →  magnet URI (via encrypted WS)
  └── WebRTC DataChannel ──────────────────────────────────→ WebTorrent.download()
                              (direct P2P, server not involved)
```

---

## Signal Protocol

The full implementation — X3DH, the Double Ratchet, key management, session state, and crypto primitives — lives under [`protocol/`](protocol/README.md), with a dedicated [security analysis](protocol/SECURITY_ANALYSIS.md) covering the threat model, per-primitive security properties, and known limitations of the ratchet.

### X3DH Key Exchange

Four Diffie-Hellman operations establish a shared secret with a party you have never contacted before (with automatic 3-DH fallback if one-time pre-keys are exhausted):

```
DH1 = DH(IKa,  SPKb)    — Alice's identity    × Bob's signed pre-key
DH2 = DH(EKa,  IKb)     — Alice's ephemeral   × Bob's identity
DH3 = DH(EKa,  SPKb)    — Alice's ephemeral   × Bob's signed pre-key
DH4 = DH(EKa,  OPKb)    — Alice's ephemeral   × Bob's one-time pre-key (omitted if OPKs depleted)

SK  = HKDF(DH1 ‖ DH2 ‖ DH3 [‖ DH4])
```

The server relays an opaque `x3dh_init` packet to the recipient, who runs the responder path and derives the same `SK` independently.

### Double Ratchet

After X3DH establishes the root key, every message advances the Double Ratchet:

- **Symmetric ratchet** — each message derives a unique key from the current chain key; keys are used once and discarded

- **DH ratchet** — every reply triggers a new DH exchange, deriving fresh root and chain keys

- Compromising message N reveals nothing about messages 1…N-1 (forward secrecy) or N+1…∞ (post-compromise security)

### Key Persistence (IndexedDB)

Identity keys, signed pre-keys, one-time pre-keys, and Double Ratchet session state all persist across page reloads via IndexedDB:

- Private keys stored as non-exportable `CryptoKey` objects — never serialised to raw bytes

- Session state (root key, chain keys, ratchet DH keys) restored on reconnect

- Each USID maps 1:1 to a stable cryptographic identity across sessions

---

## Group Messaging (Pairwise Double Ratchet Fan-Out)

Halonyx reverse-engineers enterprise group collaboration (Slack / Rocket.Chat style) without violating the zero-knowledge guarantee of the underlying Signal Protocol. It implements the **Signal Groups v1 Pairwise Fan-Out** architecture:

```
Sender (Alice's Client)
  ├── 1. Run Pre-Encryption DLP Inspection (Block / Warn / Redact)
  ├── 2. Pack Envelope schema v:1 { body, replyTo, group: { id, name, members } }
  ├── 3. Encrypt via DR(Alice ↔ Bob)     → { to: Hash(Bob), encrypted: c1 }
  └── 4. Encrypt via DR(Alice ↔ Charlie) → { to: Hash(Charlie), encrypted: c2 }
        │
        └── WebSocket Relay Server (Strict Zero-Knowledge)
              │
              ├── Delivers c1 to Bob's mailbox (0 group table awareness)
              └── Delivers c2 to Charlie's mailbox (0 group table awareness)
```

- **Zero Server-Side Knowledge**: The server has no concept of groups, group membership tables, or multi-party rooms. The relay simply routes pairwise ciphertexts to hashed USIDs or queues them in offline mailboxes.
- **Independent Ratchet Sessions**: Each member pair maintains an independent Double Ratchet session. If one member's session is intercepted, other members' channels remain uncompromised.
- **Group Auto-Discovery**: Incoming envelopes carry authenticated, encrypted group metadata (`group: { id, name, members, action }`). Recipient clients automatically discover, register, or update group rosters upon decrypting the envelope.
- **Dynamic Membership**: Members can create groups from contacts or direct USIDs, add new participants dynamically, and leave groups without server coordination.

---

## Enterprise Client-Side DLP & Slack Threading

### Client-Side Data Loss Prevention (DLP)

Halonyx features an enterprise-grade DLP engine running strictly in the browser before messages enter the wire:

- **Pre-Encryption Inspection**: Scans payloads prior to Signal Protocol encryption so secrets are prevented from ever leaving the browser in plaintext.
- **Built-in Pattern Classifiers**:
  - **Cloud & API Credentials**: AWS Access Keys (`AKIA...`), GitHub Personal Access Tokens (`ghp_...`), Slack Tokens (`xox[baprs]-...`), OpenAI API Keys (`sk-...`), and PEM Private Key headers.
  - **Financial Data**: Payment card numbers (Visa, Mastercard, Amex, Discover) validated using the **Luhn Algorithm Checksum** to eliminate false positives on arbitrary 16-digit sequences.
  - **PII & Custom Rules**: US Social Security Numbers (`XXX-XX-XXXX`), JWT tokens, and user-defined enterprise regex rules.
- **Enforcement Modes**:
  - `BLOCK`: Outright prevents transmission and prompts the user to edit.
  - `WARN`: Presents an interactive policy warning dialog with option to override or auto-redact.
  - `REDACT`: Automatically substitutes secrets with `[REDACTED-DLP: <Rule>]` placeholders before encryption.
- **Tamper-Evident Audit Logging**: Stores local compliance incident records without storing leaked plaintext credentials.

### Slack-Style Threading Slide-Over Panel

- **Recursive Root Resolution**: Traces nested `replyTo` chains up to the originating parent message.
- **Slide-Over Drawer**: Displays the root message card, dynamic participant count, full chronological reply stream, and a dedicated in-thread composer.
- **Shielded Cryptography**: Thread metadata is stored inside the cryptographic envelope (`v: 1`), keeping reply parent IDs invisible to the server relay.

---

## Safety Numbers

Safety Numbers close the MITM gap. Even with perfect E2E encryption, a malicious server could substitute public keys during X3DH — reading all messages without either party knowing.

### How It Works

Each user generates a **P-256 ECDH identity key pair** at registration. The public key is uploaded to the server. To verify a session:

1. Alice fetches Bob's identity public key from `GET /public-key/:hashedUsid`

1. Both parties independently compute:

```
safetyNumber = SHA-256(
    sort_lex([SHA256(aliceUsid) + alicePubKey,
              SHA256(bobUsid)   + bobPubKey])
)
→ formatted as 12 groups of 5 digits across 4 rows (60 digits total)
```

1. Alice and Bob compare the number over a voice call or in person

1. If they match → no MITM, session is cryptographically verified

1. If they differ → a key was substituted → attack detected

### Key Change Detection

The last-seen safety number is stored in `localStorage`. On every subsequent verification:

- **Same number** → keys unchanged, session is clean

- **Different number** → contact may have re-registered, or a MITM substituted a key → prominent warning shown before proceeding

### MITM Attack Visualised

```
Without Safety Numbers (vulnerable):

  Alice                  Server (malicious)              Bob
    │── GET /public-key ──→│                               │
    │←─ Mallory's key ─────│  ← server substitutes        │
    │                       │                               │
    │  encrypts to Mallory  │                               │
    │── ciphertext ────────→│── re-encrypts to Bob ────────→│
    │                  server reads everything              │

With Safety Numbers (protected):

  Alice sees:  12345 67890 11111
  Bob   sees:  72891 23456 78901   ← mismatch → attack caught ✅
```

---

## API

### REST

| Endpoint | Method | Auth | Description |
| --- | --- | --- | --- |
| `/signup` | POST | — | Register — returns `usid` + JWT (rate limited) |
| `/add-contact` | POST | ✓ | Add a contact by USID |
| `/contacts` | GET | ✓ | Fetch contact list (hashed USIDs) |
| `/contacts` | DELETE | ✓ | Remove a contact by hashed USID |
| `/cleanup-duplicates` | POST | ✓ | Remove duplicate contacts for current user |
| `/cleanup-all-duplicates` | POST | ✓ | Remove duplicate contacts for all users |
| `/keys/upload` | POST | ✓ | Upload full X3DH public key bundle (rate limited) |
| `/keys/replenish` | POST | ✓ | Append one-time pre-keys to existing bundle (rate limited) |
| `/keys/:hashedUsid` | GET | — | Fetch peer's X3DH key bundle |
| `/public-key/:hashedUsid` | GET | ✓ | Fetch peer's identity public key (for safety numbers) |
| `/update-pubkey` | POST | ✓ | Push identity public key without re-registering |

All authenticated routes require `Authorization: Bearer <token>`. Rate-limited endpoints use `express-rate-limit` v8 with draft-7 standard headers.

### WebSocket

| Type | Direction | Description |
| --- | --- | --- |
| `register` | Client → Server | Authenticate WS session with USID |
| `registered` | Server → Client | Identity confirmed; offline mailbox flushed |
| `message` | Bidirectional | Encrypted message payload; unencrypted payloads are rejected server-side; per-peer rate limit (30/10 s) enforced client-side before decryption |
| `x3dh_init` | Bidirectional | Relay X3DH handshake packet to recipient; per-peer rate limit (8/60 s) enforced client-side before handshake |
| `queued` | Server → Client | Recipient offline — message stored in mailbox |
| `emergency_broadcast` | Client → Server | UDP-bridged system-wide alert |
| `error` | Server → Client | Auth or routing failure |

---

## Security

| Primitive | Algorithm | Key Size |
| --- | --- | --- |
| Symmetric Encryption | AES-256-GCM | 256 bits |
| Key Derivation | HKDF-SHA256 | 256 bits |
| Hashing | SHA-256 | 256 bits |
| Asymmetric Key Exchange | X25519 (ECDH) | 256 bits |
| Identity / Safety Numbers | P-256 (ECDH) | 256 bits |
| Message Authentication | HMAC-SHA256 | 256 bits |
| Pre-Key Signing | Ed25519 | 256 bits |

**Guarantees:** forward secrecy · post-compromise security · HMAC authentication · deniability · pseudonymity · MITM detection via safety numbers

JWT signing keys are generated with `crypto.randomBytes(32)` at boot rather than a fixed default, and tokens carry only a hashed identifier — never the raw USID.

---

## Documentation & Analysis

Halonyx ships with a full doc set under [`specification_docs/`](specification_docs/), covering security, performance, and legal posture:

- [**Security Audit Report**](specification_docs/audit.md) — comprehensive full-stack security review conducted using the **Cloudflare Security Suite**, evaluating Signal Protocol cryptography, HTTP authentication, WebSocket relays, database isolation, and container deployment safety.

- [**Data Threat Model**](specification_docs/security_docs/datathreat.md) — a STRIDE-style analysis covering **18 classified threats** (T-01 through T-18) across the frontend, backend, transport, storage, and dependency supply chain — including a hardcoded JWT secret, unauthenticated WebSocket registration, WebRTC/WebTorrent IP leaks, and OPK exhaustion — each with severity ratings and a phased remediation roadmap.

- [**Performance Benchmarks**](specification_docs/benchmark/benchmark-guide.md) — reproducible crypto, envelope, DLP, group fan-out, SQLite, loopback WebSocket, and local pipeline measurements, with commands and limitations. Historical benchmark figures are marked as unverified.

- [**Encryption Policy Brief**](specification_docs/compliance_doc/encryption-policy-brief.md) — a comparative look at where Halonyx's architecture stands against live encryption policy in the EU (CSAR/"Chat Control"), the US (EARN IT Act), India (IT Rules 2021 traceability), the UK (Online Safety Act / Investigatory Powers Act), and the UN Convention against Cybercrime.

- [**Protocol Implementation Notes**](protocol/README.md) and [**Protocol Security Analysis**](protocol/SECURITY_ANALYSIS.md) — a component-by-component breakdown of the Signal Protocol implementation (X3DH, Double Ratchet, key management, session handling) and its security properties, assumptions, and limitations.

---

## Testing

The `tests/` directory covers the crypto core and the surrounding server logic using Node's built-in test runner:

```
tests/
├── groups.test.js               # Multi-member Pairwise Double Ratchet E2EE fan-out
├── group_integration.test.js    # Slack-style threading in groups, DLP, and static audit
├── dlp.test.js                  # Enterprise DLP secret detection, Luhn validation, redaction
├── slack_threading.test.js      # Root resolution, schema v:1 conformity, ciphertext shielding
├── reply_envelope.test.js       # Envelope v:1 reply metadata round-trip & static audit
├── x25519_protocol.test.js      # X3DH primitives over Web Crypto's X25519
├── x3dh.test.js                 # Full X3DH initiator/responder handshake
├── double_ratchet.test.js       # Symmetric + DH ratchet correctness
├── crypto_utils.test.js         # AES-256-GCM, HKDF, HMAC primitives
├── safety_number.test.js        # Safety number derivation & formatting
├── auth_connect.test.js         # Signup, JWT auth, WS registration flow
├── relay_metadata_static.test.js # Server never persists plaintext relay metadata
├── simulator_static.test.js     # Simulator loads and runs standalone
├── email_utils.test.js          # Email utility functions
├── utils.test.js                # USID generation & hashing
└── verify-sqlite.js             # Native sqlite3 binding sanity check
```

Run everything with `npm test`, or just the crypto core with `npm run test:x25519`. Both run automatically in CI on Node 20, 22, and 24.

---

## Project Structure

```
Halonyx/
├── .github/
│   ├── workflows/
│   │   ├── ci.yml               # Node 20/22/24 matrix — tests, X25519 core, sqlite check, audit
│   │   ├── pages.yml            # GitHub Pages deployment (frontend)
│   │   └── static.yml           # Static deployment workflow
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.md
│   │   └── feature_request.md
│   └── PULL_REQUEST_TEMPLATE.md
├── assets/
│   ├── Halonyx-github-banner.png# GitHub repository social banner
│   └── halonyx-favicon-pack/    # Multi-resolution favicons, web icons & Apple touch icons
│       ├── favicon.ico          # Multi-size ICO (16, 32, 48)
│       ├── favicon.png          # High-resolution PNG icon
│       └── apple-touch-icon.png # iOS home screen touch icon
├── backend/
│   ├── server.js                # Express + WebSocket + UDP + offline mailbox
│   │                            # + /keys/upload, /public-key, /update-pubkey
│   ├── email.js                 # Email notification utilities
│   ├── utils.js                 # USID generation & hashing
│   ├── test_udp.js              # UDP broadcast test script
│   └── db/
│       ├── app.db               # users · contacts · mailbox
│       ├── identity.db          # hashed_usid ↔ email/name metadata
│       ├── keys.db              # X3DH public key bundles
│       ├── schema.sql           # app.db schema (users · contacts)
│       ├── identity_schema.sql  # identity.db schema
│       └── key_schema.sql       # keys.db schema
├── frontend/
│   ├── index.html               # Three-pane layout, Safety Numbers, DLP & Group modals
│   ├── robots.txt               # Web crawler indexing policy & sitemap reference
│   ├── sitemap.xml              # Search engine XML sitemap
│   ├── favicon.ico              # Root favicon
│   ├── css/style.css            # Dark/light adaptive UI, Signal bubbles, group badges
│   └── js/
│       ├── app.js               # WebTorrent · WS · E2EE wiring · Safety Numbers · UI
│       ├── groups.js            # Pairwise Double Ratchet group lifecycle & auto-discovery
│       └── dlp.js               # Enterprise pre-encryption DLP detection, Luhn check, audit log
├── protocol/
│   ├── README.md                # Implementation overview
│   ├── SECURITY_ANALYSIS.md     # Threat model & per-primitive security properties
│   ├── envelope.js              # Schema v:1 cryptographic envelope with replyTo & group
│   ├── signal_protocol.js       # Top-level façade: init, openSession, encrypt, decrypt
│   ├── x3dh.js                  # X3DH initiator + responder paths
│   ├── double_ratchet.js        # Double Ratchet with HKDF chain KDF
│   ├── key_management.js        # Key pair generation, pre-key bundles
│   ├── idb_key_store.js         # IndexedDB persistence for keys and session state
│   ├── session.js               # Session lifecycle management
│   ├── email_utils.js           # Email utility functions
│   └── crypto_utils.js          # AES-256-GCM, HKDF, HMAC, X25519 primitives
├── simulator/
│   ├── index.html               # Standalone "How Halonyx Works" interactive explainer
│   └── readme.md
├── scripts/
│   ├── setup.bat                # Interactive Windows setup & launch wizard
│   ├── start_server.bat         # Windows server launcher
│   └── start_server.sh          # Unix/macOS server launcher
├── specification_docs/
│   ├── security_docs/datathreat.md              # STRIDE threat model — 18 classified threats
│   ├── benchmark/benchmark-guide.md              # Reproducible benchmark commands and scope
│   ├── benchmark/benchmark.md                    # Superseded historical benchmark figures
│   └── compliance_doc/encryption-policy-brief.md # EU/US/India/UK/UN encryption policy brief
├── tests/                        # Node --test suite — crypto core + server logic
│   ├── groups.test.js           # Multi-member Pairwise Double Ratchet E2EE fan-out
│   ├── group_integration.test.js # Slack-style threading in groups, DLP, and static audit
│   ├── dlp.test.js              # Enterprise DLP secret detection, Luhn validation, redaction
│   ├── slack_threading.test.js  # Root resolution, schema v:1 conformity, ciphertext shielding
│   ├── reply_envelope.test.js   # Envelope v:1 reply metadata round-trip & static audit
│   ├── x25519_protocol.test.js  # X3DH primitives over Web Crypto's X25519
│   ├── x3dh.test.js             # Full X3DH initiator/responder handshake
│   ├── double_ratchet.test.js   # Symmetric + DH ratchet correctness
│   ├── crypto_utils.test.js     # AES-256-GCM, HKDF, HMAC primitives
│   ├── safety_number.test.js    # Safety number derivation & formatting
│   ├── auth_connect.test.js     # Signup, JWT auth, WS registration flow
│   ├── relay_metadata_static.test.js  # Server never persists plaintext relay metadata
│   ├── simulator_static.test.js       # Simulator loads and runs standalone
│   ├── email_utils.test.js      # Email utility functions
│   ├── utils.test.js            # USID generation & hashing
│   └── verify-sqlite.js         # Native sqlite3 binding sanity check
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE                      # AGPL-3.0
├── README.md
├── .dockerignore                 # Excluded paths for Docker build context
├── .env.example                  # Environment configuration template
├── Dockerfile                    # Production Docker container image definition
├── docker-compose.yml            # Docker Compose multi-container orchestration
└── package.json
```

---

## Roadmap

### Completed

- [x] End-to-end encrypted messaging (Signal Protocol — X3DH + Double Ratchet)
- [x] End-to-end encrypted group messaging (Pairwise Signal Double Ratchet fan-out & auto-discovery)
- [x] Security controls powered by Aegisus Security Engine: client-side DLP, local threat watchlist, audit log, and searchable security knowledge base
- [x] Slack-style in-thread messaging and sliding panel
- [x] Professional Markdown Mode with sanitized GFM rendering and live preview
- [x] Keyboard shortcuts for composer formatting and app actions
- [x] P2P file transfer (WebTorrent / BitTorrent over WebRTC)
- [x] Offline message mailbox with at-most-once delivery
- [x] Key bundle endpoints (upload, fetch, update)
- [x] IndexedDB key persistence across page reloads
- [x] Safety Numbers — 60-digit MITM detection fingerprint
- [x] Key change detection with session warning
- [x] Live torrent stats (speed, progress, ratio)
- [x] Web Audio notification sounds
- [x] Dark / light theme
- [x] Contact remove + duplicate cleanup
- [x] OPK replenishment monitoring
- [x] Interactive protocol simulator
- [x] CI test matrix (Node 20/22/24) with crypto-core enforcement
- [x] Containerized deployment with Docker and Docker Compose
- [x] Interactive one-click setup script (`scripts/setup.bat`) for Windows
- [x] Full STRIDE threat model (18 threats) + performance benchmark suite
- [x] Cross-jurisdiction encryption policy brief

### Planned

- [ ] Independent security review of the custom Signal Protocol implementation and remediation of findings
- [ ] Browser-level tests for direct messages, groups, threads, markdown rendering, and Aegisus warnings
- [ ] Local message search with history retention, export, and clear controls
- [ ] Threat indicator source and expiry fields, plus local watchlist import/export
- [ ] Define privacy-preserving delivery status semantics beyond queued messages
- [ ] Safety number QR code scan
- [ ] Evaluate a hybrid post-quantum key exchange for future protocol versions
- [ ] Multi-device session sync
- [ ] Design user-controlled key and message recovery
- [ ] Push notifications (Web Push / VAPID)
- [ ] Screen reader support and broader keyboard accessibility

---

## Team

Built at **SNGCE, Kerala** · APJ Abdul Kalam Technological University · 2026

| Name | Role |
| --- | --- |
| Abhiram P | Backend · Signal Protocol · Safety Numbers |
| Geo Jose | Frontend · UI/UX · Theme System |
| Anirudh | Frontend · Testing · WebTorrent Integration |
| Antony S Kannampuzha | Database · Infrastructure · Key Storage |

---

## License

AGPL-3.0. See [LICENSE](LICENSE).

> Built as a deep exploration of applied cryptography and secure communication.
Not intended for production deployment.

<div align="center"><sub>Connect Securely. Leave No Trace.</sub></div>
