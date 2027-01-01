# ADR-0124: Architecture Consolidation, Performance & UX Root-Cause Refactoring

- **Status**: Accepted (2027-01-01; Stage 0 Contracts Locked)
- **Domains**: Architecture / Protocol / DB / Capabilities / Worker / Orchestrator / Interaction / Steward / LLM / Web UI / Deploy / Docs / Testing
- **Amends**:
  - Amends [`ADR-0123`](0123-unified-agent-loop-async-inbox-and-shared-workspace.md) (replaces hard `maxSteps=30` subagent failures with resumable soft step checkpoints and generalized stagnation detection; restores strict Append-Only in-loop prefix caching with deterministic 1568px ingest resize, 16 MiB / 32-image ceilings, and two-stage threshold batch compaction; decouples `MAX_ACTIVE_SUBAGENTS` from static `'paused'` runs; adds pure-contract async-return semantics without loop interceptors)
  - Amends [`ADR-0062`](0062-agent-plugins-unified-abstraction.md) / [`ADR-0093`](0093-structural-trust-and-direct-stateful-mcp.md) / [`ADR-0098`](0098-settings-context-gauge-voice-hotwords-and-plugins-clarity.md) / [`ADR-0122`](0122-coherent-main-presentation-multimodal-skills-and-turn-resilience.md) (adopts 2026 `.claude-plugin/plugin.json` unified plugin standard alongside `agentskills.io`, direct MCP, and `agent-plugins.org/1.0.0`; adds `agent` & `hook` component types with fail-closed host-command hook isolation; fixes sandbox skill egress routing; removes obsolete pseudo-skills & synthetic built-in plugin list clutter; simplifies Settings `插件` tab to one unified installed list)
  - Amends [`ADR-0057`](0057-model-config-single-source-api.md) / [`ADR-0060`](0060-proactive-delivery-and-heartbeat-alignment.md) / [`ADR-0075`](0075-single-model-binding-and-user-authoritative-reasoning.md) / [`ADR-0029`](0029-settings-audit-permissions-and-quiet-feedback.md) / [`ADR-0110`](0110-browser-surface-separation-mailbox-management-and-settings-clarity.md) (converges model configuration to a 2-tier model honoring 100% user-selected model & `reasoning_effort` with zero silent downgrade; wires `agent-loop-runtime` to real 2-tier routing; connects Steward heartbeat & look-candidates into `thread_inbox`; slims Settings controls while preserving `动态小像`, restore-default-avatar, and skin picker in `外观`; makes public read-only `web_fetch` always auto-allowed while keeping all security gates intact)
  - Amends [`ADR-0033`](0033-settings-chat-native-self-handbook-and-app-delivery-integrity.md) (replaces dead `task_kind === 'avatar_pack'` branch with vendor-neutral headless `memory(action="set_avatar")`; bumps Self-Handbook to `2.1.0` with dynamic anti-drift verification `scripts/check-self-handbook.mjs`)
  - Amends [`ADR-0044`](0044-design-system-v2-1-calm-palette-tokens-fonts-and-motion-icons.md) / [`ADR-0097`](0097-wan-startup-bootstrap-and-api-compression.md) / [`ADR-0114`](0114-mobile-first-pwa-sidepanel-and-frontend-destorm.md) / [`ADR-0118`](0118-monolith-decomposition-and-react-query-sync.md) (hardens Service Worker against stalled fetches and auth-redirect cache poisoning; upgrades `SurfaceBoundary` recovery; replaces Collection card `<video preload="metadata">` with cached `GET /api/library/:id/poster` & bounded concurrency; adds Settings per-tab lazy API loading; tunes `cloudflared` repo deployment templates)

## 1. Context & Root-Cause Analysis

Following the unified `AgentLoop`, async `thread_inbox`, and shared-workspace consolidation in ADR-0123, production profiling and architecture review identified six root-cause structural gaps across runtime execution, plugin interoperability, model/Settings coherence, avatar customization, self-handbook drift, and WAN/PWA resilience:

1. **In-Loop Cache Invalidation, Hard Step-Ceiling Crashes & Polling Waste (WS1)**:
   - Calling `maskOldVisualObservations` and `maskModelTrajectoryObservations` unconditionally on every step inside `AgentLoop` mutated historical entries of `messages[]` on every iteration, invalidating provider KV prompt-cache prefixes below compaction thresholds.
   - Hitting `maxSteps=30` failed long-running subagents terminally (`ERR_MAX_ROUNDS`), discarding momentum instead of yielding a resumable checkpoint; meanwhile counting static `'paused'` runs against `MAX_ACTIVE_SUBAGENTS = 6` risked starving new interactive subagents.
   - Identical-only repeat detection missed period-2 alternating tool loops (`A -> B -> A -> B`) and consecutive all-error spirals.
   - Ambiguous tool contracts tempted `main` into polling `manage_subagents` after `spawn_subagent` rather than returning cleanly and letting `thread_inbox` wake it automatically.
