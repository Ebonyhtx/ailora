# ADR-0122: Coherent Main-Thread Presentation, Worker Multimodal CodeAct, First-Class Agent Skills & Turn/Transport Resilience

- **Status**: Accepted (2026-12-31)
- **Domains**: Protocol / Capabilities / Worker / Evaluator / Orchestrator / Interaction / Sandbox Broker / Web UI / Docs / Testing
- **Amends**:
  - ADR-0040 / ADR-0047 / ADR-0120 (extends `worker` tool profile from 32 to **34** registered tools — 33 always-on + Goal-bound `commit_goal_changes` — by opening `inspect_image` to `['worker', 'verifier']` and adding local-first `transcribe_audio` to `['worker']`, while keeping `main` = **18** and `verifier` = **11** unchanged and preserving `sysTok + toolsTok <= 5,000`)
  - ADR-0041 / ADR-0061 / ADR-0089 (replaces the amnesic `fast_cheap` 800-char sidecar acceptance presenter with genuine main-thread contextual presentation takeover, replaces orphaned `run_context.handoff_internal_report` with canonical `SubagentHandoff.internal_findings`, and enforces strict draft vs. deliverable separation)
  - ADR-0034 / ADR-0062 / ADR-0093 / ADR-0096 (adds first-class `agentskills.io` directory skill packaging, persistent cross-run read-only skill mounts on both Docker `sandbox-broker` and zero-Docker `LocalWorkspaceExecClient`, dynamic Tier-1 skill/direct-MCP index injection, and single-card chat install/registration proposals via `manage_plugin`)
  - ADR-0085 / ADR-0089 / ADR-0114 / ADR-0116 (adds read-only loop stall convergence, clean non-Anthropic tool-less rescue without ghost `tools`/`toolChoice: 'none'`, lawful same-thread concurrent turn superseding, direct WS client heartbeat + lifecycle catch-up sync, uninterrupted streaming composer controls, and `InlineStreamFileCard` overflow containment)

## 1. Context & Five Systemic Root Causes

Production usage on zero-Docker native systemd Linux deployments with bubblewrap and mobile PWA clients surfaced five coupled architectural defects that cannot be fixed by prompt patches or regex lists:

1. **Disconnected Presentation & Findings Truncation**: `interaction/acceptance-presentation.ts` invoked an amnesic `fast_cheap` sidecar prompt capped at 800 characters and forbidden from using structured lists, detached from the user's thread history and preferences. Simultaneously, the worker `finish` tool instructed the worker to emit only "1–2 warm sentences for the user" while `run_context.handoff_internal_report` was written but never canonically delivered through `SubagentHandoff`. Rich research and multi-step findings were compressed twice before `main` could speak.
2. **Heuristic Scratch-to-Collection Pollution**: `worker/worker-deliverables.ts` (`ensureCollectionDeliverablePublished`) scanned workspace files with keyword/extension regexes and auto-published scratch scripts, intermediate JSON, and downloaded source media into Collection and chat `delivery_group` cards, even when the user asked only for an in-chat answer.
3. **Worker CodeAct Multimodal Blindness & Output Suffocation**: `inspect_image` was restricted exclusively to `verifier` (leaving `worker` unable to read screenshots, charts, slides, or video keyframes it produced or fetched), no local audio/video transcription tool existed for workspace media, and `WORKER_SANDBOX_OUTPUT_BUDGET` suffocated inline shell output at `80 lines / 800 B` while worker prompts prohibited reading `tool-outputs/*` spill files—preventing genuine CodeAct context offloading.
4. **Skill Standard & Zero-Docker Mount Friction**: Skills required Ailora-specific `agent-plugins.org/1.0.0` wrapping rather than supporting open-standard `agentskills.io` directory packages natively; `LocalWorkspaceExecClient` rejected persistent read-only skill mounts instead of matching Docker `sandbox-broker` cross-run reuse semantics; enabled skills and direct MCP servers lacked a concise Tier-1 dynamic index in `buildLiveWorkspaceSnapshot`; and installing a skill directory/git/HTTPS package or registering a direct MCP server from conversation lacked a single out-of-band confirmation card path.
5. **Main-Turn Rescue Fragility, Concurrent Turn 500s & Mobile Transport Stalls**: Non-Anthropic (`openai_chat`) empty-reply rescue calls passed stripped ghost `tools` alongside `toolChoice: 'none'`, provoking provider DSML/tool-grammar empty responses that silently dropped into `ERR_TURN_RESPONSE_INVALID`; submitting a follow-up message while a turn streamed could race into HTTP 500 or delete the optimistic user bubble while `POST /messages` misused `keepalive: true`; mobile tabs suffered half-open WebSockets without client ping/pong or `visibilitychange`/`pageshow`/`online` catch-up; streaming hid the composer send/interrupt control; and `InlineStreamFileCard` overflowed horizontally on long unspaced filenames.

