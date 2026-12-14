# Changelog

All notable changes to **Ailora** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added — Architecture Reform Wave 3: Coding Quality Loop (ADR-0024)
- **Unified sandbox image**: `DEFAULT_SANDBOX_IMAGE` (`ghcr.io/ebonyhtx/ailora-sandbox:latest`) lives once in `@ailora/protocol` and is re-exported by `sandbox-broker`; server config adds `AILORA_SANDBOX_IMAGE` (defaulting to the shared constant) and threads it through worker/acceptance/shell context; broker flags use uid/gid `10001:10001` matching `Dockerfile.sandbox`. No `alpine:3.20` hard-coding remains. Broker contract tests cover the allowlist/flags; a real `node --version` Docker integration test runs when a daemon + image are available and skips otherwise.
- **Durable tool transcript**: before the next outer round (and on reopen/restart), `worker/run-state.ts` projects new `run_steps` rows into a bounded, sanitized `<tool_transcript>` message (tool name, input excerpt, bounded output, `output_ref`); large outputs stay on disk. No parallel replay table was added.
- **Acceptance gate**: worker detects root `package.json` scripts `test`/`typecheck`/`lint`, runs them in the sandbox with the unified image, records `worker.acceptance` evidence steps, and persists `acceptance_result`. Runs with explicit `acceptance_criteria` are hard-gated through `WatchObserver.inspectAcceptance`: a failure records a `next_step='reopen'` checkpoint with plain-language feedback in `run_context.acceptance_feedback`, re-executes the adapter once, then fails closed (`ERR_ACCEPTANCE_FAILED`, `acceptance_status='failed'`). Criterion-less runs are advisory and never blocked; missing sandbox for required checks fails closed.
- **Durable worker state & idempotency**: `run_context` stores `worker_read_hashes`, `worker_loop_state`, `worker_workspace_version`, `acceptance_result`/`acceptance_feedback`, and `tool_idem:*` (no migration). `write` supports `expected_hash`/`overwrite`; `edit` accepts matching `expected_hash` without a prior read; side-effecting tools (`write`, `edit`, `apply_patch`, `shell`, `mcp_call`, `spawn_subagent`, `ask_user`) derive deterministic idempotency keys and replay cached successes.
- **Repo map & structured code tools**: `worker/repo-map.ts` builds an mtime-cached bounded prefix (paths/languages, package scripts, test files, exported symbols) with no external indexer; new canonical tools `git_status`, `git_diff` (read-only) and `apply_patch` (unified diff parser, exact/line-level matching, read-hash guard, atomic multi-file write + rollback, `dry_run`, idempotent replay). `edit` defaults to exact/line-level matching; indentation/anchored fuzzy matching requires `fuzzy: true` and returns a `fuzzy_used` flag plus visible `diff` preview.
- **Delivery completeness**: Collection publishing dedupes by `(source_run_id, content_hash)`; auto-publish covers up to 24 candidates; boards with null `entry_library_item_id` still emit `board_preview` via `config_json.source_run_id`; external adapter artifacts are published into the run's `delivery_group`; `finish.deliverable_paths` accepts up to 24 paths.
- **Docs & tests**: ADR-0024 added; `AGENTS.md`, `docs/02/03/04/09/16/17`, READMEs and test baselines updated. Canonical worker tool names are now aligned to `worker/builtin-tools.ts` (`read`, `write`, `edit`, `apply_patch`, `git_status`, `git_diff`, `glob`, `grep`, `shell`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `spawn_subagent`, `update_plan`, `ask_user`, `finish`); optional LSP diagnostics remain explicitly not wired. New `wave3-coding-loop.test.ts` (10 tests) covers fuzzy gating, git/patch dry-run/rollback/replay, repo map mtime refresh, read-hash/loop/idempotency persistence, tool transcript injection, sandbox checks, fixture-repo repair across one reopen, fail-closed/advisory semantics, 10-deliverable dedupe, board-without-library-item and external artifacts. Server suite now 17 files / 91 tests.

