# Changelog

All notable changes to **Ailora** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