Following mature 2025–2026 agent engineering paradigms—fold-to-main coherent presentation, CodeAct context offloading with full spill access, persistent open-standard skills, and managed session transport resilience—this ADR fixes all five root causes cleanly at the contract and runtime boundaries.

## 2. Decision

### 2.1 Pillar A — Coherent Main-Thread Presentation & Draft/Deliverable Separation

1. **Main-Thread Contextual Presentation Takeover (`interaction/acceptance-presentation.ts`)**:
   - Replace the amnesic `fast_cheap` / 800-char / no-list sidecar prompt with a genuine main-thread presentation turn inside `server-interaction`.
   - Load bounded recent thread messages and user preferences so `main` preserves conversation continuity, tone, and language.
   - Select `balanced` / `deep` tiers (falling back to `fast_cheap` only when higher tiers are unconfigured) with `MAIN_PRESENTATION_MAX_OUTPUT_TOKENS = 4_096` and `MAIN_PRESENTATION_TIMEOUT_MS = 60_000`, permitting natural Markdown formatting (headings, lists, tables, code blocks) when clarity benefits—never artificially capped at 800 chars.
   - Preserve 100% of safety invariants: Sole Presentation Exit (only `main` speaks to the user), `projectModelText` canonical projection, `containsInternalFailureLeak` fail-closed guard, untrusted wrapping of `SubagentHandoff.internal_findings` and artifact excerpts, and honest `env_unavailable` / `surface_only_unverified` / failed acceptance reporting.
2. **Thorough Private Internal Findings on Worker `finish` & `SubagentHandoff`**:
   - Reframe worker `finish` (`packages/protocol/src/tool-registry.ts`) as a private internal handoff to `main`: raise `summary` cap to `WORKER_FINISH_SUMMARY_MAX_CHARS = 24_000`, add optional `internal_findings` (`max 24_000` chars), and delete the "1–2 warm sentences for the user" instruction.
   - Add canonical optional `internal_findings` (`max SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS = 24_000`) and `delivery_mode` (`'conclusion_only' | 'deliverables'`) to `SubagentHandoffSchema`, retiring orphaned `run_context.handoff_internal_report` writes (while keeping `internal_report_ref` readable for historical rows).
3. **Strict Workspace Scratch vs. User Deliverable Separation**:
   - Export `DeliveryModeSchema = z.enum(['conclusion_only', 'deliverables'])` and wire optional `delivery_mode` across `DelegateWorkerInputSchema`, `VerificationBriefSchema`, `SteerVerificationBriefSchema`, `RouteBriefInput`, and `SubagentHandoffSchema`.
   - Delete regex/extension heuristic auto-publishing (`ensureCollectionDeliverablePublished` in `worker/worker-deliverables.ts`).
   - Only files explicitly marked via `write(publish_to_collection: true)`, `finish.deliverable_paths`, or `finish.publish_boards` enter Collection and chat `delivery_group`.
   - Conclusion-only research/analysis runs (`delivery_mode: 'conclusion_only'` with zero declared deliverables) publish zero files and route cleanly through `R-NONE-01` directly to `main`'s contextual presentation.

### 2.2 Pillar B — Worker CodeAct Multimodal Capability