### Added — Architecture Reform Wave 2: Plans, Worker Identity, Delivery Groups & `请示` Detail
- **Migration `0006_plan_and_delivery.sql`** (`docs/schemas/0006_plan_and_delivery.sql`): `run_plan_steps` checklist table; `runs.worker_id`, `worker_label`, `worker_role`, `plan_version`, `acceptance_status`; `run_steps.plan_step_id`, `worker_id`, `tool_name`, `approval_state`, `output_ref`.
- **Plan state machine (`db/plan-store.ts`)**: worker `update_plan({ steps?, advance_to?, complete_current? })` proposes/advances steps while Orchestrator-owned transitions finalize them on completion/cancel/failure (awaiting-approval running steps project as `blocked`). Evidence rows link to their plan step.
- **Worker attribution**: root tasks, delegated tasks, scheduled runs, and subagents carry `worker_id` / `worker_label` / `worker_role`; `/api/runs` and `/api/runs/:id` include WATCH projection (`watch/plan-projection.ts`) with plan progress, evidence, worker groups, and legacy `has_plan: false` fallback.
- **Delivery groups**: durable run replies carry one `delivery_group` content block across the run tree (plus legacy `attachments` mirror): 1 full card; 2–3 independent cards in a two-column desktop grid / single-column mobile; 4+ shows the first three plus `还有 N 份 · 查看全部` overlay; items grouped by worker label. Direct Turn and durable replies share the `content_blocks` contract.
- **Footprint UI**: detail dialog renders the plan checklist with statuses, acceptance criterion, expandable evidence records, and per-worker groups; old runs without a plan fall back to `执行记录`.
- **`请示` detail**: `GET /api/requests/:id` returns clean detail for approvals, structured/legacy cards, and pending personality proposals; `/api/requests` now includes proposals. Every ledger row opens `RequestDetailDialog` (question/options/answers, decided time, expiry, approval scope/risk, linked task, proposal diff with approve/keep actions). Decided/expired slips leave the message stream; records persist in the ledger.
- **Desktop message actions**: custom right-click menu removed on desktop so native browser context menu (and cross-bubble selection copy) works; fine-pointer bubbles reveal a hover copy/reply bar that hides during text selection and shows on keyboard focus; touch/pen long-press menu remains.
- **Tests**: new `wave2-plan-delivery.test.ts` (5 tests) covers plan transitions/projection/blocked/legacy fallback, `update_plan` tool, 3-file and 10-file `delivery_group` blocks, and requests ledger/detail. Web suite extended to 18 tests for delivery-group folding/overlay/worker groups, plan checklist + evidence + legacy fallback, and request detail/proposal actions. Server suite now 16 files / 81 tests.

### Added — Architecture Reform Wave 1: One Agent Core, `delegate_worker`, Inline Memory & Post-Turn Validator
- **One Agent Core (`interaction/agent-core.ts`)**: the conversational Turn now shares the exact identity/memory prefix, desk snapshot, and tool registry with Tasks; the model sees `AILORA_SELF_KNOWLEDGE_CONTRACT`, proactive contact preferences, and recent history through one loader.
- **Turn tool profile (`interaction/tool-metadata.ts`)**: every conversation tool declares execution/read-only/risk/scope/idempotency metadata. Turns register only the `conversation` profile — no `write`, `edit`, `shell`, or external-send tools. Memory edits (`inline_memory`) and read-only/control tools never fabricate a Run.
- **`delegate_worker` replaces `dispatch_worker`**: one self-contained brief (`goal`, `constraints`, `acceptance_criteria`, `deliverables`, `context_refs`, `worker_profile`, optional `parent_run_id`) creates exactly one durable Task, with nesting depth capped at 2 and deterministic per-turn idempotency. Titles are derived from the goal instead of a separate `title` field.
- **Semantic L0 removed**: `HybridRouter` (`isDocumentIntent`, SOP phrase matching, L2 planner) is deleted from the turn path. Only explicit control fast paths remain deterministic: `/spark` (capture), `/stop` (cancel active work), and `/run <intent>` (explicit durable task). `AILORA_LEGACY_SEMANTIC_ROUTER=1` keeps a one-release rollback path (`legacy-semantic-router.ts`, scheduled for removal in Wave 3).
- **Post-turn claim validator (`interaction/turn-validator.ts`)**: completion claims without matching successful tool evidence are rejected, repaired once with a corrective generation, then replaced by an honest not-done reply. Corrected replies stream as `chat.delta` frames with `replace: true`; `ResumableStreamAssembler` rewrites the bubble instead of appending.
- **Inline memory whitelist**: `update_preference` manages sections of `memory/PROACTIVE_PREFERENCES.md` with audit + diff; `propose_personality_edit` stores a pending `IDENTITY.md`/`SOUL.md` proposal with a readable diff and applies it only via the authenticated out-of-band `POST /api/identity/proposals/:id/decide` endpoint (stale-base protection included).
- **Migration `0005_agent_core.sql`** (`docs/schemas/0005_agent_core.sql`): `personality_proposals` and `run_steers` (durable steering inbox scaffold; router signals remain the active transport until Wave 2).
- **`/spark` copy fixed**: Sparks are acknowledged as notes kept for memory consolidation, not as Watch goals.
- **Tests**: new `agent-core.test.ts` (9 tests) covers three-Markdown delegation, unbacked-claim rejection/fallback, plain-chat zero-Run, preference update, personality proposal + out-of-band approval, `/spark` `/run` `/stop` controls, tool-profile filtering, and validator units. Server suite now 15 files / 76 tests.

