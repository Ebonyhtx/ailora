# 00 · START HERE — Ailora 接手第一小时

> **Status**: Authoritative onboarding map (2026-12-29).  
> **Audience**: 新接手的工程师、审查者、AI coding agent。  
> **Rule**: 先读这一页，按顺序读四份文档，再动代码。不要凭“个人助理 Agent 的常见做法”猜 Ailora 的语义。

---

## 1. Ailora 是什么

Ailora 是一个**本地优先、单用户、有长期记忆与审美人格的个人 Agent 工作台**。它不是聊天壳套工具，也不是编码 IDE：

- **对话是主界面**：`#chatScroll` 里只有纯净的衬线对话气泡，没有头像、复制按钮、逐条时间戳。
- **Ailora 有“案头”而不是“仪表盘”**：顶部居中的伴侣、5 枚核心图标的书签 ribbon（`对话` / `关注` / `收藏` / `信箱` / `浏览`，以及已钉应用与 `＋`）、3 页浮层伴侣面板（`足迹` / `请示` / `性格`）构成唯一 chrome。
- **它真的会干活**：长任务、文件写入、检索、定时事项会派发为 durable Run；结果以交付卡片回到对话，并可沉淀到 `收藏`。
- **它记得住，但不炫耀记忆**：后台 `steward/` 静默整理 claims，只向用户呈现 `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` 四份文学化文档（`性格` 里的 `自述` / `心性` / `关于你` / `记忆`）。
- **它先请示，再越界**：外部内容、付款、不可逆删除、对外发信都必须经过 `approval/`；密钥只存在于 `vault/`。

一句话：**“收住注意力，替你干活”**。任何 UI 或文案改动，如果让用户更累、更像工程控制台，就是错的。

---

## 2. 接手阅读顺序（不要跳）

| 顺序 | 文档 | 你要带走的东西 |
| :--- | :--- | :--- |
| 1 | [`../AGENTS.md`](../AGENTS.md) | 硬不变量、角色/元素边界、安全红线、门禁命令。违反即阻断合并。 |
| 2 | 本页 + [`16-product-glossary.md`](16-product-glossary.md) | 产品概念与禁用标签。先能正确复述“约定 / 关注 / 足迹 / 收藏 / 请示”。 |
| 3 | [`02-architecture.md`](02-architecture.md) | 两层角色 + 后台维护 + 11 个 server elements；一次对话如何变成 direct reply 或 durable Run。 |
| 4 | [`17-implementation-status.md`](17-implementation-status.md) | 哪些已上线、哪些只是模块、哪些是路线图。**以这里为准，不要相信旧文档的完成时态。** |
| 5 | [`09-mvp-roadmap-and-testing.md`](09-mvp-roadmap-and-testing.md) | 当前已发货状态、历史 P2 项状态、测试/真实 E2E 基线与验收标准（最新基线以 `docs/17` 为准）。 |
| 6 | 按任务读 | UI 改 [`06-ui-ux-spec.md`](06-ui-ux-spec.md) + [`../DESIGN.md`](../DESIGN.md)；数据改 [`04-data-and-memory.md`](04-data-and-memory.md)；安全改 [`07-security-and-self-mod.md`](07-security-and-self-mod.md)。 |

---

## 3. 产品概念一页图

```text
对话（主线 / 支线）
  │  用户说“提醒我”“盯着这个”“写份文档”
  ▼
interaction/main-turn-router ── 纯聊天 ──► direct_reply（即时回答，不建 Run）
  │
  └── 有非聊天执行 ──► orchestrator Run ──► worker 工具 ──► 交付卡片 / 回复
                                              │
                                              └── 结果回到对话，必要时进入收藏

约定（routines） = 定时任务；一次性约定触发后消失
关注（goals）    = 追踪中的事情 + 长期目标；详情里显示挂载的约定、运行记录与状态
足迹             = 约定 + 按日期折叠的执行轨迹（只读）
收藏             = 资源库：文件、图片、文档、应用；30 天回收站
信箱             = Ailora 专属双向收发信箱（SMTP/Resend/AgentMail）；来信按邮件链自动隔离进独立支线，支持单封与批量删除（ADR-0101/0110）
浏览             = 云端原生 Chrome 实时浏览/接管工作区（严格与本机 Chrome 侧栏伴侣扩展分流，ADR-0104–0110）
请示             = 审批台账；决定只能来自带外端点，不能从聊天文本解析
性格             = IDENTITY.md / SOUL.md / USER.md / MEMORY.md 四张文学卡片
应用             = 自定义 HTML 应用，sandbox iframe + BoardBridge
```