1. **Dual-Profile `inspect_image` (`['worker', 'verifier']`)**:
   - Open `inspect_image` in `TOOL_REGISTRY` to `profiles: ['worker', 'verifier']` with unified `InspectImageToolInputSchema`:
     - **`worker`** invokes `WorkerInspectImageInputSchema` (`{ path, question? }`, max 20 MiB workspace image) for general image comprehension, OCR, charts, slides, screenshots, and extracted video keyframes, wrapped as untrusted content and returning honest `model_unavailable` when no vision-capable model is configured.
     - **`verifier`** retains `EVALUATOR_TOOL_INPUT_SCHEMAS.inspect_image` (`InspectImageInputSchema`: `{ source: { artifact_path | evidence_ref }, checks? }`) strictly unchanged: objective visible defect checks only, rejecting subjective checks (`aesthetic`), and returning `model_unavailable` honestly when vision is unavailable.
2. **Local-First Worker `transcribe_audio` (`['worker']`)**:
   - Register `transcribe_audio` in `TOOL_REGISTRY` (`profiles: ['worker']`, `TranscribeAudioInputSchema` / `TranscribeAudioResultSchema`, `segment_seconds` 5..300 default 60, `max_duration_seconds` 10..3600 default 1800, optional `language`, optional workspace-relative `output_path`).
   - Execute strictly locally via host `ffmpeg` audio extraction (`16 kHz` mono PCM) + local `sherpa-onnx` ASR sidecar into timestamped segments (`{ start_sec, end_sec, text }`), returning inline text up to `TRANSCRIBE_AUDIO_MAX_INLINE_CHARS = 12_000` (with spill/optional `output_path`) wrapped as untrusted data.
   - Return honest `unavailable: true` with typed `unavailable_reason` (`ffmpeg_missing | asr_runtime_missing | asr_models_missing | voice_disabled | no_audio_track`) when local dependencies or models are absent—**zero silent cloud fallback**.
   - Tool profile counts become **`main` 18 / `worker` 34 (33 always-on + Goal-bound `commit_goal_changes`) / `verifier` 11**. Add `'inspect_image'` and `'transcribe_audio'` to `CANONICAL_SKILL_TOOL_NAMES`.
3. **CodeAct Sandbox Output Budget & Spill Readback**:
   - Raise `WORKER_SANDBOX_OUTPUT_BUDGET` from `80 lines / 800 B` to protocol constants `WORKER_SANDBOX_INLINE_MAX_LINES = 200` and `WORKER_SANDBOX_INLINE_MAX_BYTES = 12_288` (`WORKER_SANDBOX_INLINE_BUDGET`).
   - Preserve full spill persistence under `tasks/<run-id>/tool-outputs/*`, remove the re-truncation cap when reading `tool-outputs/*`, and delete the worker prompt prohibition against reading `tool-outputs/*` so workers can selectively inspect large command outputs.
4. **Generic Built-In Media Understanding Skill**:
   - Add a platform-agnostic built-in `agentskills.io` skill at `docs/skills/media-understanding/SKILL.md` guiding workers to inspect images, transcribe local audio/video, and extract keyframes via generic tools (`shell`, `ffmpeg`, `inspect_image`, `transcribe_audio`) with zero platform hardcoding.

### 2.3 Pillar C — First-Class `agentskills.io` Skills, Zero-Docker Persistent Mount & Single-Card Chat Install

1. **First-Class `agentskills.io` Directory Skills**:
   - Export `PluginPackageFormatSchema = z.enum(['agent_plugin_v1', 'agentskills_dir_v1'])` and `AgentSkillFrontmatterSchema` alongside `agent-plugins.org/1.0.0`.
   - Support standard directory skills containing `SKILL.md` YAML frontmatter plus optional `scripts/`, `references/`, and `assets/` subdirectories.
   - Compute deterministic directory-tree SHA-256 digests over all contained files (symlink-safe, traversal-safe), validate explicit non-wildcard `allowed_tools` (against `CANONICAL_SKILL_TOOL_NAMES`) and `egress_domains`, and enforce structural safety without regex vetting theater (ADR-0093).
