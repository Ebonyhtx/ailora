# ADR-0117: Voice 2A Dual-Track ASR, Compact Fluid Silk Wave, Neo Editorial Theme, Immersive App Stage & Permanent Attention Dismissal

- **Status**: Accepted (2026-12-30)
- **Domains**: Protocol / Capabilities / Vault / Steward / Orchestrator / Interaction / Design Tokens / Web UI / Docs / Testing
- **Amends**: ADR-0009 / ADR-0022 / ADR-0038 / ADR-0044 / ADR-0060 / ADR-0072 / ADR-0073 / ADR-0081 / ADR-0082 / ADR-0095 / ADR-0098 / ADR-0110 / ADR-0114

## 1. Context & Problem Statement

Production usage across voice dictation, the default light reading surface, interactive HTML apps, and proactive attention reminders exposed five concrete friction points:

1. **Voice dictation accuracy, duplication, and optional cloud ASR**:
   - The local CPU two-pass pipeline (`silero-vad` + `paraformer-zh-streaming` + `sensevoice-small`) could duplicate trailing utterance segments across VAD/endpoint boundaries and did not wire session `lang` and merged `hotwords` end to end into the local sidecar.
   - Pass-3 quick-tier post-correction (`1_500ms` timeout, flat `0.35` edit-distance ratio) frequently timed out or falsely rejected short bilingual technical corrections (e.g., homophone repairs introducing exact CLI/domain hotwords), and context hotword extraction omitted installed external CLI names and user app titles.
   - Users on low-CPU hosts or seeking lower-latency streaming bilingual ASR had no explicit, Vault-isolated opt-in cloud ASR provider option without weakening the zero-silent-fallback privacy guarantee.
2. **Voice wave chrome & render overhead**:
   - The previous composer waveform relied on boxed/nested bar elements driven by React state updates, creating visual capsule clutter and unnecessary per-frame React reconciliation.
3. **Warm parchment drift & visual noise on default light mode**:
   - `cotton-paper` used warmer beige tints, wider shadows, a full-screen paper-grain overlay (`2.6%–3.2%`), and legacy `global-ripple` styling that softened ink contrast and added fullscreen paint overhead.
4. **Constrained App Stage & host CSS bleeding into full-document HTML apps**:
   - App detail views wrapped previews inside fixed `max-w-[960px]` frames, thick detail headers, and hardcoded `calc(100dvh - ...)` height subtractions, shrinking interactive apps and wasting desktop/mobile viewport area.
   - `board-bridge.ts` injected host `body` background and serif heading overrides even into complete standalone HTML documents (`hasFullDoc === true`), corrupting custom dark/editorial app themes.
5. **Resurfacing dismissed reminders & merged multi-step prose**:
   - Dismissing an attention reminder could leave intermediate `'model_digest'` states or pending `subagent_handoffs` eligible for heartbeat re-emission, while expired, blocked, or cancelled/failed orphan handoffs were not uniformly skipped.
   - Multi-step tool turns could run pre-tool and post-tool prose together without a paragraph break or repeat user acknowledgements after delegating to a worker.

## 2. Decision

### 2.1 Pillar 1 — Voice 2A Dual-Track Architecture & Upgraded Pass-3 Post-Correction

1. **Default Local Track Hardening (`provider: 'local'`)**:
   - Local two-pass CPU ASR (`silero-vad` + `paraformer-zh-streaming` + `sensevoice-small`) remains the default (`VoiceProviderSchema.default('local')`).
   - Enforce an anti-duplication VAD/endpoint watermark on committed segments and wire effective session `lang` and merged `hotwords` directly into local sidecar sessions.
