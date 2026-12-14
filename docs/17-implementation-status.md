# 17 · 实现状态（Implementation Status）

> **Status**: Authoritative shipped/partial/planned ledger (2026-12-14).  
> **Rule**: 这份文档用**完成时态只描述已验证的行为**。模块存在但未接入主路径的，写 `partial`；只有设计或 schema 的，写 `planned`。旧文档与这里冲突时，以这里和代码为准，并修旧文档。

---

## 1. 总览

| 层/底座 | 状态 | 一句话 |
| :--- | :--- | :--- |
| `interaction/` | shipped | 对话、One Agent Core（Turn profile / `delegate_worker` / 回合后校验 / inline memory，ADR-0021 Wave 1）、消息/收藏/备份 HTTP、WSS 回放、会话鉴权；Wave 2 增加 `GET /api/requests/:id` 与 `/api/runs` 计划/worker 投影。 |
| `orchestrator/` | shipped（局部 partial） | Run 状态机、计划状态机（`run_plan_steps`）、worker 归属、`delivery_group` 交付组、SOP/DAG、调度、checkpointer、watchdog、ConcurrentRunPool；验收自动门禁 not wired yet（Wave 3）。 |
| `worker/` | shipped（编程闭环 partial） | 12 个通用工具 + `update_plan` + `ask_user` + `finish`、外部 adapter、SKILL 目录；可读写代码，但缺少测试/验收闭环与跨轮工具上下文（Wave 3）。 |
| `watch/` | shipped（验收门禁 partial） | 只读观察、计划/证据/worker 投影（`plan-projection.ts`）；`inspectAcceptance` 尚未接入 run 完成前。 |
| `capabilities/` | shipped（安全接线 partial） | Host connectors、MCP StreamableHTTP、sandbox-broker、lazy browser；PKCE/elicitation/stdio 沙箱未接线。 |
| `steward/` | shipped | claims、压缩、dreaming、projector、triage、housekeeping；Wave 1 增加 `standing-docs.ts`（主动偏好文件与人格修改提案）。 |
| `approval/` `vault/` `llm/` `db/` `config/` `protocol/` | shipped | 审批 fail-closed、密钥隔离、ModelGateway、SQLite/FTS5、Zod 契约；Wave 2 增加 `delivery_group` 内容块与 SpawnRunCommand worker 字段。 |
| `apps/web/` | shipped | v9.0 文学化对话、顶部伴侣、ribbon、伴侣面板、收藏/关注/应用、六页设置；Wave 2 增加计划清单足迹（证据展开/多 worker/旧 Run 回退）、交付组折叠与浮层、请示详情、桌面悬浮复制/回复（原生右键保留）。 |

### 1.1 Architecture reform waves (ADR-0021/0022/0023)

The reform ships wave by wave; later waves are still **accepted targets, not shipped behavior**.

| Wave | Status | Shipped anchor / notes |
| :--- | :--- | :--- |
| **Wave 1** — One Agent Core, Turn/Task contracts, `delegate_worker`, post-turn validator, inline memory | **shipped (2026-12-14)** | `interaction/agent-core.ts`, `interaction/tool-metadata.ts`, `interaction/turn-validator.ts`, `interaction/turn-control.ts`, `steward/standing-docs.ts`; migration `0005_agent_core.sql` (`personality_proposals`, `run_steers`); model stream frames accept `replace` for corrected replies. Semantic L0 / SOP phrase routing removed; `/spark`, `/stop`, `/run` remain explicit controls; `AILORA_LEGACY_SEMANTIC_ROUTER=1` is a temporary rollback flag. |
| **Wave 2** — `run_plan_steps`, worker identity, delivery groups, plan checklist UI, `请示` detail, desktop hover actions | **shipped (2026-12-14)** | migration `0006_plan_and_delivery.sql`; `db/plan-store.ts`; `worker` `update_plan`; `watch/plan-projection.ts`; `built-in-sops.ts` `delivery_group` + recursive run-tree deliverables; `GET /api/requests/:id`; `ChatStream.tsx` hover actions + delivery group overlay; `FootprintDetailDialog.tsx` plan checklist/evidence/legacy fallback; `RequestDetailDialog.tsx`. Desktop right-click stays native; touch/pen long-press menu retained. `run_steers` remains scaffolded; `router_signals` remains the active durable steering transport. |
| **Wave 3** — Test/acceptance loop, tool transcript, read-hash persistence, repo map, git/diff/patch | planned (Wave 3) | partial worker tools; gaps listed in §2. |
| **Wave 4** — `USER.md` four-file memory, Attention Gate, Steward lifecycles, Day-0 reset, recycle-bin reminder | planned (Wave 4) | three standing files + current `steward/` triage. Note: Wave 1 `update_preference` writes `memory/PROACTIVE_PREFERENCES.md` already. |
| **Wave 5** — BrowserBroker matrix (sidecar, extension, mobile takeover, WSL bridge), handoff envelope, hardening | planned (Wave 5) | in-process `playwright-core` browser tool; current run completion + triage path. |
| Public sharing / public links | out of scope | no sharing feature; local-only artifacts. |

