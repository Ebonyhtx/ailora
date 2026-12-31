# ADR-0121: Core Server Monolith Decomposition Wave 2

- **Status**: Accepted (2026-12-31)
- **Domains**: Interaction / DB / Worker / Evaluator / Orchestrator / Capabilities / Testing / Docs
- **Amends**: ADR-0118 (extends Charter 2 core monolith decomposition ceilings and structural invariants to the five remaining oversized server modules)

## 1. Context & Problem Statement

ADR-0118 established Wave 1 of Ailora's core monolith decomposition across five high-churn entrypoints (`apps/web/src/App.tsx`, `apps/web/src/components/CollectionWorkspace.tsx`, `apps/server/src/llm/gateway.ts`, `apps/server/src/worker/builtin-agent.ts`, and `apps/server/src/interaction/tools.ts`).

Following that pass and six subsequent hardening/feature batches (`55cca6e` through `e00ff3a`), five remaining server modules still span 3,655–4,413 lines on HEAD `e00ff3a`:

1. `apps/server/src/interaction/backup.ts` (3,777 lines) mixes async `crypto.scrypt` envelope encryption, selective scope estimation/ZIP export packaging, restore preflight/prefix/schema validation, and transactional restore writes with rollback and legacy compatibility.
2. `apps/server/src/db/plugin-store.ts` (4,236 lines) combines package staging/CRUD/install state, component approval/trust and real on-disk script digest verification, runtime MCP snapshots/permission mapping, and uninstall/cleanup/audit flows.
3. `apps/server/src/worker/evaluator/session.ts` (3,655 lines) interleaves read-only artifact snapshot freezing and previews, evidence ledger and citation validation, 11 clean-room `verifier` tool executors, and session orchestration/verdict assembly.
4. `apps/server/src/orchestrator/browser-session-manager.ts` (4,413 lines) bundles session lifecycle/leases/idle reclaim and run isolation, live binary `ALBF` stream takeover/handback and input forwarding, Vault-encrypted `browser_site_states` and origin normalization, and local Chrome extension bridge token/dispatch routing.
5. `apps/server/src/capabilities/browser-engine.ts` (3,702 lines) combines native Chrome/Edge/Playwright/Xvfb discovery and SSRF proxy assembly, direct CDP `ALBF` screencast and mouse/keyboard/IME dispatch, AI ARIA snapshots and interaction primitives, and isolated sandbox `verifyHtml`/`verifyBundle` verification.

Leaving these five multi-concern files monolithic inflates review blast radius, slows targeted debugging, and raises regression risk across security-sensitive boundaries (Vault custody, SSRF pinning, plugin integrity, backup rollback, and clean-room verification).

## 2. Decision

### 2.1 Phased Decomposition Schedule & Hard Single-File Ceilings (HEAD `e00ff3a` Baseline)

The five remaining server monoliths are decomposed in two execution waves into cohesive, single-responsibility submodules inside their owning server element directories, under hard single-file line-count ceilings:

| Wave | Canonical Entry Facade | Element | Baseline Lines (`e00ff3a`) | Hard Ceiling | Submodule Directory | Extracted Submodule Responsibilities (each `<= 900` lines) |
| :---: | :--- | :--- | :---: | :---: | :--- | :--- |
| **Wave 1** | `apps/server/src/interaction/backup.ts` | `server-interaction` | 3,777 | `<= 900` | `apps/server/src/interaction/backup/` | (1) Crypto/envelope preserving async `crypto.scrypt` & schema/path helpers; (2) selective export packaging (preview estimates, scoped JSON snapshots, `VACUUM INTO` ZIP export); (3) restore preflight/validation (archive/envelope checks, prefix/path allowlists, schema & outbound validation); (4) transactional restore writes & rollback cleanup preserving `workspace/plugins` skip, `push_subscriptions` / `web_push_vapid_public_key` exclusion, and legacy backup compatibility |
| **Wave 1** | `apps/server/src/db/plugin-store.ts` | `server-db` | 4,236 | `<= 800` | `apps/server/src/db/plugins/` | (1) Package CRUD, versioning, staging & install state; (2) component approval/trust & real on-disk script content digest verification; (3) runtime MCP snapshot & permission mapping; (4) uninstall, staged-file/secret cleanup & audit recording |
| **Wave 1** | `apps/server/src/worker/evaluator/session.ts` | `server-worker` | 3,655 | `<= 900` | `apps/server/src/worker/evaluator/session/` | (1) Artifact snapshot freezing, library item resolution & document/bundle previews; (2) evidence ledger & citation validation; (3) 11-tool clean-room `verifier` executors; (4) evaluator session orchestration & verdict assembly |
| **Wave 2** | `apps/server/src/orchestrator/browser-session-manager.ts` | `server-orchestrator` | 4,413 | `<= 900` | `apps/server/src/orchestrator/browser/` | (1) Session lifecycle, leases, idle reclaim & cross-run isolation; (2) live binary stream takeover/handback & input forwarding; (3) Vault-encrypted `browser_site_states` (`browser` namespace) & origin/cookie normalization; (4) local Chrome extension bridge `(token_id, tab_id)` token & dispatch routing |
| **Wave 2** | `apps/server/src/capabilities/browser-engine.ts` | `server-capabilities` | 3,702 | `<= 900` | `apps/server/src/capabilities/browser/` | (1) Native Chrome/Edge/Playwright/Xvfb discovery & DNS-pinned SSRF proxy assembly; (2) direct CDP screencast (`ALBF`) & mouse/keyboard/IME dispatch; (3) AI ARIA snapshots, redaction & guarded interaction primitives; (4) isolated sandbox static & bundle verification (`verifyHtml` / `verifyBundle`) |

