# ADR-0115: Pragmatic OSS Adoption, OS Sandbox Runtime, Dead-Code Cleanup, Proactive Steward Upgrades & Governance Streamlining

- **Status**: Accepted (2026-12-29; amended by ADR-0119: `drizzle-orm` retired)
- **Domains**: Config / DB / Capabilities / Orchestrator / Steward / Watch / Interaction / Web UI / Scripts / Docs / Testing
- **Amends**: ADR-0001 (activates `drizzle-orm/node-sqlite`), ADR-0042 (removes unreferenced legacy `acceptance-catalog.ts` / `acceptance-binary.ts`), ADR-0060 (eliminates heartbeat LLM theater for explicit approvals & adds zero-model completion coalescing / active-turn deferral), ADR-0070 (adds `0.60` proactive between-turn async soft compaction), ADR-0096 (adds optional OS-level kernel sandbox via `@anthropic-ai/sandbox-runtime`), ADR-0100 (adopts `standardwebhooks` & `email-addresses` for inbound email verification/parsing).

## 1. Context & Problem Statement

Following the security, browser-boundary, verification-funnel, and mobile/Side-Panel overhauls (ADR-0111–0114), four structural sources of friction remained:

1. **Over-broad zero-dependency maintenance cost**: Core utilities inside `apps/server` hand-rolled ZIP framing (`config/zip.ts`), 46,080-minute cron scanning (`orchestrator/routine-service.ts`), Mozilla Public Suffix List tables (`orchestrator/browser-session-manager.ts`), Svix/Standard Webhooks signature verification and RFC 5322 address parsing (`capabilities/email-inbound.ts`), and 100% raw untyped SQL queries despite ADR-0001 having already pre-approved `drizzle-orm/node-sqlite`. Meanwhile, zero-Docker `LocalWorkspaceExecClient` relied only on environment scrubbing and an egress proxy without kernel-level filesystem/network sandboxing on Linux/macOS hosts.
2. **Confirmed dead code & internal duplication**: Legacy `watch/acceptance-catalog.ts` and `watch/acceptance-binary.ts` (84 KB) had zero production callers after ADR-0069 Phase 3 replaced them with `watch/carrier-floor.ts`; 12 web animation components under `apps/web/src/components/` had zero references; process-tree termination and proxy authority/header sanitization were duplicated across modules.
3. **Wasteful proactive Steward behavior**:
   - `steward/heartbeat.ts` called `fast_cheap` LLM even for `waiting_approval` / `waiting_checkpoint` candidates that are constitutionally forbidden from being suppressed—wasting tokens and risking silence if the cheap model timed out.
   - Multiple completed background tasks emitted separate alerts without deterministic coalescing, and non-urgent nudges did not defer while the user was actively mid-turn.
   - Context compaction only triggered at `0.75`, causing synchronous mid-turn latency spikes instead of proactively compacting asynchronously between turns at `0.60` while prompt caches are warm.
   - Post-turn claim extraction fired a `steward` LLM call after every `>= 8`-character message instead of batching routine turns across an idle window.
4. **Documentation & gate bloat**: `docs/17-implementation-status.md` (269 KB) and `docs/core/01-agent-boundaries.md` (49 KB) accumulated verbose historical phase ledgers, inflating every AI/developer context read; `pnpm verify` ran 17 checks serially (including 5 `--self-test` fixtures); and the repository lacked a dedicated `docs/postmortem/` record for recurring production failure classes.

## 2. Decision

### 2.1 Pragmatic MIT / Apache-2.0 Server Dependencies
Approve and install seven focused, permissive-licensed packages in `apps/server`:

1. **`fflate` (MIT)** — Replaces hand-rolled ZIP archive encoding (`zipSync`) in `apps/server/src/config/zip.ts` (`createZipArchive`, `readZipArchive`, `normalizeZipPath`, `crc32`). `readZipArchive` pairs a strict single-parser central-directory security scan (rejecting multi-disk, disk/total entry count mismatch, ZIP64, encryption, Unix symlinks `0xa000`, special files, duplicate raw/normalized paths, and zip-slip) with zero-overshoot native `inflateRawSync(..., { maxOutputLength })` decompression-bomb enforcement.
2. **`croner` (MIT)** — Replaces the hand-rolled 32-day minute scanner in `apps/server/src/orchestrator/routine-service.ts` (`computeNextCronTimestamp`) with `Cron(expr, { timezone }).nextRun(...)`, preserving `@once`/`once`/`@hourly`/`@daily`/`@weekly` aliases, strict 5-field validation (`ERR_VALIDATION`), and accurate IANA timezone/DST evaluation.
3. **`tldts` (MIT)** — Replaces hand-coded PSL tables (`MULTI_LABEL_PUBLIC_SUFFIXES`, `SHARED_TENANT_HOSTING_SUFFIXES`, `isGenericSecondLevelCcTld`) in `apps/server/src/orchestrator/browser-session-manager.ts` using `parse(hostname, { allowPrivateDomains: true })` so multi-label ccTLDs and multi-tenant hosting suffixes (`github.io`, `vercel.app`, `pages.dev`, etc.) follow the authoritative Mozilla PSL while preserving IP/localhost/scheme/port parity.
4. **`standardwebhooks` (MIT) + `email-addresses` (MIT)** — Adopt `standardwebhooks` (`Webhook`) for Svix/Standard Webhooks HMAC-SHA256 verification and `email-addresses` (`parseOneAddress`, `parseAddressList`) for RFC 5322 `From`/`To`/`Cc` parsing in `apps/server/src/capabilities/email-inbound.ts`, preserving deterministic `nowMs` test clock support, `svix-*`/`webhook-*` conflicting-header fail-closed checks, display-name spoofing defense, and existing reason codes.
5. **`drizzle-orm` (Apache-2.0, `drizzle-orm/node-sqlite`)** — Activates ADR-0001's pre-approved typed SQLite query layer via `apps/server/src/db/schema.ts` and `apps/server/src/db/drizzle.ts` directly over Ailora's existing `node:sqlite` `DatabaseSync` instance (zero migration changes, zero replacement of SQLite triggers or FTS5). Core steward/system-meta reads and writes adopt typed Drizzle queries incrementally.
6. **`@anthropic-ai/sandbox-runtime` (Apache-2.0)** — Introduces `apps/server/src/capabilities/os-sandbox.ts` wrapping `SandboxManager` for `LocalWorkspaceExecClient` (`AILORA_OS_SANDBOX=auto|off|required`, default `auto`):
   - Probes real kernel sandbox capability (`bubblewrap` + `socat` with working unprivileged user namespaces on Linux; `sandbox-exec` on macOS).
   - When active, wraps local execution commands with workspace-scoped `allowWrite` (`scratch`, `evidence`, isolated `runHome`, shared `cache` while keeping frozen `artifact` read-only), `denyRead`/`denyWrite` on sensitive host credential directories (`~/.ssh`, `~/.aws`, `~/.config/ailora`, resolved Vault `seal.key` path, `<dataDir>/{vault,home,local-runner,host-agent-tools,data,plugins,voice,external-workspaces}`), kernel `--unshare-net` / Seatbelt network cutoff for offline jobs, and filesystem + PID kernel isolation paired with Ailora's host-side DNS-pinned SSRF proxy for network-enabled jobs.
   - Fails closed (`ERR_SANDBOX_BROKER_UNAVAILABLE`) when `AILORA_OS_SANDBOX=required` and the kernel sandbox is unavailable; falls back cleanly on Windows or restricted containers while reporting `os_sandbox_active` truthfully in broker health diagnostics.

### 2.2 Evaluation of `models.dev`, ACP SDK & A2A SDK
- **`models.dev` catalog sync**: Add an offline-safe developer CLI script `scripts/sync-models-dev.mjs` (`pnpm sync:models-dev [--check] [--dry-run]`) to audit/sync model context windows and pricing against `https://models.dev/api.json`. Never invoked by `pnpm test` or `pnpm verify`.
- **`@agentclientprotocol/sdk` & `@a2a-js/sdk` evaluation**: Evaluated `@agentclientprotocol/sdk@2.16.1` and `@a2a-js/sdk@1.3.0`. Ailora retains its thin hardened ACP JSON-RPC stdio client (`services/ailora-runner/src/acp-client.ts`) and A2A `OutboundHttpGuard` client (`apps/server/src/worker/a2a-client.ts`) to preserve DNS-pinned SSRF egress, fail-closed canonical workspace permission binding, bounded byte streaming, and minimal runner dependency footprint without introducing speculative protocol churn.

