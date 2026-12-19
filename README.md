<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-icon-dark-256.png" />
    <img src="docs/assets/brand/ailora-icon-256.png" alt="Ailora" width="108" height="108" />
  </picture>

  <h1>Ailora</h1>
  <p><strong>收住注意力，静静替你把事办妥。</strong></p>
  <p>陪在案头一侧，而不只是冰冷工具 —— 一款克制、有人情味、可自托管的个人 AI 伴侣。</p>

  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="docs/ailora-landing.html">产品展示页</a> ·
    <a href="docs/prototype/ailora-ui-v4-preview.html">四端交互原型</a> ·
    <a href="docs/README.md">架构与文档</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg?style=flat" alt="License" /></a>
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg?style=flat" alt="Security Policy" /></a>
    <img src="https://img.shields.io/badge/Stage-v0.2.0%20%C2%B7%20Working%20Kernel-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

大多数 AI 软件把人困在按钮海、状态灯和工程日志里；**Ailora** 想做成桌边一位懂分寸的伙伴——所有琐碎的巡检、归档与后台长任务都在台面之下静默推进，主画面只留给你写信般的对话、一格安静的小像，以及仅在真正需要你拍板时才递出的那一张纸条。

<div align="center">
  <img src="docs/assets/ailora-showcase.png" alt="Ailora 素笺案头主界面：纯衬线对话、顶部伴侣小像与即决即隐的确认纸条" width="94%" />
</div>

---

## 素墨伴侣 · 平时安生，要紧处见动静

应用图标、昼夜模式徽章与桌面主画面共用同一位素墨版画伴侣（亮色暖纸与深夜墨夜双版同源）：平时静态极省电、仅隔数秒柔和眨眼；倾听、思索、理纸或小憩时各有克制微动，不用翻看日志栏就能读懂她此刻的状态。

<div align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora 伴侣动态状态展示：安生在侧 Idle、侧耳倾听 Listening、静默理纸 Working、静默小憩 Quiet" width="94%" />
</div>

---

## 为什么是 Ailora

<table>
  <tr>
    <td width="220" align="center">
      <img src="docs/assets/editorial/ailora-desk-reading-tile.png" alt="Ailora 案头静读插画" width="196" height="196" />
    </td>
    <td>
      <ul>
        <li><strong>纯衬线写信感</strong>：对话流没有头像刷屏与逐条时间戳；桌面只在气泡本体轻声悬浮出复制与回复图标（延迟淡入、无边框无底色，点按有轻声反馈），右键保留浏览器原生菜单；单选、多选与授权纸条选妥或过期后自动隐去，只在请示册留下可点开细读的记录。</li>
        <li><strong>删掉对话 ≠ 抹掉记忆</strong>：记忆梳理与去重由后台管家静默收口，手边只留四份可随时翻改的手稿（<code>IDENTITY.md</code> · <code>SOUL.md</code> · <code>USER.md</code> · <code>MEMORY.md</code>），并可按原句溯源。</li>
        <li><strong>随聊生长的私人「应用」</strong>：行程表、阅读清单或个人看板都能直接从对话里长成沙箱隔离的应用，收进「收藏」随时展开；删掉的文件与应用在 30 天回收站里随时找回。</li>
        <li><strong>浏览也守分寸</strong>：受管 Chromium 会话、按标签页授权的 Chrome/Edge 扩展桥与窄屏手机「浏览」共用一套浏览器内核；验证码与登录页会停下来交还你接管，429 直接硬停，下载只进入隔离区。</li>
        <li><strong>先过闸门再动手</strong>：花钱、对外发信与不可逆操作必须经过独立带外确认，凭证始终与模型和沙箱隔离；支付还需商家/金额范围预批准与执行时的新鲜单次确认。设置页只保留真实生效的选项，行为变更先说明再确认。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 安装与启动（自托管）

默认推荐用 Docker 一起启动 `ailora-core` 与 `sandbox-broker`（沙箱是默认基础设施，不是设置开关；core 永不接触 Docker socket，只有 broker 触发 `--network=none`/只读/非 root 的隔离任务）。

**前置**：Docker Desktop（Windows/macOS）或 Docker Engine + Compose v2（Linux），建议 2 vCPU / 2 GB RAM；Docker 不可用时可退回无沙箱的本地模式（见下）。

**一键启动**：

- Linux / macOS：`./deploy/bootstrap.sh`
- Windows PowerShell：`.\deploy\bootstrap.ps1`

脚本会检查 Docker/Compose v2；在缺失时把随机生成的 `AILORA_MASTER_KEY` / `AILORA_BROKER_SECRET` 写入 gitignored `.env`（不打印密钥）；创建数据目录（含 `workspace/custom-skills`、`workspace/plugins`、`workspace/plugin-data`、`cache/packages`）；预拉或本地构建沙箱镜像 `ghcr.io/ebonyhtx/ailora-sandbox:latest`；启动 `ailora-core` + `sandbox-broker`（及 Caddy）；并等待 core `/healthz` 与 broker `/v1/health` 通过，失败时给出可读提示。

