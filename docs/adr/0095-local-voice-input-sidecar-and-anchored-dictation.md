# ADR-0095: Local Voice Input Sidecar, Two-Pass Streaming ASR & Anchored 3-State Dictation

- **Status**: Accepted and implemented (2026-12-26)
- **Area**: Protocol / Config / Capabilities / Interaction / Web UI / Copy / Testing
- **Depends on**: ADR-0092 (Zero-Docker local runtime & child-env sanitization), ADR-0094 (Zero-Lag `ComposerIsland` & anchored `useVoiceDictation`)

## 1. Context & Goals

Users need fast, accurate, WeChat-style push-to-talk / click-to-dictate voice input that stays **100% local-first with zero third-party voice API costs and zero silent cloud fallback**:

1. Real-time streaming draft text inserted at the composer cursor as the user speaks (Pass 1: `Paraformer-zh-streaming`, int8 ~227 MB, 600 ms chunks).
2. High-accuracy punctuated final text on VAD pause or stop (Pass 2: `SenseVoiceSmall`, int8 ~230 MB, multi-language ZH/EN/JA/KO/Yue, segmented by `Silero VAD`).
3. Optional lightweight LLM post-correction (Pass 3: fixes homophones, punctuation, filler words, and user hotwords within a hard 1.5 s timeout, deterministically guarded by normalized Levenshtein edit distance so over-rewrites/expansions are always discarded).
4. Must coexist cleanly on a 4-core / 8 GB RAM CPU-only host alongside `ailora-core` and on-demand browser sessions: idle auto-unload drops voice RAM to 0 MB after configurable inactivity (default 10 minutes), models download on demand (never bundled in repo), and raw PCM audio stays strictly in RAM/pipe (never persisted to disk).
5. Must leave a clean, transport-agnostic `VoiceAsrSession` boundary so future real-time voice calls (e.g. LiveKit + Paraformer + Kokoro TTS) reuse the same recognition layer without modifying dictation or WS framing.

## 2. Architecture Decisions

### 2.1 Supervised Local Sidecar Process (Over Stdio NDJSON IPC)
- Run local ASR inference in a dedicated supervised child process (`apps/server/src/capabilities/voice/sidecar-manager.ts`) communicating over stdin/stdout NDJSON (base64 Int16LE PCM frames), spawned via `buildWorkerChildEnv()` from `config/child-env.ts` — zero extra TCP ports, zero native C++/ONNX crash propagation into `ailora-core`, and instant RAM release on idle unload or manual unload.
- Ship a self-contained local Python `sherpa-onnx` worker script (`apps/server/scripts/voice-sidecar.py`) that loads `Silero VAD` + `Paraformer-zh-streaming` + `SenseVoiceSmall` from `<dataDir>/voice/models/` when Python 3 and `sherpa_onnx` are present, plus optional operator override (`AILORA_VOICE_SIDECAR_CMD` / `AILORA_VOICE_PYTHON_BIN`) for custom `sherpa-onnx-node` or test harnesses.
- **Fail-honest, zero silent cloud fallback**: When Python/`sherpa-onnx` or local model files are missing, `GET /api/voice/status` and `/ws/voice` report honest structured states (`runtime_missing`, `models_missing`, `downloading`, `disabled`, `ready`, `running`, `error`) and never fall back to cloud speech APIs.

### 2.2 On-Demand Dual-Source SHA-256 Verified Model Download
- `apps/server/src/capabilities/voice/model-manager.ts` manages `<dataDir>/voice/models/` with a curated manifest for `silero-vad` (`csukuangfj/vad`), `paraformer-zh-streaming`, and `sensevoice-small`, supporting user-selectable `modelscope` (China mirror default) or `huggingface` mirrors with pinned SHA-256 hex digests for all 6 default files.
- Downloads stream individual model files directly to temporary `.part` files, enforce HTTPS-only + per-hop `onRedirect` HTTPS enforcement + SSRF host checks + byte caps + safe child-path resolution (no archive extraction / Tar-Slip surface), verify pinned SHA-256 digests atomically before rename, support live progress polling + cancellation (`DELETE /api/voice/download`), and clean up `.part` files cleanly on abort/failure.