### 2.3 Dead-Code Deletion & Internal Deduplication
- Delete zero-production-caller `apps/server/src/watch/acceptance-catalog.ts` and `apps/server/src/watch/acceptance-binary.ts` (84 KB), removing its export from `apps/server/src/watch/index.ts` and migrating the sole legacy test in `app-bundle.test.ts` to live `runCarrierFloor`.
- Delete 12 confirmed zero-reference unused components in `apps/web/src/components/` (`aceternity/{glowing-effect,text-generate-effect}`, `cult-ui/sortable-list`, `magicui/{animated-circular-progress-bar,animated-list}`, `motion/TiltCard`, `motion-primitives/{border-trail,magnetic,transition-panel}`, `reactbits/{BellToggle,KeyReveal,SpotlightCard}`) plus unused `@property --bb-angle` CSS.
- Consolidate server process-tree termination into `apps/server/src/config/process-tree.ts` (`killProcessTree`, `waitForChildExit`, `terminateChildProcessTree`) reused by `local-exec-client.ts`, `host-agent-paths.ts`, and `voice/sidecar-manager.ts`.
- Share pure proxy authority parsing and hop-by-hop header stripping (`parseProxyAuthority`, `stripProxyHopByHopHeaders`) in `packages/protocol/src/net-guard.ts` so `apps/server/src/capabilities/browser-ssrf-proxy.ts` and `services/sandbox-broker/src/egress-proxy.ts` share one contract while obeying `scripts/boundary-matrix.mjs`.

### 2.4 Proactive Steward Upgrades
1. **Zero-LLM Approval Heartbeat Gate**: In `apps/server/src/steward/heartbeat.ts`, `waiting_approval` and `waiting_checkpoint` candidates bypass the `fast_cheap` LLM judge and enqueue directly to `AttentionGate` (`requiresExplicitApproval: true`, `preferredSurface: 'capsule'`, `modelUsed: false`, `modelCostUsd: 0`, `reason: 'deterministic_approval_gate'`). Pending approvals are never dropped when the cheap judge model is unavailable or times out.
2. **Zero-Model Completion Coalescing & Non-Interruption Gate**:
   - `AttentionGate` adds deterministic `coalesceCompletionAlert()` so multiple unread `run_alert` completions arriving within a coalescing window fold into one calm capsule summary instead of flooding multiple bubbles.
   - `runHeartbeatWake` checks active user engagement (`isUserActivelyEngaged`, inspecting live `active_streams` rows and very recent user message timestamps): non-urgent proactive nudges defer silently (`user_actively_engaged`) while explicit approval/checkpoint alerts remain exempt so critical confirmations are never delayed.
3. **Proactive `0.60` (`0.6E`) Between-Turn Async Soft Compaction**:
   - Add `THREAD_CONTEXT_ASYNC_SOFT_WATER_RATIO = 0.60` (`asyncSoftWaterTokens`, `shouldCompactAsyncSoft`) in `steward/context-budget.ts`.
   - Pre-turn synchronous compaction keeps the `0.75` high-water threshold (preventing mid-turn stalls), while post-turn non-blocking `ThreadCompactor.maybeCompactThreadAsync()` compacts proactively at `>= 0.60` while prompt caches are warm.
4. **Idle Batched Claim Extraction**:
   - `MemorySteward` adds `enqueueTurnForExtraction()` / `flushPendingExtractions()` batching eligible routine turns per thread (flushing when `>= 3` turns accumulate or after a `45 s` idle debounce, or immediately on explicit shutdown/flush) so single-turn small talk does not invoke a `steward` LLM call on every turn while preserving verbatim `source_quote` provenance against the exact source `messageId`.

### 2.5 Governance, Verification Parallelization & Postmortems
- Archive verbose historical phase ledgers to `docs/archive/17-implementation-status-history.md` and `docs/archive/core-phase-ledger.md`, keeping active `docs/17-implementation-status.md` and `docs/core/01-agent-boundaries.md` concise (`< 15 KB`) with zero lost normative invariants.
- Add `scripts/verify-all.mjs` running all 12 verification checks plus all 5 `--self-test` guardrail suites concurrently in parallel waves for `pnpm verify` (keeping `pnpm verify:selftest` and `--skip-self-tests` available while ensuring CI/PR runs always execute full self-test coverage).
- Create `docs/postmortem/` (`README.md` + initial incident records `0001`–`0003`) documenting root causes, invariants, and regression guards from real failures.

## 3. Consequences

- **Positive**: Removes ~3,000+ lines of fragile custom code and dead files; activates typed Drizzle SQLite queries and kernel-level Linux/macOS OS sandboxing for zero-Docker deployments; cuts proactive Steward LLM overhead and mid-turn compaction stalls; reduces active governance doc size by >75% and cuts `pnpm verify` wall time by 3–4×.
- **Trade-offs**: Adds 7 small permissive-licensed packages to `apps/server/package.json`; Linux hosts require `bubblewrap` and `socat` (with working user namespaces) to activate kernel OS sandboxing, while Windows and restricted containers continue running with honest fallback telemetry.
