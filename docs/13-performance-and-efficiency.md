# 13 · Performance, Resource Budgets & Efficiency Baseline

> **Document Status**: Authoritative v4.1 (2026-12-29)  
> **Hardware Floor**: Smooth 24/7 operation on a **2 vCPU / 2 GB RAM** Docker host or a **4 vCPU / 8 GB RAM** zero-Docker personal Linux VPS (with native Chrome + local `sherpa-onnx` ASR sidecar) with `<30s` cold-ready boot and crisp 60/120fps client ergonomics.

---

## 1. 2 vCPU / 2 GB RAM Server Memory & Concurrency Budget

Steady-state RAM stays **<= 450 MB** when idle (leaving >1.5 GB free) and **<= 1.35 GB** under peak browser + sandbox activity (leaving ~650 MB OS/page-cache headroom):

| Component | Idle RAM | Peak Limit | Scheduling & Concurrency Discipline |
| :--- | :--- | :--- | :--- |
| **`ailora-core`** | `90–180 MB` | `768 MB` | Single Node.js event loop; max `3` concurrent active Runs; built-in RFC 9110 Brotli/Gzip response compression (`http-compression.ts`, ADR-0097) |
| **`caddy`** *(Docker)* | `25–45 MB` | `96 MB` | Zero-allocation reverse proxy + static asset compression (`zstd`/`gzip`) |
| **`sandbox-broker`** *(Docker)* | `20–40 MB` | `128 MB` | Stateless RPC daemon; enforces calibrated `light` / `build` / `browser` profile caps (zero-Docker mode replaces it with in-process `LocalWorkspaceExecClient`, ADR-0096) |
| **`litestream`** *(optional)* | `30–60 MB` | `128 MB` | Streams WAL frames every `15s`; `0` idle lock contention |
| **Cloud Browser** (`ailora-browser` or native Chrome/Xvfb) | **`0 MB` (Lazy)** | `768 MB` | **Starts on demand; auto-reaps after 5m idle** (`AILORA_BROWSER_IDLE_TIMEOUT_MS`); max `1` managed instance; binary `ALBF` screencast frames over `/ws/browser/:id` (ADR-0104/0105/0106) |
| **`ailora-sandbox`** *(Docker)* | **`0 MB` (Ephemeral)** | `512 MB–3 GB` | Calibrated `light` (256 MB × 2), persistent job (512 MB × 4), and single `build` slot (up to 3 GB; `CARGO_BUILD_JOBS<=2` guard on 4C/8G local-exec VPS) |
| **Local Voice Sidecar** (`sherpa-onnx`, ADR-0095) | **`0 MB` (Lazy)** | `~500 MB` | Opt-in server-side Python ASR sidecar (`~460 MB` models on disk, SHA-256 verified); **auto-unloads after 10m idle**; max `AILORA_VOICE_MAX_SESSIONS` (default `2`) concurrent streams |

---

## 2. SQLite Engine Tuning & Embedding Efficiency

### 2.1 Mandatory Connection Pragmas
Every `node:sqlite` `DatabaseSync` connection executes at open:
```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;     -- Fast commits; sync WAL checkpoint before drain/backup
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -16000;      -- ~16 MB page cache
PRAGMA mmap_size = 67108864;     -- 64 MB memory-mapped reads
PRAGMA temp_store = MEMORY;
```
- **Nightly Maintenance (`steward/`)**: Runs `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;` during low-traffic hours so WAL never bloats unboundedly.
- **Wave 5 resource safeguards**: browser snapshots are wrapped as untrusted data and capped at 12,000 chars; extension bridge dispatches time out at 20s; browser leases come from `sandbox-broker` (5m idle reap); downloads are capped at 20 MB and quarantined per run; `POST /api/system/drain` and `/internal/admin/drain` checkpoint WAL before shutdown; encrypted backups derive keys with scrypt N=16384,r=8,p=1 (max 64MB memory) and zero the derived key buffer.

### 2.2 Compact Vector Embeddings & Safe Model Migration (planned)
- **Default Dimension (P2-4 target)**: `768d` float32 (or `512d` Matryoshka / `int8` quantized when storage-constrained) stored in `sqlite-vec` (`claims_vec`), cutting memory/index footprint by 50–75% vs `1536d`/`3072d`. **Not shipped yet**: `sqlite-vec` is not installed, so recall runs on FTS5 BM25 + salience and `embed()` has no production caller.
- **Zero Silent Vector Corruption**: `system_meta` already records `embedding_model` and `embedding_dim`; when vectors land, changing embedding providers must trigger a background re-embed Run rather than comparing incompatible vector spaces.

