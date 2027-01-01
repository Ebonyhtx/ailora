# 05 · Tech Stack Decisions & Monorepo Specification

> **Document Status**: Authoritative v4.3 (2027-01-01 · ADR-0001..0123)  
> **Baseline Target**: Responsive 24/7 operation on a **2 vCPU / 2 GB RAM** Docker host or **4 vCPU / 8 GB RAM** zero-Docker VPS (`deploy/install-vps.sh`, with native Chrome + Xvfb + optional local voice); cold-ready in `<30s` (see [`docs/13-performance-and-efficiency.md`](13-performance-and-efficiency.md)).

---

## 1. Locked Technology Stack

| Layer / Concern | Selected Stack | Rejected Alternatives | Why Optimal for Ailora |
| :--- | :--- | :--- | :--- |
| **Runtime & Language** | **Node.js 24 LTS / 26 Active LTS**, strict ESM TypeScript | Python core, Bun | Native `node:sqlite`, single language across Brain + Web + Mobile, rich AI/MCP/Playwright ecosystem |
| **Database & Vectors** | Built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **FTS5** (sole unified layer, ADR-0001 / ADR-0119); **`sqlite-vec`** planned (`docs/09` P2-4) | `better-sqlite3` (`node-gyp` breakage), `drizzle-orm` dual-track (retired by ADR-0119), Postgres, Qdrant/Pinecone | Zero C++ compiler toolchain for core SQLite; single portable file with BM25 search today, hybrid vector recall once P2-4 lands |
| **HTTP, WS & Validation** | **Hono** (`@hono/node-server`) + **`ws`** (`@hono/node-ws`) + `streamSSE` + built-in RFC 9110 Brotli/Gzip (`http-compression.ts`, ADR-0097) + **`zod`** + **`pino`** | NestJS, Express | Minimal RAM footprint, clean SSE/WS streaming, 1-RTT WAN bootstrap, end-to-end Zod type safety, redacted JSON logs |
| **Model Gateway** | **`ai` (Vercel AI SDK Core)** + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible` + **`nodemailer`** (SMTP) + zero-dep Resend/AgentMail HTTP transports | **LiteLLM** (CVE history & Python bloat), custom raw SSE parsers | Zero external proxy attack surface; single `ResolvedModelBinding` + AIMD request admission + two-phase 300s timeouts + sole `model_usage` ledger (ADR-0075/0076/0087/0089) |
| **Tool Protocol** | **`@modelcontextprotocol/sdk`** supporting 4 transports behind `approval/`: direct stateful local **`stdio`** (`StdioClientTransport` via host `McpStdioPool`, user-confirmed, `shell: false`, sanitized env), DNS-pinned **`StreamableHTTP`** & **`SSE`** (`SSEClientTransport`), and plugin **`stdio_sandbox`** via `sandbox-broker` (ADR-0093) | Proprietary plugin RPC from scratch | Instant compatibility with both local and remote MCP servers under structural 3-tier `PermissionEngine` & `mcp_tool` grants |
| **Monorepo** | **`pnpm` workspaces + Turborepo** | Nx, Lerna | Strict workspace isolation, fast deterministic caching |
| **Web UI & PWA (MVP)** | **Vite + React 19 + TypeScript + Tailwind CSS v4 + Base UI (`@base-ui/react`) + vendored MIT `lucide-animated` + `lucide-react` + `recharts` + `qrcode` + Motion + `@tanstack/react-virtual` + self-hosted `@fontsource-variable/*` fonts + PWA Manifest/SW** (`HttpOnly` cookie session; DTCG theme CSS generated from `packages/design-tokens`; build-time inlined `theme-init.js` per ADR-0097) | Next.js SSR, React Native Web shared JSX, `localStorage` bearer tokens | Small initial bundle (`<=480 KiB` / 491,520 B gzip budget enforced by `pnpm audit:ui --strict` per ADR-0073), XSS-resistant cookies, IndexedDB Outbox + installable mobile PWA |
| **Mobile UI (v1.1)** | **Expo (CNG, SDK 56/57+) + Uniwind (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store` + `expo-local-authentication`** | React Native Web, NativeWind+Uniwind hybrid, `AsyncStorage`, `FlatList` | Native keyboard/gesture ergonomics, bottom-anchored `LegendList`, CSS-first Tailwind v4 via `Uniwind`; local device unlock only (high-risk approval step-up requires server-side WebAuthn assertion verification over HTTPS with a registered passkey—client biometric booleans are never trusted, ADR-0069) |
| **Desktop Shell (v1.1)** | **Tauri 2** wrapping `apps/web` Vite bundle + OS Tray Indicator | Electron (250MB+ installer bloat) | Tiny native footprint, OS tray attention badge, mandatory signed updates |
| **Browser Engine** | **`BrowserSessionManager` + `playwright-core`**: zero-Docker `LocalPlaywrightBrowserDriver` preferring native system Google Chrome/Edge (with Linux on-demand `Xvfb` headed mode, in-process DNS-pinned SSRF proxy, binary `ALBF` CDP screencast `/ws/browser/:id`, 5m idle reap) OR optional Docker `ailora-browser` CDP sidecar; strictly separated from Chrome/Edge MV3 companion extension v2.0.0 (`chrome.debugger` CDP 1.3 + `tabGroups` + Side Panel live chat, `extension.zip`, ADR-0092/0104–0110) | Keeping Chromium permanently warm; mixing local Chrome tabs into cloud canvas | 0 MB idle RAM, real native Chrome TLS/fingerprint, clean human takeover on cloud browser, seamless Side Panel assistance on local Chrome |
| **Compute Sandbox** | **Docker `sandbox-broker` + `ailora-sandbox`** (`--read-only`, `--cap-drop=ALL`, `--network=none` clean-room or SSRF-guarded `build` egress proxy, ADR-0088) **OR zero-Docker `LocalWorkspaceExecClient`** (`execution_mode: 'local_process'`, sanitized child env, isolated per-dataDir Go/Rust/Python caches, DNS-pinned SSRF proxy, ADR-0096); optional **gVisor (`runsc`)** in v1.1 | Mounting `/var/run/docker.sock` in core; Firecracker (requires KVM) | Zero root-socket leak into Brain; works seamlessly on both Docker hosts and zero-Docker personal servers/desktops |
| **Replication & Backup** | **Litestream v0.5+** sidecar (`S3 SSE`) + selective ZIP export wrapped in `ailora-enc-v1` (scrypt + AES-256-GCM) with Settings passphrase UI (ADR-0090); 24-word recovery kit planned | PowerSync, ElectricSQL, Automerge/Yjs CRDT, Litestream `age:` block | Native to single SQLite file; compatible with v0.5+ LTX format; passphrases stay out of the database/logs |
| **Typography & Tokens** | Self-hosted `@fontsource-variable/*` (**Newsreader**, **Noto Serif SC**, **Inter**, **JetBrains Mono**) + **W3C DTCG 2025.10** tokens (`DESIGN.md`) | Runtime Google Fonts CDN calls; hardcoded hex colors | Zero third-party font beacons; offline-first desktop/PWA parity & guaranteed CJK monospace fallback |
| **Local Voice (ASR Shipped; TTS v1.1)** | **Shipped ASR (ADR-0095/0098/0110)**: supervised local Python 3 **`sherpa-onnx`** sidecar (`apps/server/scripts/voice-sidecar.py`: **Silero VAD + Paraformer-zh-streaming + SenseVoiceSmall** + guarded Pass-3 LLM proofreading + adaptive hotwords, ~460 MB SHA-256 models, 10m idle unload, same-origin `AudioWorklet` over `/ws/voice`); **Kokoro-82M TTS** remains v1.1 planned | Silent cloud STT/TTS fallback; continuously loaded heavy models | Strict privacy (zero audio leaves user host; zero disk audio files; 0 MB idle RAM after 10m unload) |

---

## 2. Monorepo Package Architecture

> **Hard Boundary**: `packages/protocol`, `packages/design-tokens`, and `packages/model-option-map` MUST contain **zero JSX** and zero DOM or React Native UI imports; `@ailora/core` was merged into `apps/web/src/lib/core/` (single consumer, 2026-12-17).

```text
ailora/
├── packages/
│   ├── protocol/               # Zod schemas, Commands, HTTP/WSS frames, Error taxonomy
│   ├── design-tokens/          # W3C DTCG 2025.10 theme.tokens.json + contrast validator + compilers
│   └── model-option-map/       # Bundled provider/model catalog + cascading option map (NO JSX)
├── apps/
│   ├── server/                 # Single-Brain Core (ailora-core) & zero-Docker CLI (`src/cli.ts`):
│   │                           #   scripts/voice-sidecar.py  Supervised local Python sherpa-onnx ASR sidecar
│   │                           #   src/interaction/   Gateway, auth, 1-RTT bootstrap, compression, async thread_inbox coordinator, One Agent Core, chat, composeState
│   │                           #   src/orchestrator/  Unified AgentLoop facade & SubagentRuntime (4 lanes), Lane-3 RoutineInboxEmitter, checkpointer, watchdog, same-host ACP runner
│   │                           #   src/worker/        Unified AgentLoop, 5-modality adaptive read, converged worker tools, 4+custom templates, skill catalog, ACP/A2A runtimes
│   │                           #   src/watch/         Read-only footprint & goal projection
│   │                           #   src/capabilities/  Connectors (email/github/http/search), 4-transport MCP, local/bwrap & Docker exec, native Chrome/CDP browser, voice/
│   │                           #   src/steward/       Post-turn claims, Lane-4 bounded Heartbeat/Attention Gate, Dreaming, nightly GC
│   │                           #   src/approval/      PermissionEngine, autonomy_grants & out-of-band confirm
│   │                           #   src/vault/         AES-256-GCM vault & Host Egress credential injector
│   │                           #   src/llm/           ModelGateway (ai-sdk adapters, user-authoritative ModelBinding, reasoning replay, admission, model_usage)
│   │                           #   src/db/            node:sqlite + FTS5 + 10 SQL migrations (`0001_baseline.sql`–`0010_unified_agent_inbox_and_subagents.sql`)
│   │                           #                      (unified native node:sqlite per ADR-0119; sqlite-vec loader planned, P2-4)
│   ├── web/                    # MVP Web SPA + Installable Mobile-First PWA
│   ├── mobile/                 # [v1.1] Expo React Native app
│   └── desktop/                # [v1.1] Tauri 2 thin shell
├── extensions/
│   └── ailora-browser/         # Unpacked Chrome/Edge MV3 Side-Panel CDP companion v2.1 (`chrome.debugger` + `tabGroups` + async 202)
├── services/
│   ├── sandbox-broker/         # Optional privileged Docker container spawner enforcing hardcoded isolation flags
│   └── ailora-runner/          # 19th boundary element: outbound-only ACP runner (`detect`/`pair`/`start`)
└── deploy/
    ├── install-vps.sh          # Zero-Docker 4C/8G Linux VPS systemd + Chrome/Xvfb + voice installer
    ├── bootstrap.{sh,ps1}      # One-command Docker Compose bootstrap scripts
    ├── compose.yaml            # Production appliance Compose stack
    ├── Caddyfile               # TLS + non-buffered SSE/WS proxy (+ Caddyfile.bundle.example)
    └── litestream.yml          # Litestream v0.5+ template
```

---

## 3. `ModelGateway` & Prompt Cache Strategy (`apps/server/src/llm/`)

1. **Single Billing Authority**: Wraps `ai` (`streamText`, `generateText`, `generateObject`, `embed`) and atomically logs `(run_id, plane, provider, model, input_tokens, output_tokens, cache_read_tokens, latency_ms, cost_usd)` into `model_usage`.
2. **Prefix-Stable Caching**: `composeState` aligns static Persona + Tool Schemas + Pinned Core Memory first so Anthropic/OpenAI/Gemini prefix caches yield high `cache_read_tokens` hits (dramatically cutting latency & cost).
3. **Logical Tiers & Classified Fallback**:
   - Tiers: `fast_cheap` (compaction, summaries, heartbeat/digest generation, milestone verification), `balanced` (companion chat, built-in routine flows), `deep` (complex coding/planning), `embedding` (compact `768d` memory vectors tracked in `system_meta`).
   - `429` / `5xx` / timeout → exponential backoff + fallback chain; `401` / `403` / invalid config → immediate fail with actionable user notice.

---

## 4. Container Image & ABI Discipline

- **`ailora-core`**: Build on `node:24-slim` / `node:26-slim` (**Debian glibc**) → runtime `gcr.io/distroless/nodejs24-debian12:nonroot` containing compiled JS, production deps, and static `apps/web` PWA build (**target ≤ 250 MB**). `sqlite-vec` is not installed yet (`docs/09` P2-4), so it is not baked into the image.
- **`ailora-browser`**: Pinned `mcr.microsoft.com/playwright` container, idle-reaped on internal bridge network.
- **`ailora-sandbox`**: Minimal non-root runner image invoked exclusively by `sandbox-broker` under `--network=none`.
