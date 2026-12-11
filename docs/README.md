# Ailora Engineering Documentation (v8.0 Authoritative)

> **Status**: Authoritative Full-Lifecycle Architecture, Security & Literary Companion Design (`v8.0`, 2026-12-12)  
> **Interactive Prototype**: Open [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) directly in a browser to explore all 4 platform adaptations.  
> **Project Rules**: See [`../AGENTS.md`](../AGENTS.md) for hard architectural invariants and coding constraints.

This directory (`docs/`) is the **sole authoritative engineering & product design specification** for Ailora. v8.0 unifies deep backend invariants (SQLite DDL constraints, Vault KEK/DEK envelope, SSRF defense, Broker RPC, Ops Runbooks, Promptfoo evals) with Ailora's **「素笺案头 · 开卷双翼」** UI (immersive zero-avatar/zero-timestamp serif dialogue, ephemeral auto-dismissing interactive slips → `Ailora 的请求` ledger, main-screen Living Desk Portrait, bespoke Mobile ergonomics, Top Floating Studio Ribbon, custom `画板`, 3-file `IDENTITY/SOUL/MEMORY.md`, Right Open-Book Spread, and live `足迹` steps).

---

## Documentation Index

| File | Scope | Summary |
| :--- | :--- | :--- |
| [`01-product-vision.md`](01-product-vision.md) | Vision & Design Philosophy | Mission (*"收住注意力，替你干活"*), 4 Core Tenets, Anti-Clone Identity, Boundaries |
| [`02-architecture.md`](02-architecture.md) | 4-Plane Durable Kernel | `Interaction` + `Orchestrator` + `Capabilities` (with MCP) + `Steward` + `Approval`/`Vault` |
| [`03-protocols-and-contracts.md`](03-protocols-and-contracts.md) | Typed Contracts & Sync | Zod Domain Commands, Run State Machine, HTTP/WSS Stream, `event_log` + Outbox |
| [`04-data-and-memory.md`](04-data-and-memory.md) | Data, Memory & Backups | SQLite Single Source of Truth, Sparks & Attention Queue, Dreaming, Litestream v0.5+ |
| [`schemas/0001_initial.sql`](schemas/0001_initial.sql) | Concrete SQLite DDL & Schemas | SQLite DDL (`claims` bi-temporal intervals, `boards`, `identity_docs`, append-only `audit_logs`, `approvals` constraints) + [`character`](schemas/character.schema.json) / [`mcp`](schemas/mcp.schema.json) / [`skill`](schemas/skill.schema.json) / [`sop`](schemas/sop.schema.json) / [`board`](schemas/board.schema.json) JSON Schemas |
| [`05-tech-stack.md`](05-tech-stack.md) | Tech Stack & Monorepo | Node 24/26 + `node:sqlite` + `sqlite-vec` + Drizzle + Hono + AI SDK + MCP + PWA/Expo/Tauri |
| [`06-ui-ux-spec.md`](06-ui-ux-spec.md) | **Literary Companion UI/UX (v8.0)** | `素笺案头 · 开卷双翼`, Serif Prose, Desk Portrait, Ephemeral Slips & Mobile Adaptation |
| [`07-security-and-self-mod.md`](07-security-and-self-mod.md) | Security & Evolution | Prompt Injection Defense, Surrogate Egress, Sandbox Broker, Safe Declarative/Skill Evolution |
| [`08-networking-and-deployment.md`](08-networking-and-deployment.md) | Connectivity & Ops | Cloud/LAN/Tunnel Routing, QR Mutual Pairing, 2C/2G Compose, Drain/Recovery |
| [`09-mvp-roadmap-and-testing.md`](09-mvp-roadmap-and-testing.md) | Roadmap & Acceptance | MVP (v1.0) / v1.1 / v1.2 Scope, Acceptance Gates, Eval Suite & Monthly Drills |
| [`10-engineering-standards.md`](10-engineering-standards.md) | Engineering Discipline | TS Strictness, Boundary Linting, `AiloraError` Taxonomy, Secret-Redacting Logs, CI Gates |
| [`11-user-journeys-and-lifecycle.md`](11-user-journeys-and-lifecycle.md) | Lifecycle & Resilience | Day-0 Onboarding, Daily Loop, Offline Outbox, Degradation Matrix & Privacy Exit |
| [`12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md) | Multi-Platform UX | Web Browser / Desktop Tauri / Mobile Expo / Compact Web Adaptation, Shortcuts & i18n |
| [`13-performance-and-efficiency.md`](13-performance-and-efficiency.md) | Efficiency & Budgets | 2C/2G RAM Allocation, SQLite Pragmas, Compact 768d Vectors & CWV Budgets |
| [`14-operations-and-runbooks.md`](14-operations-and-runbooks.md) | Ops & Runbooks | Production Bootstrap, Drain/Upgrade Procedure, Restore Drill & Incident Playbooks |
| [`15-landscape-and-architecture-benchmarks.md`](15-landscape-and-architecture-benchmarks.md) | OSS Benchmarks | Architecture & Security Lessons from Letta, Zep/Graphiti, LangGraph, DBOS, OpenClaw, OpenHands, MCP 2026 & OTel |
| [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html) | Interactive Prototype | Self-contained 4-platform live UI/UX preview sharing one reactive state |
| [`../evals/promptfooconfig.yaml`](../evals/promptfooconfig.yaml) | Golden Eval Baseline | 15 deterministic Promptfoo behavioral & security red-team gates |
| [`../deploy/docker/Dockerfile.core`](../deploy/docker/Dockerfile.core) | Container Templates | Production distroless Core / Broker & `--network=none` Sandbox Dockerfiles |
| [`adr/`](adr/0001-sqlite-and-node-sqlite.md) | Decision Records | 13 ADRs capturing architectural, security, crypto, broker RPC, Boards, UI/UX & benchmark choices (`0001`–`0013`) |

---

## Relationship to Legacy Archive (`ailora-docs/`)

- `ailora-docs/Ailora docs/` preserves the early **v1.0 ideation archive** and is fully superseded by `docs/` (v4.0).
- [`ailora-docs/ailora-ui-v1-yuan-xing.html`](../ailora-docs/ailora-ui-v1-yuan-xing.html) remains solely as an early historical baseline; **the authoritative multi-platform prototype is [`prototype/ailora-ui-v4-preview.html`](prototype/ailora-ui-v4-preview.html)**.
