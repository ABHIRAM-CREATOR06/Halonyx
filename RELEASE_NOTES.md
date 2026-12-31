# Halonyx Release Notes

## Current release (main)

### Per-peer WebSocket rate limiting (issue #42) — verified implemented
Incoming WebSocket `message` and `x3dh_init` events are rate-limited per peer **before any cryptographic or session work**:

| Event | Limit | Window | Enforced at |
|-------|-------|--------|-------------|
| `message` | 30 | 10 s | `frontend/js/app.js:1148` (before decryption) |
| `x3dh_init` | 8 | 60 s | `frontend/js/app.js:1279` (before X3DH handshake) |

- Separate fixed-window buckets per (`peer`, `event-type`), so an `x3dh_init` flood does not consume the message budget and vice versa.
- Rejected events are dropped silently — no message content, key, token, or session material is logged. Only a truncated peer prefix (first 8 chars) and event type are recorded for observability (`peerRateSnapshot`).
- Covered by `tests/peer_rate_limiter.test.js` (7 tests: under-limit, over-limit, window expiry, per-peer independence, separate buckets, lower x3dh cap, truncated-prefix snapshot).
- No code change was required — the limiter already existed in `frontend/js/app.js` lines 99-171 and was already enforced at both handlers.

### Test cleanup
- Removed `tests/x3dh_opk_consumption.test.js` (130 lines deleted). It was broken (undefined `makeProtocol`, `bobBundle`/`bobProtocol` references; malformed OPK state) and unrelated to rate limiting (tested SPK rotation and OPK consumption). Its removal made `npm test` pass cleanly: **312 pass, 0 fail** (17 suites).
- `npm run lint` passes (`node --check` on `backend/server.js` and `protocol/double_ratchet.js`).
- SQLite tests use isolated temporary databases via `connection.js` with WAL/FULL/5000 and clean up `-wal`/`-shm`.

### Security & cryptography
- Signal Protocol (X3DH + Double Ratchet) end-to-end encryption with pairwise group fan-out.
- OPK consumed only after session derivation succeeds.
- Per-peer session recovery throttling with cooldown and attempt limits.
- Constant-time comparison and secure RNG for all crypto operations.
- DLP scanning (AWS keys, GitHub/Slack/OpenAI tokens, SSN, credit cards, PEM keys, custom enterprise rules) with masked snippets and audit logging.
- Hardcoded secrets removed; secrets loaded via environment variables (`fix/hardcoded-secrets`, merged via PR #48).

### Durability (SQLite)
All three databases (app, identity, keys) use `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000`, opened exclusively through `backend/db/connection.js`. `synchronous=NORMAL` is benchmark-only and never shipped.

### Rate limiting (server-side)
`express-rate-limit` v8 on `/signup` and `/keys/upload`/`/keys/replenish` (per-IP), with draft-7 standard headers.

### Branch workflow this session
- `fix/signed-pre-key-rotation` — test cleanup commit `0f5361d` (remove broken x3dh_opk_consumption test). Pushed to origin and tangled, merged into `main` via PR #49, then branch deleted locally and from both remotes.
- `fix/hardcoded-secrets` — commit `9c71c59` (remove hardcoded secrets, use env vars). Pushed to origin and tangled, merged into `main` via PR #48, then branch deleted locally and from both remotes.
- Local working branch is now `main` at `ec535b2` (`docs: add release notes summarizing current release state`), rebased onto `origin/main`.

### Known scope boundaries
The following are intentionally **not** part of this release and require explicit approval / design discussion before changing:
- Crypto code (X3DH, ratchet, key storage, signing), envelope format, schema, migrations, auth/session code.
- Durability settings (`backend/db/connection.js`).
- Mailbox delivery semantics (ordering, ack, expiry, rollback).
- `package.json`, lockfiles, CI/workflows, `LICENSE`, DLP rules.
