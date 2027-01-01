# Ailora Engineering Documentation (v10.0)

> **Status**: Authoritative Full-Lifecycle Architecture, Security & Literary Companion Design (2027-01-01 · ADR-0001..0123)  
> **Runtime**: Unified `AgentLoop` (`main` + async specialist subagents `research`/`worker`/`browser`/`email` + custom `workspace/agents/<slug>.md`, `MAX_SUBAGENT_DEPTH = 1`; clean-room `verifier` and multi-gate acceptance pipeline excised by ADR-0123) + 4-lane scheduling (`thread_inbox` async `202 Accepted`, interactive pool, zero-deferral reminders & reserved Cron pool, bounded Steward heartbeat) + persistent shared `<dataDir>/workspace/` over 11 import-bounded server elements (`config`, `db`, `llm`, `vault`, `approval`, `capabilities`, `worker`, `watch`, `orchestrator`, `steward`, `interaction`), shared protocol/design packages, and the outbound-only `ailora-runner`; runs both zero-Docker (`ailora` CLI / `deploy/install-vps.sh`, `LocalWorkspaceExecClient` + Linux `bwrap` OS sandbox, native Chrome + Xvfb, local `sherpa-onnx` voice sidecar) and Docker Compose; LLM execution resolves one immutable `ModelBinding` honoring 100% of user-selected model & `reasoning_effort` with provider-owned reasoning replay and process-local request admission (ADR-0075/0076/0089/0092/0095/0096/0123).  
> **Visual Explorers**: [`ailora-architecture-overview.html`](ailora-architecture-overview.html) for the architecture & ADR explorer; [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) is a **historical** UI explorer (labels superseded by `docs/06`).  
> **Governance & Design**: [`../AGENTS.md`](../AGENTS.md) for hard invariants and [`../DESIGN.md`](../DESIGN.md) for UI craft rules.

