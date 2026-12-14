# 17 · 实现状态（Implementation Status）

> **Status**: Authoritative shipped/partial/planned ledger (2026-12-14).  
> **Rule**: 这份文档用**完成时态只描述已验证的行为**。模块存在但未接入主路径的，写 `partial`；只有设计或 schema 的，写 `planned`。旧文档与这里冲突时，以这里和代码为准，并修旧文档。

---

## 1. 总览

| 层/底座 | 状态 | 一句话 |
| :--- | :--- | :--- |
| `interaction/` | shipped | 对话、One Agent Core（Turn profile / `delegate_worker` / 回合后校验 / inline memory，ADR-0021 Wave 1）、消息/收藏/备份 HTTP、WSS 回放、会话鉴权；Wave 2 增加 `GET /api/requests/:id` 与 `/api/runs` 计划/worker 投影；Wave 4 增加 `USER.md` 编辑/历史/撤销、inbox 确认、claim explain、alignment、Attention 反馈与 Day-0 reset 预览。 |
| `orchestrator/` | shipped | Run 状态机、计划状态机（`run_plan_steps`）、worker 归属、`delivery_group` 交付组、SOP/DAG、调度、checkpointer、watchdog、ConcurrentRunPool；Wave 3 增加硬/建议验收门（有 `acceptance_criteria` 时经 `WatchObserver.inspectAcceptance` 判定，失败最多 reopen 一次后 fail-closed；`acceptance_result` / `acceptance_feedback` 落 `run_context`）。 |
| `worker/` | shipped | 规范工具集（`read`/`write`/`edit`/`apply_patch`/`git_status`/`git_diff`/`glob`/`grep`/`shell`/`web_fetch`/`web_search`/`browser`/`mcp_call`/`spawn_subagent`/`update_plan`/`ask_user`/`finish`）、外部 adapter、SKILL 目录；Wave 3 增加持久化 read hash / loop 位置 / 工具幂等、跨轮 `run_steps` 工具转录、`package.json` test/typecheck/lint 沙箱检查、mtime 缓存 repo map、统一 `DEFAULT_SANDBOX_IMAGE` 与 fuzzy 显式启用 + diff 预览。 |
| `watch/` | shipped | 只读观察、计划/证据/worker 投影（`plan-projection.ts`）；`inspectAcceptance` 已接入 run 完成前，并读取 worker 持久化的 `acceptance_result` 作确定性判定。 |
| `capabilities/` | shipped（安全接线 partial） | Host connectors、MCP StreamableHTTP、sandbox-broker、lazy browser；PKCE/elicitation/stdio 沙箱未接线。 |
| `steward/` | shipped | claims、压缩、dreaming、projector、triage、housekeeping；Wave 1 增加 `standing-docs.ts`；Wave 4 增加独立 `attention-gate.ts`、`handoff.ts`、`retention.ts`、`skill-steward.ts`、`evolution.ts`、`jobs.ts`，四文件投影与每日笔记/关系页/对齐文件/记忆 inbox/claim 血缘。 |
| `approval/` `vault/` `llm/` `db/` `config/` `protocol/` | shipped | 审批 fail-closed、密钥隔离、ModelGateway、SQLite/FTS5、Zod 契约；Wave 2 增加 `delivery_group` 内容块与 SpawnRunCommand worker 字段。 |
| `apps/web/` | shipped | v9.0 文学化对话、顶部伴侣、ribbon、伴侣面板、收藏/关注/应用、六页设置；Wave 2 增加计划清单足迹（证据展开/多 worker/旧 Run 回退）、交付组折叠与浮层、请示详情、桌面悬浮复制/回复（原生右键保留）；Wave 4 增加 `性格` 四张卡（自述/心性/关于你/记忆）、手稿撤销与 reset 清点预览。 |

### 1.1 Architecture reform waves (ADR-0021/0022/0023/0024)

The reform ships wave by wave; Waves 1–4 have shipped and Wave 5 remains an **accepted target, not shipped behavior**.

