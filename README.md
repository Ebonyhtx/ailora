<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-wordmark-midnight.webp" />
    <img src="docs/assets/brand/ailora-wordmark-cotton.webp" alt="Ailora" width="420" />
  </picture>

  <p><strong>收住注意力，静静替你把事办妥。</strong></p>
  <p>陪在书桌一侧的数字伙伴 —— 安静、有分寸、数据完全归你所有。</p>

  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="https://ailora.cloud/">官网展示</a> ·
    <a href="docs/README.md">文档入口</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-496b5b.svg?style=flat" alt="License" /></a>
    <a href="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml"><img src="https://github.com/Ebonyhtx/ailora/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="SECURITY.md"><img src="https://img.shields.io/badge/Security-Policy-c45a3b.svg?style=flat" alt="Security Policy" /></a>
    <img src="https://img.shields.io/badge/Stage-v0.2.0-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

多数 AI 工具让人淹没在按钮、角标和运行日志里。**Ailora** 想做成桌边一位懂分寸的伙伴——日常琐事、定时巡检和长任务都在台面之下安静完成，留给你的只有像写信一样清爽的对话、一格安静呼吸的小像，以及仅在需要你拍板时才递出的那张纸条。

<p align="center">
  <img src="docs/assets/ailora-desk-chat.png" alt="Ailora 素笺案头主界面：清爽的衬线对话、顶部素墨小像与简约输入栏" width="94%" />
</p>

---

## 一眼看懂她的日常

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-collection.png" alt="私人收藏与随聊长出的小应用" width="100%" />
      <br /><sub><strong>私人收藏与小应用</strong> · 随手把行程、书单与札记变成专属页面，翻转查看详情</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-dark.png" alt="深夜墨夜主题对话界面" width="100%" />
      <br /><sub><strong>四套纸墨外观</strong> · 棉纸、青瓷、夜读与墨岩，昼夜切换顺眼不刺眼</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-settings.png" alt="外观、动效强度、五款素墨形象画风与重看开场动画" width="100%" />
      <br /><sub><strong>随心切换画风与动效</strong> · 饱满 / 柔和 / 关闭三档动效，随时重温开场墨韵动画</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-mobile.png" alt="手机端 390px 自适应对话体验" width="56%" />
      <br /><sub><strong>手机端同样清爽</strong> · 留白克制，单手顺畅触达</sub>
    </td>
  </tr>
</table>

---

## 素墨伴侣 · 平时安静，要紧处轻声回应

从应用徽章到案头小像，共用同一位素墨画风的伙伴。平时静静眨眼，倾听、思索、核对或小憩时各有柔和微动；不爱看动画，也可以随时切换到四幅版画静像，或者把动效调到「关闭」。

<p align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora 伴侣动态状态展示" width="90%" />
</p>

<p align="center">
  <img src="docs/assets/companion/alt-bun.webp" alt="挽髻簪花" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-glasses.webp" alt="圆框书镜" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-long.webp" alt="披发红花" width="110" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-winter.webp" alt="素围流苏" width="110" />
</p>

---

## 为什么会喜欢 Ailora

- **像写信一样聊天** —— 没有重复刷屏的头像和时间戳；鼠标轻轻停在气泡上，才浮出复制与回复。提问与确认卡片一题一页，处理完就安静收起。
- **删掉对话，不会抹掉真正记住的事** —— 记忆整理在幕后悄悄进行，你随时可以在侧栏翻看或修改关于你自己的笔记，并溯源到原话。
- **随聊长出来的私人小应用** —— 行程表、读书单、晨间茶单，一句描述就能生成专属小页面，收进「收藏」里随时打开或翻转管理，误删也有 30 天回收站兜底。
- **关键决定永远归你** —— 涉及花钱、对外发信和彻底删除的操作，一定要等你亲口确认；账号密码锁在你的本机保险箱里，不会交到模型手里。
- **不挑模型，也不绑架数据** —— 自由接入你顺手的模型服务或本地模型，全部对话、收藏与记忆都安静地留在你自己的设备上。

---

## 几分钟跑起来（自托管）

最省心的方式是用 Docker 一键启动（建议准备 2 vCPU / 2 GB 内存）：

- **Linux / macOS**：`./deploy/bootstrap.sh`
- **Windows PowerShell**：`.\deploy\bootstrap.ps1`

脚本会自动准备好随机密钥与数据目录、启动服务，并在就绪后提示你打开 `http://localhost` 配对第一台设备。

<details>
<summary><strong>展开查看手动启动、本地开发与验证命令</strong></summary>

```bash
# 手动 Compose
cp .env.example .env
# 编辑 .env：填写数据目录与随机密钥
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
docker compose --env-file .env -f deploy/compose.yaml up -d
```

更多运维、无 Docker 本地模式与安全隔离说明见 [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md)。

```bash
# 开发与验证
pnpm install
pnpm build          # 构建全部包
pnpm typecheck      # 严格类型检查
pnpm lint           # 代码风格与格式检查
pnpm test           # 全量单元与集成测试
pnpm verify         # 公开仓策略、边界、文案与 UI 原语门禁
pnpm eval           # 18 项离线契约评估
pnpm e2e:smoke      # 实机浏览器烟雾验证（桌面 + 移动端）
pnpm e2e:phase2     # 运行时核心不变量门禁
pnpm audit:ui --strict  # 对比度、热区、动效与遮罩审计
```

> 深入设计文档：[`docs/README.md`](docs/README.md) · 设计规范：[`DESIGN.md`](DESIGN.md) · 工程宪章：[`AGENTS.md`](AGENTS.md)

</details>

---

## 参与与许可

- 欢迎阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)；如发现安全问题请通过 [`SECURITY.md`](SECURITY.md) 私下告知。
- 本仓库原创规范、文档与脚本以 **[Apache License 2.0](LICENSE)** 开源（无需 CLA）；详见 [`NOTICE.md`](NOTICE.md) 与 [`TRADEMARKS.md`](TRADEMARKS.md)。
