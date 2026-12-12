# AGENTS.md — Ailora Engineering Constitution

> **Status**: Mandatory for all human engineers and AI coding agents operating in `Ebonyhtx/ailora`.  
> Violation of any **Hard Invariant** below is a blocking defect; PRs breaking these rules MUST NOT be merged.

---

## 1. Documentation Precedence & Public/Private Boundary

1. **`docs/` and this `AGENTS.md` are the single authoritative public source of truth.**
2. **Public vs. Private Docs Separation**: Public repository docs live strictly in `docs/`. Internal ideation notes, design discussions, visual production prompts, and legacy exploration archives belong in `private-docs/` (gitignored, local-only, and enforced by `node scripts/check-public-repo.mjs`)—NEVER reference or commit `private-docs/` files, third-party inspiration origins, asset generation origins, or internal dev chatter inside tracked files.
3. **UI/UX Authority**: **Ailora's UI/UX architecture is governed exclusively by [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md)** (v8.0「素笺案头 · 开卷双翼」) and [`docs/12-cross-platform-ux-matrix.md`](docs/12-cross-platform-ux-matrix.md), previewed at [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html).
4. Any change to plane boundaries, wire contracts, DB schemas, security rules, or top-level dependencies MUST begin with an ADR in `docs/adr/`.

---

## 2. Hard Architectural Invariants (4-Plane + 2-Enforcer Kernel)

`apps/server` MUST enforce unidirectional/contract boundaries via `eslint-plugin-boundaries` (`eslint.config.mjs`) and TypeScript project references:

```text
  interaction (gateway + chat + capsule) ──► orchestrator (runs + scheduler + watchdog)
         ▲                                          │
         │                                          ▼
  steward (async memory + triage + gc)        capabilities (connectors + mcp + sandbox + browser)
         │                                          │
         └──────────────► Cross-cutting: approval (policy gate) + vault (secrets)
```

### Plane Rules
1. **Interaction Plane (`interaction/`: Gateway + Companion Chat)**:
   - Sole user-facing conversational voice. NEVER blocks on long-running work.
   - **Direct Turn (Fast Path)**: Simple Q&A, Thought Spark captures, and direct memory reads finish inline without creating `runs` or adding `轨迹` (Track) noise.
   - **Durable Handoff**: Long, multi-step, scheduled, or approval-gated requests spawn a Run in `orchestrator/` and yield immediately.
   - **Prefix-Stable Context Assembly**: Keep system persona, tool schemas, and pinned core memory as an immutable prefix to maximize LLM prompt caching.
   - MUST NOT import `capabilities/` sandbox drivers, MCP subprocess managers, Playwright internals, or raw `vault/` decryption APIs.
2. **Durable Orchestrator (`orchestrator/`)**:
   - Owns the SQLite-backed Run State Machine, SOP/DAG engine, bounded ReAct loop runner, persistent Cron/Interval Scheduler, step Checkpointer, and deterministic Watchdogs.
   - Every Run MUST enforce `max_rounds`, `max_cost_usd`, `timeout_ms`, and incident circuit breaker (`max_reopens = 3`).
   - Watchdogs are **strictly read-only** over `run_checkpoints`, `model_usage`, and workspace outputs—never mutating LLM prompts or contacting the user directly.
3. **Isolated Capabilities (`capabilities/`)**:
   - **Host Connectors** (Email, GitHub, HTTP/Fetch, Search) execute typed adapters gated by `approval/` and `vault/` egress.
   - **MCP Servers** (`@modelcontextprotocol/sdk`) run either pinned inside `sandbox-broker` (`StdioClientTransport`) or over stateless `StreamableHTTPClientTransport` through Host Egress (`OAuth 2.1 + PKCE S256 + RFC 8707`, `approval/`-gated elicitation)—never unconditionally trusted.
   - **Untrusted Compute** MUST execute via `sandbox-broker` (`--network=none`, `--read-only`, `--cap-drop=ALL`, workspace-only mount `tasks/<run-id>/`). `ailora-core` MUST NEVER mount `/var/run/docker.sock`.
   - **Playwright Browser (`ailora-browser`)** runs as an isolated CDP sidecar with **lazy startup + 5m idle shutdown**.
   - Every side-effecting capability step MUST accept and enforce a deterministic `idempotency_key`.