**Rule**: do not change shipped statements above to “shipped” until the corresponding wave lands and its tests/E2E pass. The ADRs are the target; this table is the current truth.

---

## 2. 代码/编程能力（诚实评估）

### 2.1 已有能力（可在源码中定位）

| 能力 | 锚点 | 实际行为 |
| :--- | :--- | :--- |
| `read` | `worker/builtin-tools.ts` | 读取工作区文件，记录 SHA-256 到本次 run 的内存 `readHashes`；支持行范围与二进制拒绝。 |
| `write` | 同上 | 新文件直接写；覆盖已有文件要求本次 run 先 `read`，否则拒绝；写后更新 hash。 |
| `edit` | 同上 | 必须已有 `read` hash；支持 `expected_hash`；多 hunk 先整体预检、再单文件原子替换；失败不落盘。 |
| 唯一匹配 | `worker/patch-match.ts`（fuzzy 匹配等级） | 精确 → 行级 → 空白归一 → 首尾锚定；多个候选会报“匹配不唯一”，要求补上下文。 |
| `glob` / `grep` / `list` | `worker/builtin-tools.ts` | 工作区内检索与列目录，输出有大小预算。 |
| `bash` | 同上 | 经 `sandbox-broker` 执行（无网络、只读根、cap-drop、workspace 挂载）；无 broker 时拒绝。 |
| `fetch` / `browser` | 同上 + `capabilities/` | 网页文本抓取；浏览器为独立 lazy sidecar。 |
| `spawn` | 同上 | 可派生子 worker；父 run 受预算与 watchdog 约束。 |
| `finish` / `board` | 同上 | 交付路径发布到收藏；应用/看板可生成预览卡片。 |
| 工具足迹 | `worker/*` + `run_steps` | 每次工具调用记录步骤、结果摘要与耗时，供足迹/验收读取。 |

### 2.2 与成熟编程 Agent 的差距（按影响排序）

| 差距 | 现状 | 后果 | 计划 |
| :--- | :--- | :--- | :--- |
| **没有“改完必验”的闭环** | worker 可以写文件，但没有自动运行项目测试/类型检查并把失败喂回下一轮；`WatchObserver.inspectAcceptance` 未接入完成前。 | 模型可能交付语法正确但测试失败的代码，且自述“已完成”。 | P2-2：验收 verifier + 失败 reopen 一次 + fail-closed。 |
| **跨轮工具结果不持久** | `builtin-agent` 每轮只把 assistant 文本 push 回 `messages`；工具调用/结果由单次 `generateText(maxSteps:6)` 内部消化，下一轮模型看不到完整工具历史。 | 长任务容易丢失“刚才读了什么/改了什么”，重复读、重复改。 | 新增持久化工具转录（run_steps 已是事实源，需投影回模型消息）。 |
| **read hash 只在内存** | `readHashes: Map` 随进程消失；checkpoint 只记 round 状态，不记读取版本。 | 进程重启/暂停恢复后，stale-read 守卫失效或误拒。 | P2-3：hash 落 `run_context` 或 `run_read_hashes`。 |
| **shell 镜像默认不一致** | worker 固定请求 `alpine:3.20`；broker 默认允许 `ghcr.io/ebonyhtx/ailora-sandbox:latest`。 | 默认 compose 下 shell 可能直接被策略拒绝。 | 统一为 broker 默认镜像（或用配置注入），加集成测试。 |
| **没有 git / diff / LSP** | 只有通用文件与 shell；没有结构化 diff 预览、分支/提交、符号跳转、诊断。 | 不能像专业编码 Agent 那样做安全重构与代码审查。 | 新增 `git_status` / `git_diff` / `apply_patch` / LSP 诊断工具（需 ADR）。 |
| **交付完整性依赖启发式** | 单交付物路径优先；多文件/board 无 library item/外部 adapter artifacts 仍可能漏卡片。 | 用户看到“完成”，但收藏里缺文件。 | P2-1：收集全部产物，去重发布，直接对话也返回 content_blocks。 |
| **无 mid-loop resume / 工具幂等** | checkpoint 行存在，但 worker loop 从中断处继续的能力有限；工具副作用没有统一幂等键。 | 重启后可能从头跑，重复写文件/重复外部调用。 | 持久化循环状态 + 每工具 `idempotency_key`。 |
| **无仓库级上下文** | 没有 repo map、依赖图、测试选择、符号索引；每轮靠 glob/grep 现找。 | 大仓库探索慢，容易漏文件。 | 轻量 repo map + 文件摘要缓存（不引入外部向量库）。 |
| **fuzzy 匹配仍有误伤风险** | 四级匹配中首尾锚定可能把相似片段当目标；虽有唯一性检查，但不等于语义安全。 | 大文件重构可能改错位置。 | 默认只用精确/行级；fuzzy 需显式开关并展示 diff。 |
| **文档/测试工具名不一致** | `docs/02` 写 12 工具，部分旧文档仍写 `shell`/`web_fetch` 等别名。 | 接手者按文档调用会找不到工具。 | 以 `builtin-tools.ts` 的注册名为准，统一文档。 |