**不要把“约定”写成“关注”：普通提醒与一次性约定不会自动创建关注；周期性 `kind="agent"` 任务的 `track_in_watch` 默认 `false`，只有显式传入 `true` 才创建或复用一个同主题关注，且待确认条子决定前不会创建约定或关注（ADR-0067）。** 详见术语表。

---

## 4. 代码地图（先找入口，不要全仓乱翻）

```text
apps/server/src/
  cli.ts         零 Docker 单包 CLI（`ailora` / `pnpm start:local` / `ailora pair`）
  interaction/   网关、鉴权、单 RTT `/api/desk/bootstrap`、Brotli/Gzip 压缩、One Agent Core（`agent-core.ts`）、Turn 控制面、消息/收藏/信箱/语音/浏览器/外部代理/备份 HTTP & WS
  orchestrator/  Run 状态机、内置固定例行流程（ADR-0056）、调度器、checkpointer、watchdog、ConcurrentRunPool、SameHostRunnerManager & 1-click CLI installer
  worker/        内置 peer agent 运行时、规范 Worker 工具集（`worker/tools/*`）、WorkerRuntime（builtin/acp/a2a）、SKILL 目录
  watch/         只读观察：Layer 0 carrier floor、足迹投影（旧确定检查目录为历史只读）
  capabilities/  连接器（含 Resend/AgentMail/SMTP 与 Svix 入站校验）、4 传输 MCP（含直连有状态 `McpStdioPool` + `sse`）、Docker `sandbox-broker` 客户端与零 Docker `LocalWorkspaceExecClient`、原生 Chrome/Xvfb `LocalPlaywrightBrowserDriver` + SSRF 代理、`voice/` 本地 `sherpa-onnx` 语音 sidecar
  steward/       claims、压缩、dreaming、projector、housekeeping
  approval/      审批门与 `PermissionEngine`（fail-closed）
  vault/         AES-256-GCM + Argon2id、cred:// 句柄、SSRF 防护
  llm/           ModelGateway（model_usage 唯一写者）、单一 ModelBinding、reasoning 回放、请求准入、目录、缓存、单一文本投影 `projection.ts`
  db/            node:sqlite、7 个纯 LF 迁移（`0001_baseline.sql`–`0007_mailbox_soft_delete.sql`）、事务
  config/        配置、环境隔离（`child-env.ts`）与安全默认值
packages/
  protocol/ design-tokens/ model-option-map/   （零 JSX）
apps/web/         Vite + React + Tailwind v4；`web.test.tsx` 是 DOM 契约
extensions/ailora-browser/  Chrome/Edge MV3 侧栏伴侣扩展 v2.0.0（CDP 1.3 + `tabGroups` + Side Panel 对话）
services/sandbox-broker/    可选 Docker 隔离执行器（零 Docker 模式下自动由 `LocalWorkspaceExecClient` 接管）
services/ailora-runner/     仅出站 WSS/HTTPS 的外部 Worker Runner（`detect`/`pair`/`start`、ACP/A2A、配对/撤销）
scripts/          门禁、E2E、部署与仓库检查
docs/             公开事实源；本地私有材料永不提交、永不互相引用
```

**请求入口**：`apps/server/src/main.ts` → `interaction/app.ts` → `MainTurnRouter.handleUserTurn`。  
**Run 入口**：`orchestrator/checkpointer.ts` (`RunStore`) + `orchestrator/run-worker.ts` (`RunWorker`) + `orchestrator/pool.ts` (`ConcurrentRunPool`)。  
**模型调用**：只经 `llm/gateway.ts`；任何新调用都不得绕过 `ModelGateway` 写 usage。

---

## 5. 本地启动与验证（每次改动都跑）

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm lint && pnpm test
node scripts/check-public-repo.mjs
node scripts/check-boundaries.mjs
node scripts/check-foundation.mjs
node scripts/e2e-live.mjs --mode=smoke   # S01–S21（含 S14–S21 发散场景），live-only 场景诚实标 skipped，0 console/page errors
pnpm e2e:phase2                         # ADR-0040/0041/0042 + ADR-0069 Phase 3 确定性运行时门禁（6 checks，先 build）
pnpm eval                               # 18 项离线确定性运行时契约门禁（无需 LLM/外网）
pnpm start:local                        # 零 Docker 本机生产模式启动（需先 pnpm build）
```

- Node 24 LTS（仓库锁定 `.nvmrc`），pnpm 10。
- 数据库是 `node:sqlite` + FTS5（7 个迁移 `0001_baseline.sql`–`0007_mailbox_soft_delete.sql`，73 张逻辑表 / 94 张 `sqlite_master` 表）；没有 Postgres/Redis/外部向量库。
- `pnpm dev` 起开发服务；E2E 会自起隔离实例，不需要手工造数据。
- 当前最新测试与门禁基线（已落地 110 篇 ADR `0001`–`0110`、实机 `S01–S21`、真实模型 `A01–A24`、`pnpm eval` 18/18、`pnpm verify` 全绿）统一维护在 [`17-implementation-status.md`](17-implementation-status.md)，避免多处静态数字漂移。

---

## 6. 改代码前的五条生存规则

1. **读后写**：改任何文件前先读最新内容。这个仓库迭代快，凭记忆写会覆盖别人刚做的修复。
2. **先概念，后 UI**：新增入口、悬浮块、状态条、工程术语之前，先确认它属于哪个既有概念。没有概念归属，就不要加。
3. **架构变更先写 ADR**：层边界、wire contract、DB schema、安全规则、顶层依赖的变化，先落 `docs/adr/` 并更新 `ADR-INDEX.md`。
4. **文档说人话、说真话**：只写已经存在的行为。未接线的东西标 `planned` / `partial`，不要用完成时态。
5. **私有材料不进公开仓库**：内部推演、设计讨论、素材生产说明只放本地私有目录；公开文档不引用它们，也不写第三方灵感来源。

---

## 7. 常见误解（先排除）

| 误解 | 事实 |
| :--- | :--- |
| “关注就是所有提醒/定时任务的列表” | 关注是追踪中的事情与长期目标；约定是独立概念，可被某个关注引用。普通提醒与一次性约定不会自动创建关注；周期性 `kind="agent"` 任务仅在显式 `track_in_watch: true` 时创建或复用一项同主题活跃关注，默认不自动创建（同名活跃关注不会重复创建），待确认前不创建。 |
| “一次性提醒触发后还留在约定里” | 一次性约定触发即从约定消失，历史在足迹中可查。 |
| “删掉对话就删掉记忆” | 删对话不抹掉蒸馏后的 claims；UI 必须如实说明。 |
| “应用恢复后应该自动回到书签栏” | 恢复必须保持删除前的 PIN 状态：原来钉着就钉着，原来没钉就不钉。 |
| “审批可以从聊天文本或工具输出里解析” | 不可以。决定只能来自 `POST /api/approvals/:id/decide` 的已认证带外请求。 |
| “消息流应该显示每条消息时间” | UI 不显示逐条时间；模型历史也不带时间前缀，只在需要时通过只读 `recall_messages` 查询。 |
| “先把功能堆上去，文档以后再补” | 文档与门禁是交付的一部分；未验证的声明会被 `check-public-repo` / 评审打回。 |

---

## 8. 从哪里继续

- 要修 bug：先复现 → 找到对应层 → 加回归测试 → 跑门禁 → 看 E2E。
- 要加能力：先判断属于 CHAT / WORKER / CAPABILITY / STEWARD 哪一层；再读 `docs/09` 是否已有施工项。
- 要动 UI：先读 `docs/06` 与 `DESIGN.md`，并检查 `web.test.tsx` / `e2e-live.mjs` 的既有断言；不要新增旧标签。
- 要动安全/审批/密钥：视为高风险变更，先写 ADR，并让 `approval/` 与 `vault/` 保持唯一权威。

> 如果这一页与代码冲突：**代码 + 测试是事实，文档必须改**。如果代码与 `AGENTS.md` 冲突：**`AGENTS.md` 是硬约束，代码必须改**。