4. **Memory & Attention Steward (`steward/`)**:
   - Strictly background asynchronous worker (post-turn claim/spark extraction, nightly Dreaming consolidation, **Attention Triage scoring & anti-interruption budgeting**, nightly disk/cache GC).
   - NEVER acts as a second persona and NEVER sends unprompted messages directly to clients (outputs pass through Attention Triage respecting active **Focus Mode** → `interaction/`).
   - MUST isolate inferred reflections (`memory/reflections/*.md`, tagged `inferred`) from verified factual claims.

---

## 3. Security & Privacy Red Lines (Zero Exceptions)

1. **External Content Is Always Untrusted Data**:
   - Emails, scraped web pages, RSS feeds, notifications, and third-party files MUST enter prompts inside explicit untrusted delimiters with immutable `source_uri` provenance.
   - Any external content triggering a state-mutating action MUST pass through `approval/`.
2. **Out-of-Band Approval Gateway (`approval/`)**:
   - Agents propose capability requests; only `approval/` grants tuples `{ connector, destination, use_case, scope, expires_at, granted_by }`.
   - Decisions MUST originate from authenticated out-of-band endpoints (`POST /api/approvals/:id/decide`), NEVER parsed from chat text or tool outputs.
   - **Fail-closed**: Offline/unreachable clients or expired approvals suspend (`awaiting_approval`) or expire cleanly—never auto-approve.
   - Payments, purchases, irreversible deletes, and external messaging/email sends ALWAYS require explicit approval (payments are strictly `once` per-action; never `always`).
3. **Vault & Surrogate Isolation (`vault/`)**:
   - Raw secrets live ONLY in `vault/vault.enc` (AES-256-GCM + Argon2id), NEVER in `ailora.db`, `.md` files, logs, or sandbox env vars.
   - Models and sandboxes see only opaque surrogate handles (`cred://<alias>`).
   - Real credentials are injected solely at the trusted host-side Egress/Connector boundary after `approval/` checks pass.
4. **Immutable Core Protection**:
   - Runtime customization (`SKILL.md`, `character.json`, DTCG theme tokens, routines) may NEVER modify kernel code, protocol schemas, `approval/`, `vault/`, auth/pairing, or `audit_logs` (append-only); installed `SKILL.md` bundles MUST pass static vetting (`docs/schemas/skill.schema.json`) with pinned `sha256` and explicit `allowed_tools` (zero bare `*` wildcards).

---

## 4. Tech Stack & Dependency Discipline

### 4.1 Locked Stack
- **Runtime**: TypeScript (strict ESM) on **Node.js 24 LTS / 26 Active LTS**.
- **Database**: Built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **`sqlite-vec`** + **FTS5** + **`drizzle-orm/node-sqlite`**.
- **HTTP/Realtime**: **`hono`** + `@hono/node-server` + `ws` (`@hono/node-ws`) + `streamSSE`, validated with **`zod`** at every boundary.
- **Model Gateway**: `apps/server/src/llm/` built over **`ai` (Vercel AI SDK Core)** + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible`. **`ModelGateway` is the sole write authority for `model_usage`.**
- **Tool Standard**: **`@modelcontextprotocol/sdk`** for pinned MCP servers behind `sandbox-broker` + `approval/`.
- **Logging**: Structured JSON via `pino` with mandatory **secret-redaction serializer**.
- **Web UI (`apps/web`)**: Vite + React + TypeScript + Tailwind CSS v4 + shadcn/ui + Motion (`transform`/`opacity` only) + `streamdown` + `@tanstack/react-virtual` + `@tanstack/react-query` + `zustand` + PWA manifest/outbox + **`HttpOnly; Secure; SameSite=Strict` session cookies** (never `localStorage` bearer tokens).
- **Mobile (`apps/mobile`, v1.1)**: Expo CNG + **Uniwind** (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store` + `expo-local-authentication` (Biometric step-up on `risk_tier = 'high'`).
- **Desktop (`apps/desktop`, v1.1)**: Tauri 2 wrapping `apps/web` build.

### 4.2 Explicitly Forbidden Tech (Unless Approved via New ADR)
- **NO** LiteLLM proxy.
- **NO** Postgres, MongoDB, Redis, Temporal Server, or external vector DBs (Qdrant/Pinecone/Milvus).
- **NO** `better-sqlite3` (unless an ADR documents a blocking `node:sqlite` bug).
- **NO** PowerSync, ElectricSQL, Turso Sync, or full-document CRDTs (Automerge/Yjs).
- **NO** React Native Web shared JSX (`packages/core`, `packages/protocol`, and `packages/design-tokens` MUST contain **zero JSX** and zero DOM/RN UI imports).
- **NO** `AsyncStorage` for outbox, messages, or device tokens.
- **NO** Firecracker in single-user default deployment.
- **NO** Litestream `age:` YAML encryption blocks (rejected by v0.5.1+).
- **NO** telemetry, analytics beacons, or silent cloud voice fallback.