### 2.2 Preserved Canonical Facade Exports

Each canonical entrypoint remains the stable public facade for its domain and retains 100% of its exported symbols with identical TypeScript signatures and runtime behavior:

- `apps/server/src/interaction/backup.ts`: `BACKUP_SCOPES`, `BackupScope`, `BackupScopeSchema`, `BackupScopeEstimate`, `BackupPreviewReport`, `ScopedSnapshotPayload`, `sanitizeVoiceConfigForBackup`, `parseBackupScopeList`, `computeBackupPreview`, `buildScopedSnapshot`, `exportBackupZip`, `EncryptedBackupEnvelopeSchema`, `EncryptedBackupEnvelope`, `encryptBackupBuffer`, `decryptBackupEnvelope`, `RestoreBackupOptions`, `planAndRestoreBackup`.
- `apps/server/src/db/plugin-store.ts`: `BUILTIN_PLUGIN_NAME`, `PluginServiceOptions`, `PluginStagePreview`, `StagedImportMeta`, `PluginService`, `PluginDetail`.
- `apps/server/src/worker/evaluator/session.ts`: `DEFAULT_ARTIFACT_READ_MAX_CHARS`, `EVALUATOR_SNAPSHOT_METADATA_KEY`, `EVALUATOR_EVIDENCE_CONTEXT_KEY`, `EvaluatorSnapshotFile`, `EvaluatorSnapshotMetadata`, `EvaluatorSession`.
- `apps/server/src/orchestrator/browser-session-manager.ts`: `isSameBaseDomainOrigin`, `BrowserLiveCardCallbacks`, `BrowserSessionManagerOptions`, `isPrivateOrLocalUrl`, `cookieDomainMatchesHost`, `BrowserSessionManager`.
- `apps/server/src/capabilities/browser-engine.ts`: `validateBrowserRequestUrl`, `PlaywrightLoader`, `BrowserEffectGuardMode`, `BrowserActionGuardOptions`, `BrowserNavigateResult`, `BrowserTargetSpec`, `BrowserLiveFrame`, `BrowserLiveFrameListener`, `ManagedBrowserEngine`, `BrowserHtmlEngineVerification`, `resolveArtifactVerificationCsp`, `MICRO_CARD_BRIDGE_BOOTSTRAP`, `injectMicroCardBridge`, `extractPaymentAmountUsd`, `sanitizeHeadlessUserAgent`, `deriveCleanChromeUserAgentFromVersion`, `PlaywrightBrowserEngineOptions`, `PlaywrightCdpBrowserEngine`.

### 2.3 Hard Structural, Security & Compatibility Invariants

Every change performed under Wave 1 and Wave 2 MUST uphold all of the following non-negotiable invariants:

1. **100% public export & runtime semantics preservation (including batches 1–6 invariants)**:
   - All existing security, performance, and feature guarantees across batches 1–6 (`55cca6e`..`e00ff3a`) remain intact without behavioral drift:
     - `backup.ts`: non-blocking async `crypto.scrypt` KDF, `workspace/plugins` skip during restore, `push_subscriptions` and `web_push_vapid_public_key` exclusion across JSON snapshots, restore plans, and `VACUUM INTO` ZIP exports, strict `files/*` prefix confinement, transactional rollback cleanup, and full legacy backup compatibility (goal/routine links, nullable `sop_id`, legacy model configs, `ui_prefs`).
     - `plugin-store.ts`: fail-closed component approval/digest binding, real on-disk script content digest verification, active-run disable enforcement, quarantine thresholds, and Vault secret cleanup hooks on removal.
     - `evaluator/session.ts`: read-only clean-room artifact snapshot freezing, untrusted content delimiter wrapping, exact 11-tool `verifier` profile confinement, evidence citation validation, and calibrated budget/verdict invariants.
     - `browser-session-manager.ts`: cross-run browser session ownership isolation, `(run_id, provider, tab_id)` reuse and terminal cleanup, SSO takeover origin sync on handback, isolated `'browser'` Vault namespace for `browser_site_states`, `(token_id, tab_id)` multi-browser extension scoping, and Tab Group / Never-Share enforcement.
     - `browser-engine.ts`: DNS-resolved SSRF request validation and proxy pinning, paced direct CDP `Page.startScreencast` (`ALBF`) and single-call CDP input dispatch, `1920×1080` screen geometry preservation, payment/red-line effect guards, `MICRO_CARD_BRIDGE_BOOTSTRAP` injection, and route-intercepted `verifyHtml`/`verifyBundle` CSP isolation.
2. **Cohesive submodule ceilings & strict acyclic DAG**:
   - Every extracted submodule is cohesive, single-responsibility, and strictly `<= 900` lines.
   - All submodules live exclusively inside their designated subdirectory under their owning server element (`interaction/backup/`, `db/plugins/`, `worker/evaluator/session/`, `orchestrator/browser/`, `capabilities/browser/`).
   - Imports among each facade and its submodules MUST form a strict acyclic DAG (zero circular imports, including type-only cycles).
3. **Zero boundary drift (`scripts/boundary-matrix.mjs`)**:
   - All 19 architectural element boundaries in `scripts/boundary-matrix.mjs` remain strictly unchanged.
   - No extracted submodule introduces any cross-element import disallowed by its owning element; `node scripts/check-boundaries.mjs` and ESLint `boundaries` rules MUST pass with zero exceptions.
4. **Zero protocol, schema, prompt-budget, UI, or dependency drift**:
   - **Zero changes to `packages/protocol`**: wire schemas, event shapes, and `TOOL_REGISTRY` role tool counts (`main` 18 / `worker` 32 / `verifier` 11) remain unchanged.
   - **Zero SQLite migrations or schema edits**: no DDL changes, no new migration files, and no query semantic changes.
   - **Zero prompt text or token-budget changes**: system prompts, tool descriptions, and the ADR-0089 `sysTok + toolsTok <= 5,000` budget remain untouched.
   - **Zero frontend UI changes**: `apps/web`, `apps/mobile`, `apps/desktop`, and the Chrome extension remain untouched.
   - **Zero npm dependency changes**: no new, removed, or upgraded top-level dependencies (`docs/core/04-tech-stack.md`).

### 2.4 Verification Gates

Each decomposition wave MUST pass the full repository verification gates before completion:

- Facade line-count checks (`backup.ts <= 900`, `plugin-store.ts <= 800`, `evaluator/session.ts <= 900`, `browser-session-manager.ts <= 900`, `browser-engine.ts <= 900`) and submodule ceiling checks (`<= 900` lines each) with acyclic import verification.
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test`
- `node scripts/check-public-repo.mjs`, `node scripts/check-boundaries.mjs`, `node scripts/check-foundation.mjs`, `node scripts/check-adr-index.mjs`, `node scripts/check-agents-docs.mjs --self-test`, `node scripts/check-agents-docs.mjs`
- `pnpm verify` and `pnpm e2e:phase2`

## 3. Consequences

- **Positive**: Reduces the five remaining 3,655–4,413 line server monoliths (19,783 lines combined) by ~78–82% at their canonical facades into well-scoped, independently testable submodules under `<= 900` lines each, sharpening security auditability across backup/restore, plugin trust, clean-room evaluation, and browser isolation.
- **Compatibility**: Pure internal server modularization — zero changes to public exports, runtime semantics, batches 1–6 security/perf/feature invariants, `scripts/boundary-matrix.mjs` (19 boundaries), `packages/protocol`, SQLite migrations, prompt budgets, frontend UI, or npm dependencies.
