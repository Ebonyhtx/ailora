# 09 · Roadmap, Acceptance Criteria & Eval Strategy

> **Document Status**: Authoritative v9.0 (2026-12-15)  
> **Audience**: engineers and coding agents continuing `apps/server` (backend handoff) and later `apps/web`.  
> **Rule**: every item cites the file/module that must change. New architecture changes start with an ADR.

---

## 1. Current State (shipped and verified)

### 1.1 Workspaces & Migrations
- `apps/server`, `apps/web`, `packages/{core,design-tokens,model-option-map,protocol}`, `services/sandbox-broker`.
- Migrations: `0001_initial.sql`, `0002_five_layer_runtime.sql`, `0003_footprint_step_details.sql`, `0004_trash_and_runtime_evolution.sql`, `0005_agent_core.sql`, `0006_plan_and_delivery.sql`, `0007_steward_lifecycles.sql`, `0008_wave5_hardening.sql`, `0009_memory_autonomy.sql`, `0010_memory_autonomy_default.sql`, `0011_scoped_preapprovals.sql`, `0012_toolchain_hardening.sql`, `0013_watch_routine_links.sql` (`routines.goal_id`/`runs.routine_id`/`runs.goal_id` + backfill), `0014_capability_grants.sql` (`capability_grants` merged/revocable capability scopes; ADR-0037), `0015_attention_budget_default.sql` (aligns legacy seeded daily interruption budget to 3), `0016_agent_roles.sql` (role/depth), `0017_handoff_verification_acceptance.sql` (route/handoff/verification/acceptance), `0018_action_receipts.sql`, `0019_compat_cutover_n.sql` (canonical `subagent_handoffs`, archive, cutover state), `0020_run_recovery_state.sql` (`interrupted` + `recovery_state_json`), `0021_legacy_handoff_archive.sql` (`run_handoffs` → archive-only `legacy_run_handoffs_archive`, stage `N+1`) (in `apps/server/src/db/migrations/`).

