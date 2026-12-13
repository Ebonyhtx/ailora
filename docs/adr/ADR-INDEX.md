# Architecture Decision Records Index

All architectural decisions governing `Ebonyhtx/ailora`. Per [`CONTRIBUTING.md`](../../CONTRIBUTING.md), any change affecting plane boundaries, schemas, wire protocols, security gates, or top-level dependencies requires a new ADR here first.

| ID | Title | Domain | Status | Summary |
| :--- | :--- | :--- | :--- | :--- |
| [ADR-0001](0001-sqlite-and-node-sqlite.md) | SQLite (`node:sqlite` + `sqlite-vec`) as Sole Truth | Storage | Accepted | Built-in `node:sqlite` + `sqlite-vec` + FTS5 + Drizzle ORM; rejects Postgres, Qdrant, `better-sqlite3`. |
| [ADR-0002](0002-custom-model-client-over-litellm.md) | Embedded `ModelGateway` Over LiteLLM | Runtime | Accepted | Direct Vercel AI SDK Core (`ai`) inside core Brain with atomic `model_usage` ledger; rejects LiteLLM proxy. |
| [ADR-0003](0003-outbox-sync-over-crdt.md) | Client Outbox + Monotonic `event_log` Over CRDTs | Sync | Accepted | Server-authoritative SQLite `event_log` cursor sync + client IndexedDB/`expo-sqlite` Outbox; rejects CRDTs. |
| [ADR-0004](0004-shared-core-native-ui.md) | Shared Non-JSX Core + Platform-Native UI | UI Architecture | Accepted | Zero-JSX `packages/protocol` / `packages/core` / `design-tokens`; Vite PWA + Expo Uniwind + Tauri 2. |
| [ADR-0005](0005-brokered-sandbox-and-vault-egress.md) | Brokered Sandbox, Lazy Browser & Vault Egress | Security | Accepted | `sandbox-broker` isolation (`--network=none`), lazy Playwright CDP, zero `docker.sock` in core. |
| [ADR-0006](0006-connectivity-and-tls-model.md) | Tiered Zero-Config Connectivity & QR-Pinned LAN TLS | Networking | Accepted | Star topology via Caddy TLS, mDNS + QR-pinned local TLS, or `cloudflared`/Tailscale tunnel. |
| [ADR-0007](0007-four-plane-durable-kernel.md) | 4-Plane Durable Execution Kernel | Kernel | Accepted | Unidirectional Interaction → Orchestrator → Capabilities + async Steward + Approval/Vault enforcers. |
| [ADR-0008](0008-mcp-and-prefix-cache.md) | Pinned MCP Integration & Prefix-Cache Assembly | Runtime | Accepted | Sandboxed `@modelcontextprotocol/sdk` + immutable prompt-prefix composition for 80%+ cache hits. |
| [ADR-0009](0009-ailora-attention-ui-paradigm.md) | Quiet Folio & Open-Book Dual-Wing UI (v8.0) | UI/UX | Accepted | Literary cotton-paper dialogue, pure zero-avatar/zero-timestamp stream, Desk Portrait, ephemeral slips. |
| [ADR-0010](0010-cross-platform-ergonomics-and-auth.md) | Cross-Platform Ergonomics, HttpOnly Auth & Biometrics | Security / UX | Accepted | `HttpOnly; SameSite=Strict` Web cookies, Mobile hardware keystore + FaceID step-up, desktop Spotlight. |
| [ADR-0011](0011-broker-rpc-vault-crypto-and-db-invariants.md) | Broker RPC, Vault KEK/DEK & DB Invariants | Security | Accepted | Argon2id + AES-256-GCM 2-layer KEK/DEK envelope, SSRF socket pinning, trigger-enforced DB immutability. |
| [ADR-0012](0012-whisper-seeded-ux-boards-and-three-file-identity.md) | Whisper-Seeded Affordances, `画板` & 3-File Identity | UI/UX | Accepted | Composer prefill icons, sandboxed HTML Boards (`BoardBridge`), serene `IDENTITY`/`SOUL`/`MEMORY.md`. |
| [ADR-0013](0013-bitemporal-memory-mcp-oauth-skill-vetting-and-otel.md) | Bi-Temporal Memory, MCP OAuth, SKILL Vetting & OTel | Architecture | Accepted | Graphiti-style `valid_at`/`invalid_at` claims, MCP OAuth 2.1 + PKCE, vetted skills, redacted OTel GenAI. |
| [ADR-0014](0014-resumable-streams-local-voice-browser-quarantine-and-supply-chain.md) | Resumable Streams, Local Voice, Browser Quarantine & Supply Chain | Architecture | Accepted | Redis-free resumable streams + `SharedWorker`, Silero/Moonshine/Kokoro voice, Download Quarantine, Ed25519 index, Cosign/SLSA. |
| [ADR-0015](0015-character-as-mark-and-video-companion.md) | Character-as-Mark & Optional Loop Video | UI/UX / Brand | Accepted | Monochrome sumi-ink Character-as-Mark + static-first with optional muted loop video + literary landing restraint. |
| [ADR-0016](0016-gateway-protocols-compaction-and-board-kv.md) | Model Gateway Protocols, Append-Only Compaction, Workspace Tools & Board KV | Architecture | Accepted | Wire protocol matrix & provider caching, append-only `ThreadCompactor`, hash-guarded workspace tools via bridge, sandboxed Board KV/storage shim. |
| [ADR-0017](0017-unified-five-layer-runtime.md) | Unified Five-Layer Runtime, Hybrid Router, Peer Worker Runtime & Data-Driven Model Gateway | Architecture | Accepted | Context-isolated `CHAT`/`ROUTER`/`WORKER`/`WATCH`/`ATTENTION` layers, peer `WorkerAdapter`, data-driven CEL catalog, selective `.zip` backup, and isolated personal vault. |