2. **Plugin Fragmentation, Sandbox Egress Bug & Pseudo-Plugin Clutter (WS2)**:
   - Community 2026 plugins increasingly ship `.claude-plugin/plugin.json` unifying `skills/<name>/SKILL.md`, `.mcp.json`, `agents/`, and `hooks/`. Rejecting valid community packages or exposing raw host hooks creates both ecosystem friction and RCE risk.
   - `sandbox-tools.ts` and `shell-job-tool.ts` gated custom skill `egress_domains` behind `buildNetworkAvailable` and passed `network_profile: 'build'` instead of routing approved domains through `network_profile: 'egress'` gated by `egress_profile.enabled`.
   - Obsolete `docs/skills/media-understanding/SKILL.md` and `docs/skills/companion-avatar/SKILL.md` duplicated native 5-modality `read` and avatar controls, while synthetic `ailora-builtin v1.0.0` cluttered the Settings `插件` tab alongside raw `allowed_tools` strings.
3. **3-Tier Model Drift, Disconnected Heartbeat & Overloaded Settings (WS3)**:
   - `agent-loop-runtime.ts` hardcoded `scenario: 'creation', tier: 'balanced'` instead of resolving a clean 2-tier model configuration (Main + optional Subagent override / per-template override), while the legacy "轻快与后台" tier contradicted ADR-0123's zero-silent-downgrade contract.
   - `steward/heartbeat.ts` and `look-candidates.ts` were not yet wired as low-priority private wakeups into ADR-0123's `thread_inbox` so the real Main Agent decides naturally whether to speak or emit `[NO_REPLY]`.
   - Redundant toggles (`auto_approve_personality_edits`, `proactive_reminders_enabled`, `heartbeat_enabled`, `web_fetch`) and misplaced cards (`VoiceInputCard` in `模型`, `show_receipt_entry` in `外观`, uncompressed `hostAgents` in `设备与备份`, dead `.companion-edit-pen` on `CompanionPanel`) added Settings friction without meaningful user control.
4. **Dead `avatar_pack` Skill Path (WS4)**:
   - `builtin-agent.ts` retained an unreachable `task_kind === 'avatar_pack'` branch instead of exposing a clean, vendor-neutral headless `memory(action="set_avatar")` action backed by `applyAvatarPack` and `/api/character/avatar/:packId/:filename`.
5. **Self-Handbook Drift (WS5)**:
   - Manual handbook updates drifted from live `TOOL_REGISTRY`, `memory` actions, and Settings tabs because no dynamic verification gate cross-checked the handbook against compiled protocol registries.
6. **PWA Stall, Auth-Redirect Cache Poisoning, Collection Media Storms & Settings Request Burst (WS6)**:
   - Unbounded Service Worker fetches and permissive caching allowed slow WAN requests to hang indefinitely and reverse-proxy auth redirects (`opaqueredirect` / `text/html`) to poison immutable `/assets/*` entries.
   - Lazy surfaces lacked retry/timeout/escape controls; Collection grid cards mounted `<video preload="metadata">` simultaneously; opening Settings fired all 13 tab APIs upfront; and repo `cloudflared` templates forced `--protocol http2` instead of preferring auto/QUIC negotiation.

## 2. Hard Invariants & Non-Goals (Zero Exceptions)

