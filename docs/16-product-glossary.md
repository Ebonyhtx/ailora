# 16 · 产品术语表（Product Glossary）

> **Status**: Authoritative vocabulary (2026-12-29).  
> **Rule**: 代码变量、API 字段、UI 文案、文档标题都以此表为准。新增用户可见名词前，先确认它是否已被既有概念覆盖；不要为同一件事造第二个名字。

---

## 1. 核心空间（用户看到的工作区）

| 术语 | 英文/代码锚点 | 定义 | 不是什么 |
| :--- | :--- | :--- | :--- |
| **对话** | thread / `threads` | 用户与 Ailora 的连续交谈。主对话是 `main`，从某条消息分出的上下文是**支线**。 | 不是任务列表，不是工作流画布。 |
| **主线 / 支线** | main / branch (`parent_message_id`) | 主线唯一；支线可从任意消息分叉，拥有独立上下文，但共享长期记忆。 | 支线不是“另一个账号”或“另一个 Agent”。 |
| **关注** | goal / `goals` | **追踪中的事情**与**长期目标**。例：盯着一个仓库的更新、持续跟进一个项目、完成一个长期目标。详情显示标题/副标题、生命周期与派生状态、下次运行、挂载的约定（可点开约定详情）和可点开的运行记录。已完成与已归档都收进 `已完成与归档 (N)`，并按 `已完成` / `已归档` 分组显示；进行中的条目可标为已完成或归档，已关闭条目只保留对应的恢复动作（`恢复追踪` / `取消归档`）。 | 不是所有定时任务的收件箱；不是提醒历史；不是聊天归档。 |
| **约定** | routine / `routines` | **定时任务**。支持 cron、固定间隔、一次性（`@once`）。一次性约定触发后从约定消失，历史进足迹；手动暂停且尚未触发的一次性约定仍留在约定列表，可重新开启。周期性 `kind="agent"` 任务默认不自动创建关注（`track_in_watch` 默认 `false`，仅显式 `true` 才创建或复用一项同线程、同标题的活跃关注），每次运行持久关联 `routine_id`/`goal_id`；带确认条子的任务在带外决定前不创建约定或关注。 | 不是关注本身；普通提醒与一次性约定不会自动创建关注。 |
| **足迹** | footprint / `run_plan_steps` + `run_steps` | 按日期折叠的执行轨迹：约定触发、计划清单（可随进展修订、增删、重排、重开、最多 100 步的待办轨道 + 可展开过程记录 + worker 分组）、交付结果；旧 Run 无计划时回退为「执行记录」。只读。 | 不是用户手动编辑的待办 App；不是原始工具调用日志；不是审计日志的完整副本。 |
| **收藏** | Collection / `library_items` | 用户主动收下的资源库：文件、图片、文档、网页、应用。含 30 天**回收站**。 | 不是系统临时目录；不是自动收集的所有生成物。 |
| **回收站** | trash / `deleted_at` | 收藏内 30 天软删除区。恢复应用时保持删除前的 PIN 状态。到期自动永久删除；到期前 3 天通过 `请示` 的提醒卡提示恢复或不再提醒。 | 不是永久删除；不是版本历史；不是无限保留。 |
| **信箱** | mailbox / `inbound_emails` + `outbound_emails` | Ailora 专属收发信工作区（ADR-0101/0110）：收件箱与已发送独立视图、单封与批量删除、发件人身份校验，以及按封分叉的独立邮件支线对话（避免污染主线上下文）。 | 不是主线对话消息流；不是设置里的发件账号列表。 |
| **浏览** | browser / `browser_sessions` | 顶部胶囊栏的云端浏览器实时工作区（ADR-0104/0110）：实时画面与直接操控、接管/交回、可选的按站点加密登录态复用，以及本机 Chrome 扩展配对入口。 | 不是用户本机 Chrome 镜面副本（本机授权标签页直接在本机 Chrome + 侧栏操控，不在云端画布重复投屏）。 |
| **应用** | board / `boards` | 用户的自定义 HTML 应用，可钉在书签 ribbon。运行在 null-origin sandbox iframe，经 `BoardBridge` 通信。 | 不是普通网页书签；不是后端插件。 |
| **插件** | plugin / `plugins` | Agent Plugins 1.0.0 的统一包装层，把一个或多个技能（`SKILL.md`）与外部工具（MCP）收在同一个包里；在 `设置 → 插件` 查看、添加（HTTPS + 固定 sha256 / 压缩包 / 本地目录，先预览再确认）、逐组件批准、启停与移除；系统内置插件只读保留。 | 不是应用；不是模型配置；不是密钥保险箱；对话里只能请求并由带外卡片确认，不能直接写入。 |
| **请示** | approval / card ledger | 需要用户定夺的耐久记录：审批、单选/多选/主题/表单卡片、`proposal` 修改条子，以及待定的人格修改提议。条子决定或过期后从消息流消失；每条记录都可点开可滚动的详情（一句式时间线「递出 / 前都可以回应 / 有了着落 / 过了期限」、可读的回答而非原始 JSON、审批范围与轻重、关联事情）。审批决定只来自带外已认证端点；选择卡回答走卡片回答端点；修改提议只走带外决定端点。 | 不是聊天里的“你同意吗”文本；不是模型可自行填写的表单；不是通知；不是已决策卡片继续留在消息流。 |
| **性格** | identity / `identity_docs` | 伴侣面板中的文学卡片，四张：`自述`（IDENTITY.md）、`心性`（SOUL.md）、`关于你`（USER.md）、`记忆`（MEMORY.md）；用户可改且可撤销。 | 不是 claims 数据库的原始行；不是设置项清单。 |
| **修改条子** | `proposal` card slip | 对话流里关于「自述／心性／关于你」的一处修改提议：显示标题、缘由与可展开的改动预览，`写进去吧` 同意、`先不改` 保留原样；决定或过期后自然消散，账本留存记录。 | 不是聊天文本里的口头同意；不是表单卡；不是审批卡。 |
| **让 Ailora 慢慢熟悉你** | `auto_approve_personality_edits` | `分寸` 中的开关（默认开）。开启后，Ailora 在相处中了解到的「关于你」「心性」「自述」修改会直接写入对应手稿，不再逐次递卡片；关闭后恢复弹卡片确认；不影响「记忆」、`MEMORY.md` 与普通记忆捕获。点击开关先弹出简洁的确认浮层，二次确认后才生效。 | 不是记忆总开关；不是审批豁免；关闭后仍走带外确认；不静默覆盖用户手改历史。 |
| **主动提醒** | `proactive_reminders_enabled` | `分寸` 中的开关（默认开）。普通主动提醒总开关：开启时，需要你知道的进展、定时任务结果和到期提示可以主动递到对话里；关闭后普通主动提醒不再主动投递，「主动联系」也不会再做普通的定时巡视与回望，只保留审批/待确认卡片的兜底检查；你亲口设的提醒、审批和等你确认的卡片仍照常出现。开启与关闭都先弹确认浮层。 | 不是审批开关；不拦截审批/确认卡片或用户明确要求的提醒。 |
| **主动联系** | `heartbeat_enabled` | `分寸` 中的开关（默认开）。开启且「主动提醒」也开启时，每天早、中、晚三个固定本地时段安静巡视，聊完安静十五分钟后回望一次；关闭后不再做普通定时巡视或回望，仅保留审批/确认卡片的兜底检查。不改变定时任务本身的后台调度执行。开启与关闭都先弹确认浮层。 | 不是主动提醒总开关；普通的定时巡视与回望需要它和「主动提醒」同时开启。 |