---

## 5. Ailora UI/UX & Engineering Quality Guardrails

1. **Pure Literary Chat, Main-Screen Living Portrait & Ephemeral Slips**: `#chatScroll` shows **ONLY** clean serif conversation bubbles (**zero avatars in bubbles, zero bubble copy buttons, zero per-message timestamps**) + vermilion seal-chop chapter stamp; interactive single-select, multi-select, theme, and approval slips **smoothly dismiss upon decision or expiry** (archiving approvals/expired entries into **`Ailora 的请求`** ledger inside Left Companion Folio) so dialogue immersion never breaks. On wide Web/Desktop, show the framed **Living Desk Portrait (`#deskPortrait`)** in the quiet left desk margin (and framed `36px` header portrait on compact/Mobile viewports). Keep Whisper-Seeded icons (portrait edit-pen → `"把虚拟形象改成 "`; Ribbon `＋` → `"帮我加一个画板，用来 "`), and NEVER expose backend jargon (`Fast Path`, `Outbox`, `Prompt Cache`, `SQLite`, `Durable Run`), raw claim rows, cluttered multi-column side rails, or inline avatar grids.
2. **3-File Identity & Local-First Voice Guardrail**: Backend `steward/` reconciles all memories silently and presents ONLY `IDENTITY.md`, `SOUL.md` (with prose user impression), and `MEMORY.md` inside the Left Companion Folio; stream granularity (`思考过程 / 工具调用 / 执行细节`) stays hidden by default unless requested; Voice MUST remain **local-first / explicit opt-in with zero silent cloud audio fallback**.
3. **Asymmetric Open-Book Dual Wings, Bespoke Mobile & Sandboxed Boards (`千人千面`)**: Use Top Floating Studio Ribbon (`对话` + `旁聊` popover / `惦记` / `Ailora 的家` / peer-level custom `画板` icons / `＋`) + Top-Right (`开卷对照` / `搜索` / `设置`) + mutually exclusive GPU-slid Dual Wings: **Left Companion Folio** (`Ailora` portrait [`idle`/`listening`/`working`/`wait`/`quiet`/`done`] + `足迹` [`Ailora 要做的事` and live spinning active steps in modal] + `Ailora 的请求` ledger + 3-file `身份`) & **Right Open-Book Spread** (`惦记` / `文档` / `画板` + `引用到对话`); Mobile adapts cleanly with zero-tab-bar Home, framed header portrait, half/tall Bottom Companion Sheets (scroll-cleared bottom padding + horizontal Folio header + labeled tabs), grouped right-slide `书案目录`, and `‹` sub-page back navigation; custom HTML `画板` run strictly inside null-origin `<iframe sandbox="allow-scripts">` via Zod-validated `BoardBridge`.
4. **Cotton Paper Craft & GPU Motion ([`DESIGN.md`](DESIGN.md))**: Four paper-and-ink DTCG themes (`cotton-paper`, `celadon-mist`, `midnight-study`, `ink-slate` + `system`) with self-hosted `@fontsource-variable/*` typography, borderless tonal layering, organic paper grain (`2.6%–3.2%`), `>= 44×44px` hit targets, and `transform`/`opacity`-only motion (`150ms / 300ms / 480ms`, `linear()` spring with fallback, ambient loops & View Transitions gated by `@media (prefers-reduced-motion: no-preference)`).
5. **Memory Honesty**: UI must clearly state `"删掉一段对话，不会抹掉我记住的事"` (or `"删除对话 ≠ 删除记忆"`) and surface exact original quotes on demand.
6. **TypeScript Strictness**: `"strict": true`, `"noUncheckedIndexedAccess": true`, `"exactOptionalPropertyTypes": true`, zero unjustified `any`, zero unhandled promise rejections.
7. **SQLite Atomicity**: Forward-only immutable SQL migrations; all multi-table mutations (including `event_log` emission) MUST execute inside `BEGIN IMMEDIATE ... COMMIT`.
8. **Mandatory Verification Gates** (every PR / release):
   - `node scripts/check-public-repo.mjs`, `node scripts/check-boundaries.mjs`, and `node scripts/check-foundation.mjs` pass cleanly (plus `pnpm typecheck`, `pnpm lint` with `eslint-plugin-boundaries`, and `pnpm test` once `apps/` packages are scaffolded).
   - Promptfoo deterministic golden eval suite passes before changing default prompts/routing/models.
