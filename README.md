# Ailora

<div align="center">
  <img src="docs/assets/hero-banner.svg" alt="Ailora — 收住注意力，替你干活" width="100%" />

  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="docs/ailora-architecture-overview.html">架构总览（可视化）</a> ·
    <a href="docs/prototype/ailora-ui-v4-preview.html">四端交互原型</a> ·
    <a href="DESIGN.md">设计规范</a> ·
    <a href="docs/README.md">完整文档</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg" alt="License" /></a>
    <img src="https://img.shields.io/badge/Node.js-24.22.2-3d7457.svg" alt="Node.js 24.22.2" />
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg" alt="Security Policy" /></a>
  </p>
</div>

**Ailora**（技术代号 `Attn`）是一款**开源、自托管的个人注意力管家与持久执行云端智能体** —— 住在你自己的服务器或设备上 7×24 在线，外在保持书信般的极简人文陪伴感，内在以单机友好的四平面 SQLite 内核可靠推进真实工作。

它专为讨厌消息轰炸与满屏工程仪表盘的人而设计：所有记忆整理、定时巡检、子任务调度和沙箱执行都收在台面之下，只在真正需要你点头决定时递上一张干净的纸条。

---

## 四端原生体验一览

<div align="center">
  <img src="docs/assets/showcase-surfaces.svg" alt="Ailora 四端原生适配：网页素笺案头、桌面快速唤起、手机端雕琢与伴随侧栏" width="100%" />
</div>

