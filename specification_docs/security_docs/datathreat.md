Halonyx — Data Threat Model (Security Update)

Project: Halonyx Secure Messaging Application
Document Type: Data Threat Analysis
Original Date: 2026-07-18
Update: Endpoint Confidentiality and OS-Level AI Threat Assessment
Update Date: 2026-12-27

---

3.13 Threat T-13 — OS-Level AI Agent Access to Decrypted Messages

Category: Endpoint Security / Information Disclosure
STRIDE: Information Disclosure
Severity: High–Critical

Description

Even when Halonyx successfully establishes an end-to-end encrypted session, message content must eventually be decrypted on the recipient's device for display.

OS-integrated AI agents and privileged system services may access application information through mechanisms such as:

- Accessibility and screen-reading interfaces.
- User-authorized screen capture.
- Notification previews.
- Operating-system-provided contextual AI features.
- Other privileged interfaces exposed by the platform.

This creates a potential confidentiality boundary failure after successful decryption. The encryption protocol remains intact, but plaintext may become accessible to another process.

Attack Vector

Local endpoint. Requires access to an applicable OS-level capability, compromised system component, or user-authorized agent.

Affected Components

- "frontend/js/app.js"
- Browser DOM and rendered message components.
- Web Crypto decryption and plaintext handling.
- Notification subsystem.
- Android/iOS client environments, if implemented.

Impact

Unauthorized extraction, summarization, retention or external processing of decrypted conversations without compromising the cryptographic protocol.

Mitigation

- Implement privacy-preserving notification defaults.
- Conceal sensitive application content when backgrounded.
- Apply Android "FLAG_SECURE" in supported native Android implementations.
- Minimize plaintext exposure in DOM elements and application state.
- Introduce configurable sensitive-session locking.
- Document limitations of browser-based protection against privileged OS components.
- Provide users with endpoint security information explaining the limitations of their operating environment.

Status: ⚠️ Not yet mitigated / Not yet implemented.

Residual Risk: A fully compromised or sufficiently privileged operating system may access plaintext regardless of application-level protections.

---

3.14 Threat T-14 — Plaintext Exposure Through Browser Extensions and Injected Scripts

Category: Client-Side Security / Information Disclosure
STRIDE: Information Disclosure, Tampering, Spoofing
Severity: Critical

Description

Halonyx performs client-side cryptographic operations using browser Web Crypto APIs.

A malicious browser extension with sufficient permissions, a compromised browser environment, or injected same-origin JavaScript may interact with the application after decryption.

Although private keys are stored as non-exportable CryptoKey objects in IndexedDB, non-extractability does not prevent authorized JavaScript running in the application context from invoking cryptographic operations or accessing their plaintext outputs.

An attacker may therefore extract decrypted messages without exporting the underlying private key.

Attack Vector

Local. Malicious browser extensions, XSS, compromised dependencies, or injected scripts.

Affected Components

- "frontend/js/app.js"
- Browser DOM.
- IndexedDB.
- Web Crypto API.
- Message rendering and session-management logic.
- Third-party frontend dependencies.

Impact

Session compromise, plaintext message extraction, unauthorized message modification and potential exfiltration of sensitive user information.

Mitigation

- Enforce a restrictive Content Security Policy.
- Remove unnecessary third-party scripts.
- Apply Subresource Integrity (SRI) to externally hosted scripts where applicable.
- Audit browser extension permissions in security documentation.
- Keep cryptographic operations isolated from unnecessary UI code.
- Minimize plaintext lifetime in JavaScript memory.
- Conduct XSS and dependency-injection testing.

Status: ⚠️ Partially mitigated.

Residual Risk: A sufficiently privileged browser extension or compromised application execution environment may bypass application-level protections.

---

3.15 Threat T-15 — Plaintext Persistence in Browser Memory, DOM and Application State

Category: Data Lifecycle / Information Disclosure
STRIDE: Information Disclosure
Severity: High–Critical

Description

Decrypted messages may remain accessible through JavaScript objects, browser DOM nodes, application caches, debugging tools, browser memory snapshots or crash diagnostics.

Even if encrypted messages are securely stored in the database, plaintext may persist in the client environment beyond its intended display lifecycle.

Potential exposure includes:

- Message content retained in JavaScript arrays.
- Decrypted content retained in DOM nodes.
- Message previews in application state.
- Browser developer tools and diagnostic output.
- Crash reports containing sensitive state.
- Clipboard contents.

Attack Vector

Local device access, browser compromise, malicious extensions, debugging access or memory acquisition.

Affected Components

- "frontend/js/app.js"
- Message state management.
- DOM rendering.
- IndexedDB and localStorage.
- Browser diagnostic and logging mechanisms.

Impact

Recovery of previously decrypted conversations, even when the server-side database contains only ciphertext.

Mitigation