---

## 3. LLM Token & Latency Efficiency

1. **Prefix-Cache Alignment (`composeState`, ADR-0036)**: The per-thread system prefix freezes contract, identity/soul, tool schemas, pinned core memory and the initial user portrait/preferences; steward updates arrive as complete line-level `<memory_update>` suffix diffs against that baseline (re-emitted every turn until a bounded-threshold baseline refresh, never truncated or one-shot committed) instead of mutating the prefix. Worker tool schemas and system prompt are frozen for the run and provider `responseMessages` (assistant/tool trail) are carried across rounds so files are not re-read. Before provider replay, historical tool calls are compacted deterministically: oversized (>12KB serialized) write payloads become stable placeholders and redundant `update_plan` step arguments reduce to canonical step ids/statuses already echoed by the persisted tool result, so replayed prefix bytes stay identical across loop steps and checkpoint resumes.
   - **Cache observability (ADR-0075)**: cache hit rate is an observability metric, never a behavior-switching gate or release red line. Every provider step is still recorded as its own `model_usage` row, and migration `0042` adds nullable `usage_scope` (`main_turn`/`sidecar`/`worker`/`verifier`/`steward`/`unknown`) so audits report warm cache separately per scope/context with each context's cold first call excluded; main turn, worker, verifier, sidecar and steward prefixes are never averaged together. Diagnostic reference floors remain ≥97% for long multi-call contexts and ≥90% for short main-turn chat; misses emit warnings only and never change model or reasoning settings. Cold first turns and rare explicit IDENTITY/SOUL baseline refreshes are expected misses.
   - **Real-model audit**: `pnpm e2e:agent` runs the continuous A01–A24 real-user flow with hard USD/total/per-scenario token caps, backend data-flow/log audits, footprint/request UI click-through, desktop/mobile screenshots, and diagnostic per-usage-scope/context prompt-cache reporting (reference floor configurable via `AILORA_AGENT_E2E_MIN_WARM_CACHE_HIT`; warnings never fail the run).
   - **Prompt cap, native streaming & two-phase timeouts (ADR-0087/0089)**: `AILORA_SELF_KNOWLEDGE_CONTRACT` + main tool definitions stay capped at `<= 5,000` tokens (`agent-core.test.ts`), and main turns stream prose natively without JSON-envelope wrapping overhead. Provider calls enforce two-phase timeouts (`300s` response-header default + `300s` per-chunk stream-idle default; `60s` embeddings) with 3 jittered transient retries, secret-free `model_request_telemetry` timings, and a `$3 / $15` per-1M-token fallback estimate when catalog pricing is unknown.
   - **Provider-owned reasoning replay (ADR-0075)**: reasoning always stays enabled per user Settings during requests; provider adapters own history projection so historical CoT/signatures do not break cache prefixes. OpenAI-compatible routes omit historical CoT deterministically with an explicit `reasoning_content:''` placeholder and preserve raw tool-call argument bytes; Anthropic preserves same-model thinking+signature and strips cross-model/rejected blocks with a repair marker (gateway repairs rejected prompts without stripping `reasoning_effort`); OpenAI Responses preserves same-model encrypted reasoning with `store:false` + `include:['reasoning.encrypted_content']` for reasoning-capable models including model-default; Google preserves same-model thought signatures and strips cross-model signatures; unmarked legacy reasoning is stripped fail-closed and evaluator carried history keeps provider-owned reasoning parts. Generic 400s never strip user reasoning and explicit field rejections strip only for that call. `model_usage.cost_usd`/token hard budgets remain the cost guard while reasoning-aware output budgets reserve thinking headroom (model-default without caller cap keeps the compact 65,536 route clamp).
   - **Context governance (ADR-0070)**: one deterministic full-ledger estimator covers prefix, tools, episodes, pinned facts, raw history, recalled claims, memory delta, attachments, and current turn. Compaction triggers only at 75% of the real model window (40% low-water target, 90% hard limit; no message-count trigger). Observation masking projects only history outside the recent 8 turns for the model without touching SQLite/files or the frozen prefix; immutable episodes summarize chunks completely (no 28k head slice) and pinned facts are live-joined rows, not copied text. Dreaming skips LLM calls when its input hash is unchanged and advances the nightly REM marker for deterministic skips so the scheduler does not repeat REM hourly. Prompt assembly, compactor assessment, and read-only context-status share one thread-ledger evaluator (episodes, live pinned facts, recent-60 masked history) so reported pressure matches the real prompt. `DecisionPort` is off by default and unwired, rejects redirects, and enforces its 64 KiB response cap while streaming.
