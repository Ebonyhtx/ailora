# 15 · Open-Source Landscape & Architectural Benchmarks

> **Document Status**: Authoritative v1.0 (2026-12-12)  
> **Purpose**: Document what Ailora deliberately adopts from 2025–2026 open-source agent ecosystems—and what complexity or risk Ailora rejects to stay calm, single-user-friendly, and 2C/2G lightweight.

---

## 1. Benchmark Comparison Matrix

| Reference Project / Standard | Defining Idea (2025–2026) | What Ailora Adopts | What Ailora Rejects & Why |
| :--- | :--- | :--- | :--- |
| **Letta (MemGPT)** | Agent-as-OS (`Core` pinned vs `Archival` recall) + **Sleep-Time Compute** idle consolidation | Cacheable Core prefix (~4k tokens) + hybrid Archival recall + background idle `steward/` memory distillation & `SOUL.md` / `MEMORY.md` reconciliation | Exposing low-level memory rewrite tool chatter to the user in main chat (`AGENTS.md` Sec 5) |
| **Zep / Graphiti** | **Bi-temporal knowledge graph** (`valid_at` / `invalid_at` + non-destructive invalidation) | `claims.valid_at` / `invalid_at` + `supersedes_claim_id` + `claim_versions` inside SQLite ([`04-data-and-memory.md`](04-data-and-memory.md)) | Running a separate Neo4j graph DB container on 2C/2G hosts ([`ADR 0001`](adr/0001-sqlite-and-node-sqlite.md)) |
| **LangGraph + Checkpointers** | Step-level graph checkpoints (`interrupt()` / resume via `thread_id`) | SQLite `run_checkpoints` + out-of-band pause (`awaiting_approval`) & hardened `zod`-only deserialization ([`ADR 0013`](adr/0013-bitemporal-memory-mcp-oauth-skill-vetting-and-otel.md)) | Unvalidated metadata filter interpolation (`CVE-2025-67644`) or polymorphic deserialization (`CVE-2026-28277`) |
| **DBOS & Restate** | Crash-safe **Durable Execution** without external workflow servers | SQLite-embedded workflow engine, lease-locked scheduler, deterministic idempotency reservation before external side effects | Deploying an external Temporal cluster or Postgres dependency for personal self-hosting |
| **OpenClaw & `SKILL.md`** | Resident personal agent + Markdown `SKILL.md` extensibility with `allowed-tools` | Clean `SKILL.md` playbooks + static pre-install vetting gate + pinned SHA-256 + strict `allowed_tools` ([`skill.schema.json`](schemas/skill.schema.json)) | Blanket host shell execution or trusting unvetted community skill registries (ClawHub supply-chain lessons) |
| **OpenHands** | Isolated execution containers separated from control plane | Separate `sandbox-broker` enforcing `--network=none`, `--read-only`, `--cap-drop=ALL`, workspace-only bind mounts | Mounting `/var/run/docker.sock` inside the core agent process ([`ADR 0005`](adr/0005-brokered-sandbox-and-vault-egress.md)) |
| **MCP (2025-11 / 2026-07)** | Stateless Streamable HTTP, OAuth 2.1 + PKCE (`RFC 9728` / `8707`), server `elicitation` | Stateless Streamable HTTP preference, Vault-bound OAuth 2.1 resource indicators, `approval/`-gated elicitation ([`mcp.schema.json`](schemas/mcp.schema.json)) | Trusting server-reported `read_only_hint` to bypass Ailora risk policies, or letting raw OAuth tokens touch model context |
| **CNCF OTel GenAI (`v1.42+`)** | Standardized `gen_ai.*` trace spans across LLM, tool, workflow & MCP | Internal `otel-adapter.ts` mapper exporting redacted local structural telemetry (no prompt payloads by default) | Coupling dashboards directly to `Development`-stability attributes or leaking raw prompts/secrets (`LLM02`) |

---

## 2. Core Takeaways Embedded Into Ailora's Foundation

1. **Single-Process Simplicity Meets Distributed-Grade Durability**: Combining DBOS-style in-SQLite checkpointing, Restate-style pre-flight idempotency barriers, and Graphiti-style bi-temporal `claims` delivers multi-day reliability inside a single 250 MB distroless core container.
2. **Least-Agency & Host-Boundary Security (OWASP Agentic Top 10 2026)**: Capabilities execute behind out-of-band human approvals (`approval/`), host-side credential surrogates (`vault/vault.enc`), static `SKILL.md` allowlists (`skill.schema.json`), and `--network=none` sandboxes (`sandbox-broker`).
3. **Warm Humanistic Surface Over Silent Infrastructure**: Heavy engineering resilience lives strictly in Planes 1–4; users experience only calm cotton-paper dialogue, a living desk portrait, custom sandboxed `画板`, and 3 serene Markdown files.