> 在浏览器中直接打开 [`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html)，即可无缝体验 **`网页 / 桌面 / 手机 / 侧栏`** 四种原生形态与 **`素笺暖纸 / 青瓷雾纸 / 松烟墨夜 / 寒潭玄墨`** 四套纸墨主题（应用业务代码处于 Foundation v0.2.0 地基阶段，尚未开工）。

| 场景 | Ailora 如何替你收住注意力 |
| :--- | :--- |
| **日常叙旧与记挂** | 通篇衬线对话流（去头像、去时间戳、去复制悬浮条），随手记入 **`惦记`** 与三文档身份体系（`IDENTITY.md` / `SOUL.md` / `MEMORY.md`） |
| **关键决定与高危授权** | 交互单选、多选与审批条子选妥或过期即平滑淡出主对话流，过往及过期条目自动归入 **`Ailora 的请求`** 账本，保持对话纯净 |
| **千人千面定制空间** | 在对话里随时共创 **`画板`**（空源 `<iframe sandbox="allow-scripts">` 隔离 + Zod 校验 `BoardBridge`），可摊至右翼边看边聊 |
| **长任务巡检与执行** | 定时巡检与多步 Run 落盘至 SQLite 检查点；平时静音执行，仅在有实质变化时汇报，点左翼头像即可查看实时 **`足迹`** 步骤 |
| **随时随地安全接续** | 网页端 `SharedWorker` 多标签复用长连与断线续传；桌面端 `⌥Space` 随手记；手机端磨砂双段底抽屉 + **FaceID** 确认 |

---

## 为什么是 Ailora

- **素笺人文体验，不把人当运维**：摒弃侧边状态栏与工程日志噪音，宽屏左缘静立可自定义的 **活态案头小像（`#deskPortrait`）**，通过小笔与 `＋` 图标轻声预设引导。
- **确定性四平面内核**：`interaction/`、`orchestrator/`、`capabilities/` 与 `steward/` 单向隔离，由 `eslint-plugin-boundaries` 与门禁脚本在架构层阻断跨层污染。
- **不信任一切外部输入**：外网网页、邮件与第三方 MCP 输出一律封装于 `<external_data trust="untrusted">`；支付、删信与对外发送强制通过 **`approval/`** 带外四元组审批（fail-closed）。
- **秘钥永不进模型与数据库**：原始凭据隔离保存于 `vault/vault.enc`（Argon2id + AES-256-GCM 双层信封），模型与无网沙箱只见 `cred://` 替身句柄。
- **轻量单机可持久化**：一台 **2 vCPU / 2 GB RAM** VPS 即可 24 小时常驻，原生 `node:sqlite` + `sqlite-vec` + FTS5 单文件真源支持双时态记忆溯源与加密冷备带走。
- **端侧语音与隐私主权**：规划 v1.1 的语音流水线严格遵循 **Silero VAD + Moonshine/Whisper.cpp + Kokoro-82M** 端侧按需运行，绝不静默上传录音至云端。

---

## 系统架构与可信安全边界

<div align="center">
  <img src="docs/assets/architecture-diagram.svg" alt="Ailora 四正交平面内核、两道安全防线与单文件 SQLite 架构图" width="100%" />
</div>

- **详细架构说明与可交互决策台账**：打开 [`docs/ailora-architecture-overview.html`](docs/ailora-architecture-overview.html) 或阅读 [`docs/02-architecture.md`](docs/02-architecture.md) 与 [`docs/adr/ADR-INDEX.md`](docs/adr/ADR-INDEX.md)。
- **安全与供应链防线**：`sandbox-broker` 强制 `--network=none --read-only --cap-drop=ALL`（Core 绝不挂载 `docker.sock`）；`ailora-browser` 仅用无痕上下文 + 下载隔离区 `quarantine/`；镜像分发采用无密钥 Sigstore Cosign OIDC 签名、CycloneDX SBOM 与 SLSA Level 3 溯源（[`ADR-0014`](docs/adr/0014-resumable-streams-local-voice-browser-quarantine-and-supply-chain.md)）。

---

## 仓库结构

```text
ailora/
├── AGENTS.md                        # 工程宪法、四平面边界红线与 UI 硬约束
├── DESIGN.md                        # 纸墨设计系统宪法（4 套主题、3 组字体、纯 GPU 动效）
├── package.json                     # Monorepo 与统一门禁入口（pnpm 10.33.2）
├── mise.toml / .nvmrc / .npmrc      # 精确工具链锁定（Node 24.22.2 + pnpm 10.33.2）
├── .architecture-baseline.json      # 架构零违规基线声明
├── packages/design-tokens/          # W3C DTCG 2025.10 语义令牌唯一真源
├── deploy/                          # 2C/2G Compose、Caddy、Litestream v0.5+、Distroless Dockerfile
├── evals/                           # Promptfoo 15 条确定性行为与红队回归基线
├── scripts/                         # 无依赖安全脱敏、提交历史、边界与 SQLite 地基门禁脚本
├── .github/workflows/               # 全 SHA 固定、GitHub-hosted 只读 CI 与签发 Release 流水线
└── docs/
    ├── README.md                    # 权威工程文档目录（01–15）
    ├── ailora-architecture-overview.html
    ├── prototype/ailora-ui-v4-preview.html
    ├── assets/                      # 纯矢量 SVG 展板与架构图（无脚本、无外部请求）
    ├── schemas/                     # 初始 SQLite DDL（0001_initial.sql）与 5 份 JSON Schemas
    └── adr/                         # 架构决策记录（ADR-0001 至 ADR-0014）与 ADR-INDEX.md
```

---

## 环境要求与地基验证

当前处于 **v0.2.0 地基与规格定型阶段**（工具链固定于 [`mise.toml`](mise.toml)：Node.js **24.22.2**、pnpm **10.33.2**），无需安装第三方依赖即可直接运行全套仓库与规格校验门禁：

```bash
node scripts/check-public-repo.mjs     # 公开仓安全、密钥脱敏、工作流 SHA 固定与 SVG 卫生校验
node scripts/check-boundaries.mjs      # 零基线与分层依赖白名单校验
node scripts/check-foundation.mjs      # JSON/Schemas、SQLite DDL + 4/4 不变量、HTML 脚本与断链校验
pnpm run verify                        # 一键串联执行以上三项门禁
```

---

## 参与贡献与安全

- 提交 PR 前请先阅读 [`AGENTS.md`](AGENTS.md)、[`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`docs/adr/ADR-INDEX.md`](docs/adr/ADR-INDEX.md)。
- 安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告，切勿直接公开 Issue。
- 社区交流与协作须遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。

## 许可证与品牌

第一方规格、脚本与代码以 **[Apache License 2.0](LICENSE)** 开源发布（无需 CLA）。许可边界与第三方声明见 [`LICENSING.md`](LICENSING.md)、[`NOTICE.md`](NOTICE.md) 与 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)；项目名称与视觉标识使用准则见 [`TRADEMARKS.md`](TRADEMARKS.md)。