2. **Explicit Opt-In Cloud Streaming ASR (`volcengine_asr` & `dashscope_asr`)**:
   - Add two explicit opt-in cloud streaming ASR tracks in `packages/protocol/src/voice.ts`:
     - `volcengine_asr`: Seed-ASR 2.0 v3 binary WebSocket (`VoiceVolcengineConfigSchema` / `VoiceVolcenginePatchSchema`, default `resource_id: 'volc.seedasr.sauc.duration'`).
     - `dashscope_asr`: Qwen3-ASR-Flash-Realtime (`qwen3-asr-flash-realtime`) and Fun-ASR-Realtime (`fun-asr-realtime`) WebSocket (`VoiceDashscopeConfigSchema` / `VoiceDashscopePatchSchema`).
   - **Zero silent fallback (hard invariant)**: `local` never silently falls back to cloud audio; selecting a cloud provider without Vault credentials or encountering upstream auth/network failures fails closed with explicit error codes (`VOICE_CLOUD_NOT_CONFIGURED`, `VOICE_CLOUD_AUTH_FAILED`, `VOICE_CLOUD_UNAVAILABLE`) instead of silently switching tracks.
   - **Zero audio-to-disk persistence**: PCM audio frames remain strictly in memory for both local and cloud streams and are never written to SQLite, temp files, or logs.
   - **Vault-only credential custody**: Raw cloud ASR secrets (`access_token`, `api_key`) are stored exclusively inside `vault/vault.enc` under the `'model'` namespace (`cred://model_voice_*`). Persisted `VoiceConfig` holds only opaque `CredentialHandleSchema` handles (`access_token_cred`, `api_key_cred`), and `VoiceStatusPayload.cloud` (`VoiceCloudProviderStatusSchema`) exposes only `configured: boolean` plus non-secret routing identifiers (`app_id`, `resource_id`, `model`, `workspace_id`) to UI and models.
3. **Upgraded Pass-3 Post-Correction & Dynamic Hotwords**:
   - Raise `VOICE_POST_CORRECTION_TIMEOUT_MS` to `3_500` ms for quick-tier proofreading.
   - Expand `DEFAULT_BUILTIN_VOICE_HOTWORDS` with safe engineering/CLI terms (`CLI`, `AGY`, `AGY CLI`, `Claude Code`, `Codex CLI`, `FunASR`, `DashScope`, `Volcengine`, `Seed-ASR`, `OAuth`, `Webhook`, `Vercel`, `Tailwind`, `Vitest`).
   - Upgrade `shouldAcceptVoiceCorrection(original, candidate, maxEditRatioOrOptions?)` while keeping full backward compatibility for omitted or numeric 3rd arguments:
     - Retain hard fail-closed rejections for empty outputs, single-line to multi-line `\n` expansions, character explosions (`totalCand > Math.max(totalOrig * 1.6 + 8, 24)`), and quadratic DP cell ceilings.
     - Apply a length-adaptive base ceiling for short utterances (`coreTokensOrig <= 4 -> Math.max(configuredRatio, 0.68)`; `coreTokensOrig <= 8 -> Math.max(configuredRatio, 0.52)`; otherwise `configuredRatio`).
     - When `hotwords` are supplied and the candidate introduces at least one hotword (case-insensitively with ASCII token boundaries) that was not present in the original text, boost `effectiveRatio = Math.min(0.75, baseRatio + 0.15)` and `lengthDrift <= effectiveRatio + 0.15`, accepting accurate bilingual hotword repairs while still rejecting multi-sentence or conversational replies.
   - Extend `ContextVoiceHotwordsInput` and `extractContextVoiceHotwords` with optional `installedCliNames` and `appTitles` (inserted right after `companionName` and `threadTitle`), accepting safe compact `2..24`-character terms including single-space multi-word CLI/app names while filtering secrets, URIs, internal IDs, and markup through `isSafeContextHotword`.

### 2.2 Pillar 2 — Compact Fluid Silk Voice Wave

- Replace the boxed multi-bar waveform strip with a `24–28px` transparent, borderless HTML5 `<canvas>` 3-ribbon sine wave driven directly by real PCM audio RMS and 3-band spectral envelope via mutable `ref` buffers and `requestAnimationFrame` (`rAF`).
- Guarantees zero 60fps React re-renders, zero gray box or nested capsule chrome, and zero hand-drawn UI `<svg>` icons, while honoring `prefers-reduced-motion` and `motion_intensity`.
- Preserves user-retained `<BorderBeam>` and `<CoolMode>` signature effects (ADR-0114).

### 2.3 Pillar 3 — Neo Editorial (`cotton-paper`) Theme Evolution