This directory (`docs/`) is the **sole authoritative engineering & product design specification** for Ailora. It covers the shipped unified runtime (SQLite DDL constraints, Vault KEK/DEK envelope, SSRF defense, Broker RPC / Linux `bwrap`, async `thread_inbox`, lazy browser, local opt-in voice, Ops Runbooks, Cosign/SLSA release signing, 24 offline runtime-contract eval gates via `evals/run-evals.mjs`) and the **「素笺案头 · 开卷双翼」** UI across **4 paper-and-ink themes** (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate`).

---

## Documentation Index

| File | Scope | Summary |
| :--- | :--- | :--- |
| [`00-START-HERE.md`](00-START-HERE.md) | **Onboarding Map** | First-hour reading order, concept map, code map, gates, and five survival rules |
| [`01-product-vision.md`](01-product-vision.md) | Vision & Design Philosophy | Mission (*"收住注意力，替你干活"*), 4 core tenets, anti-clone identity, boundaries |
| [`02-architecture.md`](02-architecture.md) | Unified Agent Runtime | Unified `AgentLoop`, 4-lane scheduling, async `thread_inbox`, shared workspace & 11 import-bounded server elements (ADR-0123) |
| [`03-protocols-and-contracts.md`](03-protocols-and-contracts.md) | Typed Contracts & Sync | Zod domain commands, converged 33-tool registry (`main` 19/20, 4 subagent templates), `thread_inbox`/`agent_messages`, HTTP/WSS stream |
| [`04-data-and-memory.md`](04-data-and-memory.md) | Data, Memory & Backups | SQLite single source of truth, claims, attention queue, dreaming, trash |
| [`schemas/`](schemas/) | JSON Schemas | Generated from `packages/protocol/src/manifests.ts` zod schemas via `scripts/generate-schemas.mjs` (`pnpm check:schemas` in `verify`) for `character`/`mcp`/`skill`/`board`; runtime validation stays zod-only. Live forward-only pure-LF migrations [`0001_baseline.sql`](../apps/server/src/db/migrations/0001_baseline.sql)–`0010_unified_agent_inbox_and_subagents.sql` in `apps/server/src/db/migrations/` (76 logical / 97 `sqlite_master` tables, ADR-0091–0123) are authoritative and verified by `migrate.ts` + `check-foundation.mjs` |
| [`05-tech-stack.md`](05-tech-stack.md) | Tech Stack & Monorepo | Node 24/26, `node:sqlite` + FTS5 (live, ADR-0119), `sqlite-vec` (planned), Hono, AI SDK v7, 4-transport MCP, local `sherpa-onnx` voice sidecar, native Chrome/Xvfb, PWA/Expo/Tauri |
| [`06-ui-ux-spec.md`](06-ui-ux-spec.md) | **Literary Companion UI/UX (v9.0)** | Top-center companion, 5-pill bookmark ribbon (`对话`/`关注`/`收藏`/`信箱`/`浏览`), 3-tab overlay panel (`足迹`/`请示`/`性格`), Cloud vs Local Chrome separation, Mailbox management, deliverable cards |
| [`07-security-and-self-mod.md`](07-security-and-self-mod.md) | Security & Evolution | Prompt-injection defense, surrogate egress, sandbox broker, safe declarative/skill evolution |
| [`08-networking-and-deployment.md`](08-networking-and-deployment.md) | Connectivity & Ops | Cloud/LAN/tunnel routing, QR mutual pairing, 2C/2G compose, drain/recovery |
| [`09-mvp-roadmap-and-testing.md`](09-mvp-roadmap-and-testing.md) | **Current State & Next Phases** | Shipped inventory, current test/E2E baseline, historical P2-1…P2-10 status with file anchors, acceptance gates |
| [`10-engineering-standards.md`](10-engineering-standards.md) | Engineering Discipline | TS strictness, boundary linting, `AiloraError` taxonomy, secret-redacting logs, CI gates |
| [`11-user-journeys-and-lifecycle.md`](11-user-journeys-and-lifecycle.md) | Lifecycle & Resilience | Day-0 onboarding, daily loop, offline outbox, degradation matrix, privacy exit |
| [`12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md) | Multi-Platform UX | Web (shipped) + Desktop/Mobile (v1.1), shortcuts, i18n |
| [`13-performance-and-efficiency.md`](13-performance-and-efficiency.md) | Efficiency & Budgets | 2C/2G RAM allocation, SQLite pragmas, compact vectors, CWV budgets |
| [`14-operations-and-runbooks.md`](14-operations-and-runbooks.md) | Ops & Runbooks | Production bootstrap, drain/upgrade, restore drill, incident playbooks |
| [`15-landscape-and-architecture-benchmarks.md`](15-landscape-and-architecture-benchmarks.md) | OSS Benchmarks | Lessons from Letta, Zep/Graphiti, LangGraph, DBOS, OpenClaw, OpenHands, MCP, AG-UI, local voice, Cosign/SLSA |
| [`16-product-glossary.md`](16-product-glossary.md) | **Product Glossary** | Authoritative names for 对话/约定/关注/足迹/收藏/信箱/浏览/请示/性格/应用/插件; forbidden legacy labels |
| [`17-implementation-status.md`](17-implementation-status.md) | **Shipped/Partial/Planned Ledger** | Honest runtime matrix, coding-toolchain assessment, and unshipped claims |
| [`18-ailora-self-handbook.md`](18-ailora-self-handbook.md) | **Versioned Self-Handbook** | Kernel operating handbook, generated `<self_manifest>`, presentation contract, recovery matrix, and maintenance gates |
| [`core/`](core/) | **AGENTS.md Topic Detail Index** | Verbatim normative detail for agent boundaries, 11 server elements, security/privacy, tech stack, UI/UX, and verification gates referenced by the compact root [`AGENTS.md`](../AGENTS.md) |
| [`19-frontend-refinement-plan.md`](19-frontend-refinement-plan.md) | **Frontend Refinement Plan (Completed)** | UI/UX, typography, icons, tokens, primitives, motion and performance audit + phased W0–W4 plan with acceptance gates; W0–W4 landed per ADR-0044 |
| [`20-external-workers.md`](20-external-workers.md) | **External Workers & Outbound Runner (ADR-0071)** | ACP/A2A runtime backends, outbound-only `ailora-runner`, pairing/revocation, permission checkpoints, artifact staging, backup re-pair and failure codes |
| [`ailora-landing.html`](ailora-landing.html) | Product Landing Showcase | Editorial literary landing with Character-as-Mark and ambient video loops |
| [`ailora-architecture-overview.html`](ailora-architecture-overview.html) | Visual Overview | Self-contained architecture explorer, security cards, filterable ADR table |
| [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) | Historical Prototype | Early 4-platform / 4-theme preview; labels superseded by `docs/06` |
| [`../evals/run-evals.mjs`](../evals/run-evals.mjs) | Runtime Contract Eval Baseline | 24 offline deterministic gates on real built modules + [`local-harness.mjs`](../evals/local-harness.mjs) (no external runner dependency) |
| [`deployment-vps-remote.md`](deployment-vps-remote.md) | Zero-Docker VPS Guide | 4C/8G Linux VPS systemd install (`deploy/install-vps.sh`), Tailscale Serve / Cloudflare Tunnel, native Chrome + Xvfb, local voice, `ailora pair` |
| [`../deploy/docker/Dockerfile.core`](../deploy/docker/Dockerfile.core) | Container Templates | Distroless core/broker + isolated sandbox images (Docker Compose path) |
| [`adr/ADR-INDEX.md`](adr/ADR-INDEX.md) | Decision Records | Indexed ADRs (`0001`–`0123`) |