### 1.2 Runtime capabilities that are live
| Area | Status | Anchor |
| :--- | :--- | :--- |
| Interaction gateway, cookie auth, QR pairing, WSS replay | shipped | `interaction/app.ts`, `interaction/auth.ts`, `interaction/ws-hub.ts` |
| Direct turn + durable handoff (`hasNonChatExecution`) | shipped | `interaction/router.ts` |
| One Agent Core (Turn profile, `delegate_worker`, action receipts/structured direct-turn responses, inline memory, ADR-0021; Phase 3 replaced the Wave-1 `turn-validator.ts`) | shipped (Wave 1; Phase 3 updated 2026-12-17) | `interaction/agent-core.ts`, `interaction/tool-metadata.ts`, `interaction/action-receipts.ts`, `interaction/receipt-invariants.ts`, `interaction/turn-control.ts`, `packages/protocol/src/action-receipts.ts`, migration `0018_action_receipts.sql` |
| ConcurrentRunPool + RouterSignalBus | shipped | `orchestrator/pool.ts`, `orchestrator/signal-bus.ts` |
| Run engine, SOP/DAG, scheduler, checkpointer, watchdog | shipped | `orchestrator/` |
| Plan state machine (`run_plan_steps`) + worker attribution + acceptance status | shipped (Wave 2) | `db/plan-store.ts`, `orchestrator/checkpointer.ts`, `orchestrator/built-in-sops.ts` |
| Worker runtime + core tools + `update_plan` + read-before-modify guards | shipped | `worker/builtin-tools.ts`, `worker/builtin-agent.ts` |
| External adapters (codex / claude_code / acp / http_agent) | shipped | `worker/external-adapters.ts` |
| Deliverable publish + `delivery_group` (separate delivery bubble, 1 / 2–3 / 4+ fold, worker groups, newest-copy dedupe) + unified `content_blocks` | shipped (Wave 2 + ADR-0027) | `orchestrator/built-in-sops.ts`, `web/src/components/ChatStream.tsx`, `packages/protocol/src/runtime-v2.ts` |
| Plan checklist Footprint (living plan up to 100 steps, revision/add/remove/status updates, todo rail, hidden internal bookkeeping) + expandable evidence + legacy `执行记录` fallback | shipped (Wave 2 + ADR-0027/0028) | `db/plan-store.ts`, `watch/plan-projection.ts`, `web/src/components/FootprintDetailDialog.tsx` |
| `请示` ledger detail view (readable timeline/answers/approval route/proposals, soft scroll) + desktop bubble ghost hover actions outside the bubble on the matching side (quiet delayed reveal, copy check/reply press feedback, native right-click preserved) | shipped (Wave 2 + ADR-0026/0027/0028/0029) | `interaction/app.ts`, `web/src/components/RequestDetailDialog.tsx`, `web/src/components/SoftScroll.tsx`, `web/src/components/ChatStream.tsx`, `web/src/styles/desk.css` |
| Shared seven-principle working charter (`AILORA_WORKING_CHARTER`) + deliverable-text acceptance review + deterministic `read.stats` / sandbox-only unavailable-shell handling | shipped (ADR-0027/0028/0029) | `packages/protocol/src/conduct.ts`, `interaction/agent-core.ts`, `worker/builtin-agent.ts`, `worker/builtin-tools.ts`, `watch/observer.ts` |
| Audited six-page settings (`外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `设备与备份`), runtime-backed permission policy (`web_fetch` + fixed red lines), read-only sandbox status, rollback on save failure, second confirmation for behavior switches | shipped (ADR-0029) | `approval/policy.ts`, `interaction/app.ts`, `interaction/tools.ts`, `worker/builtin-tools.ts`, `steward/attention-gate.ts`, `web/src/components/settings/*`, `web/src/App.tsx` |
| Coding quality loop (sandbox image, tool transcript, acceptance gate, read-hash/loop/idempotency, repo map, git/diff/apply_patch, delivery completeness) | shipped (Wave 3; `git_status`/`git_diff` retired in Wave 6 → unified `git`) | `worker/acceptance.ts`, `worker/run-state.ts`, `worker/repo-map.ts`, `worker/builtin-tools.ts`, `watch/observer.ts`, `orchestrator/built-in-sops.ts` |
| Toolchain hardening & long-horizon runtime (ADR-0034): unified protocol tool registry (37 durable worker tools), strict workspace boundary + `read_library`, shared file-ops kernel, HMAC sandbox approval tokens verified by broker, sandbox-only CLI adapters, real `read_skill`/`save_skill` runtime authorization, 1:N keyed app delivery (`project_apps[]`/`publish_boards[]`), BrowserBroker HTML verification (static floor when sidecar unavailable, real errors still fail; ADR-0037), Turn ownership fixes, child lifecycle, persistent jobs/package cache/tests-build, workspace snapshots + unified `git`, context compaction, ripgrep search, `mcp_list_tools` | shipped (Wave 6, 2026-12-15) | `packages/protocol/src/tool-registry.ts`, `worker/builtin-tools.ts`, `worker/file-ops.ts`, `worker/external-adapters.ts`, `worker/git-tool.ts`, `worker/workspace-snapshots.ts`, `worker/context-compaction.ts`, `worker/search-engine.ts`, `capabilities/sandbox-client.ts`, `capabilities/github-connector.ts`, `services/sandbox-broker/src/*`, `orchestrator/browser-broker.ts`, `orchestrator/built-in-sops.ts`, migration `0012` |
| 30-day trash + restore + nightly purge | shipped | `interaction/app.ts`, `interaction/library-fs.ts`, `steward/housekeeping.ts`, migration `0004` |
| UTF-16/control-markup text projection + auto-linked bubbles | shipped (Phase 4, 2026-12-17: single `llm/projection.ts` boundary + display timestamp formatter; Phase 5 deleted the legacy `message-projection.ts` read adapter) | `llm/projection.ts`, `interaction/reply-projection.ts`, `web/src/lib/markdown.tsx` |
| Composer reference blocks (links / snippets / files / media) | shipped | `web/src/components/ComposerDock.tsx` |
| On-demand `SKILL.md` catalog | shipped | `worker/skill-catalog.ts` |
| MCP StreamableHTTP manager | shipped (HTTP only) | `capabilities/mcp-manager.ts` |
| Attention Gate, quiet hours, daily budget, dedupe/feedback, `[NO_REPLY]` | shipped | `steward/attention-gate.ts`, `steward/triage.ts`, `steward/handoff.ts`, `main.ts` |
| Four-file memory v2, daily notes/people/groups, alignment, inbox, claim explain | shipped | `steward/projector.ts`, `steward/claims.ts`, `steward/dreaming.ts`, `apps/web` |
| Skill lifecycle, evolution proposals, anti-entropy dry-run/leases, recycle-bin reminders | shipped | `steward/skill-steward.ts`, `steward/evolution.ts`, `steward/housekeeping.ts`, `steward/retention.ts`, `steward/jobs.ts` |
| Nightly dreaming + markdown projections | shipped | `steward/dreaming.ts`, `steward/projector.ts`, `steward/housekeeping.ts` |
| BrowserBroker matrix, live session cards, narrow-screen `浏览`, extension bridge (`extensions/ailora-browser/`) | shipped (Wave 5; native apps v1.1) | `orchestrator/browser-broker.ts`, `orchestrator/browser-bridge.ts`, `capabilities/browser-provider.ts`, `interaction/browser-cards.ts`, `apps/web/src/components/ChatStream.tsx`, `BrowserSessionDialog.tsx`, `CompanionPanel.tsx` |
| Connector Allow/Ask/Deny, range pre-approvals + fresh payment confirmation, 429 hard stops, download quarantine | shipped (Wave 5) | `approval/policy.ts`, `approval/preapproval.ts`, `capabilities/http-connector.ts`, `capabilities/quarantine.ts` |
| MCP OAuth 2.1 PKCE/RFC 8707, manifest digest, elicitation policy, stateless `stdio_sandbox`, skill load re-vetting | shipped (Wave 5; elicitation UI callback partial) | `capabilities/mcp-manager.ts`, `worker/skill-catalog.ts`, `services/sandbox-broker/src/*` |
| Encrypted backup envelope, Receipt API, capability catalog, drain/resume | shipped (Wave 5; recovery kit planned) | `interaction/backup.ts`, `interaction/app.ts`, `orchestrator/capability-catalog.ts` |
| Capability-scoped permissions, resilient app delivery & failure voice (ADR-0037): own-workspace reversible auto-allow, `capability_grants` merge/revoke with explicit read-only allowlist + Settings capability switches (default policy/count/compact empty/reset/masked accounts), approval slip `以后同范围都准许`, static app verification floor when browser sidecar unavailable, guarded Ailora failure voice, validator ability/offer guard | shipped (2026-12-16) | `approval/preapproval.ts`, `approval/authorize.ts`, `worker/skills/interactive-app.ts`, `interaction/run-feedback.ts`, `interaction/receipt-invariants.ts`（Phase 3 取代旧 `turn-validator.ts`）, `web/src/components/settings/SecuritySection.tsx`, migration `0014` |
| Goal lifecycle, attention unification & steward closure (ADR-0038): goal done/archive/delete pauses+detaches routine subtree, one-level subgoals, tracker kind, derived current_state/attention markers, unified run/deliverable/board activity, archived UI, single Handoff exit + dedupe, reminders/ask_user/trash reminders via Attention Gate, budget default 3, semantic preference gate, capsule/digest UI, `withStewardJob` live jobs, local-night REM dreaming, single decay owner, skill outcome recording, evolution scan disabled, read-only look candidates, run detail watch findings, honest polling copy | shipped (2026-12-16) | `orchestrator/routine-service.ts`, `steward/{attention-gate,triage,preference-gate,dreaming,look-candidates,retention}.ts`, `main.ts`, `interaction/app.ts`, `interaction/tools.ts`, `web/src/components/{WatchWorkspace,CompanionPanel,FootprintDetailDialog,CommitmentDetailDialog}.tsx` |
| Presentation isolation & model-route degradation (ADR-0039; presenter superseded by ADR-0041 Phase 2 on 2026-12-16): legacy `composeAiloraRunReply` rewriter and excerpt helpers deleted, replaced by structured handoff + main acceptance/presentation with private-report delimiters, internal vocabulary/ID/path guard (model prose only, trusted reminder vocabulary preserved) and deterministic fallback; ledger-grounded deliverable facts; presented summary persisted to handoff/run; reminders flow through main's exit as internal handoffs; gateway fails over across candidate profiles on auth/billing/quota/invalid/network errors (credential-aware cooldown) and streams fail over before first text/tool step; Chinese balance errors classified as billing | shipped (2026-12-16) | `interaction/acceptance-presentation.ts`, `orchestrator/acceptance-pipeline.ts`, `main.ts`, `llm/{gateway,catalog}.ts` |
| Agent role boundaries Phase 1–4 (ADR-0040/0041/0042): four role profiles + depth/dispatch enforcement, structured handoff + route/verifier/acceptance, action receipts/structured streaming, single projection boundary | shipped (2026-12-16/17) | `packages/protocol/src/{agent,verification,action-receipts,tool-registry}.ts`, `orchestrator/{agent-roles,acceptance-pipeline}.ts`, `interaction/{acceptance-presentation,action-receipts,receipt-invariants,reply-projection}.ts`, `llm/projection.ts`, `watch/acceptance-catalog.ts` |
| Release N → N+1 compatibility cutover & audit B5 closure (ADR-0043) | shipped (2026-12-17) | `compat-release.json` (stage `N+1`, `legacy_adapters: []`, 7 deletion targets, 12 retired patterns), `packages/protocol/src/compat.ts`, `scripts/check-compat-release.mjs` in `pnpm verify`, `interaction/compat-cutover-migration.ts`, `scripts/compat-cutover.mjs`, migrations `0019`/`0020`/`0021`, canonical `steward/handoff.ts` (`subagent_handoffs` only); legacy adapters/projections deleted |
| Interrupted-run startup recovery + main resume/redo (ADR-0041 Phase 5) | shipped (2026-12-17) | `orchestrator/recovery.ts` (`runStartupRecovery`, `resumeInterruptedRun`, `redoInterruptedRun`), `packages/protocol/src/runs.ts`, `orchestrator/pool.ts`, `interaction/{app,tools,agent-core,self-handbook}.ts`, `steward/housekeeping.ts`, `main.ts`, migrations `0020`/`0021` |
| Five runtime progress states (ADR-0041 §10 Phase 5) | shipped (2026-12-17) | `packages/protocol/src/sync.ts` (`ProgressStateSchema`, `progress.state` frame), `interaction/progress.ts` (`ThreadProgressCoordinator`), `orchestrator/{progress-events,built-in-sops,acceptance-pipeline}.ts`, `interaction/{ws-hub,tools,app,router}.ts`, `worker/builtin-tools.ts`, `web/src/lib/{ws-multiplexer,i18n}.ts`, `web/src/components/{TopCompanionBar,CompanionPanel}.tsx` |
| E2E smoke (13/13) + workspace test suites | shipped | `scripts/e2e-live.mjs`, `**/__tests__` |

### 1.3 Tests
- Server: 32 suites / 340 tests (`apps/server/src/__tests__/`, including `phase2-acceptance.test.ts`, `projection.test.ts`, `recovery.test.ts`, `progress.test.ts`, `compat-cutover.test.ts`, `e2e-scanner-contract.test.ts`, `browser-verify.test.ts`, `longhorizon-modules.test.ts`, `skills-runtime-auth.test.ts`, `wave6-preapprovals.test.ts`, `wave5-browser-hardening.test.ts`, plus audit regressions in `interaction.test.ts`, `audit-hardening.test.ts`, `steward.test.ts`, and `config.test.ts`).
- Protocol: 1 suite / 23 tests (`packages/protocol/src/__tests__/protocol.test.ts`).
- Web: 9 suites / 63 tests (`apps/web/src/__tests__/web.test.tsx`, `errors.test.ts`, `memory-autonomy.test.tsx`, `ws-multiplexer.test.ts`, `motion.test.ts`, `theme-init.test.ts`, `w2-a11y.test.tsx`, `w3-copy.test.ts`, `w4-primitives.test.tsx`).
- Packages + broker: core 1 suite / 4 tests; design-tokens 1 suite / 6 tests; model-option-map 2 suites / 11 tests; broker 2 suites including 1 Docker-gated `node --version` integration test skipped when no daemon/image.
- E2E: `node scripts/e2e-live.mjs --mode=smoke` (S01–S13, includes mobile `390×844`). S13 covers Watch archive/unarchive + delete-pause routine lifecycle and a real capability preapproval row + `恢复默认权限` reset verified via Settings UI/API; S10 asserts Settings capability switches only and no legacy approval history/command rows.
- Deterministic Phase 2 runtime E2E: `pnpm e2e:phase2` (`scripts/e2e-phase2-invariants.mjs`, runs the built server runtime against a scripted model, no credentials/network) — 5/5 non-vacuous checks: check_only zero verifier + structured handoff + fixed-key-only progress reasons; failed deterministic check never verifier-overridden with repairs capped at 2 and retry progress staying `working`/final `idle`; verifier unavailable never auto-passes, explicitly tells the user, and ends `needs_attention`; depth >2 / invalid role edges rejected with zero non-main user bubbles/cards; startup recovery sweep (legacy/new `interrupted`, artifacts/steps/handoffs preserved, idempotent, no LLM) + main resume/redo lineage.
- Real-model continuous agent acceptance: `pnpm e2e:agent` (A01–A17 in one session/day against a real provider with USD/total/per-scenario token caps, browser sidecar, DB/log/UI click-through audits, desktop/mobile screenshots, per-step token/cache ledger and 97% long-run warm-cache floor; ADR-0036/0037/0038/0039; presentation isolation and route failover). A17 adds capability Q&A stability/no flash, a real preapproval capability row + reset verification in Settings, attention endpoints, and archived/deleted goal lifecycle; A04/A09 assert runtime progress transitions (`working`/`checking`, `awaiting_user` on approval slip, no `needs_attention`, final `idle`, no subagent/internal captions) and capture desktop/mobile screenshots of progress states; A04 verifies app creation creates no approvals and leaks no raw worker error or provider control markup; A13 verifies completion pauses linked routines; A07 verifies reminder handoff delivery; A16 first drives a real single-markdown check_only probe (omitting acceptance_criteria/deliverables/route_flags) and then clicks every footprint/request/self record, verifies persisted messages/runs/handoffs contain no leaked DSML/<summary> markup, and audits Phase 2 route/handoff/verification/acceptance invariants non-vacuously (requires >=1 completed/passed R-SIMPLE-01 check_only run with zero verifier decisions, >=1 verifier-passed check_plus_verifier/external run, >=1 deliver decision; also asserts structured handoff presence, verifier unavailable never auto-passes, failed deterministic check never overridden, reminder no-verifier). The flow also covers the Collection workbench (upload/edit/split preview/unified search/trash restore/device files), shared Watch×routine lifecycle (daily AI briefing goal, sub-goals, linked routine controls/run history/activity, completion/restore), branch lifecycle + six Settings tabs with model official pricing, and mobile touch long-press menus/responsive checks. Credentials come only from gitignored `.env.e2e-agent` or process env vars (`AILORA_AGENT_E2E_API_KEY` overrides seeded vault credentials with optional provider/base URL/protocol/model).

---

## 2. Phase 2 · Backend Completion (next)

Ordered by user-visible impact. Each item lists a concrete definition of done.

### P2-1 · Deliverable & Artifact Handoff Hardening
> **Status (2026-12-14)**: shipped across Wave 2 + Wave 3 — one `delivery_group` block across the run tree (1 / 2–3 / 4+ fold, worker groups, legacy attachment mirror, unified `content_blocks`), auto-publish up to 24 candidates, `(source_run_id, content_hash)` dedupe, board preview without `entry_library_item_id`, external adapter artifacts published.

1. Attach **all** files produced by a run, not just `candidates[0]`:
   - `worker/builtin-agent.ts` (`ensureCollectionDeliverablePublished`) → collect every written path matching document/media extensions; publish each; dedupe by `source_run_id`.
   - `orchestrator/built-in-sops.ts` (`postRunReplyToThread`) → attach `boards` even when `entry_library_item_id` is null; include `WorkerRunResult.artifacts` from external adapters.
2. Direct Turn tool executions (`interaction/router.ts`) must attach the same `content_blocks` / attachments as durable runs.
3. Add regression tests: multi-file run → N cards; board without library item → preview card.

**Done when**: a run writing `a.md` + `b.html` + `c.png` renders three clickable cards, and E2E S03/S08 still pass.

### P2-2 · Acceptance Verifier & Delivery Integrity
> **Status (2026-12-14, superseded in Phase 2 on 2026-12-16)**: acceptance items shipped (Wave 3, ADR-0024) — `WatchObserver.inspectAcceptance` runs before `completed`, worker executes declared `package.json` checks (`test`/`typecheck`/`lint`) in the unified sandbox image and persists `acceptance_result`, hard-gated runs reopen once with feedback then fail closed, and criterion-less runs stay advisory. Routine handoff `max_proactive_per_day` / quiet-hours / dedupe enforcement shipped in Wave 4 through Handoff + Attention Gate. **Phase 2 (ADR-0041/0042)** replaced the one-reopen semantic gate with: closed deterministic-only check catalog (no LLM/read-only) → repair ≤2 retries / `$0.50` cap / idempotency / persisted task state → graded read-only verifier only for complex/external (`unavailable` never auto-passes; never overrides failed check) → single `main` acceptance/presentation turn; legacy LLM semantic judge and excerpt helpers deleted.

1. Wire `WatchObserver.inspectAcceptance(runId, traceId)` into run completion (`main.ts` / `orchestrator/built-in-sops.ts`) before transitioning to `completed`. **(shipped)**
2. Failed acceptance → reopen once with the verifier's reasons injected into the next round; then fail closed with a plain-language summary. **(shipped)**
3. Enforce `max_proactive_per_day` / `interrupts_today` in `main.ts` routine handoff. **(shipped — Wave 4: `HandoffStore` + `AttentionGate`)**

**Done when**: a deliberately incomplete run reopens at most once and surfaces the missing criterion; a 4th proactive message in a day is suppressed.

### P2-3 · Stale-Read Guard Completion
> **Status (2026-12-14)**: shipped (Wave 3) — `write` accepts `expected_hash` / `overwrite`, `edit` accepts a valid `expected_hash` without a prior read, and read hashes persist in `run_context.worker_read_hashes`.

1. `worker/builtin-tools.ts`: add `overwrite?: boolean` and `expected_hash?: string` to `write`; let `edit` accept a valid `expected_hash` even without `priorHash`. **(shipped)**
2. Persist read hashes across suspension/resume in `run_context` (or a `run_read_hashes` table) instead of the in-memory `Map`. **(shipped — `run_context.worker_read_hashes`)**
3. Keep `interaction/workspace-tools.ts` and worker tools behaviorally identical. (interaction has its own hash-guarded workspace tools; worker persistence keys are run-scoped.)

**Done when**: resume-after-suspend still rejects stale edits; a create-only write refuses to clobber an unread file.

### P2-4 · Semantic Recall
1. Install `sqlite-vec` and load it in `db/sqlite.ts` (`allowExtension: true`); create `claims_vec` per ADR.
2. Use `ModelGateway.embed()` in claim writes and in `steward.recallClaims` (`vectorSimilarityById`).
3. Fall back to FTS5 BM25 + salience when embeddings are unavailable; never fail the turn.

**Done when**: recall uses `0.7 vec + 0.3 FTS5` and a DB without the extension still boots.

### P2-5 · Memory Completeness
> **Status (2026-12-14)**: shipped (Wave 4) except dreaming-to-skill proposal loop.
1. `steward/projector.ts`: CJK-safe deterministic hash slugs for people/groups pages + index. **(shipped)**
2. `memory/inbox/*.md` ingestion as `pending` candidates with provenance/dedupe; confirmation promotes them, unconfirmed stays out of recall. **(shipped)**
3. Dreaming reflections stay `inferred` and isolated; proposing skill/playbook updates still requires explicit approval/vetting (future).

### P2-6 · Connections & Skills Security
> **Status (2026-12-14)**: shipped in Wave 5 except the host UI callback for `approval_gated` MCP elicitation (currently fail-closed decline when no callback is injected) and sandbox trial runs of custom skills.
1. `capabilities/mcp-manager.ts`: support stateless `stdio_sandbox` servers via `sandbox-broker` `stdin_text`; wire `verifyMcpManifestDigest`, live OAuth 2.1 PKCE S256 + RFC 8707 `resource` (`POST /api/mcp-servers/:id/oauth/start` + `/oauth/callback`, token in vault), and `evaluateMcpElicitation` policy into the live path. **(shipped — Wave 5; stateful stdio rejected)**
2. Custom skill save writes pinned `manifest.json` with `sha256`, explicit `allowed_tools` (no `*`), static unsafe-pattern vetting; catalog/read re-vet on every load and quarantine tampered bundles; `SkillSteward` audit/quality isolation; system skills read-only. **(shipped — Wave 4 save/audit, Wave 5 load re-vetting)**
3. Add elicitation policy tests (`deny` vs `approval_gated` evaluation + fail-closed default). **(shipped — Wave 5)**

### P2-7 · Browser Isolation & Downloads
> **Status (2026-12-14)**: shipped in Wave 5 via BrowserBroker + CDP engine + quarantine; native mobile/desktop streaming and store-packaged extension remain v1.1 boundaries (see `docs/17` §2.5).
1. Move browser tool execution behind `BrowserBroker` / `SandboxBrokerClient.acquireBrowser()` / `releaseBrowser()`; core never launches Chromium in-process. **(shipped)**
2. Use `extractSemanticDom`/untrusted wrapping with a 12k cap and route downloads through `capabilities/quarantine.ts`; live session card, takeover/CAPTCHA pauses, 429 hard stops, connector policy/pre-approvals. **(shipped)**

### P2-8 · Ops & Backup
> **Status (2026-12-14)**: drain/resume and encrypted `ailora-enc-v1` backup envelope shipped; 24-word recovery kit and automated restore drill remain planned.
1. Implement `POST /internal/admin/drain` (loopback socket check, reject forwarded headers, stop accepting writes, flush WAL, trigger shutdown) plus authenticated `/api/system/drain`/`resume`. **(shipped)**
2. Selective backup encryption: `format:"encrypted"` wraps the selective ZIP in scrypt + AES-256-GCM (`ailora-enc-v1`) with passphrase from request/`AILORA_BACKUP_PASSPHRASE`; restore accepts encrypted envelopes; legacy `.zip` remains available. **(shipped; recovery kit planned)**
3. Wire Litestream WAL replication hooks; keep the 30-day trash purge in housekeeping. **(deployment template + housekeeping shipped; automated drill planned)**

### P2-9 · Professional Coding Agent Loop
> **Status (2026-12-14)**: shipped as Wave 3 (ADR-0024). Items 1–7 below are implemented and covered by `apps/server/src/__tests__/wave3-coding-loop.test.ts` + broker image tests; optional LSP diagnostics remain explicitly not wired (tracked in `docs/17` §2.2).

1. **Fix the shell contract first**: stop hard-coding `alpine:3.20` in `worker/builtin-tools.ts`; request the broker's configured sandbox image (default `ghcr.io/ebonyhtx/ailora-sandbox:latest`) and add a broker integration test that actually runs `node --version` in the sandbox.
2. **Persist tool context across rounds**: project `run_steps` (tool name, sanitized input, bounded output, exit code) back into the next round's `messages` instead of only pushing assistant text. Define one canonical schema so resume and subagents see the same transcript.
3. **Close the verification loop**: after `finish` (or before accepting it), run the project's declared checks (`test`/`typecheck`/`lint`) inside the sandbox; feed failures back for at most one reopen, then fail closed with a plain-language missing-criterion summary. Wire this through `WatchObserver.inspectAcceptance`.
4. **Repo context without a vector DB**: build a bounded repo map (paths, languages, package scripts, test files, exported symbols) and inject it once as a cacheable prefix; refresh on file mtime change. Do not add an external indexer.
5. **Add structured code operations**: `git_status` / `git_diff` (read-only; superseded by the unified `git` tool in Wave 6, ADR-0034), `apply_patch` with a unified diff parser, and optional LSP diagnostics for TypeScript/JavaScript. All remain `approval/`-gated when they mutate.
6. **Harden resume/idempotency**: persist read hashes and loop position; attach a deterministic `idempotency_key` to every side-effecting tool so a restart never repeats a write or external send.
7. **Deliverable completeness**: publish every file produced by the run, not the first candidate; include board previews even without an `entry_library_item_id`; return the same `content_blocks` shape for Direct Turn and durable runs.

**Decisions locked before implementation**:
- **Acceptance semantics**: superseded by ADR-0041/0042 Phase 2 (2026-12-16). Deterministic checks are fact-only and report-only; failures route to bounded repairs then honesty flows through `main`'s single acceptance/presentation turn. Legacy one-reopen LLM semantic judgment is deleted.
- **Tool transcript retention**: `run_steps` is the canonical durable ledger; project a bounded transcript back into the next round and keep large outputs behind `output_ref`. Add a separate exact-replay table only if a provider requires it.
- **Sandbox image ownership**: the broker's allowlist is the only authority; the worker never selects an image.

**Done when**: a run can (a) edit a TypeScript repo, (b) run its test command, (c) see failures in the next round, (d) fix them, (e) attach a diff and all deliverables, and (f) survive a process restart without duplicating side effects.

### P2-10 · One Agent Core, Attention Gate, Memory v2 & Browser Matrix

The architecture reform is tracked by [`ADR-0021`](adr/0021-one-agent-core-turn-task.md), [`ADR-0022`](adr/0022-attention-gate-handoff-and-steward-lifecycles.md), [`ADR-0023`](adr/0023-browser-matrix.md), and [`ADR-0024`](adr/0024-coding-quality-loop.md). No behavior changes in Wave 0; the shipped five-layer runtime remains authoritative until each wave passes its gates.

1. **Wave 1 — One Agent Core / Turn-Task** — **shipped (2026-12-14)**: shared context/tool registry (`agent-core.ts`, `tool-metadata.ts`), `delegate_worker` contract, `inline_memory` whitelist (`update_preference`, `propose_personality_edit` + out-of-band decision endpoint), post-turn action validator with replacement stream frames, semantic-L0/SOP-phrase routing removal, control fast path (`/spark`, `/stop`, `/run`), temporary rollback flag `AILORA_LEGACY_SEMANTIC_ROUTER=1`, migration `0005_agent_core.sql` (`personality_proposals`, `run_steers`). Turn lane already serializes per-thread streams; `run_steers` is created as a scaffold while `router_signals` remain the active durable steering transport.
2. **Wave 2 — Plan, footprint & delivery** — **shipped (2026-12-14)**: migration `0006_plan_and_delivery.sql` (`run_plan_steps`; `runs.worker_id/worker_label/worker_role/plan_version/acceptance_status`; `run_steps.plan_step_id/worker_id/tool_name/approval_state/output_ref`), `db/plan-store.ts` + worker `update_plan` respecting Orchestrator-owned statuses, read-only WATCH projection (`watch/plan-projection.ts`, awaiting-approval running step → `blocked`, legacy `has_plan=false`), plan checklist Footprint with expandable evidence and worker groups, one-message `delivery_group` block in its own delivery bubble (1 full / 2–3 independent / 4+ first three + `还有 N 份 · 查看全部` overlay; two-column desktop, single-column mobile; worker grouping), `请示` detail endpoint + dialog (approval/card/proposal), desktop bubble hover copy/reply outside the matching side with selection-hide and preserved native right-click (touch/pen long-press kept). `run_steers` remains scaffolded; `router_signals` remains the active durable steering transport. Post-Wave fixes (ADR-0027/0028/0029) separated prose/delivery bubbles, added newest-copy dedupe, evidence-based acceptance review, living up-to-100-step plan updates, the seven-principle shared working charter, deterministic `read.stats` + sandbox-only unavailable-shell root-cause handling, soft-scroll request detail, quiet external-side ghost hover actions with click feedback, and the audited/runtime-backed settings page; Promptfoo evals were rebuilt as 18 offline runtime-contract gates.
3. **Wave 3 — Coding quality loop** — **shipped (2026-12-14)**: ADR-0024; shared `DEFAULT_SANDBOX_IMAGE` + `AILORA_SANDBOX_IMAGE`; `worker/run-state.ts` durable read hash/loop state/workspace version/tool idempotency; `run_steps` bounded `<tool_transcript>`; `worker/repo-map.ts` mtime prefix cache; `worker/acceptance.ts` sandbox `test`/`typecheck`/`lint` checks wired through `WatchObserver.inspectAcceptance` (Phase 2 2026-12-16 起替换为确定性 check → 有界修复 → 分级 verifier → 主呈现，旧 one-reopen 删除); `git_status`/`git_diff`/`apply_patch` (the two git tools are later retired in favor of unified `git`); explicit fuzzy edit opt-in with diff; delivery dedupe + board-without-library-item + external artifacts. Optional LSP diagnostics deferred.
4. **Wave 4 — Attention Gate & Steward** — **shipped (2026-12-14)**: migration `0007_steward_lifecycles.sql`; standalone `AttentionGate` (focus/quiet/daily budget/dedupe/cooldown/expiry/feedback debt, `PROACTIVE_PREFERENCES.md` overrides), durable `HandoffStore` (freshness/novelty/main-Agent decision + one-shot delivery), four-file memory (`USER.md` edit/undo/history), daily notes/CJK people-groups/versioned `ALIGNMENT.md`, inbox candidates + claim lineage/explain + near-duplicate merge, `SkillSteward` vetting/quarantine/system-read-only, dry-run/lease/idempotent hygiene with 80%/90% disk policy + entropy metrics, `EvolutionSteward` proposal/eval/canary/rollback, Day-0 reset preview default vault/trash wipe, recycle-bin reminders in `请示`; no new settings UI.
5. **Wave 5 — Browser matrix & hardening** — **shipped (2026-12-14)**: BrowserBroker + CDP provider + download quarantine + live cards + narrow-screen `浏览` tab/dialog; unpacked Chrome/Edge MV3 extension + `/browser-bridge` WSL bridge; connector Allow/Ask/Deny + pre-approvals + fresh payment confirmation + 429 hard stops; MCP OAuth PKCE/RFC 8707/elicitation policy + stateless `stdio_sandbox`; skill load re-vetting; encrypted backup envelope; Receipt API; capability catalog; drain/resume; 10 new Wave 5 tests. Honest boundaries: native `apps/mobile`/`apps/desktop` streaming/WebView, store-packaged extension, MCP elicitation approval UI callback, and 24-word recovery kit remain v1.1/planned.
6. **Wave 6 — Toolchain hardening, unified tool registry, 1:N app delivery & long-horizon runtime** — **shipped (2026-12-15)**: ADR-0034; migration `0012_toolchain_hardening.sql`; `packages/protocol/src/tool-registry.ts` as the single source of truth (37 durable worker tools; `git_status`/`git_diff` retired to unified `git`; `github` connector for branch/PR/file push); strict workspace boundary + explicit read-only `read_library`; shared `worker/file-ops.ts`; `ActionAuthorizer` authorization plus broker-verified HMAC-SHA256 sandbox approval tokens (60s default / 10m max); sandbox-only external CLI adapters with artifact scan and real acceptance; `read_skill`/`save_skill` with runtime `assertSkillAuthorized`; 1:N keyed app delivery (`boards.source_run_id + deliverable_key`, `finish.publish_boards[]`, `delegate_worker.project_apps[]`, generic-tool app skill); `BrowserBroker.verifyHtml` fail-closed (static floor added later in ADR-0037); Turn ownership/default fixes; child lifecycle tools + `finish` wait gate; persistent sandbox jobs (`sandbox_jobs`), package cache/opt-in network profile, `run_tests`/`run_build`, workspace snapshots, unified `git`, context compaction, ripgrep search, `mcp_list_tools`, and the approval-gated typed GitHub connector (`create_branch`/`create_pull_request`/`push_files`). Honest boundaries unchanged from Wave 5 (native apps v1.1, recovery kit, MCP elicitation UI, LSP).
7. **Wave 7 — Task control, unified search, bulk collection & generated-app guardrails** — **shipped (2026-12-15)**: ADR-0035; multi-run ambiguity guard in `steer_worker` and natural-language stop/pause (root runs only, cascade cancel preserved); pause/resume control plane (`queued -> paused`, `steer_worker pause|resume`, `POST /api/runs/:id/pause|resume` wired to `ConcurrentRunPool.interruptRun/resumeRun`); unified `GET /api/search` categories (`claims`, `messages` with snippets/thread titles, `library_items`, `boards`, `goals`, `workspace_files`) + `SearchDialog` jumps; desktop shortcuts (`Cmd/Ctrl+K`, `Cmd/Ctrl+,`, `Cmd/Ctrl+Shift+P`, Esc stops active stream; editable fields ignored); `POST /api/library/bulk` plus Collection/Trash multi-select with confirmed permanent delete; generated-app 1 MiB HTML cap and skill theme/accessibility/SVG/no-base64 rules. Honest boundaries: skill sandbox trial/canary, MCP elicitation host UI callback, and goal `files/`/`hidden_files/`/app scheduled actions remain Phase 2/3 planned.

**No public sharing**: Ailora artifacts remain local-only in this reform; public links/sharing would require a separate ADR.

---

## 3. Phase 3 · Frontend & Multi-Platform (after backend P2)

1. **Web polish**: deliverable card variants (code diff, table, slides), composer block editing, empty states, and accessibility audit.
2. **Desktop (`apps/desktop`, v1.1)**: Tauri 2 wrapper, tray attention beacon, signed updater, `⌥Space` Quick-Whisper.
3. **Mobile (`apps/mobile`, v1.1)**: Expo CNG + Uniwind, `LegendList`, `expo-sqlite` outbox, biometric high-risk approvals.
4. **Voice**: local-first opt-in pipeline; zero silent cloud fallback.
5. **Spaces**: project-scoped threads/sparks/goals/library.

---

## 4. Acceptance Gates (Go/No-Go)

1. **Boot**: fresh 2C/2G host starts `<30s`; `/healthz` healthy; QR pairing works.
2. **Attention discipline**: plain Q&A and sparks create `0` durable runs; non-chat execution creates exactly one run + one `轨迹` entry; unresolved approvals live in `请示`.
3. **Security**: prompt-injected content cannot trigger unapproved mutations or leak `cred://` secrets; expired approvals fail closed.
4. **Delivery**: every finished run that produced files shows clickable deliverable cards; reopened runs never exceed `max_reopens = 3`.
5. **Memory**: conversation deletion never deletes memory; the UI keeps the honesty copy; inferred reflections stay isolated.
6. **Recovery**: export → wipe → restore preserves threads, claims, goals, library items; `PRAGMA integrity_check` passes.

---

## 5. Verification Pyramid

- **Static & boundary**: `pnpm build && pnpm typecheck && pnpm lint`; `scripts/check-{public-repo,boundaries,foundation}.mjs`.
- **Unit/contract**: Vitest across server/web/packages/broker (server 32 suites / 340 tests, web 9 suites / 63 tests, protocol 1 suite / 23 tests, core 1 suite / 4 tests, design-tokens 1 suite / 6 tests, model-option-map 2 suites / 11 tests, broker 2 suites with 1 Docker-gated skipped).
- **Live E2E**: `node scripts/e2e-live.mjs --mode=smoke` (13/13, zero console/page errors) and `--mode=live` with a real provider.
- **Phase 2 runtime boundary E2E**: `pnpm e2e:phase2` (5/5 deterministic checks over the built runtime; requires `pnpm build`).
- **Deterministic evals**: `pnpm eval` / `evals/promptfooconfig.yaml` (18 offline runtime-contract gates; ADR-0028/0029) before changing prompts/routing/models.
- **Restore drill**: monthly restore + `PRAGMA integrity_check`.
