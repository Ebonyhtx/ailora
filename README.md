# Ailora

[![License](https://img.shields.io/badge/License-Apache--2.0-496b5b.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-24%20LTS-3d7457.svg)](package.json)
[![CI](https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)
[![Security Policy](https://img.shields.io/badge/Security-Policy-c45a3b.svg)](SECURITY.md)

> **收住注意力，替你干活。**  
> 一款开源、自托管、以人类注意力为核心设计语言的云端 Personal Agent —— 住在你的服务器或设备上 7×24 在线，只占用你必要的注意力和时间。

- **仓库**: [`Ebonyhtx/ailora`](https://github.com/Ebonyhtx/ailora)
- **域名**: `ailora.cloud`
- **技术代号**: `Attn`（attention）
- **许可证**: [Apache-2.0](LICENSE)（[NOTICE](NOTICE) · 无需 CLA · [行为准则](CODE_OF_CONDUCT.md) · [安全策略](SECURITY.md) · [更新日志](CHANGELOG.md)）
- **当前阶段**: **Foundation & Architecture v8.0**（含原创「素笺案头 · 开卷双翼」四端 UI/UX 宪法与后端底座：纯衬线去头像/去时间戳气泡、选妥或过期即自动收起的瞬态纸条、主屏左缘活态案头小像、移动端原生雕琢、顶部无边框书案浮岛、左右非对称双翼、三文档身份系统 `IDENTITY/SOUL/MEMORY.md`、沙箱「画板」、实时折叠「足迹」步骤流、DB 不可变约束、Vault 密码学信封、Docker/Caddy/CI 与 15 条黄金回归测试，应用业务代码尚未开工）
- **浏览器可预览四端原型**: [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html)（默认即纯净全屏网页版，右下角悬浮微胶囊可实时切换 `网页 / 桌面 / 手机 / 侧栏` 四种原生适配形态并共用同一份状态）

---

## 核心理念与 Quiet Craft 设计哲学

Ailora 是你的私人「大脑 + 管家」——外在是**极简温润、毫无工程感**的伴侣空间，内在是持久化、可信赖的执行与记忆引擎：

1. **素笺对话即主界面，瞬态卡片用完即隐**：主对话流保持极度克制的书信质感——通篇衬线排版、朱砂印章日标、没有消息旁头像、没有时间戳与复制悬浮条；单选/多选/审批条子一旦选妥或过期即淡出主对话流（历史与过期请求沉入左手札 **`Ailora 的请求`** 账本，可随时唤醒重开），让对话只留纯粹你来我往的文字。
2. **案头伴侣小像 × 借图标起笔**：宽屏下 Ailora 的自定义活态小像安静立于左侧案头留白区（点击打开左手札，右下角小笔点击预填 `"把虚拟形象改成 "`）；顶部浮岛收纳 `对话（含旁聊）/ 惦记 / Ailora 的家 / 自定义「画板」` 与 `＋`（预填 `"帮我加一个画板，用来 "`），可折叠到右翼边看边聊或收回家里。
3. **重活藏在背后，必要时纤毫毕现**：左侧「伴侣手札」仅收纳 **`IDENTITY.md`、`SOUL.md`（含 Ailora 对你的文字印象）、`MEMORY.md`** 三份身份手稿与 **`足迹`**（`Ailora 要做的事` + 点开即看每轮实时转圈进度）、**`Ailora 的请求`**，记忆琐事全交由后端 `steward/` 自动整理。
4. **四端一体与移动端原生雕琢**：网页版与桌面端共享案头小像、顶部浮岛与左右开卷双翼；手机 App 专门打磨了半透明含小像顶栏、全宽拇指交互条子、带完整底部滚动余量的 iOS 磨砂双段底抽屉、分组式 `书案目录` 与子页一键返回，外加 FaceID 确认与侧栏网页摘录。

---

## 系统架构（四正交平面 + 两道横切安全防线）

```text
  Clients (Web PWA / Mobile v1.1 / Desktop v1.1)
                 │  HTTPS + WSS (Device Token + seq resume + Local Outbox)
                 ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 1 · INTERACTION & PRESENCE (`interaction/`)                       │
  │  - 鉴权 / 多端在线状态 / WS 实时流 / 统一人格 (character.json)             │
  │  - Prefix-Stable Context Composer（最大化 Prompt Cache 命中率）          │
  │  - 双轨分流: Direct Turn (<5s 直答/Spark)  │  Durable Run (异步派发)      │
  └───────────────┬─────────────────────────────────────────▲───────────────┘
                  │ SpawnRunCommand                         │ EventLog Deltas
                  ▼                                         │ (summary + refs)
  ┌─────────────────────────────────────────────────────────┴───────────────┐
  │ PLANE 2 · DURABLE ORCHESTRATOR & SCHEDULER (`orchestrator/`)            │
  │  - 嵌入 SQLite 的持久化执行引擎: 确定性 SOP/DAG  +  有界 ReAct 循环      │
  │  - 持久化 Cron/Interval 调度器 + Step Checkpoint (Suspend/Resume/Fork)   │
  │  - 内置确定性 Watchdog (零模型心跳/超时/预算熔断 + 可选里程碑校验)           │
  └───────────────┬─────────────────────────────────────────────────────────┘
                  │ StepExecution (idempotency_key + credential_scope)
                  ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 3 · ISOLATED CAPABILITIES & COMPUTE (`capabilities/`)             │
  │  - Host Connectors (Email/GitHub/Search/HTTP): 类型化适配器 + 出口网关     │
  │  - Pinned MCP Clients: `@modelcontextprotocol/sdk` (沙箱/Egress 隔离)   │
  │  - Sandbox Compute (`sandbox-broker`): --network=none / --read-only     │
  │  - Browser Sidecar (`ailora-browser`): Playwright CDP (懒启动 + 5m 休眠)│
  └───────────────┬─────────────────────────────────────────────────────────┘
                  │ Surrogate Handle (cred://...)
                  ▼
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ CROSS-CUTTING ENFORCERS: APPROVAL (四元组授权网关) + VAULT (独立加密库)     │
  └─────────────────────────────────────────────────────────────────────────┘
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ PLANE 4 · MEMORY & ATTENTION STEWARD (`steward/`)                       │
  │  - 异步记忆与 Spark 抽取 / 夜间 Dreaming 隔离反思 / 注意力预算分诊 / GC     │
  └─────────────────────────────────────────────────────────────────────────┘
```

---

## 仓库地基结构（已就绪的配置与规范骨架）

```text
ailora/
├── AGENTS.md                 # 工程宪法与 AI 编码红线
├── CONTRIBUTING.md           # 贡献规范与 ADR 流程
├── SECURITY.md               # 威胁模型与安全漏洞披露
├── LICENSE                   # Apache-2.0
├── package.json              # Monorepo 工作区与统一门禁脚本
├── pnpm-workspace.yaml       # pnpm workspaces 定义
├── turbo.json                # Turborepo 构建/检查流水线
├── tsconfig.base.json        # 严格 TypeScript ESM 基线配置
├── eslint.config.mjs         # ESLint 9 + eslint-plugin-boundaries 平面边界规则
├── .prettierrc.json          # 统一格式化规则
├── .env.example              # 环境变量配置示例（无真实密钥）
├── .github/workflows/ci.yml  # 自动化类型检查、边界 Lint、测试与构建门禁
├── packages/
│   └── design-tokens/
│       └── theme.tokens.json # W3C DTCG 2025.10 原创「纸墨余温 + 注意力余烬」令牌
├── deploy/
│   ├── compose.yaml          # 2C/2G 生产级 Docker Compose 拓扑模板
│   ├── Caddyfile             # 自动 HTTPS + 安全响应头 + SSE/WSS 无缓冲反代配置
│   ├── litestream.yml        # Litestream v0.5+ WAL 持续复制模板
│   └── docker/               # Distroless Core / Broker 与 --network=none Sandbox 镜像模板
├── evals/
│   └── promptfooconfig.yaml  # 15 条确定性 Promptfoo 行为与防注入黄金测试基线
├── docs/                     # 权威架构文档、运维手册、开源基准对比、SQL DDL、5 份 JSON Schemas、原型与 ADRs (0001~0013)
│   ├── prototype/ailora-ui-v4-preview.html
│   └── schemas/0001_initial.sql
└── ailora-docs/              # 历史归档：早期探索稿与参考原型
```

---

## 文档导航

| 文档 | 内容 |
| :--- | :--- |
| [AGENTS.md](AGENTS.md) | 架构铁律、平面依赖边界、安全红线、UI 红线与禁用技术 |
| [docs/01-product-vision.md](docs/01-product-vision.md) | 产品定位、四大总纲、原创设计观与项目边界 |
| [docs/02-architecture.md](docs/02-architecture.md) | 四正交平面内核、Prefix Cache 组装、MCP 接入与 Attention Engine |
| [docs/03-protocols-and-contracts.md](docs/03-protocols-and-contracts.md) | 领域契约、Run 状态机、HTTP/WSS 协议与 `event_log` 增量同步 |
| [docs/04-data-and-memory.md](docs/04-data-and-memory.md) | SQLite 真源、单向 Markdown 投影、Sparks/Attention 表与加密备份 |
| [docs/schemas/0001_initial.sql](docs/schemas/0001_initial.sql) | 完整可审阅的初始 SQLite DDL 建表参考 |
| [docs/05-tech-stack.md](docs/05-tech-stack.md) | 锁定技术栈、AI SDK `ModelGateway`、MCP 与容器镜像 ABI |
| [docs/06-ui-ux-spec.md](docs/06-ui-ux-spec.md) | **v8.0「素笺案头 · 开卷双翼」UI/UX 宪法（纯衬线流 × 案头小像 × 瞬态卡片 × 移动端原生适配）** |
| [docs/prototype/ailora-ui-v4-preview.html](docs/prototype/ailora-ui-v4-preview.html) | **可直接在浏览器打开的四端自适应交互原型（网页 / 桌面 / 手机 / 伴随侧栏）** |
| [docs/07-security-and-self-mod.md](docs/07-security-and-self-mod.md) | 纵深防御安全模型、Surrogate 出口代理与安全定制分级 |
| [docs/08-networking-and-deployment.md](docs/08-networking-and-deployment.md) | 分层零配置联网、QR 双向配对、2C/2G 生产部署与故障恢复 |
| [docs/09-mvp-roadmap-and-testing.md](docs/09-mvp-roadmap-and-testing.md) | MVP / v1.1 / v1.2 分期路线、验收标准与 Promptfoo 回归门禁 |
| [docs/10-engineering-standards.md](docs/10-engineering-standards.md) | 编码规范、错误域分类、密钥脱敏日志与 CI/CD 质量门禁 |
| [docs/11-user-journeys-and-lifecycle.md](docs/11-user-journeys-and-lifecycle.md) | Day-0 新手引导、日常注意力闭环、离线同步、优雅降级与隐私退出 |
| [docs/12-cross-platform-ux-matrix.md](docs/12-cross-platform-ux-matrix.md) | 浏览器 / 桌面版 / 手机 App / 紧凑网页 四端交互矩阵与快捷键/多语言规范 |
| [docs/13-performance-and-efficiency.md](docs/13-performance-and-efficiency.md) | 2C/2G 内存预算分配、SQLite PRAGMA 调优、768d 向量与首屏性能门禁 |
| [docs/14-operations-and-runbooks.md](docs/14-operations-and-runbooks.md) | 生产冷启动初始化、零丢单停机升级、月度恢复演练与故障排查手册 |
| [docs/15-landscape-and-architecture-benchmarks.md](docs/15-landscape-and-architecture-benchmarks.md) | 开源智能体基准对比矩阵（Letta / Zep Graphiti / LangGraph / DBOS / OpenClaw / OpenHands / MCP 2026 / OTel） |
| [evals/promptfooconfig.yaml](evals/promptfooconfig.yaml) | Promptfoo 确定性黄金回归基线（路由 / Prompt 注入 / 高风险审批 / 记忆边界） |
| [docs/adr/](docs/adr/0001-sqlite-and-node-sqlite.md) | 架构决策记录（0001–0013） |
