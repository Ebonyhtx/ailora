# Changelog

All notable changes to **Ailora** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-12

### Added — Foundation, Architecture, Security & UI/UX Specification
- **4-Plane Durable Architecture**: Formalized orthogonal boundaries (`interaction`, `orchestrator`, `capabilities`, `steward`) plus unbypassable cross-cutting enforcers (`approval`, `vault`), enforced statically via [`eslint.config.mjs`](eslint.config.mjs).
- **SQLite Source of Truth**: Complete WAL-mode DDL [`0001_initial.sql`](docs/schemas/0001_initial.sql) featuring `node:sqlite`, FTS5 (`messages_fts`, `claims_fts`), `sqlite-vec`, bi-temporal `claims` intervals (`valid_at` / `invalid_at`), `boards`, `identity_docs` (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`), fail-closed `approvals` constraints, and append-only `audit_logs` triggers.
- **5 Draft 2020-12 JSON Schemas**: [`character.schema.json`](docs/schemas/character.schema.json), [`mcp.schema.json`](docs/schemas/mcp.schema.json) (MCP 2025/2026 stateless HTTP, OAuth 2.1 PKCE + RFC 8707/9728, approval-gated elicitation), [`skill.schema.json`](docs/schemas/skill.schema.json) (least-privilege `allowed_tools` & vetting gate), [`sop.schema.json`](docs/schemas/sop.schema.json), and [`board.schema.json`](docs/schemas/board.schema.json) (`<iframe sandbox="allow-scripts">` `BoardBridge`).
- **Security & Operations Readiness**: `vault.enc` two-layer KEK/DEK cryptographic specification, post-DNS SSRF + socket-pinning defense, non-root distroless container templates (`deploy/docker/`), Caddy reverse proxy, Litestream v0.5+ backup template, [`14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md), and 15 deterministic [`evals/promptfooconfig.yaml`](evals/promptfooconfig.yaml) behavioral/security gates.
- **Open-Source Benchmarks & ADRs (`0001`–`0013`)**: Documented industry alignments and explicit rejections across Letta/MemGPT, Zep/Graphiti, LangGraph, DBOS/Restate, OpenClaw, OpenHands, MCP 2026, OWASP Agentic Top 10 2026, and CNCF OTel GenAI in [`15-landscape-and-architecture-benchmarks.md`](docs/15-landscape-and-architecture-benchmarks.md).
- **v8.0 Literary Companion UI/UX & 4-Platform Interactive Prototype**: Built [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html) (`网页 / 桌面 / 手机 / 侧栏`) featuring cohesive literary serif craft, main-screen Living Desk Portrait, ephemeral auto-dismissing slips archived to `Ailora 的请求`, top Floating Studio Ribbon, asymmetric Open-Book Dual Wings, and bespoke Mobile ergonomics.
- **Public Repository Governance**: Established Apache-2.0 [`LICENSE`](LICENSE) & [`NOTICE`](NOTICE), [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), Dependabot, Issue Forms, PR template, `CODEOWNERS`, and least-privilege CI workflow.
