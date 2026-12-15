# 07 · Security Architecture & Safe Customization

> **Document Status**: Authoritative v4.2 (2026-12-16)  
> **Threat Premise**: *Assume all external inputs, web pages, and MCP/Worker outputs can contain hostile prompt injections.* Security guarantees live in deterministic code boundaries—never prompt instructions alone.

---

## 1. Threat Model Matrix

| Protected Asset | Attack Vector | Mandatory Control |
| :--- | :--- | :--- |
| **Vault Secrets & Tokens** | Prompt injection exfiltrating keys via URL, logs, or memory | Isolated `vault/vault.enc` (AES-256-GCM + Argon2id); surrogate handles `cred://...`; host egress injection; log redactor |
| **External World Actions** | Hijacked tool/MCP call sending mail, spending money, deleting data | Out-of-band `APPROVAL` gateway, 4-tuple exact verification, fail-closed when offline |
| **Host OS & Brain DB** | Malicious shell/MCP escaping Worker or abusing `docker.sock` | Dedicated `sandbox-broker` forcing `--network=none`, `--read-only`, `--cap-drop=ALL`, workspace-only bind |
| **Kernel & Memory Integrity** | Self-modification bricking server or poisoning verified facts | Immutable kernel boundaries, declarative-only customization in MVP, isolated `inferred` reflections |

### 1.1 OWASP Top 10 for Agentic Applications (2026) Defense Mapping

| Risk ID | Agentic Threat | Ailora Deterministic Control |
| :--- | :--- | :--- |
| **`ASI01` Goal Hijack** | Indirect prompt injection in mail/web/MCP redirecting run plan | `<external_data trust="untrusted">` delimiters + downstream `approval/` fail-closed gate |
| **`ASI02` Tool Misuse** | Coerced parameters or dangerous shell/tool abuse | Typed `zod` connector schemas, `idempotency_key`, least-privilege `allowed_tools` (`skill.schema.json`) |
| **`ASI03` Privilege Abuse** | Over-scoped API keys or OAuth token replay (Confused Deputy) | `vault/vault.enc` host injection + `cred://` surrogates + RFC 8707 OAuth resource indicators |
| **`ASI04` Supply Chain** | Compromised community `SKILL.md` or remote MCP upgrade | Pinned `sha256` digests, static pre-install vetting (`vetting_status = 'verified'`), explicit `egress_domains` |
| **`ASI05` Unexpected RCE** | Untrusted code or `SKILL.md` scripts executing on host | Dedicated `sandbox-broker` (`--network=none`, `--read-only`, `--cap-drop=ALL`); zero `docker.sock` in core |
| **`ASI06` Memory Poisoning** | Injected text corrupting long-term `claims` or `SOUL.md` | Verifier stage + `source_quote` provenance + `inferred` isolation + `claim_versions` audit trail |
| **`ASI07–ASI10` Cascade / Drift** | Runaway retries, budget exhaustion, rogue persistence | `max_rounds = 12`, `max_cost_usd`, circuit breaker (`max_reopens = 3`), append-only `audit_logs` |

---

## 2. Four Hard Security Enforcers

### 2.1 Untrusted Data vs. Instruction Isolation
- External inputs (emails, web scrapes, RSS, MCP tool results from external sources, notifications) MUST enter prompts inside explicit untrusted delimiters (`<external_data source="..." trust="untrusted">`) with immutable `source_uri`.
- Mutating tool calls downstream of untrusted inputs **cannot auto-approve** and always require matching `approval/` clearance.