**手动 Compose**：

```bash
cp .env.example .env
# 编辑 .env：将 AILORA_DATA_HOST_DIR 设为绝对宿主路径，并替换两个 secret
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
# 拉取失败时可本地构建：docker build -t ghcr.io/ebonyhtx/ailora-sandbox:latest -f deploy/docker/Dockerfile.sandbox .
docker compose --env-file .env -f deploy/compose.yaml up -d
docker compose --env-file .env -f deploy/compose.yaml ps
```

镜像引用统一为 `ghcr.io/ebonyhtx/ailora-core`、`ghcr.io/ebonyhtx/ailora-sandbox-broker`、`ghcr.io/ebonyhtx/ailora-sandbox`，可用 `AILORA_IMAGE_TAG` / `AILORA_SANDBOX_IMAGE` 固定版本。启动后打开 `http://localhost`（或你的 `AILORA_DOMAIN`）配对第一台设备；完整运维步骤见 [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md)。

**沙盒诊断与无 Docker 模式**：core 启动时异步探测 broker 与 Docker/镜像状态；`GET /healthz` 仅公开轻量字段（`ok`、`brain`、`journal_mode`、`active_runs`、`sandbox_ready`、`disk_state`、`litestream_configured`），详细磁盘/SQLite/Litestream 指标位于认证的 `GET /api/system/health`；`GET /api/settings` 返回的 `runtime` 字段（`configured`、`sandbox_ready`、`broker_status`、`docker_ready`、`sandbox_image_present`、`degraded_reasons`、`package_profile`、`last_checked_at`）反映真实探活结果，不暴露密钥。Docker/broker/镜像不可用时，对话、文件与网页能力仍可用，但 worker 会隐藏 `shell`/`shell_job_*`/`package_install`/`run_tests`/`run_build`（直接调用保持 fail-closed）。`pnpm dev` 是不依赖 Docker 的本地模式，同样隐藏这些沙箱工具。月度还原演练运行 `node scripts/restore-drill.mjs --litestream-config deploy/litestream.yml`（或 `--db <snapshot>` / `--self-test`）。

**包安装网络默认关闭**：`AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false`。只有部署方显式改为 `true` 并提供 `AILORA_SANDBOX_PACKAGE_REGISTRY`（受控镜像源 URL）时才启用；每次 `package_install` 仍需 `worker_package_install` 审批/授权。包缓存 `AILORA_SANDBOX_PACKAGE_CACHE_DIR`（默认 `/var/lib/ailora/cache/packages`）独立于普通 `cache/` 清理。

---

## 运行、验证与架构入口

当前仓库已进入 **v0.2.0 · Working Kernel**：`apps/server` 两层角色 + 11 个 server elements 的持久化运行时、`apps/web` 对话桌面与 30 天回收站均已可运行，`apps/mobile` / `apps/desktop` 为 v1.1 规划。

```bash
pnpm install
pnpm build          # 构建全部 workspace
pnpm typecheck      # TypeScript 严格检查
pnpm lint           # ESLint + Prettier
pnpm test           # Vitest（server 55 suites / 496 tests + web 12 suites / 113 tests + protocol 35 + design-tokens 6 + model-option-map 10 + broker 18）
pnpm eval           # evals/run-evals.mjs 18 项离线运行时契约门禁
pnpm run verify     # 公开仓脱敏、分层边界与地基规格
pnpm e2e:smoke      # Playwright 实机验收 S01–S13（含 390×844 移动端；live-only 场景诚实标 skipped）
pnpm e2e:phase2     # ADR-0040/0041/0042 确定性运行时四不变量门禁（需先 pnpm build）
pnpm e2e:agent      # 真实模型连续验收 A01–A17（密钥仅放 gitignored .env.e2e-agent）
```

设计入口：

- **产品展示页**：[`docs/ailora-landing.html`](docs/ailora-landing.html)（含亮暗纸墨徽标切换与四端简介）
- **历史交互原型**：[`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html)（早期四端/四主题预览；文案以 [`docs/06-ui-ux-spec.md`](docs/06-ui-ux-spec.md) 为准）
- **工程宪法与设计系统**：[`AGENTS.md`](AGENTS.md) · [`DESIGN.md`](DESIGN.md) · [`docs/README.md`](docs/README.md)（架构文档 `01`–`19`、迁移 `0001`–`0038`、Schema 与 ADR `0001`–`0070`）

## 参与贡献与许可

- 协作指南见 [`CONTRIBUTING.md`](CONTRIBUTING.md)，安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告，社区沟通须遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
- 第一方规范、文档与脚本以 **[Apache License 2.0](LICENSE)** 发布（无需 CLA）；详见 [`LICENSING.md`](LICENSING.md)、[`NOTICE.md`](NOTICE.md) 与 [`TRADEMARKS.md`](TRADEMARKS.md)。
