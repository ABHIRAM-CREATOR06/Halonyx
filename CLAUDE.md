# Claude Code Guide for Halonyx

Halonyx is a self-hostable messaging application built with Node.js, Express, browser JavaScript, WebSockets, and SQLite. The browser contains a from-scratch Signal-style protocol implementation using X3DH and the Double Ratchet, plus client-side DLP and file scanning. The server relays messages and stores offline ciphertext; it is not the holder of client ratchet private keys.

This file gives Claude Code project context and working rules. `AGENTS.md` contains the repository's canonical safety, Git, benchmark, and completion requirements; follow it alongside this guide. If instructions conflict, follow the user's latest explicit request, then repository instructions, while preserving security and durability.

## Priorities

Apply these in order: **security, durability, honest measurement, speed**. Keep changes limited to the requested task. Do not perform drive-by cleanup or reformat unrelated files. Explain uncertainty instead of presenting unverified behavior as fact.

## Repository map

- `backend/server.js` — Express API, WebSocket relay, mailbox delivery, and UDP emergency broadcast.
- `backend/db/connection.js` — shared SQLite connection setup. All application database connections must go through this module.
- `backend/db/schema.sql`, `identity_schema.sql`, `key_schema.sql` — database schemas. Migrations are under `backend/db/migrations/`.
- `backend/email.js`, `backend/utils.js` — backend email and utility support.
- `frontend/index.html` — browser application markup and script entry points.
- `frontend/js/app.js` — main client application and integration logic.
- `frontend/js/groups.js`, `reactions.js`, `history_store.js` — group messaging, reactions, and local history modules.
- `frontend/js/dlp.js`, `aegisus.js` — client-side DLP and security engine.
- `frontend/js/file_safety.js`, `file_scan.js`, `file_scan_worker.js` — local file validation and scanning.
- `frontend/js/markdown/` — Markdown toolbar, actions, and safe rendering.
- `frontend/security/` — pinned YARA rules and ruleset metadata. Treat rule changes as security-sensitive.
- `protocol/` — envelope handling, X3DH, Double Ratchet, crypto primitives, protocol coordination, and IndexedDB key storage. Read `protocol/README.md` and `protocol/SECURITY_ANALYSIS.md` before work in this area.
- `tests/` — Node's built-in test-runner suites, including protocol, database, API, WebSocket, UI behavior, DLP, and file safety coverage.
- `scripts/benchmark.js`, `scripts/benchmark/` — benchmark CLI and implementation. Keep raw local artifacts in `.work/`.
- `simulator/` — standalone browser walkthrough of protocol concepts.
- `specification_docs/` — architecture, threat model, audit, compliance, accessibility, and benchmark documentation.
- `README.md`, `CONTRIBUTING.md` — user-facing project overview and contributor setup.

## Architecture notes

### Message and identity flow

The browser uses the protocol modules to establish pairwise sessions and encrypt message payloads. The relay uses WebSocket connections to route messages and queues ciphertext for offline recipients. Group conversations use pairwise Double Ratchet fan-out: group metadata and message content travel inside encrypted envelopes, and the relay does not maintain group rooms or rosters. Do not assume server-side group state exists.

The project separates operational, identity, and public-key data across SQLite databases. The documented linking value is a hash of the USID. Never inspect or manipulate live database files to understand the application; use source, schema definitions, and isolated tests.

### Protocol and browser key storage

The active protocol implementation is under `protocol/`; IndexedDB persistence is implemented in `protocol/idb_key_store.js`. Treat changes to cryptographic primitives, key formats, envelope versions, ratchet state, signatures, and key persistence as security-sensitive. Do not make protocol changes or weaken validation without an explicit design discussion and user approval. Preserve compatibility deliberately; do not silently reinterpret or discard stored key state.

### File and DLP handling

DLP checks happen on the client before encryption. File inspection and YARA-X scanning are local browser operations; do not route file contents to the relay or claim a clean scan proves a file is harmless. Keep fail-closed behavior and size/format checks intact unless the user has approved a design change. Markdown rendering must continue to sanitize generated HTML and block remote images as documented by the implementation.

## Commands

The package declares Node.js `>=20.17.0`. Available scripts in `package.json`:

```bash
npm install
npm start                    # node backend/server.js
npm run dev                  # nodemon backend/server.js
npm test                     # node --test tests/*.test.js
npm run test:x25519          # focused X25519, X3DH, and Double Ratchet tests
npm run benchmark            # warm benchmark suite
npm run benchmark:cold       # cold-start benchmark suite
```

There is currently no lint script declared in `package.json`. Do not claim lint passed or invent a lint command. Run tests when the user asks for verification or when needed to validate an authorized code change; use temporary, isolated databases only. Do not run benchmarks unless requested or required by the task, and never describe estimates as measured results.

## Security and durability rules

- Never read, print, edit, move, delete, stage, or commit protected secrets or live data. This includes `backend/db/.jwt_secret`, `.env*`, keys, certificates, and `backend/db/*.db`, `*.db-wal`, or `*.db-shm`.
- Do not inspect `.git/` internals or change Git configuration.
- Do not modify `backend/db/connection.js`, crypto or key-storage code, envelope formats, schemas/migrations, authentication/session code, mailbox delivery semantics, `package.json`/lockfiles, CI/workflows, `LICENSE`, or DLP rules without explicit approval. Ask before changes in these areas even if the edit seems small.
- Preserve the SQLite policy for all three databases: `journal_mode=WAL`, `synchronous=FULL`, and `busy_timeout=5000`. Never ship `synchronous=NORMAL`; it is benchmark-only. Open database connections only through `backend/db/connection.js`.
- Use prepared statements and validate all client input. Never log or commit keys, plaintext messages, ratchet state, or tokens. Use secure randomness and constant-time comparison where relevant. Never weaken cryptography for performance.
- Do not add dependencies without explaining why and obtaining approval for protected package files.
- Keep existing tests meaningful. Add or update coverage for behavior changes and security changes; never skip or weaken tests to make a change pass.
- Treat mailbox ordering, acknowledgement, expiry, and rollback as security and durability behavior. Do not batch mailbox operations without tests proving those properties.

## Git and workspace hygiene

- Do not stage or commit unless asked. If committing is requested, stage only named task files and inspect the staged diff and stat first. Never use `git add -A`.
- Leave unrelated staged or untracked work untouched. Never use `git reset --hard`, `git checkout -- .`, or `git clean`.
- Never run `git clean -x`. If cleanup is explicitly needed, only use the dry-run form `git clean -nd` and show its output.
- Do not stage `.work/`, `node_modules/`, build output, real databases, secrets, or benchmark raw data.
- Do not rewrite existing committed benchmark results. Add a dated correction if the user explicitly requests a documented correction.
- If a mistake changes an unrelated file, stop and show that file's diff. Do not revert it without approval.

## Benchmark integrity

Benchmark output must come from an actual recorded run. For comparisons, use the same machine, Node version, and path, with at least five runs; report median and P95. Record CPU, OS, Node, SQLite, pragmas, fixture path, commit, and clean/dirty state. Do not benchmark inside OneDrive or another synced directory. Keep raw output in `.work/`; only commit a trimmed summary when requested. Loopback WebSocket results do not represent remote relay performance.

## Working process

1. Read the relevant source, tests, and documentation before editing. Do not open protected files.
2. Check nearby behavior and existing conventions; make the smallest focused change.
3. For protected areas, stop before editing and ask for explicit approval. Protocol, key storage, envelope, durability, auth, and mailbox changes require design-level care.
4. Add or update focused tests for behavior changes. Use temporary database fixtures through the shared connection module.
5. Run the relevant test command if verification is requested or needed. State exactly what ran and what did not. There is no configured linter script.
6. Review the final diff for scope and accidental sensitive data. Do not commit unless asked.

## Useful references

- `AGENTS.md` — detailed repository guardrails and definition of done.
- `README.md` — setup, features, and architecture overview.
- `CONTRIBUTING.md` — development setup and troubleshooting.
- `protocol/README.md` and `protocol/SECURITY_ANALYSIS.md` — protocol design and limitations.
- `specification_docs/security_docs/datathreat.md` — threat model.
- `specification_docs/architecture/architecture.md` — architecture documentation.
- `specification_docs/benchmark/benchmark-guide.md` — benchmark procedure and reporting guidance.