1. **All 19 Boundary Elements Preserved**: `scripts/boundary-matrix.mjs` remains strictly unchanged (`server-interaction` NEVER imports `server-worker`, `server-capabilities`, or `server-vault`; `server-worker` NEVER imports `server-vault`).
2. **100% User-Authoritative Model & `reasoning_effort`**: ZERO hidden `maxOutputTokens` soft caps and ZERO silent `reasoning_effort` or model downgrades across Main, Subagents, and Maintenance.
3. **Zero Patch/Debt Mindset**: ZERO tool-name or keyword special-case interceptors inside `AgentLoop`; ZERO host RCE from third-party plugin `hooks/`; ZERO fragile hardcoded tool-name banlists in anti-drift checks.
4. **UI/UX Strict Scope**:
   - **NEVER** add an inline chat progress bar in `#chatScroll` (preserve Ailora's calm serif dialogue stream, `SoundRibbon`, and `progress.state` chrome).
   - **NEVER** add a DND ("免打扰时段" / quiet-hours) UI in `分寸` (reaffirming ADR-0060).
   - **MUST PRESERVE** in `设置 → 外观`: the `动态小像` (`liveVideoEnabled`) toggle, the restore-default-avatar button (`onRestoreDefaultAvatar`), and the companion skin picker (`COMPANION_SKIN_IDS`).
5. **Security & Taint Red Lines Unchanged**: Untrusted-content delimiters (`packages/protocol/src/untrusted-content.ts`), `approval/` fail-closed out-of-band decisions, Vault `cred://` surrogate isolation, SSRF/private-network guards, and `origin_channel === 'inbound_email'` taint isolation remain strictly enforced.

## 3. Decision — The Six Workstreams

### 3.1 WS1 — `AgentLoop`, Pure-Contract Async-Return, Soft Step Checkpoints & Append-Only Prefix Cache

1. **Pure-Contract Async-Return for `spawn_subagent`**:
   - `TOOL_REGISTRY.spawn_subagent` explicitly specifies that spawning starts a background subagent and returns immediately (`{ run_id, subagent_name, workspace_cwd }`); the subagent wakes `main` automatically via `thread_inbox` on completion, soft-checkpoint pause, question, block, or error.
   - `TOOL_REGISTRY.manage_subagents` explicitly specifies on-demand user-requested inspection or lifecycle control (`list | inspect | pause | resume | stop`) only — `main` MUST NOT poll `manage_subagents` in a loop after spawning.
   - Enforced purely via tool schemas/descriptions and Main Agent system contract — **ZERO tool-name or keyword interceptors inside `AgentLoop`**.
2. **Resumable Soft Step Checkpoints (Replacing Hard `maxSteps=30` Terminal Failure)**:
   - Segment defaults: `SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT = 30` (subagents), `MAIN_STEP_BUDGET_SEGMENT_DEFAULT = 24` (main), bounded by `SUBAGENT_MAX_RESUME_SEGMENTS = 10` alongside existing `max_cost_usd` and `timeout_ms` fuses.
   - When a subagent reaches its segment step budget without completing, `AgentLoop` yields cleanly so `agent-loop-runtime` transitions the run to `status = 'paused'` (NOT `failed`) with structured `SubagentCheckpointMetadataSchema` persisted in `runs.recovery_state_json` (and surfaced on `SubagentRunSummarySchema`, `SubagentInspectSummarySchema`, and `subagent.status` WS frames):
     - `paused_reason: 'step_checkpoint'`
     - `cumulative_steps`: monotonic step count across all segments
     - `resume_segments`: count of resumed segments
     - `step_budget_segment`: active segment budget
   - Full `worker_conversation_v1` trajectory (`saveSubagentConversationV1` in `run_context`) is preserved intact and restored seamlessly on `manage_subagents(action='resume')` or `send_message(to=<run>, kind='instruction')`.
   - On pausing at a step checkpoint, the subagent sends a private `send_message(to='main', kind='progress')` wakeup into `thread_inbox` summarizing completed work, artifacts written, and remaining next steps.
3. **Decoupled Lane 2 Active Cap & Bounded Paused Retention**:
   - `MAX_ACTIVE_SUBAGENTS = 6` (Lane 2 `interactive`) and `MAX_ACTIVE_CRON_SUBAGENTS = 2` (Lane 3 `cron`) count ONLY actively executing runs (`status IN ('queued', 'running')`), NEVER static `'paused'` (or `'awaiting_approval'` / `'awaiting_user'`) runs.
   - Per-thread paused subagent retention is bounded at `MAX_PAUSED_SUBAGENTS_PER_THREAD = 12`; Steward housekeeping expires stale unclaimed checkpoint pauses after `PAUSED_SUBAGENT_TTL_MS = 24h` (`24 * 60 * 60 * 1000` ms) so paused checkpoints never accumulate unboundedly.
4. **Generalized Stagnation Detection**:
   - Extends `AgentLoop` stagnation detection beyond identical consecutive calls (`repeat_call`, `A -> A -> A -> A`) to detect:
     - **Period-2 alternating cycles** (`period2_cycle`, `A -> B -> A -> B` across `STAGNATION_PERIOD2_MIN_CYCLES = 2` full cycles).
     - **Consecutive all-error steps** (`consecutive_errors`, `STAGNATION_CONSECUTIVE_ERROR_STEPS = 4` consecutive steps where every tool call failed).
   - Subagents hitting stagnation pause cleanly (`paused_reason: 'stagnation'`, `stagnation_kind`) with a private diagnostic wakeup to `main`, or terminate with structured `ERR_FUSE_REPEAT_CALL` without wasting tokens. ZERO `maxOutputTokens` or `reasoning_effort` caps.
5. **Strict Append-Only In-Loop Prefix Cache & Two-Stage Threshold Batch Compaction**:
   - **Delete unconditional per-step masking**: `AgentLoop` MUST NOT call `maskOldVisualObservations` or `maskModelTrajectoryObservations` on every step below threshold. Below compaction/media thresholds, `messages[]` is strictly append-only across consecutive tool steps so provider KV prompt-cache prefixes stay 100% intact.
   - **One-time deterministic ingest resize (`worker/multimodal-read.ts`)**: images encoded into model observations are deterministically downscaled once at ingest when exceeding `READ_IMAGE_MAX_LONG_EDGE_PX = 1_568` (preserving original files on disk and in Collection completely untouched).
   - **High-water inline media ceiling**: `AgentLoop` tracks inline binary/image bytes and image counts across the active loop against `IN_LOOP_INLINE_MEDIA_MAX_BYTES = 16 MiB` and `IN_LOOP_INLINE_IMAGE_MAX_COUNT = 32` to prevent HTTP 413 payload-too-large errors.
   - **Two-stage threshold batch compaction**: ONLY when context pressure reaches the synchronous compaction trigger (`75%` of `contextWindow`) OR inline binary/image ceilings are exceeded:
     1. **Stage 1**: run batch soft masking (`maskOldVisualObservations` preserving the latest step's visual block + `maskModelTrajectoryObservations`) and re-measure.
     2. **Stage 2**: if still over threshold, run paired-tool-call-safe `compactPairedModelMessages` down to the 40% low-water target.
     - After batch compaction completes, `AgentLoop` immediately resumes strict Append-Only operation until the next threshold crossing.
   - **Cross-turn hygiene preserved**: `projectHistoryForModel` continues masking/projecting older turns at turn boundaries, and `openai_chat` temporary `role: 'user'` visual observation blocks continue preventing provider HTTP 400 rejections.

### 3.2 WS2 — 2026 Unified Plugin Standard, Sandbox Egress Fix, Chat-First Install & Pseudo-Plugin Cleanup

1. **Four First-Class Plugin Package Formats (`PluginPackageFormatSchema`)**:
   - `claude_plugin_v1`: `.claude-plugin/plugin.json` (`ClaudePluginManifestSchema`, `CLAUDE_PLUGIN_MANIFEST_REL_PATH = '.claude-plugin/plugin.json'`) unifying `skills/<name>/SKILL.md`, `.mcp.json`, `agents/*.md`, and `hooks/`.
   - `agentskills_dir_v1`: standalone `agentskills.io` directory skill (`SKILL.md` + optional `scripts/`, `references/`, `assets/`).
   - Standalone direct MCP (`direct_mcp`).
   - `agent_plugin_v1`: legacy `agent-plugins.org/1.0.0` (`plugin.json` + `skills/` + `mcp.json`).
   - Unified component types (`PluginComponentTypeSchema`): `'skill' | 'mcp' | 'agent' | 'hook' | 'unsupported'`. WS2 adds forward-only pure-LF migration `0011_plugin_components_unified_types.sql` (`@requires-foreign-keys-off`) widening `plugin_components.component_type` SQLite `CHECK` constraint to `('skill', 'mcp', 'agent', 'hook', 'unsupported')` while preserving all existing rows, foreign keys, and indexes.
2. **Strict Security Red Lines for `agents/` & `hooks/` + Sandbox Env**:
   - Plugin `agents/` definitions load strictly as depth-1 subagent templates (`MAX_SUBAGENT_DEPTH = 1`), routed through `resolveCustomSubagentTools` (ALWAYS subtracting `SUBAGENT_FORBIDDEN_TOOL_NAMES` — zero spawn, zero memory/persona writes, zero direct user bubbles, untrusted-content delimiters).
   - Plugin `hooks/` are parsed and recorded without rejecting valid community plugins, enforcing **strict fail-closed isolation against host RCE**:
     - Only explicitly supported side-effect-free declarative/sandboxed hooks may hold `hook_isolation_status: 'declarative_allowed'`.
     - Any hook specifying a host shell command or host-executable script MUST be stored with `hook_isolation_status: 'host_command_disabled'`, `host_command_disabled: true`, `enabled: false`, and an explicit plain-language `isolation_notice` surfaced prominently in BOTH the installation confirmation card (`hook_isolation_notices`) and the plugin detail view — **NEVER executed on the host and NEVER silently dropped**.
   - Sandboxed execution injects `CLAUDE_PLUGIN_ROOT` (`SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR`) pointing strictly to the read-only mounted plugin directory inside the sandbox alongside read-only `AILORA_SKILLS_DIR` (`/skills:ro`) and writable per-dataDir `local-exec-cache` / `workspace/tools/`.
3. **Single-Card Static Permission Suggestions & Sandbox Egress Routing Bug Fix**:
   - Package staging computes `PluginSuggestedPermissionsSchema` (`sandbox_shell`, explicit non-wildcard `egress_domains` validated via `isValidEgressDomain`, `reasons`) from bundled scripts and explicit hostnames, presenting them on ONE out-of-band confirmation card (`PluginCardDecideSchema` carries explicit user confirmation `approve_sandbox_shell` / `approved_egress_domains`; never model-self-approved).
   - **Sandbox Egress Routing Fix (`worker/tools/sandbox-tools.ts` & `worker/tools/shell-job-tool.ts`)**:
     - Decouple custom skill `egress_domains` from `buildNetworkAvailable` and gate strictly on `egress_profile.enabled` (surfaced on `BrokerHealthResponseSchema` and `SandboxRuntimeStatusSchema.egress_profile`).
     - When NOT `origin_channel === 'inbound_email'` tainted AND an active skill holds approved non-wildcard `scope.egress_domains`, execute with `{ network_profile: 'egress', egress_allowlist }` (not `'build'`). `inbound_email` turns ALWAYS stay fail-closed at `{ network_profile: 'none' }`.
4. **Zero Layer-1 Cache Bust for Skill/Agent/Hook Toggles**:
   - Pure skill, agent, or hook enable/disable toggles update only Layer 3 (`<workspace_snapshot>` Tier-1 dynamic index), incurring **0 Layer-1 prompt-cache invalidation** (Layer 1 tool definitions change only if deferred `mcp` transitions between 0 and >=1 enabled servers).
5. **Pseudo-Plugin Cleanup & Unified Settings `插件` Tab**:
   - Delete obsolete `docs/skills/media-understanding/SKILL.md` (superseded by native 5-modality `read`) and `docs/skills/companion-avatar/SKILL.md` (superseded by headless `memory(action="set_avatar")`).
   - Retain `docs/skills/interactive-app/SKILL.md` strictly as an internal engineering guide excluded from the user-facing plugin list (remove synthetic `ailora-builtin v1.0.0` from user plugin listings and never expose raw `allowed_tools` arrays in Settings UI).
   - Simplify Settings `插件` tab to one clean unified installed-plugins list aligned with chat-first installation via `manage_plugins` (retaining detail inspection, hook isolation notices, MCP connection test/policy, enable/disable, and removal).

### 3.3 WS3 — 2-Tier Model Config, Heartbeat-to-Inbox Loop & Targeted Settings Slimming

1. **`模型` Tab — 2-Tier Model Configuration & Real Runtime Wiring**:
   - Replace the 3-tier UI (`日常与主谈` / `深度与创作` / `轻快与后台`) with a clean **2-Tier Model Configuration** backed by `TwoTierModelRoutingSchema` & `resolveTwoTierModelSelection` (`packages/protocol/src/model-routing.ts`) and lossless additive fields on `llm_providers_v2`:
     1. **Tier 1 — Main Agent (`主对话模型`)**: primary model reference + explicit `reasoning_effort`.
     2. **Tier 2 — Subagents (`子代理模型`)**: defaults to **follow Main (`跟随主对话`)** with an optional unified override (`subagentDefaultModelRef` + `subagentDefaultReasoningEffort`) AND a default-collapsed L2 `Disclosure` exposing optional per-template overrides for the 4 built-in templates (`research`, `worker`, `browser`, `email`).
   - Remove the "轻快与后台" tier from UI and routing defaults: maintenance/background tasks (`steward`, `watch`, `quick`) default to **follow Main** with **ZERO silent downgrade** and **ZERO hidden `maxOutputTokens` caps**.
   - **Lossless Migration**: legacy `llm_providers_v2` rows continue parsing seamlessly (`primaryModelRef`/`dialogue` -> Main; explicit distinct `worker` -> unified subagent override; legacy fields preserved cleanly without breaking older backups).
   - **Runtime Wiring**: update `apps/server/src/orchestrator/agent-loop-runtime.ts` to resolve the real 2-tier selection for `main` and each subagent template instead of hardcoded `scenario: 'creation', tier: 'balanced'`.
   - Move `VoiceInputCard` ("语音输入") from `模型` to `分寸`.
2. **`分寸` Tab — Slimming & Heartbeat-to-Inbox Closed Loop (Zero DND UI)**:
   - **STRICTLY ZERO DND ("免打扰时段") UI** in `分寸`.
   - Delete 3 switches from UI: `auto_approve_personality_edits`, `proactive_reminders_enabled`, and `heartbeat_enabled`. Runtime defaults all 3 to always-on (`true`), ignoring legacy `false` values in existing SQLite rows or imported backups while keeping backup import schema (`RestoredUiPrefsSchema`) 100% compatible.
   - Retain `memory_paused` ("暂停自动记录新记忆") and the read-only live active-thread `对话上下文` 5-segment token breakdown gauge.
   - Move `show_receipt_entry` ("显示回复出处入口") from `外观` into `分寸`, and move `VoiceInputCard` ("语音输入") from `模型` into `分寸`.
   - **Heartbeat-to-Inbox Loop**: wire `steward/heartbeat.ts` + `steward/look-candidates.ts` into ADR-0123's `thread_inbox`! Non-urgent proactive candidates enqueue a low-priority private wakeup (`kind: 'routine_event'`, `priority: HEARTBEAT_INBOX_PRIORITY = -10` so user messages `0` and explicit reminders `REMINDER_INBOX_PRIORITY = 100` always preempt) that wakes the **real Main Agent** to decide naturally whether to reach out warmly or finish silently with `[NO_REPLY]` — strictly preserving Lane 3 zero-deferral reminders and Lane 4 bounded deferral (`5m`/`30m`, zero `paused`-run starvation).
3. **`外观` Tab & `CompanionPanel`**:
   - Move `show_receipt_entry` out to `分寸`.
   - **MUST PRESERVE** in `外观`: `动态小像` (`liveVideoEnabled`) toggle, restore-default-avatar button (`onRestoreDefaultAvatar`), and companion skin picker (`COMPANION_SKIN_IDS`), alongside themes, interface language, font scales, and motion intensity.
   - In `CompanionPanel.tsx`: remove ONLY the avatar bottom-right edit pencil button (`.companion-edit-pen`) and its dead whisper-prefill callback/copy (`"请把虚拟形象改成 "`).
4. **`权限与凭据` Tab**:
   - Delete the `web_fetch` ("自动读网页") toggle from Settings UI.
   - Backend `PermissionEngine` always auto-allows public read-only `web_fetch` (ignoring legacy `web_fetch: 'ask'` in DB/backups) while preserving 100% of SSRF/private-network blocking, authentication checks, `browser='deny'`, and `inbound_email` taint isolation.
   - Retain compact `Ailora 自己会做的事`, `发件邮箱`, `安全存储` (`个人密码本`), and `已保存的登录状态`.
5. **`设备与备份` Tab**:
   - Wrap `hostAgents` ("本机代码助手") inside a default-collapsed L2 `Disclosure` displaying a concise readiness summary (e.g. detected/ready count).

### 3.4 WS4 — Headless `memory(action="set_avatar")` & Backup Compatibility

1. **Delete Dead `avatar_pack` Worker Branch**:
   - Remove the unreachable `task_kind === 'avatar_pack'` dispatch branch in `apps/server/src/worker/builtin-agent.ts` (and dead `avatar_pack` classification in `interaction/tool-helpers.ts`) while preserving `applyAvatarPack` (`main.ts` / `deskBridge`) and `/api/character/avatar/:packId/:filename`.
2. **Vendor-Neutral Headless `memory(action="set_avatar")`**:
   - Extends `MemoryToolActionSchema` (`['set_preference', 'rename', 'edit_doc', 'tidy', 'set_avatar']`) and `MemoryToolInputSchema` with optional `path`, `states` (7 presence states `idle | listening | thinking | working | wait | done | quiet`), `style_note`, and `restore_default: true`.
   - Works cleanly with any local workspace image/loop-video produced by any tool, skill, MCP, or user upload (zero vendor lock-in).
   - Runtime enforces workspace path containment, `O_NOFOLLOW` symlink rejection, magic-byte MIME validation (PNG/JPEG/WebP + MP4/WebM loop video; no arbitrary scripts/HTML), byte-size bounds, atomic installation into `<dataDir>/library/avatars/<packId>/`, and SSE `identity.updated` broadcast (blocked fail-closed on `inbound_email`).
3. **Encrypted Backup & Restore Parity**:
   - Encrypted backup export/restore preserves custom `library/avatars/` packs, 2-tier `llm_providers_v2` assignments/template overrides, and unified plugin components (`claude_plugin_v1` / `agent` / `hook`) while staying backward-compatible with pre-ADR-0124 backup archives.

### 3.5 WS5 — Self-Handbook v2.1.0 & Dynamic Anti-Drift Gate (`scripts/check-self-handbook.mjs`)

1. **Handbook Synchronization (`AILORA_HANDBOOK_VERSION = '2.1.0'`)**:
   - Update `apps/server/src/interaction/self-handbook.ts` and `docs/18-ailora-self-handbook.md` to version `2.1.0`, accurately documenting async-return subagents, soft step checkpoints, unified plugins, 2-tier model configuration, slimmed Settings tabs, headless `memory(action="set_avatar")`, and always-on public read-only `web_fetch`.
2. **Dynamic Anti-Drift Verification Script (`scripts/check-self-handbook.mjs`)**:
   - Supports `--self-test` and is wired into `pnpm verify` by WS5 (note: not wired into `package.json` during Stage 0 so `pnpm verify` stays green until WS5 creates the script).
   - Dynamically inspects the compiled `@ailora/protocol` `TOOL_REGISTRY`, `toolsForMainAgent`, and `MEMORY_TOOL_ACTIONS` (ZERO fragile hardcoded retired-tool banlists):
     - Verifies every active `main` tool and every `memory` action appears in `AILORA_SELF_HANDBOOK` and `docs/18-ailora-self-handbook.md`.
     - Detects unknown snake_case tool references in the handbook, `docs/18-ailora-self-handbook.md`, and remaining `docs/skills/**/SKILL.md` files that are absent from `TOOL_REGISTRY`.
     - Verifies exact 7 Settings tab names and version parity between `AILORA_HANDBOOK_VERSION` and `docs/18-ailora-self-handbook.md`.

### 3.6 WS6 — Frontend Unstuck, Auth-Redirect Defense, Collection Posters, Settings Lazy-Load & `cloudflared` Tuning

1. **Service Worker Timeout & Auth-Redirect Poisoning Defense (`apps/web/public/sw.js`)**:
   - Wrap network fetches with `AbortController` timeouts (`12–15s`) so hung WAN links never block UI boot or lazy chunk loads forever.
   - Strictly refuse caching `response.type === 'opaqueredirect'`, non-2xx responses, or `text/html` MIME responses when serving immutable `/assets/*` JS/CSS/font bundles (preventing Cloudflare Access or reverse-proxy login redirects from poisoning the SW cache).
2. **Resilient `SurfaceBoundary` & Idle Prefetch (`apps/web/src/components/ui/SurfaceBoundary.tsx`)**:
   - Add 1-retry lazy chunk recovery on dynamic import failure, always-accessible `Esc` / Close escape controls during loading and error states, and an 8-second soft timeout surfacing Retry / Close controls instead of an endless spinner.
   - Prefetch frequently used lazy chunks via `requestIdleCallback` while strictly honoring `navigator.connection?.saveData`.
3. **Collection Video Posters & Bounded Cover Concurrency**:
   - Add authenticated `GET /api/library/:id/poster` generating a cached single-frame low-size WebP/JPEG poster via `ffmpeg` (path-contained, cache-bounded, returning honest `204 No Content` fallback when `ffmpeg` is absent or the item has no video stream).
   - Remove `<video preload="metadata">` from `CollectionLiveCovers.tsx` cards and bound concurrent cover loads to `<= 4` near the viewport.
4. **Settings Dialog Per-Tab Lazy API Loading**:
   - Load Settings tab queries lazily per active tab via React Query `enabled` guards so opening the Settings dialog triggers `<= 2–3` API requests instead of firing all 13 endpoints upfront.
5. **Repo Deploy Templates & Ops Docs (`cloudflared` Tuning)**:
   - Update repo deployment templates and ops docs to remove forced `--protocol http2`, preferring auto/QUIC transport negotiation with tuned keepalive parameters and explicit fallback guidance (strictly repo files; never mutating live remote infrastructure).

## 4. Stage 0 Contract Lock & Stage 1 Parallel Workstream Ownership

Stage 0 commits ADR-0124, synchronized normative docs, and backward-compatible `@ailora/protocol` contract locks (`agent.ts`, `media.ts`, `runs.ts`, `sync.ts`, `plugins.ts`, `broker.ts`, `tool-registry.ts`, `model-routing.ts`, `index.ts`, and `protocol.test.ts`) cleanly on `main`. Stage 1 executes across six parallel workstreams with clean file ownership:

| Workstream | Scope & Ownership |
| :---: | :--- |
| **WS1** | `worker/agent-loop.ts`, `worker/multimodal-read.ts`, `orchestrator/agent-loop-runtime.ts`, `orchestrator/agent-roles.ts`, `orchestrator/checkpointer.ts`, `steward/housekeeping.ts` (soft step checkpoints, paused cap decoupling, generalized stagnation, Append-Only in-loop prefix cache + 1568px resize + 16 MiB/32-image ceiling + 2-stage threshold compaction). |
| **WS2** | `db/migrations/0011_plugin_components_unified_types.sql`, `config/plugin-format.ts`, `db/plugins/*`, `worker/tools/sandbox-tools.ts`, `worker/tools/shell-job-tool.ts`, `interaction/tools/workspace-system-tools.ts`, `interaction/routes/plugin-routes.ts`, delete `docs/skills/{media-understanding,companion-avatar}/SKILL.md`, simplify `apps/web/src/components/settings/PluginsSection.tsx` & `plugins/*`. |
| **WS3** | `llm/config-store.ts`, `llm/model-binding.ts`, `orchestrator/agent-loop-runtime.ts` (2-tier routing resolution), `steward/heartbeat.ts`, `steward/look-candidates.ts`, `approval/permission-engine.ts`, `interaction/routes/settings-char-routes.ts`, `apps/web/src/components/settings/{Models,MemoryRhythm,Appearance,Security,DeviceData}Section.tsx`, `CompanionPanel.tsx`. |
| **WS4** | `worker/builtin-agent.ts` (remove dead `avatar_pack` branch), `interaction/tool-helpers.ts`, `interaction/inline-memory-tools.ts` (`memory(action="set_avatar")`), `interaction/backup/*` (avatars, 2-tier model config, unified plugins). |
| **WS5** | `interaction/self-handbook.ts` (`v2.1.0`), `docs/18-ailora-self-handbook.md`, `scripts/check-self-handbook.mjs` (`--self-test`), wire into `package.json` / `scripts/verify-all.mjs`. |
| **WS6** | `apps/web/public/sw.js`, `apps/web/src/components/ui/SurfaceBoundary.tsx`, `interaction/routes/library-routes.ts` (`GET /api/library/:id/poster`), `apps/web/src/components/collection/CollectionLiveCovers.tsx`, `apps/web/src/components/SettingsDialog.tsx` (per-tab lazy loading), `deploy/` & ops docs (`cloudflared` tuning). |

## 5. Verification & Acceptance Gates

1. **Stage 0 Gates**: `pnpm build && pnpm typecheck && pnpm lint`, `pnpm --filter @ailora/protocol test`, `node scripts/check-boundaries.mjs`, `node scripts/check-adr-index.mjs`, `node scripts/check-public-repo.mjs`, `node scripts/check-agents-docs.mjs --self-test && node scripts/check-agents-docs.mjs`, and `node scripts/check-commit-message.mjs` pass cleanly with `MAIN_FIXED_PREFIX_TOKEN_BUDGET = 5_000` headroom intact.
2. **Stage 1–2 Functional & Security Regressions**:
   - **WS1**: tests proving strict Append-Only `messages[]` prefix stability across consecutive tool steps below threshold, two-stage threshold batch compaction (75% or `> 16 MiB` / `> 32` images), 1568px deterministic ingest resize leaving original files untouched, soft step checkpoint pause + resume preserving `worker_conversation_v1`, period-2 cycle & 4-error stagnation detection, and Lane 2 cap counting only `queued`/`running`.
   - **WS2**: tests covering `.claude-plugin/plugin.json` parsing (`skills`, `.mcp.json`, `agents`, `hooks`), fail-closed `host_command_disabled` hook isolation + UI notice, `CLAUDE_PLUGIN_ROOT` read-only env, `network_profile: 'egress'` gated by `egress_profile.enabled` decoupled from `buildNetworkAvailable` (and `inbound_email` staying `'none'`), zero `ailora-builtin` in user list, and migration `0011` passing `scripts/check-foundation.mjs`.
   - **WS3**: tests covering 2-tier model resolution (`main`, unified subagent override, per-template override, follow-Main default, maintenance follow-Main with zero silent downgrade), Heartbeat-to-Inbox low-priority wakeup + `[NO_REPLY]` + Lane 3/4 guarantees, always-on defaults ignoring legacy `false` prefs & `web_fetch: 'ask'`, preserved `动态小像`/restore-default/skin-picker in `外观`, removed `.companion-edit-pen`, and zero DND UI.
   - **WS4**: tests covering `memory(action="set_avatar")` (single path, 7-state map, `restore_default: true`, symlink/MIME/size/`inbound_email` fail-closed guards, SSE `identity.updated`), dead `avatar_pack` branch removal, and encrypted backup/restore round-trip.
   - **WS5**: `node scripts/check-self-handbook.mjs --self-test && node scripts/check-self-handbook.mjs` passing inside `pnpm verify`.
   - **WS6**: tests covering SW timeout & `opaqueredirect`/`text/html` cache refusal, `SurfaceBoundary` 1-retry / 8s timeout / `Esc` escape, `GET /api/library/:id/poster` caching & `204` fallback, `CollectionLiveCovers` zero `<video preload="metadata">` & `<= 4` concurrency, and Settings open request budget (`<= 3` requests).
3. **Full Release Gates**: `pnpm verify`, `pnpm test`, `pnpm e2e:phase2`, `pnpm e2e:extension`, `pnpm e2e:runner`, `node scripts/e2e-live.mjs --mode=smoke`, real desktop/mobile screenshot visual acceptance across changed surfaces, and fresh independent review (`ACCEPT`).
