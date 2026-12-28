<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/ailora-wordmark-midnight.webp" />
    <img src="docs/assets/brand/ailora-wordmark-cotton.webp" alt="Ailora" width="360" />
  </picture>

  <p><strong>收住注意力，静静替你把事办妥。</strong></p>
  <p>陪在书桌一侧的安静伙伴 —— 有分寸，也有温度；数据始终留在你手里。</p>

  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="https://ailora.cloud/">官网</a> ·
    <a href="docs/README.md">文档</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>以 <a href="LICENSE">Apache-2.0</a> 开源 · <a href="SECURITY.md">安全说明</a></p>
</div>

---

把琐事留在台面之下，把清静留给书桌。**Ailora** 是一位安静、懂分寸的自托管伙伴：日常整理、提醒与长任务在幕后悄悄完成，留给你的只有像写信一样清爽的对话、一格会轻声呼吸的小像，以及真正需要你拍板时才递来的那张纸条。

<p align="center">
  <img src="docs/assets/ailora-desk-chat.png" alt="Ailora 素笺案头主界面：清爽的衬线对话、顶部素墨小像与简约输入栏" width="94%" />
</p>

---

## 案头一瞥

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-collection.png" alt="收藏与随聊长出的小工具" width="100%" />
      <br /><sub><strong>收藏与小工具</strong> · 行程单、读书札记与日常清单，聊着聊着就成了安静的小页面。</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-dark.png" alt="深夜墨夜主题对话界面" width="100%" />
      <br /><sub><strong>四套纸墨外观</strong> · 素笺、青瓷、墨夜、玄墨，随昼夜与心情换一张纸。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-settings.png" alt="外观、动效强度、素墨形象画风与开场动画" width="100%" />
      <br /><sub><strong>画风与动效</strong> · 饱满、柔和、关闭三档动效，四幅素墨静像与一盏茶的小憩。</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/ailora-desk-mobile.png" alt="手机端 390px 自适应对话体验" width="56%" />
      <br /><sub><strong>手机端</strong> · 留白克制，单手也能从容翻看。</sub>
    </td>
  </tr>
</table>

---

## 素墨伴侣 · 平时安静，要紧处轻声回应

从应用徽章到案头小像，都是同一位素墨画风的伙伴。平时安静眨眼，倾听、低头做事或小憩时各有柔和微动；想要更静一些，可以随时换上四幅版画，或者把动效调到「关闭」。

<p align="center">
  <img src="docs/assets/companion/ailora-states-showcase.gif" alt="Ailora 伴侣动态状态展示" width="90%" />
</p>

<p align="center">
  <img src="docs/assets/companion/alt-bun.webp" alt="挽髻簪花" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-glasses.webp" alt="圆框书镜" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-long.webp" alt="披发红花" width="106" />
  &nbsp;&nbsp;
  <img src="docs/assets/companion/alt-winter.webp" alt="素围流苏" width="106" />
</p>

---

## 相处久了，会喜欢的几件小事

- **像写信一样聊天** —— 没有反复刷屏的头像与时间戳，鼠标停在气泡上才浮出复制与回复；要问的事一题一页，选完就安静收起。
- **删掉对话，不会抹掉真正记住的事** —— 记忆在幕后慢慢整理；随时能在侧栏翻看、修改关于你的笔记，也能顺着它找到最初的原话。
- **关键的事，永远等你点头** —— 花钱、给外人发消息、彻底删掉什么，都会先停下来问你；账号与密钥留在本机，不交到模型手里。
- **日子会自己长出顺手的小工具** —— 行程单、读书札记、常喝的茶单，一句描述就能变成专属小页面，收在收藏里，误删也能从容找回。
- **专属信箱、云端与本机浏览器伴侣** —— 可为 Ailora 配好独立收发信箱（每封邮件链自动归入独立支线、支持批量整理），也能在云端浏览器接管登录，或装上 Chrome 侧栏伴侣扩展，直接在你眼前的标签页协同浏览。
- **本机优先的语音输入与开放工具生态** —— 支持纯本机语音听写与自适应热词（零静默云端回退），也支持直连 MCP 工具服务与外部编程助手协作。
- **不挑模型，也不绑架数据** —— 接你顺手的模型服务或本地模型；对话、收藏与记忆都安安静静留在自己的设备上。

---

## 把她请上自己的书桌

支持 **零 Docker**（Linux 服务器或本机直跑）与 **Docker Compose** 两种方式：

- **Linux VPS 一键部署（零 Docker，推荐 4 核 8 GB）**：`sudo bash deploy/install-vps.sh`（自动配置非 root systemd、原生 Chrome + Xvfb、本地语音环境，并用 `ailora pair` 扫码配对；详见 [`docs/deployment-vps-remote.md`](docs/deployment-vps-remote.md)）
- **本机零 Docker 直启**：`pnpm install && pnpm build && pnpm start:local`
- **Docker 一键启动（Linux / macOS / Windows）**：`./deploy/bootstrap.sh` 或 `.\deploy\bootstrap.ps1`（建议 2 vCPU / 2 GB 内存，就绪后打开 `http://localhost` 配对第一台设备）

<details>
<summary><strong>手动启动、本地开发与验证</strong></summary>

```bash
# 手动 Compose
cp .env.example .env
# 编辑 .env：填写数据目录与随机密钥
docker pull ghcr.io/ebonyhtx/ailora-sandbox:latest
docker compose --env-file .env -f deploy/compose.yaml up -d
```

运维、无 Docker 的本地模式与安全隔离说明见 [`docs/14-operations-and-runbooks.md`](docs/14-operations-and-runbooks.md)。

```bash
# 本地开发与检查
pnpm install
pnpm dev            # 启动本地开发
pnpm build          # 构建全部包
pnpm test           # 单元与集成测试
pnpm verify         # 公开仓、边界与文档门禁
```

> 深入阅读：[`docs/README.md`](docs/README.md) · 设计规范：[`DESIGN.md`](DESIGN.md) · 工程宪章：[`AGENTS.md`](AGENTS.md)

</details>

---

## 参与与许可

- 欢迎阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)；如发现安全问题，请通过 [`SECURITY.md`](SECURITY.md) 私下告知。
- 本仓库原创规范、文档与脚本以 **[Apache License 2.0](LICENSE)** 开源（无需 CLA）；详见 [`NOTICE.md`](NOTICE.md) 与 [`TRADEMARKS.md`](TRADEMARKS.md)。
