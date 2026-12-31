# 04 · Tech Stack & Dependency Discipline

> Migrated verbatim from the 2026-12-19 `AGENTS.md` split (C2 / ADR-0069). All rules remain mandatory; `AGENTS.md` is the compact index.

## 4. Tech Stack & Dependency Discipline

### 4.1 Locked Stack
- **Runtime**: TypeScript (strict ESM) on **Node.js 24 LTS / 26 Active LTS**.
- **Database**: Built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **FTS5** as the sole unified SQLite layer (ADR-0001 / ADR-0119; the short-lived `drizzle-orm/node-sqlite` dual-track from ADR-0115 is retired). **`sqlite-vec`** semantic recall remains *planned but not yet installed* (`docs/09` Phase 2); until then recall runs on FTS5 BM25 + salience fallback. Do not add an external DB or external vector store without an ADR.
- **Core Server Utilities & OS Sandbox (ADR-0115)**: **`@anthropic-ai/sandbox-runtime`** (kernel-level Linux `bubblewrap` + `socat` / macOS Seatbelt wrapper for zero-Docker `LocalWorkspaceExecClient` with honest fallback), **`fflate`** (ZIP archive framing behind strict zip-slip/symlink/bomb guards), **`croner`** (IANA timezone/DST cron evaluation), **`tldts`** (Mozilla Public Suffix List with private domains), **`standardwebhooks`** (Svix/Standard Webhooks HMAC-SHA256 verification), and **`email-addresses`** (RFC 5322 email header parsing).
- **HTTP/Realtime**: **`hono`** + `@hono/node-server` + `ws` (`@hono/node-ws`) + `streamSSE`, validated with **`zod`** at every boundary.
- **Model Gateway**: `apps/server/src/llm/` built over **`ai` (Vercel AI SDK Core)** + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible`. **`ModelGateway` is the sole write authority for `model_usage`** and owns the single immutable `ResolvedModelBinding`, provider-owned reasoning replay, and process-local request admission (ADR-0075/0076). Provider model fetches apply a two-phase timeout contract (default 300,000 ms response-header timeout for chat/reasoning and 60,000 ms for embeddings via `AILORA_LLM_RESPONSE_HEADER_TIMEOUT_MS`, plus a 300,000 ms pre-first-chunk idle timeout via `AILORA_LLM_STREAM_IDLE_TIMEOUT_MS` and a 120,000 ms post-first-chunk per-chunk stall timeout via `AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS`, all clamped 1,000–600,000 ms with optional provider/model overrides), clearing the header timer on header arrival and resetting the idle timer on every chunk so active streaming bodies are never cut off while mid-stream stalls terminate quickly and emit secret-free stage telemetry; timeout aborts classify as retryable `ERR_LLM_TIMEOUT` (ADR-0085/0087/0116).
- **Tool Standard**: **`@modelcontextprotocol/sdk`** supporting four transports behind `approval/`: direct stateful local `stdio` via host `McpStdioPool` (`shell: false`, sanitized env), DNS-pinned remote `StreamableHTTP` and `SSE`, and imported plugin `stdio_sandbox` via `sandbox-broker` (ADR-0093).
- **Browser Engine & AST Floor**: **`playwright-core`** driving native Google Chrome/Edge (with Linux on-demand `Xvfb` headed mode and in-process DNS-pinned SSRF proxy, ADR-0092/0104/0105) or optional remote `ailora-browser` CDP sidecar; **`acorn`** for Layer 0 static JS syntax parsing (ADR-0069).
- **Email Transport**: **`nodemailer`** (MIT-0 SMTP connector, ADR-0083) plus zero-dependency Resend and AgentMail HTTP transports over `OutboundHttpGuard` and Svix HMAC-SHA256 inbound webhook verification (ADR-0100).
- **Web Push Notifications (ADR-0120)**: **`web-push`** (MPL-2.0 RFC 8291 `aes128gcm` / RFC 8292 VAPID server library) behind DNS-pinned SSRF endpoint validation (`validatePushEndpoint`), Vault `'push'` namespace isolation (`cred://web_push_vapid_private`), strictly redacted lock-screen payloads, and `push_subscriptions` (`0008_web_push_subscriptions.sql`).
- **Local Voice Input (ADR-0095)**: Optional supervised local Python 3 sidecar (`apps/server/scripts/voice-sidecar.py`) powered by **`sherpa-onnx`** (Silero VAD + Paraformer-zh-streaming + SenseVoiceSmall, SHA-256 verified models, 10m idle unload, same-origin `AudioWorklet` over `/ws/voice`); zero silent cloud audio fallback.
- **Logging**: Structured JSON via `pino` with mandatory **secret-redaction serializer**.
- **Web UI (`apps/web`)**: Vite + React 19 + TypeScript + Tailwind CSS v4 + Base UI (`@base-ui/react`) + **`zustand`** (isolated hot streaming state) + **`@tanstack/react-query`** + **`wouter`** + **`react-markdown`** + **`remark-gfm`** + vendored MIT `lucide-animated` icon bridge + `lucide-react` + `recharts` + `qrcode` + Motion (`transform`/`opacity` only) + `@tanstack/react-virtual` + self-hosted `@fontsource-variable/*` fonts + Mobile-First PWA manifest/outbox + **`HttpOnly; Secure; SameSite=Strict` session cookies** (never `localStorage` bearer tokens) (ADR-0114).
- **Mobile (`apps/mobile`, v1.1)**: Expo CNG + **Uniwind** (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store` + `expo-local-authentication` (optional local device unlock only; high-risk approval step-up must be verified server-side via WebAuthn over HTTPS with a registered passkey—client biometric booleans are never trusted, ADR-0069).
- **Desktop (`apps/desktop`, v1.1)**: Tauri 2 wrapping `apps/web` build.
- **External Worker Runtime (ADR-0071)**: `services/ailora-runner` uses `ws` + `zod` and a minimal zero-new-dependency ACP JSON-RPC 2.0 stdio implementation (no official ACP SDK dependency); `WorkerRuntime` backends live in `server-worker`, outbound runner registry/routes in `server-orchestrator`/`server-interaction`, and A2A HTTP goes through `server-capabilities` `OutboundHttpGuard` (no direct `server-vault` import from `server-worker`).

### 4.2 Explicitly Forbidden Tech (Unless Approved via New ADR)
- **NO** LiteLLM proxy.
- **NO** Postgres, MongoDB, Redis, Temporal Server, or external vector DBs (Qdrant/Pinecone/Milvus).
- **NO** `better-sqlite3` (unless an ADR documents a blocking `node:sqlite` bug).
- **NO** PowerSync, ElectricSQL, Turso Sync, or full-document CRDTs (Automerge/Yjs).
- **NO** React Native Web shared JSX (`packages/protocol`, `packages/design-tokens`, and `packages/model-option-map` MUST contain **zero JSX** and zero DOM/RN UI imports; former `packages/core` lives in `apps/web/src/lib/core/`).
- **NO** `AsyncStorage` for outbox, messages, or device tokens.
- **NO** Firecracker in single-user default deployment.
- **NO** Litestream `age:` YAML encryption blocks (rejected by v0.5.1+).
- **NO** telemetry, analytics beacons, or silent cloud voice fallback.