### 2.3 Bounded Concurrency, Hotwords & Guarded Pass-3 Post-Correction
- Enforce bounded concurrent recognition sessions (default `maxConcurrentSessions = 2`, reserved synchronously via `pendingOpens` to prevent cold-start TOCTOU bypass), opaque server-generated internal session IDs, per-frame byte cap (64 KiB), and per-utterance duration cap (120 s). Audio buffers are never written to disk.
- Persist `VoiceConfig` (`enabled`, `mirror`, `idle_unload_minutes`, `post_correction_enabled`, `hotwords[]` up to 100 terms, `input_mode`) in `system_meta` (`SYSTEM_META_KEYS.voiceConfig`), automatically included in Settings backup/restore. Hotwords guide Pass-3 proofreading (streaming Paraformer greedy search does not accept per-stream hotwords).
- `apps/server/src/capabilities/voice/post-correct.ts` runs optional Pass-3 correction using Ailora's existing `ModelGateway` (`fast_cheap` tier falling back to `balanced`, `usageScope: 'sidecar'`, hard 1,500 ms `Promise.race` + `AbortController` deadline) injecting up to 100 user hotwords, and accepts the result ONLY when `shouldAcceptVoiceCorrection(original, candidate)` confirms bounded edit distance (`<= 0.35`) and non-empty single-turn text.

### 2.4 Authenticated REST & WebSocket Contract (`packages/protocol/src/voice.ts`)
- All voice REST endpoints (`/api/voice/status`, `/api/voice/config`, `/api/voice/download`, `/api/voice/unload`) sit behind standard session auth + CSRF; `/ws/voice` uses `deps.auth.authenticateWsUpgrade` (cookie/bearer + Origin check, rejects `?token=`) and binary Int16LE 16 kHz mono PCM frames alongside JSON control frames (`start`, `stop`, `cancel`, `ping`).
- Respects `scripts/boundary-matrix.mjs` cleanly: `apps/server/src/main.ts` constructs `VoiceService` in `server-capabilities` and injects a typed `VoiceServiceHandle` into `createInteractionApp` (`server-interaction`).

### 2.5 Frontend AudioWorklet Capture, Anchored 3-State Dictation & 7-Tab Settings Integration
- Serve a dedicated same-origin `AudioWorklet` processor (`apps/web/public/voice-pcm-worklet.js`) compliant with `script-src 'self'` (zero CSP relaxation) that downsamples browser native audio (44.1/48 kHz) to 16 kHz mono Int16LE PCM in ~100 ms frames on the audio thread.
- `apps/web/src/lib/voice-capture.ts` creates and unlocks `AudioContext` synchronously inside the user gesture handler (iOS Safari safe), tears down all `MediaStreamTrack`s on stop/cancel/unmount, and surfaces honest permission/context errors.
- `apps/web/src/hooks/useVoiceDictation.ts` drives `/ws/voice` through the 3-state machine (`idle` / `listening` / `polishing`) with anchored `[start, end]` splicing per `utterance_id`, instant manual-edit freeze (`notifyUserEdit`), Escape/Cancel rollback to pre-dictation draft, and 0 `ChatStream` re-renders via `ComposerIsland`. Never auto-sends.
- Add `VoiceInputCard` inside the existing **Models** tab (`Settings → 模型 / Models`) — keeping the canonical 7-tab Settings architecture intact — with honest status badge, mirror selector, on-demand download + native `<progress>` bar, idle unload selector + instant RAM release button, post-correction toggle, and hotwords editor.

## 3. Consequences

- **Positive**: Private, zero-cost, streaming local voice input works on desktop and mobile browsers without crashing `ailora-core` or pinning RAM when idle; models stay out of the repo and verify integrity on download; zero cloud fallback preserves Ailora's privacy promise.
- **Trade-offs**: First-time users must download ~460 MB of local ONNX models (and have Python 3 + `sherpa-onnx` or a custom sidecar command installed) before local recognition runs; unsupported hosts receive clear, actionable status instead of deceptive failure or silent cloud fallback.