2. **Tiered Model Routing**:
   - `fast_cheap`: thread compaction, heartbeat/digest summaries, milestone verification, Watchdog checks
   - `balanced`: Daily conversation & standard built-in routine flows
   - `deep`: Complex planning & debugging only
3. **Coalesced Streaming**: Server batches token chunks every `30–50ms` over WebSocket (avoiding thousands of tiny WS frames); clients paint text inside `requestAnimationFrame` (`streamdown`) to eliminate layout thrashing.
4. **Provider request admission (ADR-0076)**: one process-local admission controller buckets physical chat `LanguageModel` provider requests by opaque `credentialHandle + provider + modelId`, starts at `AILORA_MAX_CONCURRENT_RUNS` (ceiling 2×), halves capacity and cools the bucket on 429/overload/`Retry-After`, recovers additively after a success streak, schedules queued requests round-robin per `run_id` (FIFO within a Run), and removes aborted waiters immediately. Each physical chat provider attempt (`generateText`/`streamText`) acquires exactly one ticket through `LanguageModel` middleware (multi-step tool loops and retry backoff hold none; streams hold theirs until completion/error/cancel), while `main_turn` and user-visible acceptance presentation (`observer: true`) bypass admission so background saturation never blocks the conversation or final delivery. Settings connection tests, embedding calls, and image-generation endpoints stay outside this Run admission boundary. `model_request_queued`/`model_request_admitted` events record wait/bucket/limit/in-flight diagnostics; no UI, ProgressState, or migration is added.

---

## 4. Client Performance, Battery & Network Hygiene

| Metric / Budget | Web / PWA (`apps/web`) | Mobile Native (`apps/mobile`) |
| :--- | :--- | :--- |
| **Initial JS Payload** | Temporarily `<= 480 KiB` (`491,520 B`) gzipped (ADR-0073 §2.7; measured 435,195 B (~425 KB); converge after the visual pass) (route/modal code-splitting; Shiki/Mermaid/Settings lazy-loaded) | Cold start `< 2.5s` via Hermes bytecode |
| **Core Web Vitals** | `LCP < 1.8s`, `INP < 100ms`, `CLS = 0` | `60/120fps` scroll on `10,000+` messages (`@legendapp/list`) |
| **DOM / Layout Motion** | Strictly GPU `transform` & `opacity`; zero `width`/`height` drawer transitions | Native Reanimated worklets on UI thread |
| **Background Battery / Radio** | Pause WS keepalive pings on `document.visibilityState === 'hidden'`; instant `?since_seq` delta catchup on focus | No constant background polling (`AppState` foreground-driven pull sync) |
| **Multi-Tab Socket & Resumability** | Single `SharedWorker` WS multiplexer (`BroadcastChannel` fallback); server SQLite stream resume avoids token loss on refresh | Instant `since_seq` + `stream_id` gap catchup on foreground resume |
| **WAN Startup & Typing Hygiene (ADR-0094/0097/0106)** | Single-RTT `GET /api/desk/bootstrap` (6→2 startup RTTs) + RFC 9110 Brotli/Gzip (`ADR-0097`); `ComposerIsland` keeps `0` parent re-renders while typing (`ADR-0094`); binary `ALBF` frames over `/ws/browser/:id` (`ADR-0106`) | Native foreground delta catchup |
| **Local Voice Pipeline (ADR-0095 + v1.1 TTS)** | **ASR shipped**: browser `AudioWorklet` streams 16 kHz PCM16 over `/ws/voice` to the server's local `sherpa-onnx` sidecar (`~460 MB` disk, **10m idle unload**, zero cloud audio). **TTS v1.1 planned**: lazy local `Kokoro-82M` pack (`<= 350 MB`, 5m idle unload) | Lazy on-device CoreML/NNAPI cache `<= 350 MB`, released immediately on backgrounding |
| **Optional Companion Video (`ADR-0015`)** | Static `<= 80 KB` ink portrait at rest; opt-in muted MP4/WebM loops (`<= 480×480px`, `<= 80 MB` decode), paused when hidden or `prefers-reduced-motion` | Static portrait on low-battery; optional native hardware-decoded short loops paused in background |
| **Reconnect Backoff** | Exponential jittered backoff (`1s → 2s → 4s ... cap 30s`) | Exponential jittered backoff (`1s ... 30s`) |