- Avoid unnecessary plaintext caching.
- Clear sensitive application state when sessions terminate.
- Remove sensitive message content from the DOM when no longer required.
- Avoid logging decrypted content.
- Implement session inactivity locking.
- Minimize clipboard exposure.
- Review crash-reporting and diagnostic mechanisms.
- Document the limitations of JavaScript memory cleanup and garbage collection.

Status: ⚠️ Not formally assessed.

Residual Risk: JavaScript garbage collection is nondeterministic. Clearing application references does not guarantee immediate physical memory erasure.

---

3.16 Threat T-16 — Notification Preview Leakage

Category: Privacy / Information Disclosure
STRIDE: Information Disclosure
Severity: High

Description

If Halonyx generates notifications containing decrypted message content, plaintext may be exposed through the operating system's notification subsystem.

Notifications can potentially appear on:

- Device lock screens.
- Connected smartwatches.
- Desktop notification centres.
- Notification history.
- Other devices synchronized with the user's account.

This creates an exposure channel independent of the E2EE transport.

Attack Vector

Local physical access, notification-history access, privileged notification listeners or connected-device synchronization.

Affected Components

- Frontend notification implementation.
- Browser Notification API.
- Native notification subsystem, if introduced.
- Message preview generation.

Impact

Disclosure of private message contents without accessing the encrypted mailbox or compromising cryptographic keys.

Mitigation

- Use generic notifications by default.
- Provide explicit opt-in for message previews.
- Avoid including sensitive message content in notification payloads.
- Provide notification privacy controls.
- Ensure lock-screen privacy settings are respected.
- Avoid persisting decrypted message content in notification metadata.

Status: ⚠️ Not formally assessed.

---

3.17 Threat T-17 — Local Backup and Browser Profile Exposure

Category: Data at Rest / Information Disclosure
STRIDE: Information Disclosure
Severity: High

Description

Halonyx's local persistence mechanisms may expose identity information, session state and encrypted message data through browser profiles, filesystem backups, device synchronization and local application storage.

Even where cryptographic keys are non-exportable, browser profile compromise may expose other sensitive material or permit an attacker to interact with the application using an existing authenticated session.

Attack Vector

Physical device access, compromised backups, browser profile extraction or unauthorized synchronization.

Affected Components

- IndexedDB.
- localStorage.
- Browser profile.
- Session persistence.
- SQLite local storage, where applicable.

Impact

Unauthorized account access, identity compromise, recovery of locally persisted data or continued access through stolen authentication credentials.

Mitigation

- Define a local data retention policy.
- Introduce session revocation and device logout.
- Minimize persistent authentication credentials.
- Evaluate browser-profile backup exposure.
- Consider platform-backed secure storage in native clients.
- Document the limitations of browser storage encryption.
- Review session recovery and device synchronization mechanisms.

Status: ⚠️ Partially mitigated.

---

4. Existing Threat Mitigation Review — Recommended Updates

The following corrections refine the existing T-01 through T-12 analysis without changing the original threat identifiers.

Threat| Recommended update
T-02| Distinguish persistent identity correlation through hashed USIDs from authentication compromise through stolen bearer credentials.
T-03| Enforce a strict encrypted-envelope schema. Reject plaintext fallback paths. Do not assume a sender-provided encrypted flag proves ciphertext authenticity.
T-04| Document loopback binding and secret-token validation as separate security controls. Retain host-local compromise as a residual risk.
T-07| Separate input-format validation from SQL injection prevention. Parameterized queries remain the primary SQL injection defense.
T-09| Verify TLS enforcement at every deployment boundary, including direct-origin access and reverse-proxy configuration.
T-10| Clarify that non-extractable Web Crypto keys prevent key export but do not prevent malicious same-origin JavaScript from invoking permitted cryptographic operations.
T-11| Remove "unsafe-inline" from "script-src" where possible. Prefer nonce- or hash-based CSP policies and external scripts.
T-12| Clarify that SHA-256 of a uniformly random 256-bit USID is not practically reversible. The principal risk is persistent identifier correlation and contact-graph reconstruction.

---

5. New Security Domain — Plaintext Exposure Surface (PES)

Category: Endpoint Confidentiality / Data Lifecycle Security

5.1 Overview

The Plaintext Exposure Surface (PES) is an architectural security analysis that identifies every location where plaintext exists during the lifecycle of a Halonyx message.

Traditional E2EE threat models primarily emphasize encryption, key exchange, network transmission and encrypted storage. However, confidentiality also depends on how plaintext is handled before encryption and after decryption.

PES extends the existing threat model by documenting plaintext exposure across the client runtime, browser environment, operating system and local persistence mechanisms.

5.2 Plaintext Lifecycle Analysis

Lifecycle Stage| Plaintext Exposure| Security Boundary
Message composition| User-entered message text| Browser memory
Pre-encryption| Message and DLP inspection| JavaScript runtime
Encryption| Cryptographic input| Web Crypto API
Network transmission| Should not contain plaintext| E2EE envelope
Server mailbox| Should not contain plaintext| Ciphertext-only storage
Recipient decryption| Decrypted message content| Browser memory
Message rendering| Plaintext DOM content| Browser UI
Notifications| Potential plaintext previews| OS notification subsystem
Background state| Potential cached plaintext| Browser / OS
Session termination| Residual application data| Memory and persistent storage