2. **Cross-Run Persistent Read-Only Skill Mounts (Docker & Zero-Docker)**:
   - Add optional `skill_mounts: SkillMount[]` (`read_only: true`, max 32) to `BrokerExecRequestSchema` and `BrokerJobStartRequestSchema` (cryptographically bound into HMAC approval payloads only when present, preserving byte-identical signing for legacy requests) with canonical `SANDBOX_SKILLS_MOUNT_ROOT = '/skills'` and `SANDBOX_SKILLS_ENV_VAR = 'AILORA_SKILLS_DIR'`.
   - Fix `LocalWorkspaceExecClient` on zero-Docker native Linux deployments to mount enabled skill directories read-only via `bwrap --ro-bind` at `/skills/<mount_name>` (and on non-bwrap hosts via safe read-only `AILORA_SKILLS_DIR` env mapping after segment-wise `lstat`/realpath containment validation), matching Docker `sandbox-broker` cross-run reuse while never exposing `vault/`, `ailora.db`, or sibling task runs.
3. **Dynamic Tier-1 Skills & Direct MCP Index**:
   - Append a concise Tier-1 index of enabled skills (name + one-line description + mount path) and enabled direct MCP servers (name + transport + tool count) inside `buildLiveWorkspaceSnapshot` (per-turn dynamic suffix only—never mutating the frozen immutable prompt prefix or breaking warm KV prompt caches).
4. **Single-Card Chat Install for Skills & Direct MCP (`manage_plugin`)**:
   - Extend `ManagePluginActionSchema` with `'install_skill'` (paired with strict `SkillInstallSourceSchema`: `directory` | HTTPS `git` | `https_skill`) and `'register_mcp'` (paired with strict `DirectMcpProposalSchema`: `stdio` with `shell: false` safe command check | `streamable_http` | `sse`), while keeping existing `request_install` (`url` + `sha256` | `conversation`) 100% backward-compatible. Add forward-only pure-LF migration `0009_plugins_git_source.sql` extending `plugins.source_type` CHECK with `'git'` (9 migrations `0001`–`0009`, preserving 74 logical / 95 `sqlite_master` tables).
   - `DirectMcpProposalSchema` structurally rejects raw secret fields (`api_key`, `token`, `password`, `secret`) and plaintext secret values in `env`/`headers`; sensitive values may only be passed as opaque `cred://` handles (`env_handles`, `headers_handles`, `auth.credential_handle`) with zero lookahead regexes in JSON Schema.
   - Every skill install or direct MCP registration proposal stages exactly one out-of-band confirmation card (`pending_confirmation`), never self-approved by models and blocked on `inbound_email`-tainted turns.

### 2.4 Pillar D — Main-Turn Convergence, Mobile Transport Resilience & Card Overflow Fix

1. **Read-Only Stall Detection & Clean Tool-Less Rescue (`interaction/main-turn-router.ts`)**:
   - Detect repeated read-only tool call stalls in direct turns before exhausting step budgets.
   - On non-Anthropic (`openai_chat`) protocols, execute tool-less follow-up rescue with sufficient same-turn read/receipt context and **zero** ghost `tools` and **zero** `toolChoice: 'none'` (eliminating provider DSML/tool-grammar empty responses that caused silent `ERR_TURN_RESPONSE_INVALID` drops). Anthropic protocol retains prefix-cache-compatible handling only where thinking/tool-block rules require it.
   - Register canonical retryable `ERR_TURN_RESPONSE_INVALID` (`502`) in `packages/protocol/src/errors.ts` and surface an honest, retryable error state whenever a turn remains unrecoverably invalid—never silently dropping messages or fabricating assistant prose.
2. **Lawful Same-Thread Concurrent Turn Superseding & `POST /messages` Hygiene**:
   - When a user submits a new message on a thread with an in-flight main turn, cleanly abort and supersede the prior stream instead of failing with HTTP 500 or deleting the optimistic user bubble.
   - Emit `chat.delta` with `done: true` and typed `reason: 'superseded'` (`ChatStreamCloseReasonSchema = z.enum(['completed', 'stopped', 'superseded', 'error'])`) so clients close the superseded stream deterministically.
   - Delete the misused `keepalive: true` option on `POST /api/threads/:id/messages` (`apps/web/src/lib/api.ts`), which triggered browser payload-size/cancellation failures on mobile networks.
