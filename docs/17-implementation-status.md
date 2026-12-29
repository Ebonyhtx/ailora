# 17 · Implementation Status

> **Authoritative Snapshot (2026-12-29 · ADR-0001..0115)**.
> Rule: Present tense / shipped status describes **verified runtime behavior only**. Unwired modules are marked `partial`; design/schema-only items are marked `planned`. Full chronological wave-by-wave and ADR-by-ADR history is archived in [`docs/archive/17-implementation-status-history.md`](archive/17-implementation-status-history.md); production incident prevention records live in [`docs/postmortem/`](postmortem/README.md).

---

## 1. Subsystem Overview

| Layer / Surface | Status | Current Verified State |
| :--- | :---: | :--- |
| `packages/protocol`, `design-tokens`, `model-option-map` | **shipped** | Zero-JSX shared Zod schemas (auto-exported JSON Schemas in `docs/schemas/`), 4-theme DTCG tokens, static model catalog + offline `scripts/sync-models-dev.mjs` drift checker, unified `TOOL_REGISTRY` (`main` 17 / `worker` 32 / `verifier` 11), shared `untrusted-content.ts` delimiter boundary, and shared `net-guard.ts` IP/authority/hop-by-hop proxy guards (ADR-0115). |
| `apps/server/src/db/` & `config/` | **shipped** | Built-in `node:sqlite` (`DatabaseSync`) + FTS5 + synchronous `drizzle-orm` typed query layer (`db/{schema,drizzle}.ts`, ADR-0115); 7 clean squashed migrations (`0001_baseline.sql`..`0007_mailbox_soft_delete.sql`); `fflate`-backed ZIP security wrapper (`config/zip.ts`); unified `config/process-tree.ts`; hardened `isBlockedFsPath()` blocking `vault/`, `local-runner/`, `host-agent-tools/`, `voice/`, `plugins/`, and `external-workspaces/` (ADR-0111). |
| `apps/server/src/vault/` & `approval/` | **shipped** | Argon2id + AES-256-GCM envelope vault with strict caller-declared namespace isolation (`getSecretForNamespaces`, ADR-0111) and external master-key custody (ADR-0049); fail-closed `PermissionEngine` + `autonomy_grants` + `ApprovalGate` + payment/hard-delete/external-send red lines + structural browser DOM red-line gating (ADR-0112). |
| `apps/server/src/llm/` | **shipped** | Direct Vercel AI SDK Core (`ai` v7) `ModelGateway` with sole `model_usage` ledger, two-phase response-header/stream-idle timeouts (ADR-0087), credential-aware failover, single `llm/projection.ts` output boundary, split Anthropic `immutablePrefix` / `semiStaticAnchor` cache blocks, quantized observation masking, and `prefixSha256` telemetry (ADR-0113). |
| `apps/server/src/capabilities/` | **shipped** | Dual workspace execution: Docker `sandbox-broker` or zero-Docker `LocalWorkspaceExecClient` (`execution_mode: 'local_process'`) with optional kernel OS sandboxing via `@anthropic-ai/sandbox-runtime` (`AILORA_OS_SANDBOX=auto\|off\|required`, ADR-0115) and DNS-pinned SSRF egress proxy; 4-transport MCP (`McpStdioPool` stateful stdio, `streamable_http` + OAuth 2.1 PKCE + elicitation, `sse`, `stdio_sandbox`); native Chrome/Xvfb + binary `ALBF` screencast; Resend/AgentMail/SMTP email (`standardwebhooks` + `email-addresses`, ADR-0115); local Python `sherpa-onnx` ASR sidecar (`SIGKILL` escalation, idle unload, zero cloud voice fallback). |
| `apps/server/src/worker/` & `watch/` | **shipped** | Two-layer roles (`main`/`worker`/`verifier`, `MAX_SUBAGENT_DEPTH = 1`); workspace-scoped built-in worker + outbound ACP (`ailora-runner`) + `A2A` (`OutboundHttpGuard`); Layer 0 read-only `watch/carrier-floor.ts` (8 closed `carrier.*` checks; legacy `acceptance-catalog/binary` deleted in ADR-0115); zero-list 3-layer verification funnel with host-minted single-pass HTML smoke receipts and Clean-Room Evaluator (`worker/evaluator/*`, ADR-0113). |
| `apps/server/src/orchestrator/` | **shipped** | Durable Run state machine, `ConcurrentRunPool`, `croner`-backed `RoutineScheduler` (ADR-0115), `SystemTimerScheduler` (single-chain race-free wake scheduling, ADR-0111), `SameHostRunnerManager` 1-click CLI install/in-app login (ADR-0102), `BrowserSessionManager` with `tldts` Mozilla PSL domain/cookie isolation (ADR-0115), and `(token_id, tab_id)` scoped `BrowserExtensionBridge` (ADR-0112). |
| `apps/server/src/steward/` | **shipped** | Bi-temporal claims with conflict superseding and idle-batched post-turn extraction (ADR-0115); deduplicated 4-file identity projection (`IDENTITY/SOUL/USER/MEMORY.md`, preserving user edits, ADR-0113); proactive `0.60` between-turn async soft compaction + `0.75` pre-turn guard (ADR-0115); zero-LLM deterministic approval heartbeat gate, active-user deferral, and zero-model `AttentionGate` completion coalescing (ADR-0115); REM dreaming & disk-guarded housekeeping. |
| `apps/server/src/interaction/` | **shipped** | Native streaming `MainTurnRouter`, 1-RTT `GET /api/desk/bootstrap` + RFC 9110 compression, full capability awareness (email accounts, MCP inventory, paused routines, delivery-group/card history, ADR-0111), hardened `/internal/admin/drain` & `/browser-bridge` (ADR-0111/0114), `RealtimeWsHub` monotonic replay without 410 loops (ADR-0111), and graceful WAL-checkpointed shutdown. |
| `apps/web/` (Mobile-First PWA) | **shipped** | Cotton Paper design system across 4 themes; Compact (`<=639px`) bottom thumb nav (`MobileBottomNav`), `visualViewport` keyboard adaptation, IME/touch composer & voice cancel, touch `BrowserLiveStage`, full-bleed mobile Settings, pointer-draggable `CompanionPanel` sheet, `MailboxWorkspace`, `BrowserWorkspace`, `CollectionWorkspace`, `WatchWorkspace`, root `ErrorBoundary`; powered by `zustand` + `@tanstack/react-query` + `wouter` + `react-markdown` under the 480 KiB gzip initial JS budget (ADR-0114). |
| `extensions/ailora-browser/` | **shipped** | MV3 Chrome extension v2.1 (`chrome.debugger` CDP + dedicated `Ailora` Tab Group boundary + persistent Never-Share Sites + structural DOM red-line guard + cascading Stop + modular ES `lib/`, ADR-0112/0114) and dark-mode Side Panel with thread switcher, checkpoints/progress/deliverables, non-destructive reconnect, and incremental streaming DOM. |
| `deploy/` | **shipped** | Zero-Docker Linux VPS installer (`deploy/install-vps.sh` with persistent `HOME=${DATA_DIR}-home`, native Chrome/Xvfb, Caddyfile, Litestream config) plus optional Docker Compose (`sandbox-broker`, `Dockerfile.sandbox`). |

