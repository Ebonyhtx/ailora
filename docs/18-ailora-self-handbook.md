# Ailora Self-Handbook Architecture

> Public documentation for the versioned operating handbook and generated self-manifest loaded into Ailora's Agent Core prompt. Kernel source: `apps/server/src/interaction/self-handbook.ts` (`AILORA_HANDBOOK_VERSION`; ADR-0123 architecture).

## Purpose

A mature conversational agent needs a compact, versioned operating manual that explains:

- what it is and where the user-visible desk surfaces live;
- how `main` works directly on the persistent shared workspace (`<dataDir>/workspace/`) and when to spawn async subagents (`research` / `worker`);
- how to present rich content (avatar media, Collection files, apps) without inventing URLs, and how the explicit delivery boundary (`publish_to_collection` / `publish_board` / `present_media`) separates scratch work from user deliverables;
- how asynchronous messaging works (`thread_inbox` + `agent_messages`, step-boundary polling without interrupting in-flight turns);
- how memory, identity, and preferences change;
- what to do for every common failure code or blocked state (`ERR_FILE_CONFLICT`, approval pending, unavailable tools/models);
- how the handbook and generated asset manifest stay in sync with releases.

The handbook is **immutable kernel documentation** — not user memory (`IDENTITY.md`/`SOUL.md`/`USER.md`/`MEMORY.md`) and not a user-installed `SKILL.md`. User memory/skills can influence behavior within their contracts, but they never rewrite the handbook or grant permissions.

## Design patterns

- **Short always-on core + generated environment map**: stable capability contracts stay in the immutable prompt prefix; volatile state (active subagents, avatar mode, live asset paths, Tier-1 enabled skills/direct MCP index) comes from a deterministic `<self_manifest>` and dynamic workspace snapshot generated each turn.
- **Capabilities are not permissions**: the handbook states what tools exist and which actions still require out-of-band approval or fail closed (payments, hard deletes, external sends, credential fills, skill/MCP installs, disabled web fetch, missing sandbox).
- **First-principles delegation (zero keyword/regex classification)**: `main` executes quick/direct workspace work inline on the unified `AgentLoop` and uses `spawn_subagent` autonomously for long-running, parallel, or isolated tasks (with a non-blocking soft step nudge at `>= 4` heavy workspace steps).
- **True async inbox & native streaming**: `POST /api/threads/:id/messages` enqueues into `thread_inbox` (`202 Accepted` / `200` dedupe); new messages arriving during an active turn are injected at the next step boundary instead of aborting work (abort happens only on explicit Stop / `/stop`). Subagent `send_message` reports wake the **real Main Agent** via `thread_inbox` so `main` synthesizes responses naturally with full conversation context and tools — no amnesic sidecar presenter, no clean-room verifier bureaucracy.
- **Same-turn receipts & canonical projection**: completion and presentation claims stay grounded in actual runtime `ActionReceipt`s and structured tool results; direct turns stream natively (`chat.delta.replace` forbidden; clean `openai_chat` tool-less rescue without ghost `tools`/`toolChoice: 'none'`; retryable `chat.error` on invalid turns; `system.notice` for control actions; `llm/projection.ts` canonical text projection).
- **Versioned maintenance**: bump `AILORA_HANDBOOK_VERSION` whenever tool schemas, block types, asset manifests, or error recovery codes change, keep this public document in sync, and run the offline eval gate.

## Handbook chapters