### 2.2 Out-of-Band Approval Gateway (`src/approval/`)
- **Separation of Duty**: Capabilities propose `InterruptSpec.approval_request`; `approval/` exclusively validates and records grants.
- **Policy Intersection**: Execution proceeds iff `Policy Risk Rules ∩ Allowlist ∩ User Grant` agrees.
- **4-Tuple Exact Match**: `(connector, destination, use_case, expires_at + scope)`. Write actions never permit destination wildcards (`*`).
- **Out-of-Band Confirmation**: Decisions mutate strictly via `POST /api/approvals/:id/decide` authenticated by a paired device session—never parsed from chat text. Web clients use **`HttpOnly; Secure; SameSite=Strict` session cookies** + strict `Origin`/CSRF checks; Mobile clients require **OS Biometric Step-Up (`FaceID / TouchID`)** for `risk_tier = 'high'`.
- **Fail-Closed & Financial Hard Stop**: Offline clients or expired TTL suspend/cancel safely. Payments, purchases, and irreversible deletes NEVER allow `always` auto-grant.
- **Consent-Bounded Memory Autonomy (ADR-0025)**: When `auto_approve_personality_edits` is on (the default in `分寸`; migration `0010` backfills existing desks), `USER.md`/`SOUL.md`/`IDENTITY.md` proposals auto-approve with audit `identity.proposal.auto_approved` (`actor='system'`, `last_edited_by='user'`); turning the switch off restores explicit out-of-band decisions and inline proposal cards. Proposal card decisions are rejected on `/api/cards/:id/resolve`, and the preference is two-step confirmed in the UI.
- **Artifact Sandbox Isolation**: Interactive HTML/JS artifacts render strictly inside null-origin `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) so untrusted generated HTML cannot access cookies or app APIs.
- **Connector Allow/Ask/Deny & Range Pre-Approvals (Wave 5)**: `connector_policies` defaults every connector to `ask`; `deny` blocks HTTP/browser execution outright; `allow` still keeps high-risk actions (payments, purchases, external sends) approval-gated. Purchases need `approval_preapprovals` bound to merchant, amount ceiling, use-case, and expiry (<=15 minutes) **plus** a fresh per-action `once` approval at checkout (decisions older than 15 minutes are rejected). HTTP 429 / Cloudflare challenge and browser 429 are non-retryable hard stops—no retry storm, IP switching, or agent takeover bypass.
- **Capability-Scoped Grants & Own-Workspace Auto-Allow (ADR-0037)**: `capability_grants` (migration `0014`) stores deduplicated, revocable grants keyed by exact `(connector, destination, use_case)`; only explicit read-only allowlisted scopes (`worker_web_fetch`, `worker_web_search`, `interaction_web_read`, `read_docs`, `read_feed`) may become grants — approval slips offer `remember_scope: true` (`以后同范围都准许`) only for those, and Settings `权限与凭据` shows one merged capability-switch row per scope (compact count/empty state, masked account names, bottom `恢复默认权限` reset) instead of raw approval history. Wildcard destinations and every non-allowlisted use case (payments, permanent deletes, external sends, browser actions, external agents, arbitrary MCP tools) are rejected; `remember_scope`/`remember_for_routine` on high-risk approvals are rejected; deny never creates grants. Day-0 reset clears grants, pre-approvals, connector policies, and `approval_policy_v1`. `ActionAuthorizer` default-allows own-workspace reversible sandbox actions (write/build/check inside `tasks/<run-id>/`, non-high-risk) as `own_workspace` without approval rows, cards, or Settings entries; broker token/HMAC checks and workspace confinement still apply. Every other external or irreversible action remains approval-gated, fail-closed, and out-of-band only.
- **Resilient App Verification Boundary & Presentation Isolation (ADR-0037/0039)**: interactive-app verification uses deterministic static checks (size/CSP/JS parse/control hints) as a floor when the browser sidecar/CDP is unavailable, recording `smokeTestedInBrowser: false` and an explicit warning; when a browser runs and reports errors, publishing still fails so broken apps are never delivered. All non-reminder run outcomes (success and failure) are re-voiced by Ailora's presenter (`composeAiloraRunReply` in `interaction/run-feedback.ts`): worker/SOP reports are private delimited untrusted data, presenter output is cleaned of provider markup and rejected on internal vocabulary/error codes/IDs/paths with deterministic calm fallbacks, and deliverable flags come from the persisted `task_meta`/library ledger rather than model prose. Raw error codes, tool names, loop guards, and engineering jargon are blocked from reaching chat. `ModelGateway` fails over across configured candidate profiles on auth/billing/quota/network errors (credential-aware cooldowns) and streams fail over before any visible output or tool step; Chinese balance errors are classified as billing.

#### 2.2.1 Custom Board Sandbox & Typed `BoardBridge`
- User-grown HTML/JS Boards (`kind = 'html_app'` / `'dashboard'` in `boards`) render exclusively inside null-origin `<iframe sandbox="allow-scripts">` with zero access to cookies, DOM parent globals, or arbitrary HTTP fetches.
- **Typed `BoardBridge` Protocol**: Read-only state is injected solely via declared `data_bindings` (`docs/schemas/board.schema.json`). Any mutating Board action (`propose_goal`, `update_board_state`, `request_approval`) emits a `postMessage` envelope validated by host `zod` schemas and routed through `approval/` before mutating Brain state.

### 2.3 Vault & Host-Side Surrogate Egress (`src/vault/`)
- **Physical Isolation**: `vault/vault.enc` (AES-256-GCM + Argon2id) never touches `ailora.db`, Markdown exports, logs, or sandbox containers. **There is no 24-word Master Key Recovery Kit yet**: operators must store `AILORA_MASTER_KEY` (or the local `vault/.local-seal.key`) offline. Selective backups can be wrapped in an authenticated `ailora-enc-v1` envelope (scrypt + AES-256-GCM; passphrase supplied per request or via `AILORA_BACKUP_PASSPHRASE`, never stored/logged); the legacy `.zip` remains unencrypted, and a recovery kit remains planned.
- **Surrogate Handles**: Models and sandboxes see only handles (`cred://github-personal`).
- **Host Egress Gateway**: Sandbox compute runs with `--network=none`. Authenticated HTTP/MCP calls route through trusted Host Connectors / Egress RPC, which verifies allowlists + `approval/` 4-tuple + `credential_scope`, decrypts secrets in host memory, injects credentials outbound, strips auth headers from responses/logs, and returns sanitized payloads.