---

## 2. 界面 chrome（只允许这些名字）

| 术语 | 代码锚点 | 说明 |
| :--- | :--- | :--- |
| **伴侣 / 顶部居中伴侣** | `#topCompanionTrigger` | 页面顶部居中的形象入口。第一次点击展开书签 ribbon，第二次打开浮层伴侣面板。 |
| **书签 ribbon** | `nav.bookmark-ribbon` | 五枚核心纯图标导航：`对话`（含支线）、`关注`、`收藏`、`信箱`、`浏览`，后接已钉应用与 `＋`（ADR-0101/0104/0110）。 |
| **伴侣面板** | `.companion-panel` | 非推挤浮层，始终固定三个 tab：`足迹` / `请示` / `性格`（旧窄屏 `浏览` tab 已并入顶部书签 ribbon，ADR-0104/0110）。 |
| **翻找** | search | 右上角两个图标之一，打开检索。 |
| **设置** | settings | 右上角两个图标之一，七页：`外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `插件` / `设备与备份`；左侧栏含搜索与图标页签，行为变更开关需二次确认（ADR-0029/ADR-0062）。 |
| **输入框 / 案头输入** | `.composer-pill` | 对话输入区。引用、长文、文件、图片都以**框内 token** 存在，不另起悬浮块。 |
| **交付卡片** | `.deliverable-doc-card` | Run 完成后贴在回复里的可点击产物卡片。 |

### 2.1 Wave 2–5 shipped terms

These names are reserved by [`ADR-0021`](adr/0021-one-agent-core-turn-task.md), [`ADR-0022`](adr/0022-attention-gate-handoff-and-steward-lifecycles.md), and [`ADR-0023`](adr/0023-browser-matrix.md); all rows below are now shipped in the web app (with native mobile/desktop entries still v1.1 planned).

| 术语 | 定义 | 备注 |
| :--- | :--- | :--- |
| **交付组** | **独立于正文气泡**的一组产物卡片；整体限宽 `min(100%, 560px)` 并按数量自适应：1 份单卡（≤390px）、2 份等列、3 份紧凑三列、4+ 份折叠为“还有 N 份 · 查看全部”浮层（auto-fit 网格），移动端单列；多 worker 时分组显示；同一文件只保留最新版本。 | shipped (Wave 2 + ADR-0027/ADR-0033): 正文与交付组各占一条 assistant 消息；不是每份文件一个气泡，也不挤在正文气泡里；失败的交互应用不会附带交付气泡。 |
| **应用预览卡** | `board_preview` 交付卡：沙箱 iframe 实时渲染应用成果缩略预览，显示干净摘要与 `应用` 徽标；正文汇报与卡片分离，失败的交互应用不发布也不出卡。 | shipped (ADR-0033): 缩略图不再是派发任务的提示词，标签不再使用旧词。 |
| **计划 / 步骤** | Task 的活清单与当前状态（待开始 / 正在做 / 已做好 / 等你点头 / 没做成 / 略过，最多 100 步）；可整表修订（保留步骤 id 与证据）或增量增删、改文案、改状态、重开；同一时间最多一个进行中步骤，过程记录在展开层，旧 Run 回退执行记录。 | shipped (Wave 2 + ADR-0027/0028): `run_plan_steps` + `update_plan`；不是原始工具调用日志；不是模型不得修改的冻结列表。 |
| **活会话卡片** | 云端浏览器任务在消息流里的实时卡片；可关闭但会话继续，只有“停止”才结束。本机 Chrome 扩展标签页（`extension-tab`）静默协同，不在主对话刷出活会话卡片（ADR-0109）。 | shipped (Wave 5 + ADR-0109): 仅云端 `browser_session`；不是问题/审批卡。 |
| **浏览** | 顶部书签 ribbon 里的独立浏览器工作区（ADR-0104/0110）：云端原生 Chrome 实时流、接管/交回、按站点保存登录态与本机 Chrome 扩展配对入口；取代旧窄屏伴侣面板 `浏览` tab。 | shipped (ADR-0104/0110)；本机 Chrome 标签页经 Side Panel v2.0.0 协同；原生 `apps/mobile` 仍 v1.1 planned。 |
| **关于你** | `性格` 中 `USER.md` 对应的用户画像卡；推断内容带标注，用户可编辑，Ailora 默认通过「让 Ailora 慢慢熟悉你」直接更新，关闭该开关后恢复提案确认。 | shipped (Wave 4)；自动熟悉度与对话内修改条子见 ADR-0025。 |

---

## 3. 运行时概念（工程文档使用）

| 术语 | 定义 |
| :--- | :--- |
| **Direct Turn** | 不需要 durable Run 的即时对话回合；纯问答、直接记忆读取与白名单内的偏好/人格提议在 interaction 层内完成。 |
| **Durable Run / Task** | 有状态、可恢复、受预算与 watchdog 约束的执行单元；写入 `runs` / `run_steps` / `run_checkpoints`。 |
| **One Agent Core** | Turn 与 Task 共用同一身份/记忆前缀与工具注册表；区别只在执行契约（`main` role profile vs durable Task；旧 `conversation` 标签已删除），不是两个人格。 |
| **`main` role profile（对话回合工具集）** | 对话回合可用的工具集合（旧称 Turn profile，现统一为 `main` role profile）：只读、呈现/案头控制、`delegate_worker`/`steer_worker`/`inspect_worker`、`manage_plugin` 以及 `inline_memory` 白名单；不含 `write`/`edit`/`shell`/外发工具。 |
| **工具转录** | 从耐久 `run_steps` 投影到下一轮/重开执行的受限摘要（工具名、脱敏输入、有界输出、`output_ref`）；大输出留在磁盘，不新增并行消息表。 |
| **验收门** | 有交付物/验收标准的 Run 走 ADR-0069 Phase 3 + ADR-0089 §6 分级验收：Layer 0 只读 carrier floor（8 个 `carrier.*` 检查，`CARRIER_CHECK_CATALOG_VERSION = '2026-12-20.v1'`，事实性、无 LLM、不可被 evaluator 覆盖，`unavailable` 不静默通过）→ 路由 `none \| surface_only \| independent_eval`（mapping `2026-12-20.v1`，规则 `R-NONE-01`/`R-SURFACE-01`/`R-EVAL-01`/`R-EVAL-EXT-01`/`R-EVAL-FC-01`；`surface_only` 接受单一或同质多份不可执行 Markdown/纯文本/JSON/CSV 并诚实交付 `surface_only_unverified`，HTML/应用/代码/混排交付/外部承诺强制独立评估）→ Clean-Room Evaluator（11 个只读工具、强证据 `submit_verdict`、只读兄弟 run，`unavailable` 不自动放行）→ 正交人工检查点（声明的 human criteria/仅人工产物/检查点/外部承诺）→ `main` 单回合呈现。诚实状态 `verified_pass \| surface_only_unverified \| failed \| env_unavailable`；弹性预算 `light/standard/deep`、硬闸门 `SUM(model_usage.cost_usd) <= run.max_cost_usd` 与三联熔断；旧 `inspectAcceptance` 25-check 目录、`check_only`/`check_plus_verifier`、固定 90s/12 调用/1200 token 与 `≤2 次/$0.50` 修复上限已退休为历史只读。 |
| **Repo Map** | 有界、按 mtime 刷新的工作区索引（路径/语言、package scripts、测试文件、导出符号），作为稳定 system prefix 注入；不引入外部索引器或向量库。 |
| **CHAT 原语** | 对话层允许调用的工具（main 17）：呈现问题/媒体、`present_setup_card`（ADR-0103 对话内配置引导卡）、`delegate_worker`、`steer_worker`/`inspect_worker`、`read_webpage`、`recall_messages`、`recall_run_logs`、`manage_collection_trash`、`manage_watch`、`manage_commitment`、`manage_plugin`、`update_preference`、`update_companion_name`、`tidy_memory`、`propose_personality_edit`。 |
| **delegate_worker** | 唯一的任务交办入口：模型给出自包含的 goal/constraints/acceptance_criteria/deliverables/context_refs，创建恰好一个 durable Task 后立即返回；可选 `project_apps[]` 为每个应用各创建一个独立 Task（最多 8 个）。 |
| **inline_memory** | 白名单内的受控记忆编辑：`update_preference` 写 `memory/PROACTIVE_PREFERENCES.md`；`update_companion_name` 对话内改称呼并同步身份手稿；`tidy_memory` 运行受管轻整理（设置中不再有对应按钮）；`propose_personality_edit` 默认在「慢慢熟悉你」开启时直接写入 `SOUL.md`/`IDENTITY.md`/`USER.md`（`identity.proposal.auto_approved`），关闭时生成带 diff 的提案与对话内修改条子，由带外端点决定。 |
| **Ailora 使用手册** | 随版本迭代的内核手册（`AILORA_HANDBOOK_VERSION` + 每回合生成的 `<self_manifest>`）：说明 Ailora 是什么、可见空间与工具契约、通用富媒体呈现方式、任务交办、记忆、错误恢复矩阵与维护纪律；用户记忆与技能不能改写它。 |
| **回合后校验** | 现行契约（ADR-0061 + ADR-0089）：主模型采用原生文本流式输出（已移除旧 `MainTurnResponse` JSON 外壳），同轮非只读工具调用由运行时写入不可伪造的 `ActionReceiptLedger`；runtime 不再追加固定确认/兜底散文，无效/失败回合以 `chat.error`/系统提示结束且不写 assistant 气泡；未背书散文永远不能触发卡片或外部副作用。 |
| **Worker** | 真正执行文件、命令、检索、浏览器、MCP 的 peer agent 运行时（规范工具名以 `worker/builtin-tools.ts` 为准）；不得直接给用户发消息。 |
| **Capability** | 受审批与 vault 约束的外部能力：连接器、MCP、sandbox、browser。 |
| **Steward** | 后台异步管家：claims、压缩、dreaming、四份站立手稿、技能生命周期、清洁与反熵；不是第二人格。 |
| **Attention Gate** | 独立投递闸门：数据有效性/安全校验、去重/冷却、过期、显式审批豁免；ADR-0060 已移除专注模式、静默时段、每日打扰预算、反馈债务与评分闸门，迁移 `0036` 清理旧列与旧键；只决定是否/如何投递，不改写文案。 |
| **Sparks（已退役）** | 早期即时灵感捕获表与 `/spark`/“记一下”捕获路径；ADR-0067 Phase 2 清理后迁移 `0036` 已删除表/API/Outbox 分支，普通聊天消息继续由主回合处理。 |
| **Handoff** | Task/Worker 完成后写入的耐久简报（唯一规范表 `subagent_handoffs`；旧表已随 ADR-0091 清理）；主 Agent 复验新鲜度与是否重复，再交 Attention Gate 决定进对话/摘要/归档。 |
| **四份站立手稿** | `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md`，分别对应自述、心性、关于你、记忆；旧版本可查、可撤销。 |
| **Watch** | 只读观察层：验收、足迹投影、目标进度；不得修改 Run 或联系用户。 |
| **审批门（Approval Gate）** | 唯一能授予 `{connector, destination, use_case, scope, expires_at, granted_by}` 的组件；fail-closed。 |
| **Vault** | 密钥保险库；模型与沙箱只看到 `cred://<alias>` 代理句柄。 |
| **ModelGateway** | 唯一模型调用入口，也是 `model_usage` 的唯一写者。 |
| **BrowserSessionManager** | 统一浏览器动作层：受管云端原生 Chrome/Xvfb 或 Docker CDP（支持实时二进制 `ALBF` 投屏、AI ARIA `@e1` 引用与可选站点登录态保存）、本机 Chrome 扩展 v2.0.0 Side Panel 协同（`chrome.debugger`/`chrome.tabGroups`）共用 `navigate/snapshot/click/type/scroll/screenshot/takeover/handback/close` 契约；会话状态持久化在 `browser_sessions`。 |
| **连接器策略** | 浏览器 connector 支持 `allow / ask / deny` 三档（`deny` 直接阻断；`allow`/`ask` 均不默认放行 `click`/`type`，浏览器交互由宿主结构化 effect 与 `autonomy_grants` 精确授权或 `extension_tab_companion` 决定，ADR-0083/0109）；HTTP/MCP 等其他 connector 仅支持 `deny`（默认 `ask`，legacy `allow`/`ask` 读回为 `ask`，ADR-0053）；支付/删除/外发/凭据填充等红线永不放宽。 |
| **自动读网页** | `权限与凭据` 中的开关（`approval_policy_v1.web_fetch`，默认 `auto`）：开启时可直接读取公开网页；关闭（`ask`）时 Turn 的 `read_webpage` 与 worker 的 `web_fetch` / `web_search` 在发起网络请求或写入步骤前就停住并说明需要先开启。外部发信、永久删除与付款始终不可豁免。 |
| **沙箱与工作区执行** | 部署层双驱动配置：Docker 模式接入 `sandbox-broker`（`AILORA_SANDBOX_BROKER_URL`），零 Docker VPS/本机 CLI 模式启用 `LocalWorkspaceExecClient`（`AILORA_LOCAL_EXEC_ENABLED=true`，ADR-0096）；两者均未启用时 `shell` 直接报告不可用且不写失败步骤，没有逐命令白名单。`runtime.sandbox_ready` 仅作诊断字段。 |
| **范围预批准** | `approval_preapprovals`：绑定商家/金额上限/用途与短 TTL；支付在执行时仍必须叠加一次新鲜的 `once` 审批。 |

