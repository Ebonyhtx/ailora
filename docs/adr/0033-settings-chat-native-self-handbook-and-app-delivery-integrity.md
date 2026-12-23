# ADR-0033: Chat-Native Settings, Self-Handbook & Rich Media Contract, Adaptive Delivery & App Integrity

- **Status**: Accepted (2026-12-15); `present_media` `library_item_ids[]` app resolution amended by ADR-0082 (explicit `file` / `board_preview` blocks, atomic validation)
- **Date**: 2026-12-15
- **Domain**: Web UI / Settings / Interaction / Worker / Watch / Orchestrator / Protocol / Testing
- **Amends**: ADR-0021 (inline-memory whitelist), ADR-0026/0027/0028/0032 (delivery cards, acceptance, model pricing/settings), ADR-0029 (Settings boundaries), ADR-0030 (model edit controls). Adds one optional model cost field and one optional content-block field; no database migration and no new top-level dependency.

## Context

Real usage exposed six groups of defects:

1. Settings still contained controls that belonged to conversation or were not editable: an Appearance “称呼” form and a Memory “轻整理记忆与文稿” button, plus a read-only “隔离运行” row under `权限与凭据`.
2. The model edit modal opened with Advanced Configuration expanded, repeated metadata, and its price card omitted custom cache-read/cache-write rate fields even though the schema already stored `cacheReadCostPer1M`.
3. `设备与备份` listed only a static device row, and the generated pairing link used `pair`/`secret` while the onboarding page only read `pair_id`/`pair_secret`; scanning a QR code landed on an empty pairing form. Day-0 onboarding and the hero page also mixed welcome/pairing concepts.
4. Ailora's self-image presentation used a specialized `present_media({ kind: "avatar_gallery" })` branch that hard-coded seven poster/video pairs and used the `working` enter clip as the loop. The model had no generated manifest of its live assets/capabilities and no operating manual for recovery; the post-turn validator could not detect “claimed/should show media but did not”.
5. Delivery bubble groups did not adapt card proportions/limits by item count, and multi-deliverable bubbles could overflow.
6. An interactive-app run that failed acceptance and reopened created a second board/library item, duplicated all four `run_steps` rows, published the app even when verification failed, delivered app cards after a failure reply, showed the delegated task prompt as the app summary/thumbnail, and labelled the card with the retired word `画板`.

## Decision

### 1. Chat-native settings & device lifecycle

- Remove the Appearance “称呼” card, the Memory “轻整理记忆与文稿” card, and the Security “隔离运行” row from Settings. No non-editable configuration entries remain in Settings.
- Add two inline-memory Turn tools: `update_companion_name({ display_name })` (updates `character_config_v1.display_name` and syncs identity notes) and `tidy_memory({ dry_run? })` (runs managed `runNightlyHousekeeping`). The Agent Core prompt, handbook and post-turn validator recognize both. Renaming and memory tidying now happen through conversation only.
- `DeviceDataSection` becomes a complete device manager: pairing wizard (QR + link + copy + steps + expired state + expandable manual pairing ID/secret), connected-device list (platform icon/label, current-device badge, last active/paired time, inline two-step remove confirmation, refresh, history note).
- Pairing links stay `/?pair=...&secret=...` and the client parses both `pair`/`pair_id` and `secret`/`pair_secret` in query or hash; after redemption the URL parameters are cleared. `OnboardingHero` is redesigned with clear Day-0 steps, a link-first new-device page (pairing details auto-filled, optional manual edit), paste-a-pairing-link auto-fill for manual entry, and a clearer step-2 model picker.

### 2. Progressive model editor & cache pricing

- `ModelEditModal` opens with Advanced Configuration collapsed every time. Basic identity/limits are one compact section; price reference and optional custom rates form a clean card showing official Input/Output/Cache read/Cache write values when catalogued; optional custom fields cover all four rates; Advanced contains modalities/capabilities/reasoning and shows a one-line summary while collapsed.
- Optional `cacheWriteCostPer1M` is added to `ModelEntryV2Schema`, `ModelProfileSchema`, `ModelRouteCandidateSchema`, `ModelRoute` and web types; migrations map it through provider/studio conversion and backend test-route pricing. `cacheReadCostPer1M`/`cacheWriteCostPer1M` are persisted on model entries and survive provider-v2 round trips. No DB migration is needed because provider config is JSON.

### 3. Generic rich-media presentation, self-handbook & manifest