#### 2.3.1 `vault/vault.enc` Cryptographic Envelope Specification
- **Two-Layer KEK/DEK Wrapping**: Master password/key derives a Key-Encryption Key (KEK) via Argon2id (`m_kib = 65536`, `t = 3`, `p = 1`, 16-byte CSPRNG salt — tuned for <250ms unlock on 2C/2G hosts) that wraps a random 256-bit Data-Encryption Key (DEK), enabling clean master-key rotation without re-encrypting every handle or invalidating history.
- **Envelope Schema**:
  `{ version: 1, kdf: { alg: 'argon2id', m_kib: 65536, t: 3, p: 1, salt_b64 }, wrapped_dek: { alg: 'aes-256-gcm', iv_b64, tag_b64, ciphertext_b64 }, payload: { alg: 'aes-256-gcm', iv_b64, tag_b64, ciphertext_b64 } }`
- **Integrity & Persistence Rules**: Every encryption binds AAD `ailora-vault-v1`, generates a fresh 12-byte CSPRNG IV per write (never reusing IV+key pairs), writes atomically (`vault.enc.tmp` mode `0600` → `fsync` → `rename`), and zero-fills decoded key buffers in host memory on drain/shutdown.

#### 2.3.2 Host Egress SSRF & DNS-Rebinding Defense
- **Post-DNS IP Validation**: Every outbound connector, web fetch, or `StreamableHTTPClientTransport` MCP request MUST resolve DNS before connecting and hard-deny loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`)—unless a local self-hosted target is explicitly allowlisted by user configuration.
- **Socket Pinning & Redirect Re-Check**: Connectors MUST pin the validated resolved IP on the outbound socket (preventing TOCTOU DNS rebinding) and re-run full SSRF + allowlist validation on every HTTP redirect hop (capped at max 5 redirects).

### 2.4 Hardened Sandbox Execution (`sandbox-broker`)
- `ailora-core` runs non-root in `distroless` and NEVER mounts `/var/run/docker.sock`.
- `sandbox-broker` enforces immutable flags (`--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--read-only`, `--network=none`, CPU/RAM/PID limits, `tasks/<run-id>/:/workspace:rw` only).
- **MCP Containment (Wave 5)**: StreamableHTTP MCP uses pinned `StreamableHTTPClientTransport` through Host Egress with manifest-digest verification on each live operation. OAuth 2.1 PKCE (`S256`) + RFC 8707 `resource` runs through `POST /api/mcp-servers/:id/oauth/start` and `/oauth/callback`; single-use state + verifier live in `mcp_oauth_sessions` (10-minute TTL) and the exchanged token is stored only in `vault.enc` as `cred://mcp-oauth-<id>`. Elicitation honors `deny` (declines) and `approval_gated` via an injected host decision callback; when no callback is configured it fails closed with decline (no elicitation approval UI yet). Stateless `stdio_sandbox` servers execute one-shot `initialize`/`tools/list`/`tools/call` JSON-RPC with `--network=none` through broker `stdin_text`; stateful stdio servers are rejected.
- **`SKILL.md` Least-Privilege & Load Vetting (shipped)**: `docs/schemas/skill.schema.json` and `vetSkillBundle` enforce explicit `allowed_tools` (no bare `*`), explicit `egress_domains`, pinned `sha256`, and `vetting_status = verified`. Saved custom skills write `manifest.json` + registry metadata; `discoverSkillCatalog` and `readSkillFullText` re-run vetting on every load and quarantine tampered/missing-manifest bundles (`skill.quarantined_on_load` audit) before hiding them. System skills stay read-only; sandbox trial runs remain unwired.