---

## 4. 消息与引用（本轮新增）

| 术语 | 定义 |
| :--- | :--- |
| **消息时间** | 消息在 `messages.created_at` 的绝对时间。UI 不逐条显示，模型历史也不携带时间前缀；只有用户问起时才通过 `recall_messages` 查询。`turn_context` 只带日期作为模型背景，不进回复。 |
| **引用回复** | 用户对某条旧消息的回复。输入框顶部显示引用条，发送后气泡上方显示引用块；prompt 中以 `<quoted_message>` 携带 `message_id`（无时间戳）。 |
| **只读回忆** | `recall_messages`：按 id、关键词或时间范围读取旧对话；默认只查当前支线，永不修改历史。 |
| **消息菜单** | 触摸/笔长按某条气泡出现的 `复制` / `回复` 小菜单；桌面鼠标不触发长按菜单，改为仅在气泡本体悬浮（或键盘聚焦）180ms 后浮现的轻声幽灵图标，位于气泡外侧对应一边（Ailora 气泡右侧、用户气泡左侧），不遮挡正文；空白行不触发，选区激活时隐藏，右键保留浏览器原生菜单。点击有轻声反馈：`复制` 变成鼠尾草绿对勾约 1.3 秒，`回复` 轻闪印泥色并进入引用。 |