5.3 Security Objectives

PES introduces the following security objectives:

1. Minimize the amount of plaintext retained in application memory.
2. Prevent plaintext message content from entering server-side logs.
3. Prevent plaintext storage in offline mailbox infrastructure.
4. Minimize unnecessary DOM and application-state retention.
5. Prevent sensitive content from appearing in notifications by default.
6. Reduce exposure when the application enters a background state.
7. Document endpoint-level confidentiality limitations.
8. Establish explicit data retention and session termination policies.

5.4 Proposed Automated Security Tests

Test ID| Test Description| Expected Result
PES-01| Search application logs for known plaintext test messages.| No plaintext matches.
PES-02| Inspect mailbox database records after offline delivery.| Only valid encrypted envelopes are stored.
PES-03| Inspect notification payloads.| No message body is exposed by default.
PES-04| Background the application during an active conversation.| Sensitive content is concealed where supported.
PES-05| Terminate an authenticated session.| Application-level sensitive state is cleared.
PES-06| Inspect message rendering and state management.| No unnecessary plaintext caching.
PES-07| Test browser-side XSS protections.| Injected scripts cannot execute through protected rendering paths.

Implementation Status: Proposed security architecture. Automated tests and platform-specific protections require implementation and verification.

---

6. Updated STRIDE Coverage

STRIDE Category| Associated Threats
S — Spoofing| T-01, T-08, T-14
T — Tampering| T-04, T-07, T-11, T-14
R — Repudiation| Audit-log integrity and attribution — future assessment
I — Information Disclosure| T-02, T-03, T-06, T-09, T-10, T-12, T-13, T-14, T-15, T-16, T-17
D — Denial of Service| T-04, T-05
E — Elevation of Privilege| T-01, T-08, T-11, T-14

Note: STRIDE categories are not mutually exclusive. A single threat can affect multiple security properties.

---

7. Updated Security Implementation Priorities

Priority 1 — Immediate Security Work

- [ ] Remove "unsafe-inline" from the CSP script execution policy.
- [ ] Verify that no plaintext fallback exists in message delivery.
- [ ] Verify strict WebSocket identity binding.
- [ ] Audit plaintext logging and message rendering.
- [ ] Review JWT and USID persistence and exposure.
- [ ] Validate encrypted mailbox envelope structures.

Priority 2 — Endpoint Confidentiality

- [ ] Assess T-13 OS-level AI agent exposure.
- [ ] Assess T-14 browser extension and injected-script exposure.
- [ ] Assess T-15 plaintext lifecycle management.
- [ ] Implement T-16 notification privacy.
- [ ] Assess T-17 local backup exposure.
- [ ] Introduce Plaintext Exposure Surface testing.

Priority 3 — Infrastructure Hardening

- [ ] Evaluate SQLCipher or equivalent database-at-rest protection.
- [ ] Implement mailbox TTL and recipient storage limits.
- [ ] Implement server-side WebSocket connection limits per IP.
- [ ] Mitigate email enumeration.
- [ ] Reduce persistent routing identifier exposure.
- [ ] Audit dependency integrity and supply-chain security.

---

8. Security Architecture Evolution

The updated Halonyx security architecture is organized into six security domains:

Layer| Security Domain| Principal Components
1| Identity Security| USID, JWT, identity authentication, device identity
2| Cryptographic Security| X3DH, Double Ratchet, X25519, AES-256-GCM, HKDF
3| Communication Security| WebSocket, TLS, UDP controls, mailbox integrity
4| Storage Security| SQLite, IndexedDB, key persistence, data retention
5| Endpoint Confidentiality| OS-level AI exposure, browser extensions, DOM, memory, notifications and plaintext lifecycle
6| Supply Chain and Infrastructure Security| Dependencies, deployment, isolation, updates and server hardening

These layers describe security objectives and architectural boundaries, not a claim that every proposed protection has already been implemented.

---

9. Updated Security Research Objective

Research Question:

Can an end-to-end encrypted messaging application meaningfully reduce plaintext exposure to increasingly privileged, AI-enabled endpoint environments without compromising usability, accessibility and cryptographic security?

Research Areas

- Endpoint confidentiality in E2EE applications.
- OS-level AI agent access to application data.
- Browser-based cryptographic isolation.
- Plaintext lifecycle management.
- Privacy-preserving notification systems.
- Native operating-system security controls.
- Client-side DLP and sensitive-data handling.
- Metadata minimization and communication privacy.

Final Security Objective

Halonyx aims to provide a comprehensive privacy architecture covering identity, communication, cryptographic security, storage, endpoint confidentiality and user-controlled infrastructure.

The security model recognizes that E2EE protects communication content against unauthorized access during transmission, but cannot independently guarantee confidentiality against compromised endpoints, privileged operating-system components or malicious code executing within the trusted application environment.