- Evolve `color.themes.cotton-paper` in `packages/design-tokens/theme.tokens.json` to a crisp neutral paper-and-ink palette: `#f7f7f5` canvas (`bg`/`chatBg`), `#ffffff` cards (`panel`/`elevated`), `#f1f1ee` subtle surface (`panelSubtle`/`surfaceSubtle`), `#141413` ink (`ink`/`accentInk`), `#18181b` user bubble (`meBubble` + `#fafafa` `meBubbleInk`), `#3f3f3c` secondary text, `#5c5c57` muted text, `#8a8a84` faint text, `#c2412d` seal accent (`coral`/`accentSeal`, `#9e3120` `coralDeep`, `#fcece9` `coralSoft`), `#175948` pine accent/success, `#b43426` danger, `#865414` amber, and neutral `rgba(20, 20, 19, ...)` hairlines.
- Tighten `shadow.themes.cotton-paper` (`soft`, `card`, `lifted`, `island`, `overlay`) to crisp neutral ink diffusion shadows (`rgba(20, 20, 19, ...)`).
- Set `texture.paperGrainOpacityLight = 0` and `texture.paperGrainOpacityDark = 0` (zero full-screen paper grain) and retire legacy `global-ripple` overlay effects.
- Preserve full 60+ pair WCAG 2.1 AA contrast compliance (`auditThemeContrast`) across all four themes.

### 2.4 Pillar 4 — Full-Bleed Immersive App Stage & Theme Independence

- Introduce `data-stage="immersive-app"` for standalone app viewing: remove fixed `max-w-[960px]` caps, thick detail headers, and hardcoded `calc(100dvh - ...)` height subtractions in favor of an edge-to-edge `100dvh` Flex stage.
- In un-split full-screen app mode (desktop and compact mobile), fully unmount host top chrome (`TopCompanionBar`) and `MobileBottomNav` (enforced in CSS with `display: none !important; pointer-events: none !important;` and zero `:focus-within` or `Escape` chrome auto-reveal) so zero invisible overlay layers intercept embedded app headers or controls; split-screen desktop mode continues to show host chrome cleanly over the chat column.
- Render a compact translucent dark frosted circular top-left `←` back button (with `title` exposing the app name and `>= 44×44px` hit target via `::before`, with no obstructing top-left title bar) alongside the top-right micro-capsule reusing existing `splitDocked` / `onToggleDock` and the `···` overflow menu, which houses `重命名` (`Rename`) opening a lightweight floating rename popover (`Enter` to save, `Escape`/Cancel/outside-click to dismiss) for both boards and HTML items.
- Update `board-bridge.ts` so complete HTML documents (`hasFullDoc === true`) no longer receive forced host `body` background or serif heading overrides; expose opt-in `--ailora-host-*` CSS custom properties while retaining safe host typography/surface defaults for partial HTML fragments.

### 2.5 Pillar 5 — Permanent Attention Dismissal & Multi-Step Prose Separation

- Mark explicit reminder dismissal with `attention_queue.suppressed_reason = 'user_read'`, overwriting any intermediate `'model_digest'` state and retiring associated pending `subagent_handoffs` (`decision = 'skip'`, `delivery_status = 'archive'`).
- Heartbeat permanently honors `'user_read'` dismissals and skips expired (`json_extract(freshness_json, '$.valid_until')`), blocked, or cancelled/failed orphan handoffs so dismissed or stale entries never resurface.
- Separate pre-tool and post-tool assistant prose across multi-step tool turns with `\n\n` and pass `already_acknowledged_to_user` to `delegate_worker` so delegated runs avoid duplicate user-facing acknowledgements.

## 3. Consequences

- **Positive**: Local voice remains private and default-on while opt-in cloud streaming ASR unlocks high-accuracy real-time bilingual dictation with Vault-only secret custody and zero silent fallback; Pass-3 proofreading reliably fixes short technical hotwords; the composer wave runs at 60fps without React overhead; `cotton-paper` gains sharper editorial legibility with zero grain/ripple paint tax; interactive HTML apps occupy the full viewport with independent styling; dismissed reminders stay permanently quiet.
- **Compatibility**: Existing persisted `VoiceConfig` and `VoiceStatusPayload` objects without `provider` or `cloud` parse cleanly via Zod defaults (`provider: 'local'`, unconfigured `cloud` status); `shouldAcceptVoiceCorrection` remains backward-compatible for 2-argument and numeric 3-argument callers; zero SQLite schema migrations are required.