### Added — Architecture Reform Wave 0: One Agent Core, Attention Gate & Browser Matrix (docs only)
- **ADR-0021 · One Agent Core / Turn-Task**: replaces the semantic L0 specialist split with one Agent Core over a shared context/plan/tool registry; adds Turn/Task execution contracts, a thin `TurnCoordinator`, `delegate_worker`, the `inline_memory` whitelist, a post-turn action validator, and the conversation ledger / turn lane / task registry / steering inbox. `请示` becomes the durable user-decision ledger for approvals and question/select/form cards.
- **ADR-0022 · Attention Gate, Handoff & Steward Lifecycles**: the main agent revalidates and decides delivery; Attention applies focus/quiet/budget/dedupe policy; Steward owns memory, skills, hygiene, and controlled evolution. Adds the Handoff Envelope, memory v2 (`IDENTITY/SOUL/USER/MEMORY`, daily notes, people/groups, `PROACTIVE_PREFERENCES.md`, `ALIGNMENT.md`), the immutable main chat, Day-0 full reset, and the 30-day recycle-bin reminder.
- **ADR-0023 · Browser Matrix**: Playwright Chromium as the managed primary, Chrome/Edge MV3 side-panel extension, mobile remote viewer + on-device WebView, WSL extension bridge, live session cards, mobile-only `浏览`, and takeover/CAPTCHA/purchase/download/429 security rules.
- **Target-only glossary terms**: `交付组`, `计划 / 步骤`, `活会话卡片`, `浏览`, `关于你` are reserved in `docs/16` and explicitly marked as not shipped.
- **`scripts/check-adr-index.mjs`** (`pnpm check:adr`): fails when an ADR file is missing from `ADR-INDEX.md`, an index link is dangling, or ids collide; wired into `pnpm verify`.
- No runtime behavior changes in Wave 0. `docs/17` now carries an “Accepted target, not shipped” table, and `docs/09` maps Waves 1–5; the shipped five-layer runtime, three-file memory, and in-process browser remain authoritative until each wave passes its gates.

### Changed — Documentation Onboarding Truth Pass
- Added `docs/00-START-HERE.md` (first-hour reading order, concept/code map, gates), `docs/16-product-glossary.md` (authoritative names + forbidden legacy labels), and `docs/17-implementation-status.md` (shipped/partial/planned ledger with the coding-toolchain gap analysis).
- Corrected overclaims in architecture, data, security, performance, operations, and lifecycle docs: encrypted backups/recovery kit, `claims_vec`/Receipt Mode, MCP PKCE/elicitation, skill vetting, browser download quarantine, `/healthz` metrics, and the admin drain endpoint are now marked partial/planned.
- Added `P2-9 · Professional Coding Agent Loop` to `docs/09`: sandbox image unification, persistent tool transcript, acceptance/test loop, repo map, structured git/diff/patch, resume/idempotency, and complete deliverables.

### Added — Message Time Awareness & Read-Only Recall
- **Fixed local timestamps in model history**: every earlier user/Ailora turn is prefixed with `[YYYY-MM-DD HH:mm]` in the user's time zone, so Ailora can answer “when did I send that?” without UI timestamps or guessed times.
- **Quote provenance**: reply quotes resolve `message_id` against the durable `messages` ledger and carry `created_at` + `local_time` into the prompt.
- **`recall_messages` CHAT primitive**: read-only lookup by exact id, keyword, or time range, scoped to the current branch by default; never mutates or deletes history.
- **Compaction keeps time**: LLM and extractive thread summaries retain the covered range and per-turn UTC timestamps.

### Fixed
- **Collection trash restore preserves pin state**: soft-deleting a linked app no longer zeroes `pinned_to_rail`, so restoring a previously pinned app returns it to the ribbon.
- **Back-to-latest button** now tracks the real composer height via `--ailora-composer-height` instead of a hard-coded 78px offset.
- **Message context menu** anchors to the clicked bubble, highlights the target, dims the rest, closes on scroll, and no longer opens from mouse long-press (mouse drag selection across bubbles is left intact).