---

## 2. Honest Boundaries & Planned Work

| Area | Status | Honest Boundary |
| :--- | :---: | :--- |
| `apps/mobile/` (Expo) & `apps/desktop/` (Tauri 2) | **planned (v1.1)** | Shell directories exist; active mobile/desktop UX runs on the Mobile-First Web PWA and Chrome Side Panel until v1.1 native builds begin. |
| `sqlite-vec` semantic recall | **planned** | Recall currently runs on CJK-aware FTS5 BM25 + salience + conflict superseding; `sqlite-vec` extension loading is not yet enabled in production. |
| Built-in LSP server & Plugin marketplace signatures | **not supported** | Workers rely on `run_build`/`run_tests`/ripgrep rather than a bundled LSP; plugin URL installs verify HTTPS + pinned SHA-256 without a public publisher PKI. |
| Windows OS-level `LocalWorkspaceExecClient` sandboxing | **degraded / honest fallback** | `@anthropic-ai/sandbox-runtime` activates kernel isolation on Linux (`bwrap` + `socat` with userns) and macOS (`sandbox-exec`); Windows hosts continue running with scrubbed env, isolated per-run home, and DNS-pinned SSRF proxy (`os_sandbox_active: false`). |

---

## 3. Verification Gates

All releases pass:
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test`
- `pnpm verify` (parallel runner via `scripts/verify-all.mjs`) & `pnpm verify:selftest`
- `pnpm eval` (18 deterministic runtime-contract evals)
- `pnpm e2e:phase2`, `pnpm e2e:extension`, `node scripts/e2e-live.mjs --mode=smoke`
- Independent blind code review to `ACCEPT` plus real desktop/mobile screenshot QA on changed UI surfaces.
