# ADR-0098: Settings Context Gauge, Adaptive Voice Hotwords & Clear Plugin Surfaces

- **Status**: Accepted and implemented (2026-12-27)
- **Scope**: Protocol (`@ailora/protocol`), Voice Capabilities (`apps/server/src/capabilities/voice`), Interaction Routes (`apps/server/src/interaction`), Web Settings UI & Styles (`apps/web`), Tests

## Context

Real-world settings usage surfaced four concrete UX and architectural paper cuts across the seven-tab Settings modal:

1. **Theme Card Hover Clipping & Active Ring Loss (Appearance)**: Wrapping `.settings-theme-card` inside `MagicCard` (`overflow-hidden`, `rounded-medium`) while `.settings-theme-card:hover` applied `transform: translateY(-2px)` and overrode `box-shadow` in `desk-material.css` caused the top red selection border to clip on hover and the inner red ring to disappear across all five theme cards.
2. **Static Text-Only Context Status (Memory & Rhythm)**: `/api/threads/:id/context-status` already returns the complete 10-part `budget` breakdown (`frozenPrefixTokens`, `directContractTokens`, `toolSchemaTokens`, `pinnedFactTokens`, `recalledClaimTokens`, `memoryUpdateTokens`, `episodeTokens`, `historyMessageTokens`, `attachmentTokens`, `currentUserTokens`, thresholds, and pressure ratio), but `SettingsDialog` never passed the active Desk thread (`activeThreadId`) or `timezone` to `MemoryRhythmSection`, and `MemoryRhythmSection` discarded `budget` to show only a static word badge.
3. **Manual-Only Voice Hotwords (Models → Local Voice Input)**: Local ASR Pass-3 proofreading (`runGuardedVoicePostCorrection`) relied solely on user-typed `config.hotwords`. Local small models should not ingest massive static dictionaries (which hurt accuracy and latency), yet users should not have to type common tech terms or names already present in their companion profile, active conversation, and normal-sensitivity memory.
4. **Overlapping Plugin Surface Naming (Plugins)**: Hiding the industry-standard term `MCP` behind "外部工具服务" ("External tool servers") while the lower card described itself as "技能与外部工具统一收在这里" ("One home for skills and external tools") created confusing conceptual overlap, and plugin-packaged MCP rows lacked a visible plugin provenance badge.

## Decision

1. **Theme Card Shell Alignment**: Lift hover motion (`translateY(-2px)`) onto the outer `.settings-theme-card-shell` wrapper with matched `--ailora-radius-card` radius, narrow `MagicCard`'s `overflow-hidden` strictly to its inner spotlight layer so keyboard `:focus-visible` outlines and outer drop shadows are never clipped, update mobile odd-child layout to `.settings-theme-card-shell:last-child:nth-child(odd)`, and explicitly preserve `[data-active='true']` border and inset seal ring under `:hover` in both `desk-settings.css` and `desk-material.css`.
2. **Real-Time Active-Thread Context Breakdown Gauge**: Pass `activeThreadId`, active thread metadata (`kind`, `title`), `timezone`, and `isActive` from `App` → `SettingsDialog` → `MemoryRhythmSection`. Render the active thread badge, live token utilization (`used / window · %`), a 5-segment stacked horizontal progress bar with five visually distinct Cotton Paper DTCG tones (System & persona, Tools & plugins, Memory & summaries, Conversation history, Attachments & input) and an overflow-accurate auto-compaction marker, a structured breakdown legend including remaining space, and a 44px refresh icon button while retaining episode/pinned/last-compacted metadata.
3. **Adaptive Context + Built-In Voice Hotwords (Backward-Compatible Protocol Extension)**:
   - Extend `VoiceConfigSchema` with `use_builtin_hotwords: boolean` (default `true`) and `auto_context_hotwords: boolean` (default `true`), and extend `VoiceConfigPatchSchema` with optional counterparts.
   - Add optional `thread_id` to the `/ws/voice` `start` control frame (`VoiceWsClientFrameSchema`).
   - Export `DEFAULT_BUILTIN_VOICE_HOTWORDS` (36 curated CN/EN AI & engineering terms), `hasForbiddenVoiceControlChar()`, `extractContextVoiceHotwords()` (pure, deterministic extractor stripping all scheme URIs, JWTs, API keys, credential pairs, emails, internal IDs, UUIDs, high-entropy tokens, control/bidi characters, and plain lowercase prose), and `mergeVoiceHotwords()` from `@ailora/protocol`.
   - Delimit Pass-3 glossary entries inside `<glossary>...</glossary>` as inert spelling data in `buildVoicePostCorrectionPrompt` with control/markup sanitization.
   - Export `resolveVoiceContextHotwords(db, { threadId })` in `apps/server/src/steward/voice-context-hotwords.ts` and inject it into `VoiceService` from `main.ts` reading only companion `display_name`, non-workspace non-archived active thread title/recent `user`+`ailora` messages, and `status='active' AND sensitivity='normal' AND tier IN ('core','archival')` memory claims. When Pass-3 post-correction is disabled, skip context resolution and pass an empty hotword list. Merge priority: personal hotwords → session hotwords → auto-extracted context hotwords → built-in glossary, case-insensitively deduplicated and capped at `VOICE_MAX_HOTWORDS` (100).
   - Surface honest switches in `VoiceInputCard` explaining that hotwords apply when light model proofreading is enabled.
4. **Clear Mutually Exclusive Plugin Cards**: Label the upper card **MCP 工具服务 / MCP tool servers** (with an explicit plugin provenance pill on plugin-packaged MCP entries) and the lower card **技能与插件包 / Skills & plugin packages** with non-overlapping descriptions, synced with the sidebar caption and settings search index.

## Consequences

- Zero SQLite schema migrations; persisted `voice_config_v1` JSON blobs upgrade seamlessly via Zod defaults.
- Server import boundaries remain intact (`server-capabilities` stays decoupled from `server-db`/`server-steward` via callback injection in `main.ts`).
- `sensitivity = 'sensitive'` claims, hidden `workspace` threads, URLs, emails, and credential-like tokens are never extracted into voice hotwords.