### Added — Trash, Worker Handoff, Skills, Composer Blocks & Deliverable Cards (`ADR-0019`)
- **30-day recycle bin** for Collection files and custom apps: `boards.deleted_at`, `GET /api/library/trash`, restore/permanent-delete/empty endpoints, and nightly purge in housekeeping.
- **UTF-8/UTF-16 stream hygiene** (`llm/text-hygiene.ts`) plus auto-linked dialogue URLs across all themes.
- **Structured Composer blocks** (`ComposerDock`): links, long snippets, files, media, and workspace citations stage as removable chips above an expandable writing area.
- **Inline deliverable cards**: finished runs attach clickable document/app previews (`.deliverable-doc-card`) instead of bare text.
- **Read-before-modify guards** in worker `write`/`edit` with stale-hash rejection, and `finish.deliverable_paths` publishing into the Collection.
- **On-demand `SKILL.md` catalog** (`worker/skill-catalog.ts`) and MCP `StreamableHTTP` runtime manager.
- **Five-layer runtime wiring**: `HybridRouter` + `ConcurrentRunPool`, `WatchObserver` completion reconciliation, quiet-hours/`[NO_REPLY]` handoff, and nightly Markdown projections.

### Changed — Documentation & Design Constitution Synced to Shipped Code
- Rewrote `AGENTS.md` §2 to the **five-layer + cross-cutting** model (11 boundary elements; `worker/` and `watch/` are first-class) and corrected the Direct Turn rule.
- Rewrote `docs/02`, `docs/06` (v9.0), `docs/09`, and `docs/12` to match the shipped top-center companion, `足迹` / `请示` / `性格`, `关注` / `收藏` / `应用`, and the six-tab settings surface.
- Recorded honest implementation status for `sqlite-vec` / Drizzle, encrypted backups, receipt mode, and the admin drain endpoint; removed fictional recovery-kit claims.
- Marked `ADR-0007` as superseded by `ADR-0017`; refreshed `docs/README`, `README.md`, `README.en.md`, and the historical prototype banner.

### Fixed
- Restored missing `mkdirSync` / `writeFileSync` imports in `worker.test.ts`.
- Aligned the reasoning-map textarea to exactly six 18px lines (`126px`) so no clipped half-line appears at the bottom.
- Verified mobile `390×844` bottom edge is pixel-clean (no stray glyph rows).

## [0.3.0] - 2026-12-12