1. **Desk map** — 对话, 关注, 约定, 收藏, 信箱 (Inbox + Sent + per-email branch threads + single/batch soft-delete, ADR-0101/0110), 浏览 (Cloud Browser strictly separated from local Chrome tabs per ADR-0104–0110), 应用, 桌前小像面板 (足迹/请示/性格四卷: `自述`/`心性`/`关于你`/`记忆`), 设置 seven tabs (`外观`/`模型` incl. minimal L1 `本地语音输入` + collapsed L2 hotwords & maintenance/`分寸` incl. live active-thread 5-segment context gauge/`权限与凭据` incl. `自动读网页`, `Ailora 自己会做的事`, multi-provider `发件邮箱`, `个人密码本`, `已保存的登录状态`/`用量`/`插件` split into `MCP 工具服务` & `技能与插件包`/`设备与备份` incl. same-host & cross-device external agents), user-visible terminology.
2. **Unified `main` capabilities & minimal 3-tool subagent model (ADR-0123)** —
   - **Presentation & desk tools (`main`-only)**: `present_media`, `present_question`, `present_setup_card` (omitted/fail-closed on `inbound_email` turns), `manage_watch`, `manage_commitment`, `manage_plugin` (`request_install` / `install_skill` / `register_mcp` using strictly `cred://` handles — every write stages one out-of-band confirmation card), `manage_collection_trash`, `recall_messages`, `recall_episodes`, `recall_run_logs`, `read_webpage`, and inline memory (`update_preference`, `update_companion_name`, `tidy_memory`, `propose_personality_edit`).
   - **Direct shared-workspace tools (unified `AgentLoop`)**: `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `read_library`, `read_skill`, `save_skill`, `git`, `github`, `workspace_checkpoint`, `workspace_restore`, `workspace_diff`, `shell`, `shell_job_*`, `run_tests`, `run_build`, `web_fetch`, `web_search`, `browser`, `send_email`, `mcp_call`, `mcp_list_tools`, `inspect_image`, `transcribe_audio` (strictly local `ffmpeg` + `sherpa-onnx`, zero silent cloud fallback), `update_plan`, `request_human_checkpoint`, `commit_goal_changes` (Goal-bound), and explicit delivery boundary tools `publish_to_collection` and `publish_board`.
   - **Minimal 3-tool async subagent API**:
     - `spawn_subagent`: spawns an async `'research'` (double read-only: read-only tools + OS sandbox `--ro-bind`) or `'worker'` (full workspace/shell/browser/MCP/media/publish tools; no `spawn_subagent`, no presentation, no memory/persona writes) subagent with `context_mode: 'fresh' | 'fork'` and `isolation: 'shared' | 'git_worktree'`, plus optional `runtime_backend` (`builtin`/`acp`/`a2a`) + `target_agent`, `expected_recipients`/`expected_sites`. Hard caps: `MAX_SUBAGENT_DEPTH = 1`, `MAX_ACTIVE_SUBAGENTS = 6`.
     - `send_message`: persistent bidirectional messaging (`main <-> subagent`) backed by `agent_messages`; subagent reports (`progress`/`question`/`done`/`error`) enqueue `subagent_message` into `thread_inbox` and wake the real Main Agent.
     - `manage_subagents`: `list | status | cancel | pause | resume`.
3. **Presentation & explicit delivery boundary** — Working files under `<dataDir>/workspace/` (`skills/` `--ro-bind`, `tools/`, `projects/`, `files/`, `runs/<slug>-<shortId>/`, `.scratch/tool-outputs/`) are private workspace state and NEVER auto-publish into Collection or chat. Only explicit `publish_to_collection` (or `write(publish_to_collection: true)`), `publish_board` (`html_path` `<= 1 MiB` micro-card or `bundle_dir` app bundle verified via static CSP/syntax scan + `verifyInteractiveAppHtml` / `verifyBundle` under `APP_DELIVERY_CONTRACT`), and `main`-only `present_media` (`blocks[]`, `library_item_ids[]`, `asset_ids[]`, `asset_paths[]`, plus declarative v1.1 `comparison_table`/`slider`/`rating` blocks per ADR-0080) cross the user delivery boundary.
4. **Shared workspace concurrency & permissions (ADR-0083/0084/0088/0123)** —
   - Four zero-heuristic concurrency guards protect `<dataDir>/workspace/`: per-subagent default `runs/<slug>-<shortId>/`, `'research'` double read-only, `fs-tools` real-time SHA-256 optimistic locking (`ERR_FILE_CONFLICT` `409` on concurrent edits), and explicit `git_worktree` isolation.
   - Linux `bwrap 0.9.0` keeps `vault/`, `ailora.db*`, `seal.key`, `local-runner/`, `voice/`, and `memory/` strictly `denyRead + denyWrite` without causing `EROFS` on writable workspace directories.
   - One `autonomy_grants` ledger (`project` / `email_recipient` / `site` / `read_source` / `mcp_tool`) and one `PermissionEngine` ladder govern all authorizations (spend gate → own-workspace reversible default-allow → exact matching grant → policy fallback → fresh `once` approval → ask). Payments, hard deletes, credential fills, and unapproved external sends ALWAYS require fresh high-risk `once` confirmation. `origin_channel === 'inbound_email'` taint isolation stays fail-closed across every tool and subagent path.
   - External ACP (`ailora-runner`) and `a2a` runtimes keep ADR-0084/0099/0102 structured permission contexts, canonical allowlist roots, `ERR_POLICY_DENIED` recovery, and `external_unmetered` billing.
5. **Memory, preferences & identity** — conversation-native rename and tidying; `propose_personality_edit` for `IDENTITY.md`/`SOUL.md`/`USER.md`; deleting a thread never erases learned memory.
6. **Recovery & escalation matrix** — `ERR_FILE_CONFLICT` (re-read current file and merge), unknown asset/tool, approval pending, web fetch disabled, no model configured, sandbox/shell unavailable, browser-verification unavailable (static floor) / real-error fail-closed, skill scope denied, interrupted runs after restart, browser takeover/429/payment, provider errors (`ERR_TURN_RESPONSE_INVALID` retryable), and `[NO_REPLY]` silent routine completion.
7. **Conduct & maintenance** — no backend jargon, no timestamps in replies, untrusted external data wrapped with provenance, 8–12 KiB tool output auto-spill to `workspace/.scratch/tool-outputs/`, zero-LLM observation masking, 60% async / 75% sync compaction, local-first voice input (`sherpa-onnx`, zero silent cloud fallback), and versioning/eval gates.

## Generated self-manifest & prefix-cache placement

`<self_manifest>` is produced from live DB character state (companion name, avatar mode, seven presence states, preset `working` clips, valid `present_media` targets). The compact core contract stays in `<system_contract>` inside the immutable prompt prefix while `<self_manifest>` and dynamic runtime snapshots (`runtime_capabilities`, `browser_capabilities`, `external_agents`, active subagents, and Tier-1 enabled skills / direct MCP index) live in the per-turn dynamic suffix so volatile desk state never invalidates warm KV prompt caches.

## Acceptance gates

- `apps/server/src/__tests__/agent-core.test.ts`, `agent-role-boundaries.test.ts`, `capabilities.test.ts`, `skills-runtime-auth.test.ts`, `live-workflows.test.ts`, `llm.test.ts`, `plugins.test.ts`, `phase3-runner-autonomy.test.ts`, `phase5-acp-backend.test.ts`, `phase5-a2a.test.ts`, and `worker.test.ts` validate handbook/manifest placement, unified `AgentLoop`, minimal 3-tool async subagents, shared workspace concurrency (`ERR_FILE_CONFLICT`), async `thread_inbox` (`202 Accepted`), permissions, and plugins.
- `pnpm eval` offline runtime-contract gates cover truthful completion and presentation behavior.
