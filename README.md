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
    <img src="https://img.shields.io/badge/Stage-Foundation%20%26%20Spec-776e64.svg?style=flat" alt="Stage" />
  </p>
</div>

---

大多数 AI 软件把人困在按钮海、状态灯和工程日志里；**Ailora** 想做成桌边一位懂分寸的伙伴——所有琐碎的巡检、归档与后台长任务都在台面之下静默推进，主画面只留给你写信般的对话、一格安静的小像，以及仅在真正需要你拍板时才递出的那一张纸条。

<div align="center">
  <img src="docs/assets/ailora-showcase.png" alt="Ailora 素笺案头主界面：纯衬线对话、左侧伴侣小像与即决即隐的确认纸条" width="94%" />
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
        <li><strong>纯衬线写信感</strong>：对话流去掉头像刷屏、时间戳与复制悬浮条；单选、多选与授权纸条选妥或过期后自动隐去，不打断交谈沉浸感。</li>
        <li><strong>删掉对话 ≠ 抹掉记忆</strong>：记忆梳理与去重由后台管家静默收口，手边只留三份可随时翻改的手稿（<code>IDENTITY.md</code> · <code>SOUL.md</code> · <code>MEMORY.md</code>），并可按原句溯源。</li>
        <li><strong>随聊生长的私人「画板」</strong>：行程表、阅读清单或个人看板都能直接从对话里长成沙箱隔离的画板，展开在右翼开卷对照。</li>
        <li><strong>先过闸门再动手</strong>：花钱、对外发信与不可逆操作必须经过独立带外确认，凭证始终与模型和沙箱隔离。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 本地浏览原型与架构入口

当前仓库处于 **Foundation & Architecture 定型阶段**（应用业务源码尚未开工）。用浏览器直接打开以下页面即可本地体验完整设计：

- **产品展示页**：[`docs/ailora-landing.html`](docs/ailora-landing.html)（含亮暗纸墨徽标切换与四端简介）
- **四端交互原型**：[`docs/prototype/ailora-ui-v4-preview.html`](docs/prototype/ailora-ui-v4-preview.html)（支持网页 / 桌面 / 手机 / 浏览器侧栏形态与四套纸墨主题预览）
- **工程宪法与设计系统**：[`AGENTS.md`](AGENTS.md) · [`DESIGN.md`](DESIGN.md) · [`docs/README.md`](docs/README.md)（架构文档 `01`–`15`、SQLite DDL、Schema 与 ADR `0001`–`0015`）

```bash
pnpm run verify                                         # 校验公开仓安全脱敏、分层边界与全部地基规格
node scripts/import-companion-media.mjs "<assets-dir>"  # 从导出目录自动优化导入伴侣图标与循环视频
```

## 参与贡献与许可

- 协作指南见 [`CONTRIBUTING.md`](CONTRIBUTING.md)，安全漏洞请按 [`SECURITY.md`](SECURITY.md) 私下报告，社区沟通须遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
- 第一方规范、文档与脚本以 **[Apache License 2.0](LICENSE)** 发布（无需 CLA）；详见 [`LICENSING.md`](LICENSING.md)、[`NOTICE.md`](NOTICE.md) 与 [`TRADEMARKS.md`](TRADEMARKS.md)。