### Added — Character-as-Mark, Loop Video Pipeline & Literary Landing Showcase (`ADR-0015`)
- **Brand & Companion Spec Alignment ([`ADR-0015`](docs/adr/0015-character-as-mark-and-video-companion.md))**: Unified app LOGO and default companion around a high-contrast monochrome sumi-ink **Character-as-Mark** emblem (`static` crisp frame at rest + opt-in **muted loop video** during active companionship).
- **Companion Media Importer**: Added automated EXIF-stripping + icon/video optimizer [`import-companion-media.mjs`](scripts/import-companion-media.mjs) for squircle marks, posters, and muted H.264 companion state loops.
- **Editorial Product Landing Showcase**: Added [`docs/ailora-landing.html`](docs/ailora-landing.html) featuring two-tone serif typography, bilingual EN/ZH & theme toggles, bare `1px` hairline window framing, and zero jargon or tag clouds.
- **Schema, Prototype & Asset Validation**: Extended [`character.schema.json`](docs/schemas/character.schema.json) (`video_companion_enabled`, `states`), upgraded [`ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) with video companion toggle support, and extended [`check-public-repo.mjs`](scripts/check-public-repo.mjs) / [`check-foundation.mjs`](scripts/check-foundation.mjs) for landing page and companion video size hygiene.

## [0.2.0] - 2026-12-12

### Added — Repository Governance, Visual Showcase & Runtime Hardening
- **Toolchain & Public-Repo Gate Suite**: Pinned Node `24.22.2` and pnpm `10.33.2` via [`mise.toml`](mise.toml), [`.nvmrc`](.nvmrc), and [`.npmrc`](.npmrc); added [`.architecture-baseline.json`](.architecture-baseline.json) and four zero-dependency ESM validation scripts ([`check-public-repo.mjs`](scripts/check-public-repo.mjs), [`check-public-history.mjs`](scripts/check-public-history.mjs), [`check-boundaries.mjs`](scripts/check-boundaries.mjs), [`check-foundation.mjs`](scripts/check-foundation.mjs)).
- **Apache-2.0 Legal & Design Constitutions**: Added [`LICENSING.md`](LICENSING.md), [`NOTICE.md`](NOTICE.md) (replacing legacy `NOTICE`), [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md), [`TRADEMARKS.md`](TRADEMARKS.md), portable [`DESIGN.md`](DESIGN.md), and Public Repository Rules inside [`CONTRIBUTING.md`](CONTRIBUTING.md).
- **Bilingual Entry & Documentation Cleanup**: Updated [`README.md`](README.md) and [`README.en.md`](README.en.md) with product-focused user copy while isolating engineering specifications in [`docs/README.md`](docs/README.md).
- **Resumable Streams, Local Voice & Supply Chain ([`ADR-0014`](docs/adr/0014-resumable-streams-local-voice-browser-quarantine-and-supply-chain.md) & [`ADR-INDEX.md`](docs/adr/ADR-INDEX.md))**: Added SQLite-backed resumable streams + explicit `/stop` endpoints + `SharedWorker` multi-tab sync, opt-in local voice stack (`Silero VAD + Moonshine / Whisper.cpp + Kokoro-82M`), `ailora-browser` ephemeral contexts & Download Quarantine pipeline, detached Ed25519 anti-rollback registry pattern, and [`.github/workflows/release.yml`](.github/workflows/release.yml) (Cosign OIDC + CycloneDX SBOM + SLSA Level 3).

### Changed
- **UI/UX v8.1 & 4 Paper-and-Ink Themes**: Extended [`packages/design-tokens/theme.tokens.json`](packages/design-tokens/theme.tokens.json) and [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) with four WCAG-AA themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate`) + `system`, View Transition cross-fades respecting `prefers-reduced-motion`, a 5-card Settings swatch gallery, and self-hosted `@fontsource-variable/*` typography definitions.
- **CI Hardening**: Upgraded [`.github/workflows/ci.yml`](.github/workflows/ci.yml) to full 40-char commit-SHA-pinned Node 24 actions (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`) executing public-repo, commit-history, boundary, and foundation gates.

## [0.1.0] - 2026-12-12

### Added — Foundation, Architecture, Security & UI/UX Specification
- **4-Plane Durable Architecture**: Formalized orthogonal boundaries (`interaction`, `orchestrator`, `capabilities`, `steward`) plus unbypassable cross-cutting enforcers (`approval`, `vault`), enforced statically via [`eslint.config.mjs`](eslint.config.mjs).
- **SQLite Source of Truth**: Complete WAL-mode DDL [`0001_initial.sql`](docs/schemas/0001_initial.sql) featuring `node:sqlite`, FTS5 (`messages_fts`, `claims_fts`), `sqlite-vec`, bi-temporal `claims` intervals (`valid_at` / `invalid_at`), `boards`, `identity_docs` (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`), fail-closed `approvals` constraints, and append-only `audit_logs` triggers.
- **5 Draft 2020-12 JSON Schemas**: [`character.schema.json`](docs/schemas/character.schema.json), [`mcp.schema.json`](docs/schemas/mcp.schema.json) (MCP 2025/2026 stateless HTTP, OAuth 2.1 PKCE + RFC 8707/9728, approval-gated elicitation), [`skill.schema.json`](docs/schemas/skill.schema.json) (least-privilege `allowed_tools` & vetting gate), [`sop.schema.json`](docs/schemas/sop.schema.json), and [`board.schema.json`](docs/schemas/board.schema.json) (`<iframe sandbox="allow-scripts">` `BoardBridge`).
- **Security & Operations Readiness**: `vault.enc` two-layer KEK/DEK cryptographic specification, post-DNS SSRF + socket-pinning defense, non-root distroless container templates (`deploy/docker/`), Caddy reverse proxy, Litestream v0.5+ backup template, [`14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md), and 15 deterministic [`evals/promptfooconfig.yaml`](evals/promptfooconfig.yaml) behavioral/security gates.
- **Open-Source Benchmarks & ADRs (`0001`–`0013`)**: Documented industry alignments and explicit rejections across Letta/MemGPT, Zep/Graphiti, LangGraph, DBOS/Restate, OpenClaw, OpenHands, MCP 2026, OWASP Agentic Top 10 2026, and CNCF OTel GenAI in [`15-landscape-and-architecture-benchmarks.md`](docs/15-landscape-and-architecture-benchmarks.md).
- **v8.0 Literary Companion UI/UX & 4-Platform Interactive Prototype**: Built [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) (`网页 / 桌面 / 手机 / 侧栏`) featuring cohesive literary serif craft, main-screen Living Desk Portrait, ephemeral auto-dismissing slips archived to `Ailora 的请求`, top Floating Studio Ribbon, asymmetric Open-Book Dual Wings, and bespoke Mobile ergonomics.
- **Public Repository Governance**: Established Apache-2.0 [`LICENSE`](LICENSE) & [`NOTICE.md`](NOTICE.md), [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), Dependabot, Issue Forms, PR template, `CODEOWNERS`, and least-privilege CI workflow.