---

## 5. 禁止重新出现的旧标签

以下名词已被产品淘汰。代码、文档、回复文案、测试断言中都不得重新引入：

`端侧语音`、`书案目录`、`开卷对照`、`旁聊`、`深专注`、`Ailora 要做的事`、`行迹记录`、`Ailora 的家`、`惦记`、`Ailora 的请求`、`本地加密保险箱（Vault）`、`身份`、`画板`。

替代关系：

- `Ailora 的请求` → `请示`
- `书案目录` / `开卷对照` → `收藏`（桌面并排对照/展开全屏是操作，不是导航名）
- `行迹记录` → `足迹`
- `惦记` → `关注` 或 `约定`（按语义选择，不要混用）
- `身份` → `性格`（四张卡片：自述 / 心性 / 关于你 / 记忆）
- `画板` → `应用`
- `本地加密保险箱（Vault）` → 设置中的 `权限与凭据`（安全存储）

---

## 6. 文案纪律

1. **不暴露后端术语**：`Fast Path`、`Outbox`、`Prompt Cache`、`SQLite`、`Durable Run`、`embedding`、`token` 等不得出现在用户对话文案里。
2. **不承诺未实现的能力**：加密备份 envelope、逐条回执 API、本地语音识别（`sherpa-onnx` ASR，ADR-0095）、MCP 全四类传输（Streamable HTTP / SSE / 有状态本机 `stdio` / 无状态 `stdio_sandbox`，ADR-0093）与 OAuth/PKCE/elicitation 宿主审批 UI、专属信箱工作区、原生 Chrome 云端实时流与扩展 v2.0.0 Side Panel 已上线；仍未实现的能力（语义向量召回、本地 TTS 语音播报、24 词恢复包、原生移动/桌面端客户端、商店签名扩展、插件发布者签名/市场）只能用“计划/暂未支持”表述。
3. **记忆诚实**：涉及删除对话时，必须说明“删掉一段对话，不会抹掉我记住的事”（或同义句）。
4. **一次只用一个名字**：同一概念在 UI、API、文档中使用同一个词；不要用“目标/追踪/关注”随机替换。
