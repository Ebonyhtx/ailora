# 17 · 实现状态（Implementation Status）

> **Status**: Authoritative shipped/partial/planned ledger (2026-12-16).  
> **Rule**: 这份文档用**完成时态只描述已验证的行为**。模块存在但未接入主路径的，写 `partial`；只有设计或 schema 的，写 `planned`。旧文档与这里冲突时，以这里和代码为准，并修旧文档。

---

## 1. 总览

| 层/底座 | 状态 | 一句话 |
| :--- | :--- | :--- |
| `interaction/` | shipped | 对话、One Agent Core（Turn profile / `delegate_worker` / 回合后校验 / inline memory，ADR-0021 Wave 1）、消息/收藏/备份 HTTP、WSS 回放、会话鉴权；Wave 2 增加 `GET /api/requests/:id` 与 `/api/runs` 计划/worker 投影；Wave 4 增加 `USER.md` 编辑/历史/撤销、inbox 确认、claim explain、alignment、Attention 反馈与 Day-0 reset 预览；Wave 5 增加 browser session live cards/API、connector policy、pre-approval、capability catalog、receipt、encrypted backup、drain/resume；Wave 7（ADR-0035）增加 `/api/runs/:id/pause|resume`、`/api/library/bulk`、统一 `/api/search` 分类结果，并修正回收站响应同时返回 `library_items`。 |
| `orchestrator/` | shipped | Run 状态机、计划状态机（`run_plan_steps`）、worker 归属、`delivery_group` 交付组、SOP/DAG、调度、checkpointer、watchdog、ConcurrentRunPool；Wave 3 增加硬/建议验收门；Wave 5 增加 `BrowserBroker`（会话状态机/接管/审批/429 硬停/付费确认/下载隔离/卡片/Footprint）、`BrowserExtensionBridge` 与 capability catalog；Wave 6 增加 1:N keyed app 发布（`boards.source_run_id + deliverable_key`）、`delegate_worker.project_apps[]` fan-out、`finish.publish_boards[]` 与 fail-closed 的 `BrowserBroker.verifyHtml`。 |
| `worker/` | shipped | 统一工具注册表（`packages/protocol/src/tool-registry.ts`，ADR-0034）驱动 37 个持久 Worker 工具：`read`/`read_library`/`read_skill`/`save_skill`/`write`/`edit`/`apply_patch`/`glob`/`grep`/`git`/`github`/`workspace_checkpoint`/`workspace_restore`/`workspace_diff`/`shell`/`shell_job_start`/`shell_job_poll`/`shell_job_write`/`shell_job_kill`/`shell_job_list`/`package_install`/`run_tests`/`run_build`/`web_fetch`/`web_search`/`browser`/`mcp_call`/`mcp_list_tools`/`spawn_subagent`/`list_children`/`wait_subagent`/`collect_subagent`/`steer_subagent`/`cancel_subagent`/`update_plan`/`ask_user`/`finish`（`git_status`/`git_diff` 已退役，统一为 `git`）；严格工作区边界（`tasks/<run-id>/` 词法+realpath/symlink 检查，跨 run/`memory/`/`notes/`/`library/` 路径拒绝，收藏仅经只读 `read_library`）；共享 `file-ops.ts`（read-hash/幂等/原子写与回滚）；`read` 返回确定性整文件 `stats`；`shell`/持久 job/package/test/build/验收/外部 adapter/MCP stdio 全部经 `ActionAuthorizer` 授权并由 broker 校验 HMAC `approval_token`（默认 60s，上限 10m），无 broker 时立即返回 `{ok:false, unavailable:true}` 且不写失败步骤；外部 CLI adapter（`codex`/`claude_code`/`acp`）仅在 sandbox-broker 内执行并真实扫描产物/验收；`read_skill`/`save_skill` 替换 `skill:` 路径并在运行时由 `assertSkillAuthorized` 校验 `allowed_tools`/`egress_domains`；Wave 3 的 read hash / loop / 幂等、工具转录、repo map、fuzzy diff 保留；Wave 5 `browser` 走 `BrowserToolBridge`；Wave 6 增加 workspace snapshots、`context-compaction.ts`、ripgrep `search-engine.ts`、`mcp_list_tools` 与子任务生命周期工具。 |
| `watch/` | shipped | 只读观察、计划/证据/worker 投影（`plan-projection.ts`）；`inspectAcceptance` 已接入 run 完成前，读取 worker 持久化的 `acceptance_result` 作确定性判定，并接收 orchestrator 传入的成品原文摘录作语义验收（忽略已绕过的工具失败，ADR-0027）；大文件摘录按 24k 总预算/12k 单文件首尾截取并带显式“摘录裁剪”标记，每份成品附带宿主确定性核验的 Collection/交付组元数据，避免把摘录边界或已正确交付误判为失败而触发无效 reopen。 |
| `capabilities/` | shipped（另有诚实边界） | Host connectors（含 connector policy 与 429 硬停）、MCP StreamableHTTP + OAuth 2.1 PKCE/RFC 8707 + elicitation 策略 + 无状态 `stdio_sandbox` JSON-RPC（经 sandbox stdin，`worker_mcp_stdio` 授权）、sandbox-broker（每个 job 路由校验 broker token 与 HMAC approval envelope；package network profile 默认关闭，可选 `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK`、包缓存目录与 registry）、受管浏览器 CDP 引擎（下载进 quarantine，`verifyHtml` 不可用时 fail-closed）。MCP `approval_gated` 的宿主交互决策回调尚未接 UI，默认 fail-closed decline；有状态 stdio MCP 暂不支持。 |
| `steward/` | shipped | claims、压缩、dreaming、projector、triage、housekeeping；Wave 1 增加 `standing-docs.ts`；Wave 4 增加独立 `attention-gate.ts`、`handoff.ts`、`retention.ts`、`skill-steward.ts`、`evolution.ts`、`jobs.ts`，四文件投影与每日笔记/关系页/对齐文件/记忆 inbox/claim 血缘。 |
| `approval/` `vault/` `llm/` `db/` `config/` `protocol/` | shipped | 审批 fail-closed、密钥隔离、ModelGateway、SQLite/FTS5、Zod 契约；Wave 2 增加 `delivery_group` 内容块与 SpawnRunCommand worker 字段；Wave 5 增加 connector Allow/Ask/Deny、范围绑定 pre-approval、浏览器/硬停错误码、加密备份 envelope 与 browser/capability/receipt/drain Zod 契约；ADR-0029 将 `approval_policy_v1` 收敛为 `web_fetch` + 两条固定红线，Turn/worker 共用 `approval/policy.ts` 校验（旧 `workspace_write`/`sandbox_exec` 读取忽略、写入拒绝）；ADR-0034 增加统一 `tool-registry.ts`、broker approval envelope / persistent job / snapshot Zod 契约，迁移 `0012_toolchain_hardening.sql`（keyed boards、goal/routine `thread_id`、`sandbox_jobs`、`workspace_snapshots`、plan 依赖列）；迁移 `0013_watch_routine_links.sql` 增加 `routines.goal_id`、`runs.routine_id`、`runs.goal_id` 及旧数据回填；迁移 `0014_capability_grants.sql` 增加可合并/可收回的 `capability_grants`（按 `(connector, destination, use_case)` 唯一 active 索引，非委托红线拒绝）；`ActionAuthorizer` 增加 `own_workspace` 工作区可逆操作默认放行与 `capability_grant` 作用域授权（ADR-0037）。 |
| `apps/web/` | shipped | v9.0 文学化对话、顶部伴侣、ribbon、伴侣面板、收藏/关注/应用、六页设置（`外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `设备与备份`，双栏素笺版式、行为开关二次确认、保存失败回滚提示，ADR-0029）；Wave 2 增加计划清单足迹、交付组、请示详情、桌面悬浮复制/回复（ADR-0029 增加复制对勾与回复按下的轻声反馈）；Wave 4 增加 `性格` 四张卡与 reset 预览；Wave 5 增加消息流活会话卡片、会话详情对话框（截图/接管/交回/停止）与 `<=640px` 窄屏专属 `浏览` tab（桌面不新增入口）；关注详情显示生命周期/派生状态、下次运行、可点开的关联约定与运行记录，并支持按关注创建关联约定；删除支线时分支归属的关注与约定（含 `config_json.target_thread_id`）在事务内迁回主线，备份恢复会修复悬空 thread/goal 引用。 |

### 1.1 Architecture reform waves (ADR-0021/0022/0023/0024/0034)

The reform ships wave by wave; Waves 1–6 have shipped. Native `apps/mobile`/`apps/desktop` (v1.1) and a few explicitly listed boundaries remain planned.

| Wave | Status | Shipped anchor / notes |
| :--- | :--- | :--- |
| **Wave 1** — One Agent Core, Turn/Task contracts, `delegate_worker`, post-turn validator, inline memory | **shipped (2026-12-14)** | `interaction/agent-core.ts`, `interaction/tool-metadata.ts`, `interaction/turn-validator.ts`, `interaction/turn-control.ts`, `steward/standing-docs.ts`; migration `0005_agent_core.sql` (`personality_proposals`, `run_steers`); model stream frames accept `replace` for corrected replies. Semantic L0 / SOP phrase routing removed; `/spark`, `/stop`, `/run` remain explicit controls; `AILORA_LEGACY_SEMANTIC_ROUTER=1` is a temporary rollback flag. |
| **Wave 2** — `run_plan_steps`, worker identity, delivery groups, plan checklist UI, `请示` detail, desktop hover actions | **shipped (2026-12-14)** | migration `0006_plan_and_delivery.sql`; `db/plan-store.ts`; `worker` `update_plan`; `watch/plan-projection.ts`; `built-in-sops.ts` `delivery_group` + recursive run-tree deliverables; `GET /api/requests/:id`; `ChatStream.tsx` hover actions + delivery group overlay; `FootprintDetailDialog.tsx` plan checklist/evidence/legacy fallback; `RequestDetailDialog.tsx`. Desktop right-click stays native; touch/pen long-press menu retained. `run_steers` remains scaffolded; `router_signals` remains the active durable steering transport. |
| **Wave 3** — Test/acceptance loop, tool transcript, read-hash persistence, repo map, git/diff/patch | **shipped (2026-12-14)** | ADR-0024; shared `DEFAULT_SANDBOX_IMAGE` in `@ailora/protocol` + `AILORA_SANDBOX_IMAGE` config; broker uid `10001:10001`; `worker/run-state.ts` (`worker_read_hashes`, `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback`, `tool_idem:*`), `worker/run-state.ts` `buildToolTranscript` projection (`run_steps` bounded `<tool_transcript>`), `worker/repo-map.ts` mtime cache, `worker/acceptance.ts` sandbox checks, `git_status`/`git_diff`/`apply_patch`, explicit `fuzzy` edit opt-in with diff, hard/advisory acceptance gate with one reopen + fail-closed, delivery dedupe/boards-without-library-item/external artifacts. Optional LSP diagnostics not wired (see §2.2). |
| **Wave 4** — `USER.md` four-file memory, Attention Gate, Steward lifecycles, Day-0 reset, recycle-bin reminder | **shipped (2026-12-14)** | migration `0007_steward_lifecycles.sql` (`USER.md` identity/proposal checks, reminder cards, attention dedupe/feedback columns, `run_handoffs`, `skill_registry`, `steward_jobs`, `evolution_proposals`); standalone `steward/attention-gate.ts`; `steward/handoff.ts`; four-file projector/undo/history/daily/CJK/ALIGNMENT/inbox/lineage; `SkillSteward`; housekeeping dry-run/80%/90%/30d/entropy/leases; `EvolutionSteward`; recycle-bin reminders; Day-0 reset preview + default vault/trash wipe. |
| **Wave 5** — BrowserBroker matrix, live cards, connector/purchase hardening, MCP/skill/encryption/receipt/drain | **shipped (2026-12-14)** | migration `0008_wave5_hardening.sql` (`browser_sessions`, `browser_session_events`, `browser_bridge_tokens`, `browser_tab_grants`, `connector_policies`, `approval_preapprovals`, `mcp_oauth_sessions`, `messages.cited_claim_ids_json`, `browser_session` card kind, USER/worker label backfills); `orchestrator/browser-broker.ts` + `browser-bridge.ts` + `capabilities/browser-provider.ts` + `extensions/ailora-browser/`（解压加载 MV3，未上架商店）；`interaction/browser-cards.ts` + web live card/dialog + 窄屏 `浏览` tab；`approval/policy.ts` + `preapproval.ts`；`capabilities/mcp-manager.ts` live OAuth PKCE/RFC 8707/elicitation policy/stateless stdio JSON-RPC；skill 加载重新 vetting；scrypt+AES-256-GCM 加密备份；Receipt Mode API；drain/resume；capability catalog。 |
| **Wave 6** — Toolchain hardening, unified tool registry, 1:N app delivery & long-horizon runtime | **shipped (2026-12-15)** | ADR-0034; migration `0012_toolchain_hardening.sql`; `packages/protocol/src/tool-registry.ts`（37 个 durable 工具；Turn metadata/Worker contracts/capability catalog/prompts 全部由其生成，`git_status`/`git_diff` 退役为统一 `git`）；`worker/file-ops.ts` 共享写/改/补丁内核；严格工作区边界 + 只读 `read_library`；`ActionAuthorizer` + HMAC-SHA256 `approval_token`（`SANDBOX_APPROVAL_TOKEN_TTL_MS` 60s，上限 10m，broker 逐路由校验）；外部 CLI adapter 仅走 sandbox-broker 并扫描产物/真实验收；真实 `read_skill`/`save_skill` + `assertSkillAuthorized` 运行时校验；1:N keyed app 交付（`boards.source_run_id + deliverable_key`、`finish.publish_boards[]`、`delegate_worker.project_apps[]`、通用工具 app skill）；`BrowserBroker.verifyHtml` fail-closed；Turn 归属修复（steer/inspect 线程过滤、trash 显式目标、goal/routine 线程归属）；子任务生命周期工具 + `finish` wait gate；持久沙箱 job（`sandbox_jobs`）、包缓存/opt-in network profile、`run_tests`/`run_build`、workspace snapshots（`workspace_snapshots`）、统一 `git`、`context-compaction.ts`、ripgrep `search-engine.ts`、`mcp_list_tools`、受高风险审批保护的 `github` 连接器（分支/PR/Git Data API 文件推送）。 |
| **Incident hardening + audit closure (ADR-0037/0038)** — capability-scoped permissions (`capability_grants` with explicit read-only allowlist, own-workspace default-allow, Settings capability switches only (default-policy card, compact count/empty, routine-authorization sub-line, masked safe-storage account, `恢复默认权限` reset endpoint), approval slip `以后同范围都准许`, Day-0 reset clears permission state), deterministic static app verification floor when browser sidecar unavailable while real browser errors still fail, guarded Ailora failure voice, validator ability/offer guard; goal done/archive/delete pauses+detaches routine subtree, one-level subgoals, tracker kind, derived `current_state`/attention markers, unified run/deliverable/board activity, archived goals reachable; single Handoff exit + reconcile dedupe, reminders/ask_user/trash reminders via Attention Gate/audit, budget default 3, semantic preference gate, capsule/digest UI; `withStewardJob` production jobs, local-night REM dreaming, single decay owner, skill outcome recording, evolution auto-scan disabled, read-only look candidates; run detail surfaces watch findings; honest polling copy | **shipped (2026-12-16)** | migration `0014_capability_grants.sql`; `approval/{preapproval,authorize}.ts`; `orchestrator/routine-service.ts`; `interaction/{app,tools,run-feedback,turn-validator}.ts`; `steward/{attention-gate,triage,handoff,preference-gate,dreaming,look-candidates,retention}.ts`; `worker/{builtin-agent,builtin-tools}.ts` + `worker/skills/interactive-app.ts`; `main.ts`; `web/src/components/{WatchWorkspace,CompanionPanel,FootprintDetailDialog,CommitmentDetailDialog,settings/SecuritySection}.tsx`; tests in `interaction.test.ts`, `audit-hardening.test.ts`, `agent-core.test.ts`, `browser-verify.test.ts`, `db.test.ts`, `web.test.tsx`; E2E S13 + A01–A17. |
| **Presentation isolation & model-route degradation (ADR-0039)** — non-reminder run outcomes (success and failure) are private reports to Ailora's `composeAiloraRunReply` presenter (private timestamps/escaping, markup/leak/ID/path guard, ledger-grounded deliverable flags, deterministic fallbacks); presented summary persisted to handoff/run; reminders stay on Ailora reminder prompt; gateway fails over across candidate profiles on auth/billing/quota/invalid/network errors with credential-aware cooldown, streams fail over before first text/tool step, Chinese balance errors classify as billing | **shipped (2026-12-16)** | `interaction/run-feedback.ts`, `orchestrator/built-in-sops.ts`, `main.ts`, `config/network-proxy.ts`, `llm/{gateway,catalog}.ts`; tests in `llm.test.ts`, `interaction.test.ts`, `agent-core.test.ts`, `config.test.ts`; standard HTTP(S)_PROXY/NO_PROXY support with loopback bypass (docs/08). |
| **Post-Wave 5 hardening** — inline personality-proposal slips, default-on familiarity autonomy (`auto_approve_personality_edits`), two-step `分寸` switch confirmation, natural voice, recall-only timestamps, unified slip cards, separate delivery bubbles, living plans (up to 100 steps; revise/add/remove/reopen), shell root-cause fix + `read.stats`, seven-principle shared working charter, soft-scroll request detail, quiet delayed ghost hover actions, rebuilt 18-gate offline eval baseline, settings audit/permission alignment, and hover click feedback | **shipped (2026-12-14/15, ADR-0025–0029)** | migrations `0009_memory_autonomy.sql` (`proposal` card kind + `personality_proposals.card_id/card_message_id`) and `0010_memory_autonomy_default.sql` (familiarity default on, covering `USER.md`/`SOUL.md`/`IDENTITY.md`); `interaction/agent-core.ts` Voice & Presence contract, `interaction/reply-hygiene.ts`, time-free history/quote prompts, `interaction/tools.ts`, `steward/standing-docs.ts`, `interaction/app.ts`, `apps/web/src/components/ChatStream.tsx` fixed `.slip-card` shell + `desk.css`, `apps/web/src/components/settings/MemoryRhythmSection.tsx`; ADR-0027/0028: `packages/protocol/src/conduct.ts` seven-principle `AILORA_WORKING_CHARTER`, `db/plan-store.ts` living checklist (full-list revision + add/update/remove + reopen, 100-step cap), `worker/builtin-tools.ts` `read.stats` + unavailable `shell` without failed step, `watch/observer.ts` deliverable-text acceptance judge, `orchestrator/built-in-sops.ts` separate prose/delivery messages + newest-copy dedupe + natural failure note, `apps/web/src/components/SoftScroll.tsx` + rewritten `RequestDetailDialog.tsx` + `FootprintDetailDialog.tsx` rail + `ChatStream.tsx` quiet external hover actions + `desk.css`, `evals/local-harness.mjs` + `evals/promptfooconfig.yaml` 18 offline runtime-contract gates; ADR-0029: `approval/policy.ts` shared three-field policy, `worker/builtin-tools.ts` sandbox-only `shell` + web policy checks, `interaction/app.ts` `runtime.sandbox_ready`, `steward/attention-gate.ts` quiet-hours default aligned, refreshed six-tab settings shell/cards/confirm dialog, `ChatStream.tsx` copy-check/reply-pressed feedback; server 19 suites / 117 tests, web 3 suites / 24 tests, eval 18/18. |
| Public sharing / public links | out of scope | no sharing feature; local-only artifacts. |

**Rule**: shipped statements above are backed by tests/gates in §4; any remaining boundary is listed explicitly in §2.5 and §3. The ADRs remain the design contract.

---

## 2. 代码/编程能力（诚实评估）

### 2.1 已有能力（可在源码中定位）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| `read` | `worker/builtin-tools.ts` | 读取当前任务工作区文件（严格限定 `tasks/<run-id>/`，拒绝 `..`/绝对路径与 symlink/junction 逃逸），SHA-256 写入持久化 `run_context.worker_read_hashes`；支持行范围、二进制拒绝与确定性整文件 `stats`。 |
| `read_library` | 同上 | 只读访问收藏：按 `library_items.id` 返回有界文本/元数据与 source URI；worker 不能通过路径前缀访问 `library/`、`memory/`、`notes/` 或其他 run 的 `tasks/`。 |
| `read_skill` / `save_skill` | `worker/builtin-tools.ts` + `worker/skill-catalog.ts` + `capabilities/skills.ts` | 取代 `skill:` 魔法路径：`save_skill` 静态 vetting 并原子写 manifest/registry；`read_skill` 重新 vetting、加载并激活 skill scope；激活期间每次工具调用与出站 HTTP/search/browser 经 `assertSkillAuthorized` 校验 `allowed_tools`/`egress_domains`。 |
| `write` | 同上 + `worker/file-ops.ts` | 新文件直接写；覆盖已有文件要求先 `read`、匹配 `expected_hash` 或显式 `overwrite: true`；写后更新 hash 并 bump `worker_workspace_version`；复用共享 read-hash/幂等/原子写内核。 |
| `edit` | 同上 + `worker/file-ops.ts` | 读取 hash 或匹配 `expected_hash` 方可编辑；默认精确/行级匹配；`fuzzy: true` 才允许缩进归一/首尾锚定并返回 `diff` 预览；多 hunk 原子回滚。 |
| `apply_patch` | 同上 + `worker/file-ops.ts` | 解析 unified diff，精确/行级上下文匹配、读后写守卫、多文件先预检后原子写入、失败回滚、`dry_run` 预览、幂等重放。 |
| `git` | `worker/git-tool.ts` + `worker/builtin-tools.ts` | 统一工作区 Git 工具：`status|diff|init|add|commit|branch|checkout|merge|log|show|worktree`；取代已退役的 `git_status`/`git_diff`，只读动作有界、变更留在工作区内并做安全参数校验与步骤审计。 |
| `github` | `capabilities/github-connector.ts` + `worker/builtin-tools.ts` | 类型化 GitHub 宿主连接器：`create_branch`、`create_pull_request`、`push_files`（Git Data API 多文件 commit + ref 更新）；每次写入都需显式高风险 `github` 审批（`ActionAuthorizer` 一次授权、`HostHttpConnector.executeWithGrant` 逐次校验授权记录），Vault 替身注入、SSRF 防护、响应脱敏与外源隔离完整保留。 |
| Workspace snapshots | `worker/workspace-snapshots.ts` | 首次变更前自动建立轻量快照（`tasks/<run-id>/.snapshots/` + `workspace_snapshots`）；`workspace_checkpoint`/`workspace_restore`/`workspace_diff` 支持手动检查点、恢复与差异。 |
| 持久 shell job / 包 / 测试构建 | `worker/builtin-tools.ts` + `services/sandbox-broker/src/*` | `shell_job_start/poll/write/kill/list` 持久后台任务（`sandbox_jobs`，经 broker `/v1/jobs/start|list|:id/poll|write|terminate`，重启可查询）；`package_install` 使用受控 `/cache` 与默认关闭的 opt-in network profile；`run_tests`/`run_build` 支持 filter 与 `workspace_path`，均需 `ActionAuthorizer` 授权与 HMAC token。 |
| 外部 CLI adapter | `worker/external-adapters.ts` | `codex`/`claude_code`/`acp` 绝不在 core 主机启动：经 sandbox-broker（`worker_external_agent` 授权、脱敏 env、无网络、仅工作区挂载）执行，结束后扫描变更产物、跑声明检查并据实计算 `acceptancePassed`；缺二进制/broker/审批均 fail-closed。 |
| Repo map | `worker/repo-map.ts` | 有界 mtime 缓存（路径/语言、package scripts、测试文件、导出符号），作为稳定 system prefix 注入，文件 mtime 变化即刷新。 |
| 跨轮工具转录 | `worker/run-state.ts` + `run_steps` | 每轮把新增步骤（工具名、脱敏输入、有界输出、`output_ref`）投影为 `<tool_transcript>` 注入下一轮；大输出留在磁盘。 |
| 上下文压缩 | `worker/context-compaction.ts` | 将已完成步骤压缩为有界 rolling summary 与去重证据索引，持久化在 `run_context.worker_rolling_summary`；后续轮次/resume 检索相关文件/步骤摘录注入提示。 |
| 搜索与 MCP 发现 | `worker/search-engine.ts` + `worker/builtin-tools.ts` | `grep` 使用受控 ripgrep（无 ripgrep 时确定性 TypeScript 回退），支持 include/exclude glob、context lines、multiline、大小写与命中上限；`mcp_list_tools` 暴露各 server 的工具 schema。 |
| 状态与幂等 | `worker/run-state.ts` | `run_context` 保存 read hashes、loop 位置、workspace version、`acceptance_result`/`acceptance_feedback`、`worker_rolling_summary`、`tool_idem:*`；写/改/补丁/shell/MCP/spawn/ask 带确定性幂等键。 |
| 验收门 | `worker/acceptance.ts` + `watch/observer.ts` + `orchestrator/built-in-sops.ts` | `package.json` 的 `test`/`typecheck`/`lint` 与 `run_tests`/`run_build` 在统一沙箱镜像执行并记入证据（验收检查用 `worker_acceptance_check` 授权与签名 token）；有 `acceptance_criteria` 为硬门禁，最多 reopen 一次后 fail-closed；无 criteria 仅建议、不阻塞完成。 |
| 子任务生命周期 | `orchestrator/` + `worker/builtin-tools.ts` | `spawn_subagent` 后可用 `list_children`/`wait_subagent`/`collect_subagent`/`steer_subagent`/`cancel_subagent`；`finish` 默认在仍有活跃子任务时拒绝完成（`wait_for_children` 默认 true）并返回子任务状态摘要。 |
| 交付完整性（1:N 应用） | `worker/builtin-agent.ts` + `orchestrator/built-in-sops.ts` | 自动收集全部候选交付物（上限 24）、按 `(source_run_id, content_hash)` 去重发布、board 无 `entry_library_item_id` 也出 `board_preview`、外部 adapter artifacts 发布进 `delivery_group`；`finish.publish_boards[]` 最多 8 个 keyed 应用（`boards(source_run_id, deliverable_key)`），逐应用通过 `BrowserBroker.verifyHtml` 验证并显式报告部分失败；`delegate_worker.project_apps[]` 为每个应用 fan-out 独立 Run。 |

### 2.2 仍存在的差距（诚实边界）

| 差距 | 现状 | 后果 | 后续 |
| :--- | :--- | :--- | :--- |
| **LSP 诊断（可选）** | 已提供 repo map 导出符号与 `package.json` typecheck 验收检查；没有常驻 LSP 客户端。 | 无实时符号跳转/编辑器级诊断。 | 保持可选，按需接入轻量 TS/JS 诊断（需新 ADR），当前不宣称已发货。 |
| **验收脚本范围** | `run_tests`/`run_build` 支持 `workspace_path` 与测试 `filter`，但仍是受控工具链检测，不执行任意自定义命令；根 `package.json` 的 `test`/`typecheck`/`lint` 仍作为兜底。 | 复杂 monorepo 的任意自定义脚本仍需通过受控命令或根 scripts 聚合。 | 后续按项目配置扩展，仍保持沙箱执行与审批。 |
| **沙箱包网络 profile** | broker 默认 `--network=none` 且 `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false`；`package_install` 在未启用该 opt-in profile 或缓存不可用时 fail-closed。 | 默认部署不能直接联网装包，需要运维显式启用并配置 registry/cache。 | 由部署方按需开启并审计；不改变默认隔离姿态。 |
| **Docker 集成测试环境依赖** | `sandbox-image.integration.test.ts` 的真实 `node --version` 测试需要本机 Docker daemon 与已构建 sandbox 镜像，否则 skip；镜像契约/flags 单测恒跑。 | 无 Docker 的环境只验证契约，不验证真实容器启动。 | CI/发布机确保 Docker 可用并运行该集成测试。 |
| **精确重放表** | 工具转录以 `run_steps` 为唯一耐久事实源做有界投影，未新增精确重放表。 | 若某 provider 要求逐字 tool-call 重放，需要新表。 | 等真实 provider 需求出现再评估（ADR-0024）。 |

### 2.3 结论

Wave 3 后 Ailora 已形成**编程闭环**：读后写与 stale 拒写、显式 fuzzy 与 diff 预览、结构化 git/patch、持久化 read hash / loop 位置 / 幂等、跨轮工具转录、repo map、沙箱项目检查与“最多 reopen 一次 + fail-closed”的验收门，以及完整多文件交付。Wave 6（ADR-0034）在此之上补齐了统一工具注册表、严格工作区边界与 `read_library`、broker 签名审批令牌、沙箱化外部 CLI adapter、运行时 skill 授权、持久 shell job/包管理/测试构建、workspace snapshots + 统一 `git`、上下文压缩/搜索与子任务生命周期，并实现 keyed 1:N 应用交付；剩余差距主要集中在可选 LSP、任意自定义验收命令、默认关闭的包网络 profile 与依赖 Docker 的真实镜像集成测试。

### 2.4 Wave 4 后台管家能力（shipped）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| Attention Gate | `steward/attention-gate.ts`、`steward/triage.ts` | 独立投递闸门：焦点模式、静默时段、每日预算（含 `PROACTIVE_PREFERENCES.md` 覆盖）、dedupe/cooldown、过期、反馈债务；用户明确请求的提醒豁免偏好/静默/预算；不重写文案。 |
| Handoff Envelope | `steward/handoff.ts`、`main.ts`、`orchestrator/built-in-sops.ts` | Run 完成/失败写 `run_handoffs`；主 Agent 复验新鲜度与 24h 重复内容（`nothing_to_do`），例行动作交 Attention Gate；交互式任务只投递一次；重启不重复。 |
| 四文件记忆 v2 | `steward/projector.ts`、`interaction/agent-core.ts`、`apps/web` | `IDENTITY/SOUL/USER/MEMORY.md`；`USER.md` 可看可改、历史/一键撤销；`propose_personality_edit` 可提议 USER.md；`性格` 四卡；daily `memory/YYYY-MM-DD.md`、CJK 稳定 hash 的 people/groups 页与索引、`PROACTIVE_PREFERENCES.md`、版本化 `ALIGNMENT.md`。 |
| 记忆质量与血缘 | `steward/claims.ts`、`steward/housekeeping.ts`、`steward/dreaming.ts` | inbox `pending` 需确认才进 recall；近似重复 claims 在夜间合并；`explainClaim` 返回来源路径/行号、原话、版本、supersede 链；`inferred` reflections 隔离；遗忘 tombstone/审计。 |
| 技能生命周期 | `capabilities/skills.ts`、`worker/skill-catalog.ts`、`steward/skill-steward.ts` | 自定义技能保存写 pinned `manifest.json`（sha256、显式 `allowed_tools`、无 `*`）；registry 跟踪使用/成功率；低质（>=5 次且成功率<0.4）或篡改/不安全技能隔离并从目录/读取中排除；系统技能只读。 |
| 清洁与反熵 | `steward/housekeeping.ts`、`steward/jobs.ts`、`steward/retention.ts` | `dryRun` 不删任何文件/行；80% 清 cache/temp、90% writeProtected；task 7 天、logs 30 天、trash 30 天；entropy 指标；job lease/idempotency/audit；到期前 3 天在 `请示` 生成提醒卡（恢复/到期/不再提醒）。 |
| 受控自进化 | `steward/evolution.ts` | 从失败 Run/重复工具错误生成 proposal；确定性评估→canary/rejected；低风险可激活并可 rollback，高风险需用户批准；不改内核/审批/vault/auth/audit。 |
| Day-0 Reset | `interaction/app.ts`、`apps/web` | `GET /api/system/reset/preview` 清点；默认清除消息/支线/文件/任务/计划/记忆/手稿/回收站/未决请示/自定义技能/私密凭据；保留 append-only `audit_logs` 并只追加一条不含内容的重置审计；主对话不可删、支线可删不变。 |

### 2.5 Wave 5 浏览器矩阵与安全硬化（shipped + 诚实边界）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| BrowserBroker | `orchestrator/browser-broker.ts`、`capabilities/browser-provider.ts` | 统一动作契约 `navigate/snapshot/click/type/scroll/screenshot/takeover/handback/close`；持久化 `browser_sessions` 与事件；重启把未结束会话标为 `closed/restart`；`PlaywrightCdpBrowserEngine` 通过 CDP 连接受管 sidecar（不内嵌 Chromium）；SSRF/allowlist 导航校验与最终 URL 复核；429 硬停不可由 agent 或用户 takeover 绕过；CAPTCHA/登录暂停等待接管；关闭写入 `run_steps` 证据。 |
| 下载与截图隔离 | `capabilities/quarantine.ts`、`browser-provider.ts`、`browser-broker.ts` | 下载经 MIME/可执行扩展名/20MB 校验写入 `tasks/<run-id>/quarantine/`；截图存 `tasks/<run-id>/browser/`，API 只读安全路径。页面文本始终 `<external_data trust="untrusted">` 包裹并限 12k 字符。 |
| 审批与策略硬化 | `approval/policy.ts`、`approval/preapproval.ts`、`http-connector.ts` | Connector 默认 `ask`，支持 `allow/ask/deny`；`deny` 阻断 HTTP/browser；支付/购买必须范围绑定（merchant/amount/currency/scopes）+ 15 分钟 TTL pre-approval + 执行时新鲜 `once` 审批（>15 分钟拒绝）；429 / Cloudflare challenge 为不可重试硬停。 |
| 扩展桥与 WSL | `orchestrator/browser-bridge.ts`、`extensions/ailora-browser/` | 配对 token 仅存 SHA-256、24h TTL、可撤销；按 tab 授权（仅 http/https）；WS `/browser-bridge` 首帧 `hello` 认证，`request_id` 有界超时；MV3 扩展含 Side Panel、可见指示条、`tabs/scripting/sidePanel/storage` 权限（`debugger` 仅 optional，未使用）。**边界**：未上架 Chrome/Edge 商店，未做真实浏览器端 E2E。 |
| 移动端浏览 | `apps/web` `CompanionPanel` / `BrowserSessionDialog` | `<=640px` 窄屏伴侣面板增加 `浏览` tab，列出活跃/历史会话，打开详情可看截图、接管/交回/停止；桌面不新增入口。**边界**：`mobile-viewer` 复用受管会话；原生 `apps/mobile` 远程实时流/WebRTC 与设备内 WebView 仍是 v1.1 planned。 |
| MCP / Skill / 恢复 / 回执 / Drain | `capabilities/mcp-manager.ts`、`worker/skill-catalog.ts`、`interaction/backup.ts`、`interaction/app.ts` | MCP manifest digest 实时校验；HTTP OAuth 2.1 PKCE S256 + RFC 8707 `resource`（start/callback 路由、一次性 state、token 存 vault `cred://mcp-oauth-<id>`）；elicitation 策略 `deny` 直接拒绝、`approval_gated` 交由宿主回调决策（未注入回调时 fail-closed decline）；`stdio_sandbox` 仅支持无状态一次性 JSON-RPC（经 broker `stdin_text`）。自定义技能每次加载重新 vetting/隔离。备份 `format:'encrypted'` 产出 scrypt(N=16384,r=8,p=1)+AES-256-GCM `ailora-enc-v1` envelope，支持解密恢复；无 24 词恢复包。Receipt API 返回 `messages.cited_claim_ids_json` 实际召回 claim 与 provenance（UI 未新增回执页）。`POST /api/system/drain`/`resume` 与 loopback-only `/internal/admin/drain` 拒绝非 GET/HEAD 写请求并 checkpoint WAL，触发 `onDrain` 停止服务。 |
| 能力目录 | `orchestrator/capability-catalog.ts`、`GET /api/capabilities[/:id]` | 列表只返回轻量描述与当前连接器策略；详情按需返回 `docs_md`、`tool_schema` 与 actions。 |

### 2.6 Wave 6 工具链硬化与长程运行时（shipped，ADR-0034）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| 统一工具注册表 | `packages/protocol/src/tool-registry.ts` | 每个 Turn/Worker 工具的名称、profile、执行类型、描述、Zod schema、只读/变更标记、副作用范围、审批要求/risk tier、幂等策略与结果预算只有一个事实源；`CHAT_TOOL_METADATA`、`CORE_WORKER_TOOL_CONTRACTS`、capability catalog 与 Worker prompt 由其生成。 |
| 工作区边界与共享文件内核 | `worker/builtin-tools.ts`、`worker/file-ops.ts` | `resolveWorkerFile` 只允许当前 `tasks/<run-id>/`，拒绝 `..`/绝对路径与 symlink/junction 逃逸；跨 run、`memory/`、`notes/`、`library/` 路径读写均拒绝；收藏只能经 `read_library`。`write`/`edit`/`apply_patch` 共用 read-hash/幂等/原子写回滚内核。 |
| 沙箱授权与 HMAC 令牌 | `capabilities/sandbox-client.ts`、`services/sandbox-broker/src/policy.ts`、`approval/` | 所有 sandbox exec/job 请求先由 core `ActionAuthorizer` 以 `connector='sandbox'` 与对应 use case（`worker_shell_exec`/`worker_shell_job`/`worker_package_install`/`worker_external_agent`/`worker_mcp_stdio`/`worker_acceptance_check`）授权，再签 HMAC-SHA256 `approval_token` 绑定不可变请求字段、use case、approval id 与过期时间（默认 60s，broker 上限 10m）。broker 逐路由校验 `X-Ailora-Broker-Token` + token 签名/过期/绑定，缺失、篡改、过期或不匹配一律拒绝；省略可选 `approval_id` 不再能跳过授权。 |
| 外部 CLI adapter 沙箱化 | `worker/external-adapters.ts` | `codex`/`claude_code`/`acp` 仅经 `SandboxBrokerClient` 在 `DEFAULT_SANDBOX_IMAGE` 内运行（脱敏 env、无网络、仅工作区挂载、`worker_external_agent` 授权）；结束后扫描新增/变更产物、运行声明检查并据实计算 `acceptancePassed`；缺二进制/broker/审批 fail-closed。 |
| Skill 真实工具与运行时授权 | `worker/builtin-tools.ts`、`worker/skill-catalog.ts`、`capabilities/skills.ts` | `read_skill`/`save_skill` 成为规范工具并移除 `skill:` 魔法路径；自定义 skill 启动后后续工具调用与出站 HTTP/search/browser 必须通过 `assertSkillAuthorized`（`allowed_tools`/`egress_domains`，禁止 `*`）。 |
| 1:N 应用交付 | `orchestrator/built-in-sops.ts`、`interaction/tools.ts`、`worker/skills/interactive-app.ts` | 迁移 `0012` 增加 `boards.source_run_id` + `deliverable_key` 唯一索引；`finish.publish_boards[]`（最多 8）逐个验证并发布，显式报告部分失败；`delegate_worker.project_apps[]` 为每个应用 fan-out 独立 durable Run；交互应用 builder 变为基于通用文件/浏览器工具的 Worker skill，不再在模型失败时发布 fallback 模板。 |
| 统一浏览器验证与失败语义 | `orchestrator/browser-broker.ts`、`capabilities/browser-provider.ts`、`worker/builtin-tools.ts`、`worker/skills/interactive-app.ts` | `BrowserBroker.verifyHtml`（`BrowserToolBridge` 方法，`browser(action="smoke_test_html")` 与 `finish` 使用）在受管 sidecar/CDP 中做无网络 HTML 验证并返回 `{ ok, verifiable, errors, warnings, smoke_tested_in_browser }`；sidecar/engine 不可用时回退到 `verifyInteractiveAppHtml` 确定性静态地板（1 MiB、CSP/eval、JS 语法）并标记 `smokeTestedInBrowser: false` 告警；真实浏览器运行报错仍 fail-closed（ADR-0037）。 |
| Turn 归属与默认值修复 | `interaction/tools.ts`、`interaction/app.ts` | `steer_worker`/`inspect_worker` 显式 `run_id` 必须属于当前 `thread_id`，cancel 要求 run 处于活跃状态；`manage_collection_trash restore` 必须显式给 `item_id`/`board_id`；`manage_watch`/`manage_commitment` 只操作当前线程拥有的 goals/routines。 |
| 长程运行时原语 | `worker/workspace-snapshots.ts`、`worker/git-tool.ts`、`worker/context-compaction.ts`、`worker/search-engine.ts`、`services/sandbox-broker/src/*` | 持久沙箱 job + `sandbox_jobs`；受控包缓存 `/cache` 与默认关闭的 opt-in package network profile；`run_tests`/`run_build`；workspace snapshots 与 `workspace_checkpoint`/`workspace_restore`/`workspace_diff`；统一 `git` 工具；`worker_rolling_summary` 滚动压缩与相关摘录检索；ripgrep/TS 回退搜索；`mcp_list_tools`。 |

### 2.7 Wave 7 任务控制、统一搜索、收藏批量操作与生成应用护栏（shipped，ADR-0035）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| 多任务歧义保护 | `interaction/tools.ts`、`interaction/router.ts` | `steer_worker` 省略 `run_id` 且当前线程有多个活跃顶层任务时不再猜测，返回 `{ok:false, ambiguous:true, active_runs}`；自然语言暂停/停止在多顶层任务时先询问用户；子 Run 不参与顶层歧义判断，取消父 Run 会级联取消后代。 |
| 任务暂停/恢复控制面 | `orchestrator/pool.ts`、`orchestrator/sop-runner.ts`、`orchestrator/built-in-sops.ts`、`packages/protocol/src/runs.ts`、`interaction/app.ts`、`interaction/tools.ts`、`main.ts` | `queued -> paused` 加入合法迁移；`steer_worker.action` 支持 `pause`/`resume`；`POST /api/runs/:id/pause` 经注入的 `runControl`（`ConcurrentRunPool.interruptRun`）或 queued 回退迁移暂停并保存 `resume_worker` checkpoint；`POST /api/runs/:id/resume` 以 `resume_pending` 恢复并触发 drain；built-in ReAct 与 SOP/DAG run 均接收 abort signal，暂停后不产生消息/收藏副作用且保持 paused，直至恢复时从 checkpoint 继续；暂停后立即恢复时旧 executor 收尾不会写入步骤成功/终态/摘要或消息，待槽位释放后由新 executor 从 checkpoint 继续。 |
| 统一搜索 | `interaction/app.ts`、`web/Dialogs.tsx` | `GET /api/search` 在原有 `claims`/`messages` 基础上新增消息 `snippet`/`thread_title` 与 `library_items`/`boards`/`goals`/`workspace_files`；claims 仅匹配 active 非 pending tier（未确认 inbox 候选不泄露）；SQL LIKE 通配符转义，分类限流；`SearchDialog` 分区展示并跳转对应对话/收藏项/应用/关注明细/设备文件。 |
| 桌面快捷键 | `web/App.tsx` | `Cmd/Ctrl+K` 打开翻找、`Cmd/Ctrl+,` 打开设置、`Cmd/Ctrl+Shift+P` 打开收藏的设备文件、无弹窗时 `Esc` 停止当前回复流；可编辑控件内忽略快捷键；搜索弹窗展示快捷键提示。 |
| 收藏/回收站批量管理 | `interaction/app.ts`、`web/CollectionWorkspace.tsx`、`web/lib/api.ts` | `POST /api/library/bulk` 支持 `trash\|restore\|permanent_delete` 批量操作（每类最多 100 个 ID，逐项结果，关联 board/library 事件语义与单项一致）；收藏与回收站支持 `选择` 多选、全选/清除、批量移入回收站/放回收藏与二次确认彻底删除，失败有可见提示且不残留过期选择。 |
| 模型价格智能匹配 | `packages/model-option-map/src/pricing.ts`、`llm/catalog.ts`、`llm/gateway.ts`、`web/settings/ModelsSection.tsx`、`ModelEditModal.tsx` | 目录别名匹配会逐一剥离 `@N`、`-latest/-preview` 与合法 `-MMDD` 快照后缀（忽略非法日期），因此 `deepseek-v4.1-flash-1214` 等快照模型可命中 `deepseek-flash` 官方参考价；`lookupModelPrice`/`estimateCatalogCostUsd` 接受 `templateId`/`baseUrl` 提示、可选 `timestamp` 和 `applyTimeWindows`，运行时计费按时段计算、设置页参考价展示基础价；快速配置不再把目录价冻结进自定义 0/1M 字段，旧零价配置也会回退到动态目录价。 |
| 生成应用护栏 | `packages/protocol/src/runtime-v2.ts`、`worker/skills/interactive-app.ts`、`orchestrator/built-in-sops.ts`、`docs/skills/interactive-app/SKILL.md` | 发布/验证生成的 HTML 超过 `1 MiB` 直接拒绝；技能规则要求使用注入的 DTCG CSS 变量、保留 `:focus-visible` 与 4.5:1 对比度、以内联 SVG `currentColor` 替代 emoji UI 图标并禁止内联 base64 媒体。 |
| 仍待后续 | — | 自定义技能 sandbox 试跑/canary 激活、MCP `approval_gated` elicitation 的宿主 UI 回调、目标级 `files/`/`hidden_files/` 与应用声明动作/定时自刷新仍按 `docs/09` 的 Phase 2/3 计划保留（本轮未改安全边界）。 |

---

## 3. 已上线但常被误传为“已完成”的项

| 项 | 真实状态 | 说明 |
| :--- | :--- | :--- |
| 语义向量召回 | **未上线** | `sqlite-vec` 未安装，`claims_vec` 在 schema 中是注释；recall 走 FTS5 BM25 + salience。 |
| 加密备份 / 恢复套件 | **shipped（加密 envelope）/ partial（恢复包）** | `format:"encrypted"` 产出 `ailora-enc-v1`（scrypt + AES-256-GCM + AAD）并支持 `format:"encrypted"` 恢复；旧 `.zip` 仍可用；**没有** 24 词恢复包与客户端 `.tar.zst.enc` 归档。`AILORA_BACKUP_PASSPHRASE` 已用于加密导出/恢复（未写入日志/数据库）。 |
| 逐条回执（Receipt Mode） | **shipped（API）/ partial（UI）** | `messages.cited_claim_ids_json` 记录实际召回的 claim IDs；`GET /api/messages/:id/receipt` 返回引用 claims、source quote/uri 与 provenance；未新增专门 UI 页面。 |
| MCP OAuth/PKCE/elicitation | **shipped（OAuth/PKCE/digest/stdio 无状态）/ partial（elicitation 宿主回调）** | `startOAuth`/`completeOAuth` 接入 live 路径并把 token 存 vault；elicitation `deny` 直接拒绝，`approval_gated` 通过注入的决策回调，默认未接 UI 回调时 fail-closed decline。 |
| `stdio_sandbox` MCP | **shipped（无状态）** | 经 `sandbox-broker` `stdin_text` 执行 `initialize`/`tools/list`/`tools/call` 一次性 JSON-RPC；有状态 stdio 服务器暂不支持（显式报错）。 |
| SKILL 静态 vetting | **shipped（加载 re-vetting + 运行时授权）/ partial（sandbox 试跑）** | 自定义技能保存写 manifest + sha256 并校验显式 `allowed_tools`（无 `*`）；目录扫描与 `read_skill` 每次重新 `vetSkillBundle`，篡改/缺 manifest 立即隔离并审计；激活后 `assertSkillAuthorized` 强制 `allowed_tools`/`egress_domains`；系统技能只读。sandbox 试跑/canary 仍不在主路径。 |
| 外部 CLI adapter | **shipped（沙箱内）** | `codex`/`claude_code`/`acp` 只能在 sandbox-broker 内执行并需 `worker_external_agent` 授权；缺 broker/二进制/审批 fail-closed；结束后扫描产物并运行声明检查。 |
| 多应用 1:N 交付 | **shipped（Wave 6）** | `boards.source_run_id + deliverable_key` 唯一键允许一个 Run 拥有多个可靠应用；`finish.publish_boards[]` 逐应用验证/发布并显式报告部分失败；`delegate_worker.project_apps[]` fan-out 独立 Run；失败应用不出交付气泡。 |
| 浏览器下载隔离 | **shipped** | `PlaywrightCdpBrowserEngine` 下载经 MIME/扩展名/大小校验写入 `tasks/<run-id>/quarantine/`；浏览器页面文本包装为不可信数据并限长。 |
| 主动打扰日预算 | **shipped（Wave 4）** | Run 完成/失败与 SOP 投递经 Handoff + `AttentionGate` 统一执行焦点/静默/预算/去重/过期；显式用户提醒豁免。 |
| `POST /internal/admin/drain` | **shipped** | loopback socket 校验（含 `x-forwarded-for` 拒绝）、checkpoint WAL、拒绝新写并触发停服；另有认证 `POST /api/system/drain`、`GET /api/system/drain`、`POST /api/system/resume`。 |
| 云语音回退 | **明确禁止** | 语音本地优先，零静默云端回退。 |

---

## 4. 当前验证基线

```text
pnpm build / typecheck / lint / test        全绿
server: 25 suites / 212 tests（含 browser-verify / longhorizon-modules / skills-runtime-auth / wave6-preapprovals / 2026-12-16 audit regressions）
web:    3 suites / 39 tests
packages + broker: core tests; broker 2 suites (1 Docker-gated node --version integration test skipped without daemon)
pnpm verify: public-repo / adr-index / boundaries / foundation 全绿
pnpm eval: 18/18 offline runtime-contract gates
E2E smoke: 13/13, 0 console/page errors（S12 覆盖 SearchDialog 与收藏/回收站批量选择；S13 覆盖关注归档/取消归档与删除停约，桌面与 390px 截图）
```

新增功能必须同时更新本表与 `docs/09` 的状态，不允许只改代码不改账。

---

## 5. 维护规则

1. 任何“shipped”条目必须能在源码中定位到执行路径，并有至少一个测试或 E2E 覆盖。
2. 只有 schema/常量/辅助函数、没有主路径调用的，写 `partial`。
3. 设计文档里的目标能力，写 `planned`，并链接到 `docs/09` 的具体 P2 项。
4. 每次完成 P2 项，先改本表，再改 `docs/09`，最后提交；不要等“文档整理日”。