#### 2.4.1 `ailora-browser` Ephemeral Contexts, Semantic DOM Extraction & Download Quarantine (`ADR-0014`)
- **Zero Personal Profile Exposure**: Autonomous runs use fresh ephemeral `BrowserContext` instances with zero inherited cookies, bookmarks, or credential autofill—neutralizing the Browser-Use "Lethal Trifecta".
- **Semantic DOM Stripping**: Extractor removes `display:none`, `visibility:hidden`, zero-opacity elements, comments, and inline scripts before returning visible text and interactive coordinates wrapped inside `<external_data source="..." trust="untrusted">`.
- **BrowserBroker Isolation & Takeover (shipped)**: Core never embeds Chromium; `PlaywrightCdpBrowserEngine` connects over CDP to the lazy sidecar, one managed session per task with a persisted lease recorded in `browser_sessions`. Navigation blocks private/local addresses (including post-redirect final URLs) and enforces per-session `allowed_domains`. CAPTCHA/login pages pause into `paused` and require user `takeover` + clean `handback`; during `user_takeover` agent input is rejected. 429 / risk-control pages set a `rate_limited` hard stop that even user takeover cannot bypass—only explicit close ends it. Payment-looking pages require pre-approval + fresh once approval before click/type.
- **Download Quarantine Pipeline (shipped)**: `PlaywrightCdpBrowserEngine` saves downloads through `capabilities/quarantine.ts` into `tasks/<run-id>/quarantine/`; filenames reject traversal/separators, executable extensions are refused, MIME must be in the allowlist, and size is capped at 20 MB. Browser snapshots are always wrapped as `<external_data trust="untrusted">` and bounded to 12,000 characters before model access; screenshots live under `tasks/<run-id>/browser/` and are served only via the authenticated session screenshot endpoint.
- **Extension Bridge & WSL**: `orchestrator/browser-bridge.ts` stores only SHA-256 pairing-token hashes (24h TTL, revocable), requires explicit per-tab http/https grants, and dispatches actions over `/browser-bridge` WebSocket with `request_id` matching and a 20s timeout; no all-tabs control or cookie export exists. The unpacked MV3 artifact is in `extensions/ailora-browser/`; store packaging/review and live browser E2E are not done.

#### 2.4.2 Detached Ed25519 Signed Registry & Anti-Rollback (`ADR-0014`)
- Optional remote catalog refreshes for curated `SKILL.md` / Board packs verify a detached 64-byte **Ed25519** `.sig` over raw index bytes *before* `JSON.parse`, persist monotonic `(catalog_id, revision, index_sha256)` pins to block rollback attacks, and enforce immutable package `sha256` / SRI digests.

---

## 3. Safe Evolution & Customization Governance

| Tier | Customizable Surface | Gate & Safety Pipeline |
| :--- | :--- | :--- |
| **Tier 1: Instant & Reversible** | `theme.tokens.json` (DTCG palette), `character.json` (tone/bio), avatar assets, Focus Mode defaults | Zod schema + WCAG AA contrast check → Theme Preview Card → 1-click undo |
| **Tier 2: Do + Inform** | `SKILL.md` playbooks, declarative Routines/SOP params, Attention Triage weights, non-destructive claims | Snapshot → schema/rule lint → apply → tell user (`"改回去"` restores snapshot) |
| **Tier 3: Confirm + Sandbox Verify** | Memory deletes, core rules, outbound connectors/MCP servers, budget caps, sandboxed scripts | Restate exact impact → explicit approval → static check + `ailora-sandbox` test → single-run canary → promote |
| **Tier 4: Immutable Kernel** | Five-layer core code (`interaction` / `orchestrator` / `worker` / `watch` / `capabilities` / `steward`), `packages/protocol` Zod schemas, `approval/`, `vault/`, pairing/auth, `audit_logs` | **Agent NEVER edits at runtime.** Changes ship exclusively via reviewed human code & releases. |