### 2.3 结论

Ailora 已经具备**单文件级**的专业编码基础：读后写、stale 拒绝、唯一匹配、多 hunk 原子回滚、沙箱 shell、产物发布。它还不是专业编程 Agent，差在**验证闭环、跨轮上下文、可恢复性、仓库级理解、结构化 git/diff/LSP**。这些差距大多不需要推翻五层架构：验收属于 `watch/` + `orchestrator/`，工具转录属于 `run_steps` 投影，git/diff/LSP 属于 `worker/tools`，repo map 属于 `worker` 的只读缓存。真正需要架构决策的是**验收失败后的 reopen 语义**与**工具结果持久化格式**（见 `docs/09` P2-2/P2-3 与 ADR 草案讨论）。

---

## 3. 已上线但常被误传为“已完成”的项

| 项 | 真实状态 | 说明 |
| :--- | :--- | :--- |
| 语义向量召回 | **未上线** | `sqlite-vec` 未安装，`claims_vec` 在 schema 中是注释；recall 走 FTS5 BM25 + salience。 |
| 加密备份 / 恢复套件 | **未上线** | 当前是选择性、未加密 `.zip`；没有 24 词恢复包。`AILORA_BACKUP_PASSPHRASE` 仅为未来预留。 |
| 逐条回执（Receipt Mode） | **未上线** | 没有 `cited_claim_ids[]`，也没有 `GET /api/messages/:id/receipt`。 |
| MCP OAuth/PKCE/elicitation | **partial** | manifest/PKCE/elicitation 辅助函数存在，live OAuth 流程未接线。 |
| `stdio_sandbox` MCP | **未上线** | 只有 StreamableHTTP。 |
| SKILL 静态 vetting | **partial** | schema 与 `vetSkillBundle` 存在；catalog 加载未强制调用。 |
| 浏览器下载隔离 | **未上线** | 只有页面文本抓取；quarantine 管线是设计。 |
| 主动打扰日预算 | **partial** | triage/预算模块存在；常规 routine 投递路径尚未全部强制。 |
| `POST /internal/admin/drain` | **未上线** | 用手动 `docker compose stop -t 60` 代替。 |
| 云语音回退 | **明确禁止** | 语音本地优先，零静默云端回退。 |

---

## 4. 当前验证基线

```text
pnpm build / typecheck / lint / test        全绿
server: 16 suites / 81 tests
web:    1 suite / 18 tests
packages + broker: 5 suites
E2E smoke: 12/12, 0 console/page errors
```

新增功能必须同时更新本表与 `docs/09` 的状态，不允许只改代码不改账。

---

## 5. 维护规则

1. 任何“shipped”条目必须能在源码中定位到执行路径，并有至少一个测试或 E2E 覆盖。
2. 只有 schema/常量/辅助函数、没有主路径调用的，写 `partial`。
3. 设计文档里的目标能力，写 `planned`，并链接到 `docs/09` 的具体 P2 项。
4. 每次完成 P2 项，先改本表，再改 `docs/09`，最后提交；不要等“文档整理日”。