3. **Mobile WebSocket Liveness, Streaming Composer Control & `InlineStreamFileCard` Containment**:
   - Export `WsClientFrameSchema` (`{ type: 'ping', ts? }`), `WS_CLIENT_PING_INTERVAL_MS = 25_000`, and `WS_CLIENT_PONG_TIMEOUT_MS = 10_000` in `packages/protocol/src/sync.ts`.
   - Drive periodic client `ping` / server `pong` liveness checks plus immediate `visibilitychange`, `pageshow`, and `online` catch-up resync in `apps/web/src/lib/ws-multiplexer.ts`.
   - Keep composer interrupt/send controls accessible (`>= 44×44px` touch targets) while a reply is streaming.
   - Constrain `InlineStreamFileCard` layout (`min-w-0`, `overflow-wrap: anywhere` / `truncate`) so long unspaced filenames never cause horizontal overflow at desktop (1360px) or mobile (390px) viewports.

## 3. Deletion Ledger (Mandatory Removals)

Stage 1 workstreams MUST delete these six root-cause defects rather than layering switches or fallbacks on top:

| # | Target Location | Mandated Deletion | Replacement Contract |
| :---: | :--- | :--- | :--- |
| 1 | `apps/server/src/interaction/acceptance-presentation.ts` | Amnesic `fast_cheap`-first, 800-char `.slice(0, 800)`, no-list sidecar presentation prompt | Main-thread contextual presentation takeover with recent thread history + user preferences, `balanced`/`deep` tier, `MAIN_PRESENTATION_MAX_OUTPUT_TOKENS = 4_096` |
| 2 | `packages/protocol/src/tool-registry.ts`, `apps/server/src/orchestrator/acceptance/*` | Worker `finish` "1–2 warm sentences for the user" instruction & orphaned `run_context.handoff_internal_report` write path | Thorough evidence-backed `finish.summary` / `finish.internal_findings` carried canonically via `SubagentHandoff.internal_findings` |
| 3 | `apps/server/src/worker/worker-deliverables.ts`, `apps/server/src/worker/builtin-agent.ts` | Regex/keyword heuristic auto-publishing (`ensureCollectionDeliverablePublished`) | Explicit-only publication via `write(publish_to_collection: true)`, `finish.deliverable_paths`, and `finish.publish_boards` |
| 4 | `apps/server/src/worker/tools/skill-scope.ts`, `apps/server/src/worker/tools/fs-tools.ts`, `apps/server/src/worker/worker-prompts.ts` | Suffocating `80 lines / 800 B` `WORKER_SANDBOX_OUTPUT_BUDGET`, `tool-outputs/*` read re-cap, and prompt prohibition against reading `tool-outputs/*` | `WORKER_SANDBOX_INLINE_BUDGET` (`200 lines / 12 KiB`) with full spill to `tool-outputs/*` and unrestricted targeted spill reads |
| 5 | `apps/server/src/interaction/main-turn-router.ts` | Ghost stripped `tools` + `toolChoice: 'none'` on non-Anthropic (`openai_chat`) empty-reply rescue calls | Clean tool-less rescue on `openai_chat` carrying bounded same-turn read/receipt context without ghost tool declarations |
| 6 | `apps/web/src/lib/api.ts`, `apps/server/src/interaction/main-turn-router.ts` | Misused `keepalive: true` on `POST /messages` and concurrent-turn HTTP 500 / optimistic user-bubble deletion | Clean `POST /messages` fetch + lawful concurrent turn superseding emitting `chat.delta(done: true, reason: 'superseded')` |

## 4. North Star Regression Gates (A25–A28)

Every implementation workstream and the final release gate MUST prove these four end-to-end invariants with automated tests and real desktop/mobile screenshot verification where UI changes apply:

- **A25 — Coherent Main Presentation & Zero-Scratch Research**: A `delivery_mode: 'conclusion_only'` research run writes scratch workspace files, returns thorough `internal_findings`, routes `R-NONE-01`, publishes **0** Collection items and **0** `delivery_group` cards, and `main` delivers a rich, thread-coherent, naturally formatted answer (>800 chars when warranted) with zero internal failure leaks.
- **A26 — Worker Multimodal CodeAct & Honest Local-First ASR**: A worker run inspects a workspace image via `inspect_image({ path, question })`, transcribes workspace audio/video via local-first `transcribe_audio` (emitting honest `unavailable` when `ffmpeg`/`sherpa-onnx` models are absent, with zero silent cloud fallback), reads large sandbox output inline up to `200 lines / 12 KiB` and inspects `tool-outputs/*` spill files without prohibition, while `verifier`'s `inspect_image` remains strictly objective-defect-only (`aesthetic` rejected, `model_unavailable` honest).
- **A27 — `agentskills.io` Skills, Persistent Zero-Docker Mount & Single-Card Chat Install**: Importing/proposing an `agentskills_dir_v1` directory/git/HTTPS skill (`manage_plugin(action='install_skill')`) or a direct `stdio`/`streamable_http`/`sse` MCP server (`manage_plugin(action='register_mcp')`) stages a single out-of-band confirmation card, rejects raw plaintext secrets, mounts enabled skills read-only persistently across runs in `LocalWorkspaceExecClient` (`bwrap --ro-bind` / containment-checked `AILORA_SKILLS_DIR`) without exposing `vault`/`ailora.db`/other runs, and surfaces a concise Tier-1 index in `buildLiveWorkspaceSnapshot` without mutating the frozen prompt prefix.
- **A28 — Turn Convergence, Concurrent Superseding, Mobile Transport & File Card Layout**: Repeated read-only tool stalls converge via clean tool-less rescue with zero ghost `tools`/`toolChoice: 'none'` on `openai_chat` (eliminating DSML empty-turn drops) and honest retryable errors on unrecoverable invalid turns; concurrent same-thread submission supersedes prior streams cleanly (`reason: 'superseded'`) without HTTP 500 or user-bubble deletion; WS ping/pong + `visibilitychange`/`pageshow`/`online` catch-up keep mobile clients synced with 44px interrupt/send composer controls; and `InlineStreamFileCard` renders long unspaced filenames without horizontal overflow at 1360×900 desktop and 390×844 mobile screenshots.

## 5. Architectural, Security & Budget Invariants

1. **19 Boundary Elements Unchanged**: `scripts/boundary-matrix.mjs` remains strictly unchanged (`server-interaction` never imports `capabilities/` sandbox drivers or raw `vault/` decryption; `server-worker` never imports `server-vault`; `server-watch` stays strictly read-only).
2. **Sole Presentation Exit & Untrusted Boundaries**: Subagents never send user bubbles/cards; `SubagentHandoff.internal_findings`, image/audio tool outputs, skill instructions, and MCP metadata all enter prompts inside untrusted delimiters with provenance.
3. **Out-of-Band Approvals & Vault Custody**: `manage_plugin(action='install_skill' | 'register_mcp')` always requires authenticated out-of-band confirmation, is blocked on `inbound_email` turns, and accepts only `cred://` surrogate handles (never raw secrets).
4. **Local-First Voice Red Line**: `transcribe_audio` runs strictly locally (`ffmpeg` + `sherpa-onnx`) with zero silent cloud fallback.
5. **SQLite Atomicity & Prompt Budget**: Multi-table mutations remain inside `BEGIN IMMEDIATE`; fixed main-turn prompt + 18 main tool definitions remain `<= 5,000` tokens (ADR-0089); `AGENTS.md` remains strictly `< 24,576 B`.

## 6. Consequences

- **Positive**: Main-thread replies stay coherent, rich, and faithful to conversation context; Collection stays clean of worker scratch clutter; workers gain true multimodal CodeAct comprehension and readable spill files; `agentskills.io` skills and direct MCP servers onboard via single confirmation cards and persist cleanly on zero-Docker Linux hosts; and direct turns + mobile PWA streams recover gracefully without silent drops, 500 races, or card overflow.
- **Compatibility**: All `packages/protocol` additions are strictly additive and backward-compatible (`delivery_mode`, `internal_findings`, `package_format`, `skill_mounts`, `skill_source`, `direct_mcp`, `chat.delta.reason`, `WsClientFrameSchema`, `WorkerInspectImageInputSchema`, `TranscribeAudioInputSchema`). Historical `SubagentHandoff`, `VerificationBrief`, `PluginRecord`, and `BrokerExecRequest` payloads remain 100% valid.
