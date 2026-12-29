# Thank You

Halonyx's file-safety and peer-to-peer transfer features build on the work of these open-source projects and their maintainers. Thank you for making these tools available.

| Project | Purpose in Halonyx |
| --- | --- |
| [YARA-X](https://github.com/VirusTotal/yara-x) by VirusTotal | Provides the YARA-compatible WebAssembly scanning engine. Halonyx runs version 1.25.0 locally in a worker to scan files before seeding or saving. The package is BSD-3-Clause licensed. |
| [YARA Rules](https://github.com/advanced-threat-research/Yara-Rules) by Trellix Advanced Threat Research | Provides the community detection signatures used by the scanner. Halonyx pins 167 rules from commit [`1919562a59f190bda60c982424f6a24c542ee3e0`](https://github.com/advanced-threat-research/Yara-Rules/commit/1919562a59f190bda60c982424f6a24c542ee3e0), licensed under Apache-2.0. |
| [WebTorrent](https://webtorrent.io/) | Provides browser-based peer-to-peer file transfer. Halonyx sends magnet links through encrypted messages and transfers file data directly between peers. |
| [Express](https://expressjs.com/) | Serves the Halonyx app and the scoped YARA-X browser runtime assets; it does not receive file contents for scanning. |
| [npm](https://www.npmjs.com/) | Installs and locks the YARA-X dependency so builds use the pinned scanner version. |
| Cloudflare Security Suite | Provided the methodology used to structure Halonyx's six-phase security audit. See the [security audit report](specification_docs/audit.md). |

## Community

Thank you to the [r/crypto](https://www.reddit.com/r/crypto/), [r/privacy](https://www.reddit.com/r/privacy/), [r/askprivacy](https://www.reddit.com/r/askprivacy/), [r/AskNetsec](https://www.reddit.com/r/AskNetsec/), [r/netsec](https://www.reddit.com/r/netsec/), and [r/DigitalPrivacy](https://www.reddit.com/r/DigitalPrivacy/) communities who helped us with suggestions. The cryptographic principles and review techniques were discussed with a teammate and informed by community feedback.

Halonyx also uses browser APIs such as Web Workers, `createImageBitmap`, and Blob URLs to inspect raster images off the page thread and offer downloads only after an explicit user action.

The pinned ruleset details and limitations are documented in [`frontend/security/ruleset.json`](frontend/security/ruleset.json).