- Replace the specialized `present_media({ kind: "avatar_gallery" })` branch with one generic contract: `present_media({ blocks?, library_item_ids?, asset_ids?, asset_paths?, title? })`.
  - `library_item_ids[]` resolves any Collection item by MIME/kind into image/video/audio/file/board_preview blocks.
  - `asset_ids[]` resolves generated manifest IDs (`avatar:all`, `avatar:<state>`, `avatar:working-enter|loop|exit`) and `asset_paths[]` resolves only manifest-listed companion asset paths. Unknown IDs fail with actionable guidance/targets instead of inventing URLs.
  - The image/video/audio/file/gallery/board_preview blocks remain the single stream presentation layer; there is no avatar-only presentation tool.
- Add immutable versioned kernel handbook (`interaction/self-handbook.ts`, versioned `AILORA_HANDBOOK_VERSION`, currently `1.1.0`) with desk map, Turn capabilities, presentation law, Task handoff contract, memory/identity rules, recovery/escalation matrix and maintenance rules. The static handbook lives in the immutable prompt prefix; a generated `<self_manifest>` is injected into the dynamic context and lists the actual companion name/avatar mode, all seven presence states, exact poster/video paths, preset `working` enter/loop/exit clips, and valid presentation targets. One `delegate_worker` call creates one Task and at most one interactive app; multi-app requests call `delegate_worker` once per app so each app gets its own run, board and delivery card.
- The avatar contract remains seven user-visible presence states (`idle`, `listening`, `thinking`, `working`, `wait`, `quiet`, `done`); all 16 app companion media files are used; docs-only marks/showcase stay outside runtime. Custom avatar packs resolve stored per-state media with `idle` fallback. The stale `customize_companion_avatar` reference in `docs/skills/companion-avatar/SKILL.md` is corrected to the actual worker skill/desk-bridge persistence.
- The post-turn validator gains a `presentation` category: claims that media was shown and requests to see avatar/media without a successful `present_media` call trigger one corrective retry with manifest guidance, then fail to an honest fallback reply. Public handbook documentation lives in `docs/18-ailora-self-handbook.md`.

### 4. Adaptive delivery groups & app delivery integrity

- Delivery bubble groups cap width (`min(100%, 560px)`) and preview the first three deliverables with count-aware layout: one compact card, two equal columns, three compact columns on desktop; single column on mobile; overlay lists adapt in an auto-fit grid with capped card heights. `data-total` and per-group `data-count` drive CSS ratios.
- One run owns at most one board: `findExistingBoardForTask` and `createSqliteFallbackDeskBridge.publishBoard` match `config_json.source_run_id` and update the existing board/library item in place on acceptance reopen; no duplicate app is created.
- `executeInteractiveAppPipeline` publishes only after interactive verification passes; verification failure returns `status: 'failed'` with `ERR_INTERACTIVE_APP_INVALID` and publishes nothing. App pipeline step rows use deterministic idempotency keys and fixed indices (start 0 / build 1 / steer 2 / verify 3 / complete 4) so retries update rather than duplicate steps; read paths (`/api/runs/:id`, Watch projection) also dedupe legacy repeated `(step_index, capability)` evidence.
- Interactive-app runs that fail (including after acceptance reopen) never attach a `delivery_group`/board bubble to the failure reply; other failed deliverables keep the partial-delivery contract. Board summaries are clean UX text (`可交互应用，点击卡片即可打开使用。`) and legacy config summaries that match run intent/prompt text are suppressed.
- `board_preview` blocks include optional `library_item_id` and render as a live sandboxed app preview (`<iframe sandbox="allow-scripts">`, scaled, pointer-events none) fetched from `/api/library/:id/raw` (boards list fallback for old blocks), with title/clean summary and the label **`应用` / App** — never `画板`.

### 5. Mandatory process rules

Added to `AGENTS.md` §5.8:

1. E2E smoke runs are not complete until the captured real-browser screenshots (desktop and mobile for changed surfaces) have been visually inspected; visual defects must be fixed before delivery.
2. Every round's progress report must be checked item-by-item against the user's original message from the start of that round before delivery, explicitly noting any unfinished/missing item.

## Consequences

- Settings no longer exposes unchangeable or conversation-owned controls; device pairing works from a scanned link with one confirmation and connected devices are manageable.
- Model configuration is calmer and supports cache input/output pricing; models receive a generated self-manifest and operating handbook, with deterministic validation against “say without showing”.
- Delivery groups stay bounded and readable for any count; a reopened/failed app no longer duplicates apps, steps or failure-time delivery bubbles, and app cards show a real preview labelled 应用.
- Tests: model/settings/device/onboarding unit tests, server tests for rich media, rename/tidy tools, board reuse, step dedupe, validator presentation gate, delivery card preview/adaptive layout; E2E smoke screenshots plus visual acceptance.
