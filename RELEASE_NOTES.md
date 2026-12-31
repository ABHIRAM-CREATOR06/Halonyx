# Halonyx Release Notes

## Current release (unreleased)

### Per-peer WebSocket rate limiting (issue #42) — implemented
Incoming WebSocket `message` and `x3dh_init` events are now rate-limited per peer **before any cryptographic or session work**:

| Event | Limit | Window | Enforced at |
|-------|-------|--------|-------------|
| `message` | 30 | 10 s | `frontend/js/app.js:1148` (before decryption) |
| `x3dh_init` | 8 | 60 s | `frontend/js/app.js:1279` (before X3DH handshake) |

- Separate fixed-window buckets per (`peer`, `event-type`), so an `x3dh_init` flood does not consume the message budget and vice versa.
- Rejected events are dropped silently — no message content, key, token, or session material is logged. Only a truncated peer prefix (first 8 chars) and event type are recorded for observability (`peerRateSnapshot`).
- Covered by `tests/peer_rate_limiter.test.js` (7 tests: under-limit, over-limit, window expiry, per-peer independence, separate buckets, lower x3dh cap, truncated-prefix snapshot).

### Security & cryptography
- Signal Protocol (X3DH + Double Ratchet) end-to-end encryption with pairwise group fan-out.
- OPK consumed only after session derivation succeeds.
- Per-peer session recovery throttling with cooldown and attempt limits.
- Constant-time comparison and secure RNG for all crypto operations.
- DLP scanning (AWS keys, GitHub/Slack/OpenAI tokens, SSN, credit cards, PEM keys, custom enterprise rules) with masked snippets and audit logging.
- Hardcoded secrets removed; secrets loaded via environment variables.

### Durability (SQLite)
All three databases (app, identity, keys) use `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`, opened exclusively through `backend/db/connection.js`. `synchronous=NORMAL` is benchmark-only and never shipped.

### Rate limiting (server-side)
`express-rate-limit` v8 on `/signup` and `/keys/upload`/`/keys/replenish` (per-IP), with draft-7 standard headers.

### Testing
- `npm test`: 312 tests passing, 0 failing (17 suites).
- `npm run lint`: passes (`node --check` on server and double_ratchet).
- SQLite tests use isolated temporary databases via `connection.js` with WAL/FULL/5000 and clean up `-wal`/`-shm`.

### Known scope boundaries
The following are intentionally **not** part of this release and require explicit approval / design discussion before changing:
- Crypto code (X3DH, ratchet, key storage, signing), envelope format, schema, migrations, auth/session code.
- Durability settings (`backend/db/connection.js`).
- Mailbox delivery semantics (ordering, ack, expiry, rollback).
- `package.json`, lockfiles, CI/workflows, `LICENSE`, DLP rules.