| Wave | Status | Shipped anchor / notes |
| :--- | :--- | :--- |
| **Wave 1** — One Agent Core, Turn/Task contracts, `delegate_worker`, post-turn validator, inline memory | **shipped (2026-12-14)** | `interaction/agent-core.ts`, `interaction/tool-metadata.ts`, `interaction/turn-validator.ts`, `interaction/turn-control.ts`, `steward/standing-docs.ts`; migration `0005_agent_core.sql` (`personality_proposals`, `run_steers`); model stream frames accept `replace` for corrected replies. Semantic L0 / SOP phrase routing removed; `/spark`, `/stop`, `/run` remain explicit controls; `AILORA_LEGACY_SEMANTIC_ROUTER=1` is a temporary rollback flag. |
| **Wave 2** — `run_plan_steps`, worker identity, delivery groups, plan checklist UI, `请示` detail, desktop hover actions | **shipped (2026-12-14)** | migration `0006_plan_and_delivery.sql`; `db/plan-store.ts`; `worker` `update_plan`; `watch/plan-projection.ts`; `built-in-sops.ts` `delivery_group` + recursive run-tree deliverables; `GET /api/requests/:id`; `ChatStream.tsx` hover actions + delivery group overlay; `FootprintDetailDialog.tsx` plan checklist/evidence/legacy fallback; `RequestDetailDialog.tsx`. Desktop right-click stays native; touch/pen long-press menu retained. `run_steers` remains scaffolded; `router_signals` remains the active durable steering transport. |
| **Wave 3** — Test/acceptance loop, tool transcript, read-hash persistence, repo map, git/diff/patch | **shipped (2026-12-14)** | ADR-0024; shared `DEFAULT_SANDBOX_IMAGE` in `@ailora/protocol` + `AILORA_SANDBOX_IMAGE` config; broker uid `10001:10001`; `worker/run-state.ts` (`worker_read_hashes`, `worker_loop_state`, `worker_workspace_version`, `acceptance_result`, `acceptance_feedback`, `tool_idem:*`), `worker/run-state.ts` `buildToolTranscript` projection (`run_steps` bounded `<tool_transcript>`), `worker/repo-map.ts` mtime cache, `worker/acceptance.ts` sandbox checks, `git_status`/`git_diff`/`apply_patch`, explicit `fuzzy` edit opt-in with diff, hard/advisory acceptance gate with one reopen + fail-closed, delivery dedupe/boards-without-library-item/external artifacts. Optional LSP diagnostics not wired (see §2.2). |
| **Wave 4** — `USER.md` four-file memory, Attention Gate, Steward lifecycles, Day-0 reset, recycle-bin reminder | **shipped (2026-12-14)** | migration `0007_steward_lifecycles.sql` (`USER.md` identity/proposal checks, reminder cards, attention dedupe/feedback columns, `run_handoffs`, `skill_registry`, `steward_jobs`, `evolution_proposals`); standalone `steward/attention-gate.ts` (budget/quiet/focus/dedupe/cooldown/expiry/feedback debt, `PROACTIVE_PREFERENCES.md` overrides); `steward/handoff.ts` durable envelopes with main-Agent freshness/novelty and one-shot delivery; four-file projector with undo/history, daily timeline notes, CJK-safe people/groups pages, versioned `ALIGNMENT.md`, inbox candidates, claim explain/lineage; `SkillSteward` vetting/quarantine/read-only system skills; `runNightlyHousekeeping` dry-run, 30-day log retention, 80%/90% disk policy, entropy metrics, leased/idempotent jobs; `EvolutionSteward` proposal/eval/canary/rollback; recycle-bin reminders in `请示`; Day-0 reset preview + default vault/trash wipe. Wave 5 adds Handoff freshness/approval/browser hardening. |
| **Wave 5** — BrowserBroker matrix (sidecar, extension, mobile takeover, WSL bridge), handoff hardening, security & release | planned (Wave 5) | in-process `playwright-core` browser tool; current run completion + Handoff path; MCP PKCE/elicitation, skill load vetting, download quarantine, encrypted backup, Receipt Mode, drain. |
| Public sharing / public links | out of scope | no sharing feature; local-only artifacts. |

**Rule**: do not change shipped statements above to “shipped” until the corresponding wave lands and its tests/E2E pass. The ADRs are the target; this table is the current truth.

---

## 2. 代码/编程能力（诚实评估）

### 2.1 已有能力（可在源码中定位）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| `read` | `worker/builtin-tools.ts` | 读取工作区文件，SHA-256 写入持久化 `run_context.worker_read_hashes`；支持行范围与二进制拒绝。 |
| `write` | 同上 | 新文件直接写；覆盖已有文件要求先 `read`、匹配 `expected_hash` 或显式 `overwrite: true`；写后更新 hash 并 bump `worker_workspace_version`。 |
| `edit` | 同上 | 读取 hash 或匹配 `expected_hash` 方可编辑；默认精确/行级匹配；`fuzzy: true` 才允许缩进归一/首尾锚定并返回 `diff` 预览；多 hunk 原子回滚。 |
| `apply_patch` | 同上 | 解析 unified diff，精确/行级上下文匹配、读后写守卫、多文件先预检后原子写入、失败回滚、`dry_run` 预览、幂等重放。 |
| `git_status` / `git_diff` | 同上 | 只读检查任务工作区 git 分支/改动/差异，差异输出有预算并可落盘到 `output_ref`。 |
| Repo map | `worker/repo-map.ts` | 有界 mtime 缓存（路径/语言、package scripts、测试文件、导出符号），作为稳定 system prefix 注入，文件 mtime 变化即刷新。 |
| 跨轮工具转录 | `worker/run-state.ts` + `run_steps` | 每轮把新增步骤（工具名、脱敏输入、有界输出、`output_ref`）投影为 `<tool_transcript>` 注入下一轮；大输出留在磁盘。 |
| 状态与幂等 | `worker/run-state.ts` | `run_context` 保存 read hashes、loop 位置、workspace version、`acceptance_result`/`acceptance_feedback`、`tool_idem:*`；写/改/补丁/shell/MCP/spawn/ask 带确定性幂等键。 |
| 验收门 | `worker/acceptance.ts` + `watch/observer.ts` + `orchestrator/built-in-sops.ts` | `package.json` 的 `test`/`typecheck`/`lint` 在统一沙箱镜像执行并记入证据；有 `acceptance_criteria` 为硬门禁，最多 reopen 一次后 fail-closed；无 criteria 仅建议、不阻塞完成。 |
| 交付完整性 | `worker/builtin-agent.ts` + `orchestrator/built-in-sops.ts` | 自动收集全部候选交付物（上限 24）、按 `(source_run_id, content_hash)` 去重发布、board 无 `entry_library_item_id` 也出 `board_preview`、外部 adapter artifacts 发布进 `delivery_group`。 |

