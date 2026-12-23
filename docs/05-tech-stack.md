# 05 · Tech Stack Decisions & Monorepo Specification

> **Document Status**: Authoritative v4.0 (2026-12-11)  
> **Baseline Target**: Responsive 24/7 operation on a **2 vCPU / 2 GB RAM** Linux VPS; cold-ready in `<30s` (see [`docs/13-performance-and-efficiency.md`](13-performance-and-efficiency.md)).

---

## 1. Locked Technology Stack

| Layer / Concern | Selected Stack | Rejected Alternatives | Why Optimal for Ailora |
| :--- | :--- | :--- | :--- |
| **Runtime & Language** | **Node.js 24 LTS / 26 Active LTS**, strict ESM TypeScript | Python core, Bun | Native `node:sqlite`, single language across Brain + Web + Mobile, rich AI/MCP/Playwright ecosystem |
| **Database & Vectors** | Built-in **`node:sqlite`** (`DatabaseSync`, `allowExtension: true`) + **FTS5** (live); **`sqlite-vec`** + **`drizzle-orm/node-sqlite`** planned (`docs/09` P2-4) | `better-sqlite3` (`node-gyp` breakage), Postgres, Qdrant/Pinecone | Zero C++ compiler toolchain for core SQLite; single portable file with BM25 search today, hybrid vector recall once P2-4 lands |
| **HTTP, WS & Validation** | **Hono** (`@hono/node-server`) + **`ws`** (`@hono/node-ws`) + `streamSSE` + **`zod`** + **`pino`** | NestJS, Express | Minimal RAM footprint, clean SSE/WS streaming, end-to-end Zod type safety, redacted JSON logs |
| **Model Gateway** | **`ai` (Vercel AI SDK Core)** + `@ai-sdk/openai` / `@ai-sdk/anthropic` / `@ai-sdk/google` / `@ai-sdk/openai-compatible` | **LiteLLM** (CVE history & Python bloat), custom raw SSE parsers | Zero external proxy attack surface; battle-tested streaming/tools/prompt-caching + sole `model_usage` ledger |
| **Tool Protocol** | **`@modelcontextprotocol/sdk`** (`StreamableHTTPClientTransport`; stateless `stdio` MCP runs one-shot JSON-RPC through `sandbox-broker` `/v1/jobs/exec` `stdin_text`, with no host spawn or `StdioClientTransport`) | Proprietary plugin RPC from scratch | Instant compatibility with MCP ecosystem, strictly confined inside `sandbox-broker` + `approval/` |
| **Monorepo** | **`pnpm` workspaces + Turborepo** | Nx, Lerna | Strict workspace isolation, fast deterministic caching |
| **Web UI & PWA (MVP)** | **Vite + React 19 + TypeScript + Tailwind CSS v4 + Base UI (`@base-ui/react`) + vendored MIT `lucide-animated` icon bridge (`components/motion/icons/index.tsx`) + Motion + `@tanstack/react-virtual` + optional lazy Paper Shaders paper-fiber shimmer (ADR-0081, Apache-2.0, WebGL2-gated) + self-hosted `@fontsource-variable/*` fonts + PWA Manifest/SW** (`HttpOnly` cookie session; DTCG theme CSS generated from `packages/design-tokens`; ADR-0044 W0–W4 visual system) | Next.js SSR, React Native Web shared JSX, `localStorage` bearer tokens | Small initial bundle (temporarily `<=480 KiB` / 491,520 B gzip budget enforced by `pnpm audit:ui --strict` per ADR-0073 §2.7, measured 436,030 B (~426 KB) / ~347 KB with layout/animation features lazy-loaded and the 31,754 B gzip shader chunk isolated; converge via lazy chunks after the visual pass), XSS-resistant cookies, IndexedDB Outbox + installable mobile PWA |
| **Mobile UI (v1.1)** | **Expo (CNG, SDK 56/57+) + Uniwind (Tailwind v4) + `react-native-reusables` + `@legendapp/list` + `react-native-reanimated` + `expo-sqlite` + `expo-secure-store` + `expo-local-authentication`** | React Native Web, NativeWind+Uniwind hybrid, `AsyncStorage`, `FlatList` | Native keyboard/gesture ergonomics, bottom-anchored `LegendList`, CSS-first Tailwind v4 via `Uniwind`; local device unlock only (high-risk approval step-up requires server-side WebAuthn assertion verification over HTTPS with a registered passkey—client biometric booleans are never trusted, ADR-0069) |
| **Desktop Shell (v1.1)** | **Tauri 2** wrapping `apps/web` Vite bundle + OS Tray Indicator | Electron (250MB+ installer bloat) | Tiny native footprint, OS tray attention badge, mandatory signed updates |
| **Browser Engine** | **`BrowserSessionManager` + `ailora-browser`** (Playwright Chromium CDP sidecar with **lazy startup + 5m idle reap**), unpacked Chrome/Edge MV3 extension bridge, and narrow-screen PWA viewer; four providers share one action contract | Bundling Chromium in core; keeping Chromium permanently warm | Keeps core distroless tiny, avoids burning 400–700MB RAM when idle on 2C/2G hosts, and lets a user-granted desktop tab work through the same session contract |
| **Compute Sandbox** | **`sandbox-broker` + hardened `ailora-sandbox`** (`--network=none`, `--read-only`, `--cap-drop=ALL`), optional **gVisor (`runsc`)** in v1.1 | Mounting `/var/run/docker.sock` in core; Firecracker (requires KVM) | Zero root-socket leak into Brain; works on standard VPS without nested virtualization |
| **Replication & Backup** | **Litestream v0.5+** sidecar (`S3 SSE`) + selective ZIP export wrapped in `ailora-enc-v1` (scrypt + AES-256-GCM) when encryption is requested; 24-word recovery kit planned | PowerSync, ElectricSQL, Automerge/Yjs CRDT, Litestream `age:` block | Native to single SQLite file; compatible with v0.5+ LTX format; passphrases stay out of the database/logs |
| **Typography & Tokens** | Self-hosted `@fontsource-variable/*` (**Newsreader**, **Noto Serif SC**, **Inter**, **JetBrains Mono**) + **W3C DTCG 2025.10** tokens (`DESIGN.md`) | Runtime Google Fonts CDN calls; hardcoded hex colors | Zero third-party font beacons; offline-first desktop/PWA parity & guaranteed CJK monospace fallback |
| **Local Voice (v1.1 Opt-In)** | **Silero VAD** (gate) + **Moonshine / Whisper.cpp** (ASR) + **Kokoro-82M** (TTS) via ONNX Runtime WebGPU / CoreML / NNAPI | Silent cloud STT/TTS fallback; continuously loaded heavy models | Strict privacy (zero audio leaves device by default); `<= 350 MB` opt-in cache unloaded after 5m idle ([`ADR-0014`](adr/0014-resumable-streams-local-voice-browser-quarantine-and-supply-chain.md)) |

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
│   ├── server/                 # Single-Brain Core (ailora-core):
│   │                           #   src/interaction/   Gateway, auth, pairing, presence, One Agent Core, chat, composeState
│   │                           #   src/orchestrator/  Durable Run engine, built-in routine flows, ConcurrentRunPool, watchdog
│   │                           #   src/worker/        Peer agent runtime, canonical worker toolset, skill catalog, external adapters
│   │                           #   src/watch/         Read-only acceptance inspection + footprint/goal projection
│   │                           #   src/capabilities/  Host connectors, MCP client, sandbox-broker RPC, lazy browser CDP
│   │                           #   src/steward/       Post-turn claims, Heartbeat/Attention Gate, Dreaming, nightly GC
│   │                           #   src/approval/      4-tuple Policy Gate & out-of-band confirm
│   │                           #   src/vault/         AES-256-GCM vault & Host Egress credential injector
│   │                           #   src/llm/           ModelGateway (ai-sdk adapters + cache metrics + model_usage)
│   │                           #   src/db/            node:sqlite + FTS5 + SQL migrations
│   │                           #                      (sqlite-vec loader + Drizzle schema planned, P2-4)
│   ├── web/                    # MVP Web SPA + Installable Mobile-First PWA
│   ├── mobile/                 # [v1.1] Expo React Native app
│   └── desktop/                # [v1.1] Tauri 2 thin shell
├── extensions/
│   └── ailora-browser/         # Unpacked Chrome/Edge MV3 Side Panel bridge (hashed pairing token + per-tab grant)
├── services/
│   └── sandbox-broker/         # Minimal privileged container spawner enforcing hardcoded isolation flags
└── deploy/
    ├── compose.yaml            # Production appliance Compose stack
    ├── Caddyfile               # TLS + non-buffered SSE/WS proxy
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