### 2.2 仍存在的差距（诚实边界）

| 差距 | 现状 | 后果 | 后续 |
| :--- | :--- | :--- | :--- |
| **LSP 诊断（可选）** | 已提供 repo map 导出符号与 `package.json` typecheck 验收检查；没有常驻 LSP 客户端。 | 无实时符号跳转/编辑器级诊断。 | 保持可选，按需接入轻量 TS/JS 诊断（需新 ADR），当前不宣称已发货。 |
| **验收脚本范围** | 仅执行工作区根 `package.json` 的 `test`/`typecheck`/`lint` 脚本；不含 monorepo 子包选择或自定义命令。 | 复杂 monorepo 需要把聚合命令挂到根 scripts。 | 后续按项目配置扩展，仍保持沙箱执行。 |
| **Docker 集成测试环境依赖** | `sandbox-image.integration.test.ts` 的真实 `node --version` 测试需要本机 Docker daemon 与已构建 sandbox 镜像，否则 skip；镜像契约/flags 单测恒跑。 | 无 Docker 的环境只验证契约，不验证真实容器启动。 | CI/发布机确保 Docker 可用并运行该集成测试。 |
| **精确重放表** | 工具转录以 `run_steps` 为唯一耐久事实源做有界投影，未新增精确重放表。 | 若某 provider 要求逐字 tool-call 重放，需要新表。 | 等真实 provider 需求出现再评估（ADR-0024）。 |

### 2.3 结论

Wave 3 后 Ailora 已形成**编程闭环**：读后写与 stale 拒写、显式 fuzzy 与 diff 预览、结构化 git/patch、持久化 read hash / loop 位置 / 幂等、跨轮工具转录、repo map、沙箱项目检查与“最多 reopen 一次 + fail-closed”的验收门，以及完整多文件交付。剩余差距主要集中在可选 LSP、monorepo 检查选择与依赖 Docker 的真实镜像集成测试。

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

---

## 3. 已上线但常被误传为“已完成”的项

| 项 | 真实状态 | 说明 |
| :--- | :--- | :--- |
| 语义向量召回 | **未上线** | `sqlite-vec` 未安装，`claims_vec` 在 schema 中是注释；recall 走 FTS5 BM25 + salience。 |
| 加密备份 / 恢复套件 | **未上线** | 当前是选择性、未加密 `.zip`；没有 24 词恢复包。`AILORA_BACKUP_PASSPHRASE` 仅为未来预留。 |
| 逐条回执（Receipt Mode） | **未上线** | 没有 `cited_claim_ids[]`，也没有 `GET /api/messages/:id/receipt`。 |
| MCP OAuth/PKCE/elicitation | **partial** | manifest/PKCE/elicitation 辅助函数存在，live OAuth 流程未接线。 |
| `stdio_sandbox` MCP | **未上线** | 只有 StreamableHTTP。 |
| SKILL 静态 vetting | **partial** | 自定义技能保存/审计已强制 manifest sha256、显式工具授权与危险模式隔离，系统技能只读；sandbox 试跑/技能 canary 与完整第三方 bundle 加载 vetting 留待 Wave 5。 |
| 浏览器下载隔离 | **未上线** | 只有页面文本抓取；quarantine 管线是设计。 |
| 主动打扰日预算 | **shipped（Wave 4）** | Run 完成/失败与 SOP 投递经 Handoff + `AttentionGate` 统一执行焦点/静默/预算/去重/过期；显式用户提醒豁免。 |
| `POST /internal/admin/drain` | **未上线** | 用手动 `docker compose stop -t 60` 代替。 |
| 云语音回退 | **明确禁止** | 语音本地优先，零静默云端回退。 |

---

## 4. 当前验证基线

```text
pnpm build / typecheck / lint / test        全绿
server: 18 suites / 101 tests
web:    1 suite / 18 tests
packages + broker: broker 2 suites / 4 tests (3 pass + 1 Docker-gated node --version integration test skipped without daemon)
E2E smoke: 12/12, 0 console/page errors
```

新增功能必须同时更新本表与 `docs/09` 的状态，不允许只改代码不改账。

---

## 5. 维护规则

1. 任何“shipped”条目必须能在源码中定位到执行路径，并有至少一个测试或 E2E 覆盖。
2. 只有 schema/常量/辅助函数、没有主路径调用的，写 `partial`。
3. 设计文档里的目标能力，写 `planned`，并链接到 `docs/09` 的具体 P2 项。
4. 每次完成 P2 项，先改本表，再改 `docs/09`，最后提交；不要等“文档整理日”。
