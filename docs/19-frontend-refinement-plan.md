# 19 · Ailora 前端 UI/UX 审计与改造方案（已落地）

> **Status**: Completed · 2026-12-17 · W0 已完成（配色、单一令牌源与首屏主题引导、对比度矩阵、可变宋体、动效时长统一、`@layer`/`@theme` 桥接、z-index 令牌与 `audit-ui` 脚本）；W1 已完成（<12px 排印清理、44px 命中区、Phosphor 16/18/20/24 图标规范、`aria-hidden` 与标签、seal/pine/paper/ghost 按钮语义、GPU-only 过渡与 reduced-motion、图片/视频加载属性、Phosphor 高幅度签名动效层与审计扩展，见 ADR-0044）；W2 已完成（Base UI Switch/Tabs/Tooltip 替换手写控件与伪元素提示、表单标签与本地化 aria、TimeField 键盘与 roving activedescendant、ModelEditModal 规范 combobox、共享 `useAiloraDialog`/`ConfirmDialog` 与叠层焦点陷阱、分栏键盘拖动、破坏性操作二次确认（含回收站彻底删除与模型提供商/模型移除）、详情弹窗加载/重试/错误态与失败反馈、ModelsSection 保存失败回滚、`html lang` 同步、搜索/文件树错误与 `aria-busy`/`aria-invalid`、审计新增 `unlabeledControls`/`invalidAria`/`unlinkedTabs`）；`buildBudget` 在 W2 结束时 309KB、W3 后 312KB（W4 懒加载拆分后达标；合并主线 Phase 5 功能后的最终构建为 255,742 B gzip / 256,000 B 预算）；W3 已完成（设置六页：卡片标题衬线 18px/说明 14px/令牌下限、外观纸页微缩预览与移动端主题卡居中、模型紧凑提供商列表与移动端纵向头部、模型编辑弹窗及提供商选择器本地化协议/提供商/全部目录计费注记（迁入 CopyBundle 词典并覆盖缓存写入、非高峰、长上下文、弃用等注记测试）/元信息去重与响应式底部、权限/凭据 MCP 占位本地化、用量统一空态与图表、设备备份去 `.zip`/字节数与恢复文案、设置搜索无匹配隐藏旧面板并同步替换主标题与 `aria-label`、显示 `role="status"` 空态且侧栏不再重复提示；对话交付移除文件大小与重复回退提示改为安静占位、移动端交付组全宽、窄屏气泡外操作改排到气泡下方且保持键盘可达；翻找结果本地化文件类型（含 PDF/Office/CSV）/平台化快捷键提示/搜索加载态；收藏卡片与详情（含引用副标题与回收站）去字节/时间噪声；首次进入提交 spinner 与 `aria-busy`；`SoftScroll` 减少重复测量；移动端伴侣面板/工作区/首次进入/弹窗安全区、`composer-preview-dialog` `100dvw` 与 `inset:0`、聊天顶部留白改为 `--chat-scroll-top` 变量并补横屏规则；新增搜索空态、交付宽度与计费注记回归断言；`audit-ui` 37 场景仅 `buildBudget` 312KB/250KB 仍待 W4）；W4 已完成（隔离 Spike 运行 `shadcn@4.24.1` 生成 Field/Empty/Spinner/Label/Separator/Tooltip/Tabs/Switch 评估，拒绝其 `cn`/CVA/Lucide 新依赖；落地 `components.json`+`@/*` 别名与 Ailora 令牌/Phosphor 版 `Empty`/`Field`/`Spinner` 原语并接入设置搜索空态、用量空态、首次进入表单与 Suspense 加载态；`.ailora-md` 按 Typeset 三控制量 `--md-size/--md-leading/--md-flow` 重写，仅用相邻选择器 `margin-block-start`、补 `line-break: strict` 并清理重复 markdown/引用/气泡引用样式；交互级 `React.lazy`/`Suspense`（配 `SurfaceBoundary` 错误边界与卸载焦点恢复）拆分 Onboarding、Watch、Collection、详情/搜索/文档/浏览器弹窗、设置各页与 `qrcode`，首屏初始 JS 降至 243KB gzip（合并主线后最终 255,742 B gzip）、SettingsDialog 首开 chunk 16.8KB gzip，加载态使用安静 `SurfaceFallback`；Vite 插件在构建期为 `sw.js` 注入版本化预缓存清单（入口 JS/CSS、关键拉丁字体、manifest 与品牌图标，全部预缓存文件内容参与版本哈希、核心预取失败即中止安装），仅 Vite 顶层哈希资源 cache-first、未哈希品牌/伴侣媒体 network-first 且 no-cache 重验证；复核导出模板已由 `getThemeColors`/`getThemePolarity` 驱动；`audit-ui` 37 场景全部通过含 `buildBudget` 255,742 B/256,000 B）；W0–W4 全部完成（历史记录：2026-12-17；后续 ADR-0062 新增设置第七页 `插件`，初始 JS 预算已调高到 307,200 B）；Phase 5.2 i18n 收口（2026-12-19，ADR-0068）已完成：共享 copy 域零内联语言分支、`settings`/`models` 域经 `settings-bundle.ts` 随设置弹窗懒加载、AST 扫描器 `scripts/check-i18n.mjs` + 精确计数 `scripts/i18n-allowlist.json` 纳入 `pnpm verify`、英文渲染覆盖七页与关键弹窗、初始 JS 维持 307,200 B 固定预算；当前门禁/截图基线以 `docs/17` 为准
>
> **Scope**: `apps/web` + `packages/design-tokens`（Web/PWA；不改 `server` / `protocol` / DB / 信息架构）
>
> **Authority**: [`DESIGN.md`](../DESIGN.md)、[`docs/06-ui-ux-spec.md`](06-ui-ux-spec.md)、[`docs/12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md) 与 `web.test.tsx` / `e2e-live.mjs` 守护的渲染 DOM；本方案只做精修，不改既有气质与语义。
>
> **Historical icon note**: 本 2026-12-17 记录中的 Phosphor 图标体系已于 2026-12-22 由 vendored MIT `lucide-animated` 桥接与 192 枚 ribbon 专用应用图标取代（ADR-0073 §2.10）；当前图标口径以 `AGENTS.md`、`DESIGN.md`、`docs/05-tech-stack.md` 与 `docs/core/04-tech-stack.md` 为准。
>
> **Historical supersession note (2026-12-29)**: 本文记录 2026-12-17 W0–W4 前端重构的实施过程与历史快照。其后的产品演进（ADR-0073–0110）已将初始 JS gzip 预算调整至 `480 KiB`、将顶部书签带扩充为五枚核心图标（`对话`/`关注`/`收藏`/`信箱`/`浏览`）、将伴侣面板收敛为固定三 tab（`足迹`/`请示`/`性格`，退役窄屏 `浏览` tab）、引入 Recharts 用量图表并内联首屏 `theme-init.js`、保留七页精简设置。现行 UI/UX 规范以 [`DESIGN.md`](../DESIGN.md)、[`docs/06-ui-ux-spec.md`](06-ui-ux-spec.md)、[`docs/12-cross-platform-ux-matrix.md`](12-cross-platform-ux-matrix.md) 与 [`docs/17-implementation-status.md`](17-implementation-status.md) 为准。

---

## 0. 先复述产品概念（防止改偏）

Ailora 的界面是 **「素笺案头 · 开卷双翼」**：安静、克制、有体温的私人案头，而不是工程控制台或通用 SaaS 仪表盘。

以下既有设计在本次精修中**保持不变**：

- 四套纸墨主题（`cotton-paper` / `celadon-mist` / `midnight-study` / `ink-slate` + `system`）与棉纸颗粒质感；
- 顶部居中伴侣小像 `#topCompanionTrigger`、纯图标书签带、不挤压对话的浮层伴侣面板（`足迹` / `请示` / `性格`，窄屏 `浏览`）；
- `#chatScroll` 的纯净衬线对话：零头像、零常驻复制条、零逐条时间戳；桌面端气泡外侧幽灵「复制 / 回复」，触屏长按；
- 瞬态交互条子 `.ephemeral-slip`：决定或过期后消失，记录只留 `请示`；
- 七个设置页签：`外观` / `模型` / `分寸` / `权限与凭据` / `用量` / `插件` / `设备与备份`（`插件` 页由 ADR-0062 增至第七页）；
- 交付组独立成泡、`应用` 沙箱预览、`关注` / `收藏` / `应用` 工作区与全部既有文学化术语。

**本方案不做的事**：不新增页面、页签、设置项、入口、卡片、悬浮条或长段说明；不重命名任何既有概念；不套用通用后台皮肤；不替换为第二套图标或图表库；不改动后端契约。所有改动以「让已有之物更清晰、更准确、更好看」为边界。

---

## 1. 结论摘要

**Ailora 的视觉骨架和产品气质是成立的，问题集中在设计系统的执行层。** 当前不是「风格不对」，而是「规范已写在 ADR-0030 与 DESIGN.md 里，但落地只完成了一半，且被大量历史补丁、内联样式与 Tailwind 默认值稀释」。

五个核心判断：

1. **不整体套用 shadcn/ui 的默认外观，改为选择性吸收它的源码分发模式与 Base UI 原语**。项目已经具备 shadcn/ui 当前默认的底层组合（Base UI 1.9.0 + Tailwind v4 + React 19 + Phosphor + Motion），缺的是统一的组件层与令牌桥；shadcn/ui 的视觉皮肤是中性现代 SaaS，直接套用会冲掉纸墨气质，且会引入第二套样式体系。建议采用 `Base UI 原语 + shadcn 源码模式 + Ailora 纸墨皮肤`。
2. **先修地基，再谈美化**：单一令牌源、首屏主题变量、真实对比度、字阶与最小字号、44px 点击区、图标光学尺寸、GPU-only 动效，这些是「看起来高级、读起来舒服」的前提。
3. **字体是第一优先级**：当前 420 条 `@font-face` 占构建 CSS 的 75%，407 个 woff2 / 14.5MB 字体文件，其中 Noto Serif SC 三个静态字重占 9.59MB；同时大量 10–11px 文本与 4.4:1 的浅灰说明文字，直接造成「设置页看不清、不够精致」。
4. **统一交互原语**：手写 Switch / Tab / Tooltip / NumberField 与原生时间输入并存，导致状态、键盘、无障碍与视觉不一致；用已安装的 Base UI 和少量 shadcn 复制组件收编，保留全部既有 DOM 语义与文案。
5. **补齐视觉与无障碍验收门禁**：改造前基线 E2E smoke 12/12 全过且零控制台错误，但截图只覆盖浅色主题的少数页面，未覆盖移动端设置页、深色主题与有数据的用量图表——移动端「配对一台新设备」竖排断字这类问题因此漏网。方案将把「四主题 × 桌面/390px × 设置六页 + 自动对比度/字号/点击区检查」纳入验收。

预计工作量：**W0–W4 共约 6–9 个工作日**，每一波独立可提交、可回退。

---

## 2. 审计方法与证据基线

- **静态扫描**：`apps/web/src`（约 3.3 万行、`desk.css` 6,220 行、约 490 处内联 `style`、约 1,650–1,680 处 `className`、248 个 Phosphor 图标标签、338 个 `<button>`）与 `packages/design-tokens`。
- **实机运行**：在隔离数据目录启动 `apps/server/dist` 服务 `apps/web/dist`，用 Chromium 在 `1360×860` 与 `390×844` 下完成 onboarding、进入案头、打开设置六页、切换 `midnight-study`、采集计算样式与无障碍指标；同时对照 `pnpm e2e:smoke` 生成的 36 张真实截图。
- **构建度量**：`apps/web/dist`（对应提交 `e980f45`）的 JS gzip、CSS 原始/压缩体积、字体分片数量与字节数。
- **说明**：本文所有数字来自上述实测；改动后需用新增的 `scripts/audit-ui.mjs`（建议新增）复测并写入报告。

---

## 3. 现状审计：问题与证据

### 3.1 设计令牌与主题地基

| 问题 | 证据 | 影响 |
| :--- | :--- | :--- |
| 令牌多处漂移 | `desk.css:15-23,39-52` 的 `:root` 与 `theme.tokens.json:267-295` 在 `elevated`（`#ffffff` vs `#fffdf8`）、`surfaceSubtle`、`textSecondary`、`textMuted`、ribbon 透明度、grain 上不一致；`theme.tokens.json` 还保留与四主题分叉的 legacy `color.light/dark` | 首屏与运行时颜色不一致；改一处漏一处 |
| 首屏主题闪烁 | `theme-init.js:16-31` 只设 `data-theme` 与 `html` 背景，不写任何 CSS 变量；`desk.css:106-110` 只硬编码两套暗色主题的少数变量；没有任何 `@media (prefers-color-scheme)` 兜底 | 深色/青瓷主题刷新时先闪一下暖纸色，直到 React `useEffect` 写入变量 |
| 主题选择器漏主题 | 仅 `desk.css:106-110` 的暗色特例，`celadon-mist` 没有任何主题级 CSS 块；`--ailora-ui-scale` 也在 React 启动后才由 `theme.ts` 应用 | 主题覆盖不可预测，字体档位首屏跳变 |
| 大量死令牌 | `toCssVariables()` 生成 59 个变量，仅 27 个在 `desk.css` 被引用（**32 个在 CSS 中未使用**、29 个在整个 `apps/web/src` 未使用）；radius（20/14/10/999）、`touchTargetMin:44px`、`duration`、`easing` 全部 0 引用；`desk.css` 有 168 条 `border-radius`、25 种取值、0 次用令牌 | 设计规范与实际样式脱节；改令牌无法改界面 |
| 动效令牌两套 | `theme.tokens.json:647-686` 定义 150/300/480ms，`desk.css:73-79` 定义 100/160/240/360/280ms；`--ailora-motion-*` 有 5 个令牌、45 处引用，但取值与 JSON 分叉 | 同一界面节奏不统一，文档与代码互相矛盾 |
| 真实对比度不达标 | `textMuted`（使用 221 处）在棉纸画布/纸面为 **4.07 / 4.40**，青瓷 **4.19 / 4.48**；`coral` 在面板 4.03；`accentAmber` 在画布/面板 3.86/4.17；10px 徽标实测 **3.56**；深色主题 `#ffffff` 叠 `accent-danger` 仅 **2.89 / 2.94** | 小号说明文字、状态标签与危险按钮在多个主题下低于 WCAG AA；这是「看不清」的直接原因之一 |
| 对比度测试盲区 | `packages/design-tokens/src/contrast.ts:67-77` 只测 9 组配对，允许 accent 以 3:1 通过文本框，漏掉 `textMuted`、`textSecondary`、`coral`、`accentAmber`、画布/浮层配对与反白按钮 | 测试全绿但实际 UI 不达标 |
| 硬编码颜色 | CSS 在 `:root` 之后仍有 98 处颜色字面量；UI TSX 有 38 处，含 `CollectionWorkspace.tsx:1103,1583` 等硬编码 `#ffffff`、`FootprintDetailDialog.tsx:117-550` 的浅色状态底色 | 深色主题出现刺眼白字/浅底，跨主题不一致 |
| 层叠与 z-index 冲突 | 18 个手写 z-index 值（1–170）；`.top-companion-anchor` 与 `.top-right-corner` 同为 35，`.anchored-popover` 被锁在 35 的层叠上下文内；`.ailora-grain` 为 60 盖在顶栏/面板之上；`.message-menu` 与 `.content-block-lightbox` 同为 90 | 窄屏支线 popover 可能被右上控件盖住；层级无法预测 |

### 3.2 字体与排印

| 问题 | 证据 | 影响 |
| :--- | :--- | :--- |
| 字体体积失控 | 420 条 `@font-face` 占构建 CSS **480,472 / 642,574 字节（75%）**；dist 共 **407 个 woff2、14.49MB**（总 dist 31MB）；Fontsource 源导入图 723 个字体文件、约 25.4MiB。其中 Noto Serif SC 静态 400/500/600 三套占 dist **9.59MB**；`@fontsource-variable/noto-serif-sc@5.3.2` 实测仅 **6.03MB / 101 片** 且支持完整字重轴 | 30MB+ 资源体积；首屏实机一次加载 **35 个字体分片**；CSS gzip 228KB |
| 字体变量混入 Tailwind 默认值 | `desk.css:1066,1088,1386,1465,1685,2300,2428` 用 `var(--font-sans)`，`:2503,2569,2655` 用 `var(--font-serif)`；`Dialogs.tsx:247` 的 `font-sans`、`ModelEditModal.tsx:1129` 的 `font-mono` 也走 Tailwind 默认栈 | 交付组、消息菜单、引用条、输入框 token 编辑器等处中文退回系统无衬线/Georgia，破坏统一排印 |
| 字阶失控且过小 | CSS 202 条 `font-size`、43 种取值，仅 35 条走 `--ailora-text-*`；TSX 102 处显式 px 字号中 **86 处 < 12px**（含 69 处 `text-[11px]`、14 处 `text-[10px]`、1 处 9px）；TSX 另有 362 处 `text-xs/sm/...` 绕过缩放 | 设置页、模型弹窗、搜索、交付卡、足迹详情大面积 10–11.5px；层级不清晰 |
| 字号缩放不完整 | `--ailora-ui-scale: 0.86`（小号）会把 13px 令牌压到 **11.18px**、12px 压到 **10.32px**；211 处 `text-xs` 固定 12px 不随缩放；`--ailora-text-sm` 默认值 14px 却在 `desk.css:3571,3646` 写了 13px fallback | 用户调小字号直接不可读；调大字号只放大部分区域 |
| 中文标签加字距 | `settings-eyebrow`、`onboarding-eyebrow`、`model-edit-eyebrow` 等 0.08–0.1em letter-spacing + uppercase tracking 仍在 | 与 ADR-0030「避免 CJK 大写/宽字距」相悖，中文更松散难读 |
| 字重与字体族不一致 | `desk.css:54-55` serif 栈漏掉 `Noto Serif SC Variable`；tokens JSON 有而 CSS 没有；`artifact-download.ts:589` 与 `board-bridge.ts:285,294` 另写死字体栈 | 导出文档与正文字体脱节；未来换字体需改多处 |

建议修正后的关键对比度（4.6:1 目标，均基于实测计算）：

| 主题 | `textMuted` 现/建议 | `accentSeal` 现/建议 | `accentAmber` 现/建议 | `faint` 现/建议 |
| :--- | :--- | :--- | :--- | :--- |
| `cotton-paper` | `#7c7267` → `#72685d` | `#b84e30` → `#b2482a` | `#a66a22` → `#985c14` | `#a0968a` → 仅装饰；若作文本 `#72685c` |
| `celadon-mist` | `#687771` → `#606f69` | `#b2503a` → `#b04e38` | `#94691f` → `#90651b` | `#8b9892` → 仅装饰；若作文本 `#63706a` |
| `midnight-study` | `#9a9085` 已达标 | `#e07d5f` 已达标 | `#d8a85c` 已达标 | `#6f685f` → 若作文本 `#938c83` |
| `ink-slate` | `#8f9da6` 已达标 | `#dc7d65` 已达标 | `#d2a45a` 已达标 | `#636f78` → 若作文本 `#87939c` |

> W0 最终落地时对四套主题做了整体低饱和、去黄、减弱红绿对撞的重调；具体色值以 `packages/design-tokens/theme.tokens.json` 为准（见 ADR-0044），本表保留为审计证据。

### 3.3 图标

- 已统一为 Phosphor（2.1.10，MIT），无 lucide 残留；自定义 SVG 仅 2 处且均带 `role="img"`/`aria-label`，方向正确。
- **尺寸体系未落地**：248 个图标标签、77 个图标名、**12 种硬编码尺寸**（13px 65 个、14px 53 个、12px 50 个、17px 20 个、15px 19 个、11px 18 个、10px 4 个……），**72 个 ≤12px**；与 ADR-0030 承诺的 16/18/20/24 光学尺寸相去甚远。
- **状态不一致**：233 个默认 `regular`、13 个 `bold`、仅 1 个 `fill`；`X` 出现 10/11/12/13/14/16/17/18/19px 九种尺寸，`Check` 10–15px 混用。
- **可访问性**：48 个图标标签未写 `aria-hidden`/标签；90 个纯图标按钮中 1 个缺 `aria-label`（`CollectionWorkspace.tsx:2767` 的保存按钮，30×30）。
- **点击区不达标**：`.icon-btn` 基础 42×42（`desk.css:343-349`），移动端书签带 CSS 36×36 / 实测约 34×34；57 处 `min-w-[28..36px]` 工具类被未分层的 `.icon-btn` 规则覆盖而无效；`.settings-icon-btn` 32×32；`.ailora-switch` 最终生效规则 38×22（且模型行用 `scale-[0.82]` 进一步缩小）。
- **提示方式**：35 处 `data-tooltip` 用 `::after` 伪元素实现，移动端直接隐藏；不进入无障碍描述链，长文案会被视口裁切。

### 3.4 原语、组件与交互状态

- Base UI 只用了 4 类原语：`Select`、`Checkbox`、`ScrollArea`、`Popover`（仅 `TimeField`）。其余为手写：
  - **Switch 重复定义且互相覆盖**：`desk.css:483-516`（44×24，seal 色）被 `:3312-3345`（38×22，indigo 色）覆盖，后者在全部 10 处生效；转移 `background-color/border-color` 非 GPU 属性；
  - **12 个原生 `<dialog>` 各自重复** `showModal/close` 逻辑；`ChatStream.tsx:2486,2551` 两个 `role="dialog"` 浮层无焦点陷阱、无初始焦点、光箱无标签；
  - **3 个 tablist**（`SettingsShell.tsx:146`、`CompanionPanel.tsx:255`、`CollectionWorkspace.tsx:2437`）无 roving tabindex / 方向键 / `aria-controls` 联动；其中两个无 `aria-label` 或英文硬编码；
  - **ModelEditModal 的 combobox**（`:602-634`）无 `aria-activedescendant`、无方向键/回车处理，`role="option"` 内嵌 `<button>` 不合语义；
  - **残留原生控件**：`WatchWorkspace.tsx:1050` 仍是 `<input type="time">`；`ComposerDock.tsx:477` 预览 dialog 无 `aria-label`；
  - **15+ 可见输入框仅有 placeholder**（搜索、重命名、文档编辑、关注约定等），缺少关联 label；`html lang="zh-CN"` 切到 English 时从不更新；
  - **数字步进**的 `aria-label` 写死英文 `Decrease`/`Increase`（`ui/NumberField.tsx:57,90`）。
- **危险操作确认不一致**：至少 14 处删除凭据/MCP/模型/收藏/关注/支线/设备等直接执行，无既有「二次确认」样式；而回收站批量删除与设置开关已有确认，体验割裂。
- **异步失败处理**：`ModelsSection.tsx:440-487` 保存失败后仅提示，不回滚已乐观写入的 `draft`（违反设置自动保存失败回滚规则）；多处 `void on...` 与 `.finally()` 链吞掉错误；详情弹窗加载失败呈空白；搜索无加载/错误态。
- **CSS 层叠问题**：`@import 'tailwindcss'` 的 utilities 位于 `@layer utilities`，而 `desk.css` 其余规则未分层——自定义 `.icon-btn` 的 42px 覆盖了 57 处 `min-w-[...]`；`desk.css:3247` 的移动端设置弹窗规则又被 `:4355` 的桌面基础规则覆盖（同优先级后者胜），导致 390px 下弹窗仍用 `100vw - 40px` 而非 `96vw`。

### 3.5 实机截图与页面级问题

**设置页（六页通用）**

- 正文/说明 13px、侧栏说明 12.5px、eyebrow 12px + 0.08em 字距、`textMuted` 4.4:1；在 Windows 上 Noto Sans SC 400 显得偏细偏淡，视觉层级靠字号和灰度拉开但对比不足。
- `模型` 页：左侧 provider 列表 `min-h-[168px]` 且随右栏拉高，供应商少时形成大块空白；模型徽标 `text-[10px]` 对比 3.56；行内编辑/删除按钮约 26–28px 点击区；开关 `scale-[0.82]` 后约 31×18；整页大量 Tailwind 工具类与内联样式（52 处），与其他五页的 `settings-*` 体系不一致。
- `模型编辑` 弹窗：`.model-edit-*` 大面积 10.5–11.5px；标题下方直接显示 `openai_compatible · openai_chat`；价格说明直接拼接英文目录注记（`DeepSeek · Base rates are off-peak; peak is 2x…`）；「USD / 1M tokens」与自定义价格标签密集；移动端底部 4 个按钮不换行有溢出风险。
- `用量` 页：空态为一个空白大卡片居中一行字，缺少有结构但克制的空态；图表无数据截图验收；有数据时坐标轴 11px、状态 hint 11px 用 `accentAmber`（3.86:1）。
- `设备与备份`：390px 下「配对一台新设备」按钮被压缩为每行一个汉字竖排（`DeviceDataSection.tsx:275-286` 的 inline-flex 按钮未设 `shrink-0/whitespace-nowrap`，且父级 `.settings-card-head` 不换行）；备份项显示 `1 项 · 256 B`、标题含 `.zip`、按钮「导出 .zip 备份包」，工程味重。
- `权限与凭据`/`分寸`：开关点击区 38×22；说明文字偏小；凭据/MCP 删除无二次确认。

**对话与交付**

- **移动端交付组宽度塌缩**：`.bubble-wrap { max-width: min(590px, 90%); }` 且 `align-items: flex-start`，`.delivery-group { width: 100% }` 在 shrink-to-fit 父级中解析为窄宽度；390px 截图里交付组只占约 207px，右侧大片留白。
- 交付卡脚标显示文件大小（`257 B`）与每卡重复的「点击卡片阅读全文」回退文案；空摘要时预览区空白；这与用户明确反感的「文件大小/工具腔」不一致。
- 气泡 hover 操作条只在 `(hover: hover) and (pointer: fine)` 显示，触屏只有 480ms 长按且无键盘可达路径；暗色主题下伴侣小像的暖纸方形底过于明亮，与暗色桌面割裂。
- 聊天语义基础较好：`#chatScroll` 已有 `role="log"` / `aria-live="polite"`；`@tanstack/react-virtual` 虚拟列表与零头像/零时间戳规则需保留。

**翻找 / 收藏 / 关注 / 首次进入**

- 翻找弹窗：提示文案 `⌘K / Ctrl+K` 在 Windows 上 `⌘` 字形缺失/错位显示为「共K」；结果副标题直接暴露 `image/png` MIME；提示与元信息 10–11px。
- 收藏/回收站：卡片与批量栏显示 `4 KB`、`12月16日 02:22` 等工程/时间元数据；回收站批量栏 11px；卡片选择控件约 20px。
- 关注详情：添加每日约定仍用原生 `type="time"` 与 36px `+` 按钮；详情弹窗加载失败无错误态。
- 首次进入/配对：整体气质好，但 eyebrow 10.5px、trust row 11.5px、预设按钮 40px 高、提交中主按钮无 spinner。

**文案与语义细节**

- 552 行组件代码使用内联 `isEn ? ... : ...`（492 处三元）而非 `CopyBundle`；`SettingsConfirmDialog.tsx:66` 默认取消文案写死「取消」，英文调用方未传参时出现中文；`MemoryRhythmSection.tsx:89-95` 恢复熟悉度的确认按钮标签误用「确认关闭」；`RequestDetailDialog.tsx:380-388` 未知风险等级默认显示「轻」、未知范围默认「长期许可」；`TopCompanionBar.tsx:449-477` 删除支线复用了 `memoryHonesty`/`closeLabel`（显示为「收合」）；英文里 denied/rejected 同为 `Declined`，`Library` 与 `Collection` 混用。
- 多处使用 `copy.backLabel === 'Back'` 之类「凭文案猜语言」的写法（`Dialogs.tsx:106`、`DeviceFileTree.tsx:32`、`EditorialDocView.tsx:200`），语言切换后容易误判。

### 3.6 动效与响应式

- 约 **54–65 个 transition 声明**（136 个时长字面量、22 种时长）涉及 `background / border-color / color / box-shadow / width / height / padding-left` 等非 GPU 属性：`.icon-btn`、`.ailora-switch`、`.top-companion-trigger`、`.bubble-paper`、`.desk-dialogue-pane`（`padding-left`）、`.split-resizer`（`width/height/background`）、`.ailora-scroll-area-scrollbar`（`width`）等；与 DESIGN §4「严格只动 transform/opacity」不符。16 个有 `:hover` 的类没有 `:active` 按压反馈。
- 全局 `prefers-reduced-motion` 归零 CSS 时长（`desk.css:3407-3420`）是好的；但 17 处 Tailwind `animate-spin` 未加 `motion-reduce:animate-none`（会以 0.01ms 无限旋转），`UsageSection.tsx` 只对 `initial` 做了 reduced-motion 判断，后续 tooltip/条形动画仍执行；`ChatStream.tsx:1002,1006` 的 `behavior: 'smooth'` 无 reduced-motion 判断。
- **固定高度与横屏风险**：`.chat-scroll` 顶部留白硬编码 `204px`（移动端 `196px`），43 条媒体查询中没有任何高度/方向查询；844×390 横屏手机对话可见高度仅约 138px。断点混用 `640 / 760 / 767 / 768 / 1024`，641–767px 与 761–767px 存在行为不一致；安全区只覆盖 top/bottom 5 处，缺左右与底部面板内边距。
- `390×844` 下无页面级横向溢出（实测 `scrollWidth=390`）；但存在局部问题：大量控件小于 44px（案头实测 16 个、设置外观 9 个、模型页 26 个）、移动端设置页签可横向滚动但以断字按钮掩盖、设置弹窗移动端宽度规则失效、上述配对按钮竖排。
- **状态与反馈缺口**：全站 0 个 `aria-busy`、0 个 `aria-invalid`，仅 2 个 `aria-live`；加载态多为文字「…」，无骨架/加载视觉；表单错误只在通知条级；分割条 `split-resizer` 仅指针可拖，无键盘交互。

### 3.7 性能与包体

| 指标 | 实测 | 判断 |
| :--- | :--- | :--- |
| 初始 JS | 193.7KB gzip（预算 ≤250KB） | 达标，但余量不大，不能再引入第二套组件库/图标库；`App.tsx:59-73` 仍急切导入 CollectionWorkspace(3,199 行)、ChatStream(2,627)、WatchWorkspace、全部详情弹窗与 onboarding |
| 设置懒加载 chunk | 170.7KB gzip | 偏重；包含 Base UI、Motion、QR、模型目录与全部六页；且 `Suspense fallback={null}`，chunk 加载中弹窗空白；设置专属 CSS（约 1,477 行）仍随主样式表加载 |
| CSS | 642.6KB raw / 228.4KB gzip；其中 `@font-face` 480.5KB（75%） | 字体声明是绝对主因 |
| 字体资源 | 407 个 woff2 / 14.49MB；Fontsource 导入图 420 faces / 723 文件 / 25.4MiB；首屏/设置实机加载 35 个字体分片 | 换变量 serif 可减约 3.56MB、约 200 个文件与 ~240 条 `@font-face` |
| 样式维护 | `desk.css` 6,220 行；124 个重复定义选择器；8 处 `!important`；约 490–497 处内联样式；约 3,972 个 Tailwind 工具类 token 与 1,057 个自定义类 token 混用 | 修改风险高，视觉难统一；工具类与未分层自定义 CSS 互相失效 |
| 媒体 | 伴侣视频 ~0.8MB，`PortraitFrame.tsx` 双 `<video>` 槽用 `preload="auto"`；13 个 `<img>` 仅 2 个带尺寸、0 个 `loading="lazy"`/`decoding="async"`；8 个 video 仅 2 个 `preload="metadata"` | 可按页面补懒加载、尺寸与解码提示 |
| PWA 离线 | `public/sw.js` 仅预缓存 4 个 URL（`/`、manifest、theme-init、64px 图标），未预缓存带 hash 的入口 JS/CSS；固定缓存名 `ailora-shell-v1`，所有 `/assets/` 一律 cache-first | 首次离线打开可能缺入口 chunk；旧资源永不淘汰，非 hash 媒体可能缓存过期 |

### 3.8 现有测试与验收盲区

- 改造前基线：`pnpm e2e:smoke` 12/12 通过（收尾后 S01–S13 13/13）、Console/Page error 均为 0；`CopyBundle` zh/en key 类型完整；所有 `<button>` 均显式 `type`；禁用旧标签与固定设置几何有测试守护。
- 盲区：
  - E2E 截图只覆盖浅色主题（`cotton-paper`）和少数页面；深色/青瓷/墨岩主题、有数据的用量图表、移动端设置六页均无截图；
  - 没有自动检查「字号 <12px / 文本对比 <4.5 / 点击区 <44 / 图标无标签 / 页面横向溢出」；
  - 因此本次实机审计发现的移动端配对按钮竖排、交付组宽度塌缩、模型弹窗 10px 文本、`textMuted` 4.4:1 均未被门禁拦截。

---

## 4. 开源方案调研与取舍

### 4.1 shadcn/ui

- **事实**：shadcn/ui 不是传统组件库，而是「Open Code」源码分发平台（MIT）；组件通过 CLI/registry 复制进项目，由项目自己拥有与修改。自 **2026 年 7 月**起，新项目默认使用 **Base UI** 作为无样式底层（Radix 与 React Aria 仍可选），样式名如 `base-nova` 即 Base UI 风味；默认搭配 Tailwind v4、React 19。CLI 已更名为 `shadcn`（v4）。
- **能力**：除 Button/Dialog/Tabs/Select/Switch/Tooltip/Field/Empty/Spinner 等基础件外，2026 年新增了聊天界面组件（Message Scroller、Message、Bubble、Marker、Attachment、Questionnaire、Trace、Code Block）、AI Elements 模式（Chat、Prompt Input、Plan、Task、Confirmation、Tool 等），以及 CSS-only 的 **Typeset** 排印体系（`--typeset-size/leading/flow`，流式追加稳定，不用 `:last-child`/`:has()`）。
- **与 Ailora 的契合点**：底层栈完全一致（Base UI 1.9.0 + Tailwind v4），且项目已用 Phosphor，不必跟随默认 Lucide；源码复制模式允许我们保留纸墨皮肤，只拿行为、结构与无障碍约定。
- **风险**：默认视觉是中性现代 SaaS，与「素笺案头」相反；全量引入会形成 `desk.css` + Tailwind 工具类之外的第三层，且会与现有 `web.test.tsx` 的 DOM 断言冲突；Message Scroller/Questionnaire 的 headless 包 `@shadcn/react` 属于新运行时依赖，需 ADR。
- **结论**：**选择性采用，不换肤**。用 `components.json`（`style: "base-nova"`，`tailwind.css: "src/styles/desk.css"`）作为复制入口与源码规范；以 `@theme inline` 把 Ailora 令牌桥接给 Tailwind；只挑选需要的组件（Field、Empty、Spinner、Tooltip、Tabs、Switch、Typography/Typeset CSS，后续评估 `@shadcn/react` 的 MessageScroller/Questionnaire），生成后把图标替换为 Phosphor、类名换成 Ailora 设计变量。

### 4.2 其他开源参考

| 项目 | 许可 | 可借鉴 | 不采用 |
| :--- | :--- | :--- | :--- |
| **Base UI 1.9.0**（已安装） | MIT | Field/Fieldset/Form、Switch、Tabs、Tooltip、Number Field、Dialog/Popover 的 ARIA、键盘与焦点管理；`isolation: isolate` 与嵌套 Portal 约定 | 不再引入 Radix 作为第二套 headless |
| **对话前端模式调研** | 公开资料 | Thread/Message/Composer/ActionBar 原语划分；自动滚动、附件、重试、键盘可达；分层模态（Esc 逐层关闭、焦点返回） | 不接入外部 runtime（Ailora 已有 Turn/stream 管道）；不引入外部样式 |
| **高对比度与移动抽屉模式调研** | 公开资料 | 高对比度模式、分支编辑与消息操作的可发现性；移动端抽屉式布局 | 不采用外部技术栈与后端耦合 |
| **Typeset（shadcn）** | 随 shadcn MIT | CSS-only 排印：尺寸/行高/块间距三控制量；流式追加不重排旧块；`:where()` 零优先级便于覆盖 | 默认不含 CJK 行破/标点规则，需要为中文补 `line-break`/标点挤压/段首缩进策略 |
| **@fontsource-variable/noto-serif-sc 5.3.2** | OFL-1.1 | 变量字重 200–900、101 个 unicode-range 分片、实测 6.03MB；替代 3 个静态字重 | 不改用第三方 CDN；保持本地自托管 |

### 4.3 取舍矩阵

- **采用（Adopt）**：Base UI 原语（Switch/Tabs/Tooltip/Field/Number Field）；shadcn 的源码组织与 registry 约定；Field/Empty/Spinner/Typeset 的 CSS 结构；变量版 Noto Serif SC；令牌 → Tailwind `@theme inline` 桥接；`cn`（或等价类名合并工具，仅在使用 shadcn 组件时）。
- **改造（Adapt）**：shadcn Button/Badge/Dialog 的状态与可访问性结构，视觉全部走 Ailora 令牌与纸墨语言；Bubble/Message 只保留语义角色，不改现有气泡 DOM；Questionnaire/Message Scroller 以 `@shadcn/react` headless 形式做 Spike 后再决定；Phosphor 图标替换掉 shadcn 模板里的 Lucide。
- **拒绝（Reject）**：shadcn 默认主题/配色/字体；Lucide；Recharts（ADR-0030 明确保留自绘 SVG 图表）；Radix / Ant Design / MUI 等第二套组件或样式体系；整站重写为 Tailwind 工具类；任何新增功能入口。

---

## 5. 目标设计规范（Design System v2.1）

### 5.1 字体与字阶

- 字体族保持 5 支，但全部自托管变量化：`Newsreader Variable` + **`Noto Serif SC Variable`**（文学衬线）；`Inter Variable` + `Noto Sans SC Variable`（界面无衬线）；`JetBrains Mono Variable`（代码/ID/价格）。
- 在 `theme.tokens.json` 中新增唯一字阶令牌（不得只写在 `desk.css`），并在 `@theme inline` 映射 `--text-xs/sm/base/lg/xl/2xl` 与 `--font-*`，让 Tailwind 工具类自动跟随 `--ailora-ui-scale`。
- 所有字阶带**最低可读下限**：`calc(max(12px, Npx * var(--ailora-ui-scale)))`（正文/元信息不得小于 12px；正文阅读类不低于 15px）。取消所有 9–11.5px 字号。
- 中文标签取消 uppercase 与大字距（保留 ≤0.02em 的拉丁微标签字距）；中文正文 `line-height` 1.65–1.8，长文 `max-width: 66ch`。
- 建议角色表：

| 角色 | 字号（舒展档） | 行高 | 字重 | 字体 | 用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Display / 页题 | 26–30px | 1.25 | 600 | Serif | 设置页题、面板大标题、onboarding 标题 |
| Card Title | 18–20px | 1.35 | 600 | Serif | 设置卡片标题、弹窗标题（保留编辑感） |
| UI Body | 14–15px | 1.6 | 400/500 | Sans | 设置说明、列表正文、按钮、输入 |
| UI Label | 13–14px | 1.45 | 500/600 | Sans | 表单标签、行标题、页签 |
| Caption / Meta | 12–12.5px | 1.5 | 400/500 | Sans | 说明、时间、状态（≥4.5:1） |
| Prose | `16.5px * scale`（下限 15px） | 1.78 | 400 | Serif | 对话气泡、文档阅读 |
| Mono / Data | 12–13px | 1.5 | 400/500 | Mono | 路径、哈希、价格、表格数字（`tabular-nums`） |

### 5.2 色彩与对比度

- 单一真源：四主题所有语义色仅存在于 `theme.tokens.json`；由构建脚本 `scripts/generate-theme-css.mjs` 同时生成 `:root[data-theme=...]` CSS 块与 `theme-init.js` 首屏引导（含生成的 theme→surface 映射，无手写重复色值）；删除 `desk.css` 的重复 `:root` 副本与 legacy `color.light/dark` 分叉。
- 所有普通文本令牌（`ink`、`textSecondary`、`textMuted`、`accentSeal`、`accentAmber`、`success`、`danger`）对 `bg`、`panel`、`elevated`、`surfaceSubtle` 均 ≥4.5:1（小字）/≥3:1（大字号或非文本图形）；反白按钮文本必须用对应主题的 `accentSealInk`/`actionInk` 令牌，而非写死 `#ffffff`。
- 扩展 `auditThemeContrast`：覆盖上述所有配对与 `toCssVariables` 实际输出；把「所有文本令牌 × 画布/纸面/浮层」和「反白文本 × 语义底色」纳入 `tokens.test.ts`。
- `faint` 仅用于非文本装饰；若保留文本用途，按上表提高对比。`coral` 仅用于 Send CTA/印章/主审批（其作为大按钮或图形 ≥3:1 即可），不要在 12px 正文中当文字色。
- 消除 UI TSX 的 38 处浅色硬编码（状态 chip、危险按钮、加载遮罩）与 CSS 中非必要的字面量；阴影/遮罩也进入令牌（`shadow-1/2/3`、`scrim`）。

### 5.3 图标与点击区

- 单一 Phosphor 族；光学尺寸只允许 **16（内联/紧凑）/ 18（导航/工具按钮）/ 20（卡片/头部）/ 24（空态/大标题）**；旧 10–15px 一律升档或改为文字徽标（禁止再由 `<Icon>` 包装器统一改尺寸——维持 ADR-0030「直接 import」约定，由设计与评审+脚本守护）。
- 字重契约：`regular` 常态；`fill` 仅用于选中/激活页签；需要加强的小号图标用 `bold` 仅限 16px 以下场景；不允许随机混用。
- 所有纯图标控件必须有 `aria-label`，装饰图标一律 `aria-hidden="true"`（补齐 48 处）。
- 所有可交互控件命中区 ≥44×44px：`.icon-btn` 基础改 44px（视觉可保持 18px 图标 + 透明内边距），移动端书签带 44px；`.ailora-switch` 用 44×44 命中包装（视觉轨道 40×24）；`.settings-icon-btn`、步进按钮、关闭按钮、搜索清除、选择勾选均补隐形 44px 命中层；模型行不能用 `scale()` 缩小点击区。
- 用 Base UI Tooltip 替代 `::after` 伪元素（保留视觉样式，通过 Portal 挂到当前 `<dialog>` 内），确保键盘聚焦可读、屏幕阅读器有描述、触屏不依赖 tooltip；`kbd` 快捷提示按平台显示（macOS `⌘K`，其他 `Ctrl+K`），去掉 Windows 缺字的 `⌘`。

### 5.4 状态与动效

- 统一状态契约：rest → hover → active/pressed → focus-visible → selected → disabled → after-feedback；按钮按下 `scale(0.97)`，图标按钮 `scale(0.93)`，选中以主题强调色浅底 + `fill` 图标呈现。
- 统一一套时长令牌：`100ms micro / 160ms fast / 240ms base / 360ms gentle / 480ms panel`（同步修改 `theme.tokens.json`、`palette.ts`、`desk.css`、DESIGN.md 与 ADR 附属说明；消除两套冲突值）。
- 严格只动画 `transform`/`opacity`（SVG path/length 允许）；把 54 处 transition 中的 `background/border/color/box-shadow/width/height/padding-left` 改为伪元素 opacity 或 transform 方案；抽屉/面板不再动画 `padding-left`，改用 `transform: translateX()` 或瞬时重排。
- `prefers-reduced-motion: reduce` 下关闭所有旋转/呼吸/条形增长动画（含 `animate-spin` 与 UsageSection 的 animate/transition），只保留瞬时状态切换。

### 5.5 形状、层级与阴影

- 圆角只取 5 档令牌：`6 / 10 / 14 / 20 / 999px`（小徽标/小控件/行与弹层/卡片与气泡/胶囊），清理 25 种一次性取值。
- 阴影只取 3 档 + 1 个遮罩：`shadow-1`（静置卡片）、`shadow-2`（浮层面板/弹窗）、`shadow-3`（模态）、`scrim`；深色主题用透明度更轻的层级，不用统一黑阴影。
- z-index 令牌化：`content 1 / sticky 10 / ribbon 35 / panel 40 / popover 60 / grain 65 / modal 80 / toast 90 / lightbox 95`；原生 `<dialog>` 走 top-layer，不与自定义层级混用；`.grain` 降到内容之下或保持 `pointer-events:none` 且不参与竞争；popover 通过 Portal 提升到顶层而非困在父层叠上下文。
- 断点统一：选定 `640 / 768 / 1024` 三档（移动 / 平板 / 桌面）并同步 CSS 与 JS；补高度/横屏媒体查询（如 `@media (max-height: 560px)`）与安全区 `safe-area-inset-left/right/bottom`；聊天顶部留白不再写死 204px，改为变量并随顶栏高度/紧凑模式调整。

---

## 6. 分阶段改造计划

> 每一波单独提交、可单独回退；每波结束必须通过第 7 节门禁并向用户展示真实截图。

| 波次 | 主题 | 用户能感觉到的变化 | 预计 |
| :--- | :--- | :--- | :--- |
| W0 | 地基与字体 | 首屏不闪主题；文字更清楚；包体明显变轻 | 0.5–1 天 |
| W1 | 排印、图标与状态 | 不再有 10px 小字；图标统一、按钮好点；过渡顺滑 | 1.5–2 天 |
| W2 | 原语、无障碍与安全交互 | 键盘/读屏可用；开关/时间/模型选择更顺；误删有确认；失败可回滚 | 1.5–2 天 |
| W3 | 页面级视觉精修 | 设置六页与移动端真正耐看；交付/搜索/收藏去掉工具腔 | 2–3 天 |
| W4 | shadcn 选择性接入与工程收尾 | 组件可持续维护；设置打开更快；PWA/离线更可靠 | 2–3 天 |

### W0 · 地基与字体（0.5–1 天）

**目标**：令牌单一真源、首屏不闪、对比度达标、字体减重。

- `packages/design-tokens/theme.tokens.json`：合并 `desk.css` 的 49 个 `:root` 值到四主题；加入字阶、圆角、阴影、z-index、动效（统一 100/160/240/360/480）；删除或同步 legacy `light/dark`；修正 `textMuted`/`accentSeal`/`accentAmber` 等对比度；同步 `DESIGN.md` 与 ADR-0030 相关数值（或补 ADR-0044 记录设计体系 v2.1 与新增依赖）。
- `packages/design-tokens/src/palette.ts`：`toCssVariables` 输出实际被消费的完整变量集；生成 `:root[data-theme='...']` 静态 CSS（或由 Vite 插件在构建时从 JSON 生成），去掉未消费的 32 个死变量或让消费方用起来。
- `apps/web/public/theme-init.js` + `index.html`：由生成器同步产出主题属性、首屏背景与 meta 设置（映射表来自令牌）；`html` 背景与 `data-font-scale` 由生成的 CSS 变量生效；补全 `prefers-color-scheme` 的系统主题兜底。
- `apps/web/src/styles/desk.css`：删除重复的 `.ailora-switch`、被覆盖的移动端 `.ailora-dialog-settings` 规则（`:3247` vs `:4355`）、未使用的 `:root` 副本与 `!important`（reduced-motion 除外）；清理 124 个重复定义选择器；**把自定义组件样式放入 `@layer components`**，解决未分层 CSS 压过 Tailwind 工具类（`border-0`/`p-0`/`min-w-[36px]` 失效）的层叠 bug；建立 `@theme inline` 桥接（`--color-*`、`--font-sans/serif/mono`、`--text-xs…2xl`、`--radius-*`、`--ease-*`）；落地 z-index 与断点令牌/规范（640/768/1024）。
- 字体：`@fontsource/noto-serif-sc` 三静态字重 → `@fontsource-variable/noto-serif-sc@5.3.2`；更新 CSS/JSON/导出模板字体栈；核对 `font-weight` 覆盖与 `font-display: swap`；补充关键拉丁分片的 preload（可选）与 `size-adjust` fallback。
- 测试：扩展 `auditThemeContrast` 与 `tokens.test.ts`；新增 `scripts/audit-ui.mjs`（见 §7），先记录当前基线再改。

**验收**：`tokens.test` 全绿且覆盖新增配对；首屏（`file://`/刷新）无亮暗闪；CSS/字体体积记录（预期字体减少 ~3.5MB、`@font-face` 约 420→~221）；`prefers-color-scheme: dark` 在 JS 前也正确；无 Tailwind 默认字体泄漏；Tailwind 工具类可覆盖自定义组件样式（抽 3 处验证）。

### W1 · 排印、图标与状态（1.5–2 天）

**目标**：用户一眼可见的「精致感」。

- 排印：按 §5.1 角色表统一设置页、模型弹窗、搜索、收藏、足迹详情、交付卡、首次进入；清理全部 86 处 TSX 与 66 处 CSS 的 <12px 字号；Tailwind `text-xs/sm/...` 通过 `@theme inline` 接入缩放；`--ailora-ui-scale` 下限保护；中文去掉 uppercase 与大字距；serif 栈统一。
- 图标：按 §5.3 引入尺寸/字重规范，批量替换 248 处标签中的 10–15px 用法；补齐 `aria-hidden` 与 1 处缺失按钮 label；统一 `X/Check/Trash/Plus/CircleNotch/CaretDown` 尺寸。
- 点击区：`.icon-btn` 44px、移动端书签带 44px、`.ailora-switch` 44px 命中、`.settings-icon-btn`/步进/关闭/清除/选择控件 44px；删除 57 处被覆盖的 `min-w/min-h` 工具类写法，改由组件变体控制。
- 按钮语义：收编现有按钮为 4 类变体（seal 主 CTA：发送/审批/首次进入；pine 主操作：保存/添加/创建；paper 次操作；ghost 图标），消除黑底 `开启新支线`、绿色保存、朱红搜索混用；补 hover/active/focus-visible/disabled/loading 状态；为 16 个仅 hover 的可点击类补 `:active` 按压反馈。
- 动效：按 §5.4 替换非 GPU 过渡；补 `motion-reduce:animate-none`；补 UsageSection reduced-motion；`ChatStream` 的 `behavior: 'smooth'` 在 reduced-motion 下改瞬时；补齐 `--ailora-motion-*` 引用并消除 136 个时长字面量。
- 图片：13 个 `<img>` 补 `width/height`、`loading="lazy"`、`decoding="async"`（首屏/伴侣除外）；8 个 `<video>` 明确 `preload="metadata"`，伴侣双缓冲视频仅在可见且启用动效时加载。

**验收**：自动审计报告 0 处 <12px 文本、0 处 <44px 可交互目标、0 处非 GPU 过渡新增；桌面/390px 截图对比；`web.test.tsx` 全绿（仅允许更新因移除旧标签而变的快照，不改测试断言语义）。

### W2 · 原语、无障碍与安全交互（1.5–2 天）

**目标**：可访问、可键盘操作、危险动作有确认、失败可恢复。

- Base UI：Switch（替换手写 10 处 `.ailora-switch`，保留二次确认行为）；Tabs（设置、伴侣面板、表格工作表：roving tabindex、方向键、`aria-controls`/`aria-labelledby`）；Tooltip（替换 35 处 `data-tooltip`）；Field/Form 包装表单；Number Field（替换手写 `NumberField`，保留提交语义并本地化步进 aria）。
- 表单补全：15+ 仅有 placeholder 的输入补 label/`aria-label`；`ComposerDock` textarea 关联 label；`WatchWorkspace.tsx:1050` 原生 `type="time"` 替换为现有 `TimeField`；`ModelEditModal` combobox 改用规范组合框语义（`aria-activedescendant`、方向键、Enter、无嵌套按钮）；`ComposerDock` 预览 dialog 补 label。
- 统一弹窗壳：抽取 `useAiloraDialog`/`AiloraDialog`（`showModal/close`、`closedby="any"`、Esc、遮罩关闭、初始焦点与焦点归还、Portal 容器约定）；把 `ChatStream` 两个 `role="dialog"` 浮层纳入焦点陷阱/标签/还原；给 `split-resizer` 补键盘拖动/方向键；修复 `CollectionWorkspace.tsx:2767`。
- 语义与 i18n：修 `SettingsConfirmDialog` 默认取消文案、恢复确认文案、未知风险/范围默认值、支线删除错误复用；`html lang` 随 locale 更新；清除「凭文案猜语言」；不再新增内联 `isEn ?`，新改文案进 `CopyBundle`；修 `Hour`/`Minute`/`Decrease`/`Increase`/`Previous`/`Next`/`Companion sections` 等 aria 硬编码；修 `TimeField` 84 个按钮无方向键/`aria-activedescendant` 的问题（改用 Base UI 选择器或 roving focus）。
- 状态与错误：补 `aria-busy` 与 `aria-invalid`；加载态统一 Spinner/轻骨架，表单错误到字段级；为搜索/详情弹窗/文件树补加载与错误态；为所有异步操作补 `.catch` 或错误呈现。
- 交互安全与健壮性：为 14 处破坏性操作补既有风格二次确认（复用 `SettingsConfirmDialog` 或统一确认 hook）；修 `ModelsSection` 保存失败回滚 `draft`；补 `ComposerDock` 附件 removals 的准确 aria；修 `MemoryRhythmSection` resume confirm label 等。

**验收**：键盘走查（Tab/Shift+Tab/方向键/Esc/Enter）通过；axe 或自研检查 0 个无标签控件、0 个无效 ARIA；危险操作确认测试；模型保存失败回滚测试；`web.test.tsx` 与 `e2e-live.mjs` 全绿。

### W3 · 页面级视觉精修（2–3 天）

**目标**：把「能看」变成「好看、想一直看」。

- **设置六页**：
  - 卡片/间距/圆角/阴影按 §5.1–5.5 统一；卡片标题用衬线 18px，说明 14px，标签 13px，最小 12px；提高 `textMuted` 对比；增加卡片内呼吸感（不增内容）。
  - `模型`：取消左侧 provider 面板 `min-h-[168px]` 的大块空白，改为紧凑列表/横向选择并保持选中态清晰；模型行字号 13/14px，徽标 11–12px 且对比达标；行内操作 44px；移除 `scale-[0.82]` 开关；模型编辑弹窗字号整体上调（基础 13px、说明 12px、标题 18px serif），本地化目录注记（中文界面不再显示英文 `Base rates are off-peak…`），弱化/译为中文的协议副标题，移动端底部按钮换行或改为两行布局；高级配置的原始映射文本保留在折叠区但补充中文说明或仅显示摘要。
  - `外观`：主题预览卡提升到更接近真实纸页的微缩（画布/纸面/墨线/印章/强调色/状态色，5 卡 2 列移动端时居中/整齐）；五档字号加 `max()` 下限；禁用态样式补全。
  - `分寸`：开关 44px 命中、时间选择器与数字步进 44px；确认弹窗文案修正；保持现有卡片与文案不增。
  - `权限与凭据`：凭据/MCP 删除补二次确认；空态与列表样式统一；移除 `npx`/协议工程腔（保留必要信息）。
  - `用量`：空态使用统一 Empty 结构（图标 + 一行说明，保持克制）；有数据时优化坐标轴/网格/图例/悬浮提示与增长动画（自绘 SVG 不变）；`accentAmber` 文字对比达标；所有指标 `tabular-nums`。
  - `设备与备份`：修 390px「配对一台新设备」竖排（`shrink-0 whitespace-nowrap` + 头部可换行）；配对卡/已连接设备排版收紧；备份项去掉字节数，标题去掉 `.zip` 工程字样（保留导出格式在按钮/说明中自然表达）；恢复移动端弹窗宽度规则。
  - 细节：设置搜索无匹配时右侧仍停留在旧页签（`SettingsShell`）；搜索只过滤页签不定位条目；错误通知用 `role="status"` 且固定 3.2s 自动消失，应改 `role="alert"`/可驻留（或至少错误不自动消失）。
- **对话与交付**：修移动端交付组全宽（`min(100%, 560px)`）；交付卡移除文件大小与每卡重复回退提示，空摘要给安静占位而非空白；卡片文案/元信息克制；暗色主题伴侣小像边框/底色适配；欢迎页/空对话保持留白气质。
- **翻找 / 收藏 / 关注**：搜索结果副标题去 MIME 改为本地化类型（图片/文档/应用），去字节数/时间噪声；平台化快捷键提示；批量选择控件 44px；关注详情的时间输入换 `TimeField`；空态统一但不加新说明。
- **首次进入与配对**：字号/对比修正；预设按钮 ≥44px；提交中 spinner + disabled；错误信息人话化。
- **加载/空/错误态**：统一 `Empty`/`Spinner` 视觉与语义，不新增引导长文。
- **横屏与安全区**：聊天顶部留白改为可计算变量并补充高度/横屏媒体查询；统一 640/768/1024 断点行为；移动伴侣面板/弹窗/工作区/首次进入补 `safe-area-inset-*` 左右与底部内边距；修复 `.composer-preview-dialog` 的 `100vw` 滚动条溢出（用 `100dvw`/`inset:0`）。
- **性能细节**：`SoftScroll` 的 `ResizeObserver`/`MutationObserver`/全局 resize 监听改为按内容变化触发，避免流式对话每帧重算；清理 `desk.css` 重复监听与不必要 `!important`。

**验收**：桌面 1360 + 移动 390 截图逐页人工检查（含浅色 `cotton-paper` 与深色 `midnight-study`、设置六页、搜索、交付组、用量有数据图表）；无溢出/截断/低对比/工程文案；`web.test.tsx`/E2E 全绿。

### W4 · shadcn 选择性接入、性能与工程收尾（2–3 天）

**目标**：把本轮修复沉淀为可持续的组件体系，防止再次漂移。

- Spike（先做 1 个页面/组件）：在 `apps/web/components.json` 配置 `style: "base-nova"`、`tailwind.css: "src/styles/desk.css"`、别名指向 `src/components/ui`；用 `pnpm dlx shadcn@latest add field empty spinner tooltip tabs switch` 生成到隔离目录评估；把图标替换为 Phosphor、类名映射 Ailora 令牌；确认不与现有 `src/components/ui` 冲突后再逐个迁入。
- 迁入顺序：Field/Empty/Spinner（低风险，直接替换手写结构）→ Tooltip/Tabs/Switch（W2 已完成则仅做源码统一）→ 评估 **`@shadcn/react` 的 MessageScroller / Questionnaire**（headless，可保留 Ailora 气泡 DOM 与 slips 外壳）。任何新增运行时依赖先补 ADR-0044。
- Typeset：以 shadcn Typeset 的三控制量结构重写 `.ailora-md` 排印 CSS（尺寸/行高/块间距；只用 `margin-block-start`，去掉 `:first-child/:last-child` 造成流式抖动），并补中文 `line-break: strict`、标点处理与段落节奏；完全保留现有气泡视觉与 DOM class。
- 性能：将设置页重 chunk 拆分（Models/Devices/Usage 按需 `React.lazy`；`qrcode` 仅配对时加载；评估 ModelEditModal 独立 chunk，`Suspense` 提供轻量加载态而非 `null`），把设置首开 chunk 从 170.7KB gzip 压下来；把 `CollectionWorkspace`、`WatchWorkspace`、详情弹窗、`OnboardingHero` 改为路由/交互级懒加载，并考虑 `@base-ui/react`/Phosphor/Motion 手动分包；设置/表单 CSS 从主样式表拆出或按需加载；`<img>` 补 `loading="lazy"/decoding="async"/尺寸`；伴侣视频 `preload="metadata"` 或延迟到启用时加载；复核初始 JS ≤250KB gzip。
- PWA：构建时生成预缓存清单（入口 JS/CSS 与关键字体），缓存名随构建版本变化；`/assets/` 区分带 hash 的不可变资源与未 hash 的媒体，避免旧资源永不淘汰与首次离线缺入口 chunk。
- 样式收尾：按域拆分 `desk.css`（tokens/base/components/settings/chat/workspace）或至少清理 124 个重复选择器与残留内联样式；保留「只减不增」约束；导出模板（`artifact-download.ts`/`board-bridge.ts`）颜色字体改从设计令牌读取或对齐最新纸墨值。
- 文档：更新 `DESIGN.md`、`docs/06`、`docs/12` 中与实现不一致的数字/变量名；若引入 shadcn/Typeset 约定，记录在 ADR-0044。

**验收**：组件清单与来源一目了然；设置 chunk 体积显著下降；初始 JS 预算达标；所有视觉回归与 E2E 门禁通过；独立子代理复查 ACCEPT。

---

## 7. 验收门禁与自动化审计

### 7.1 每一波必跑

1. `pnpm build && pnpm typecheck && pnpm lint && pnpm test`
2. `node scripts/check-public-repo.mjs && node scripts/check-adr-index.mjs && node scripts/check-boundaries.mjs && node scripts/check-foundation.mjs`
3. `node scripts/e2e-live.mjs --mode=smoke`：S01–S13 执行完成（live-only 场景诚实标 skipped，不混入 passed）且 Console/Page error 为 0。
4. **新增视觉矩阵截图并亲眼看**：至少覆盖 `cotton-paper` 与 `midnight-study` × `1360×860` 与 `390×844` ×（案头、设置六页、模型编辑弹窗、翻找、收藏、关注、交付组、足迹/请示详情）；有数据的用量图表截图一次；字号五档中的 `small` 与 `xlarge` 抽查。
5. 独立子代理复查 diff（按 AGENTS 硬规则），有 BLOCK 必须修复后复审至 ACCEPT。

### 7.2 新增 `scripts/audit-ui.mjs`（建议）

基于现有 `playwright-core` 与隔离 fixture，无新依赖即可实现；在 CI/发布前运行并输出 JSON + Markdown：

| 检查项 | 通过阈值 |
| :--- | :--- |
| 可见文本字号 | 0 处 <12px（装饰/图表轴标 ≥11px 且标注例外清单） |
| 文本对比度 | 普通文本 ≥4.5:1（大文本 ≥3:1）；覆盖四主题 × 三表面 |
| 反白按钮/状态 chip | ≥4.5:1，不允许硬编码 `#fff` 绕过 |
| 可交互点击区 | 按钮/链接/开关/勾选/选项卡 ≥44×44（允许 `::before/::after` 扩展命中） |
| 纯图标按钮 | 100% 有 `aria-label`/`aria-labelledby`；装饰图标 100% `aria-hidden` |
| 横向溢出 | 390/768/1360 下 `scrollWidth <= innerWidth` |
| 主题首屏 | 禁用 JS 后 `prefers-color-scheme: dark` 与切换 `data-theme` 的背景/文字变量正确 |
| 字体/构建预算 | 初始 JS ≤250KB gzip；记录 CSS gzip、`@font-face` 数、字体资源总量；不得回涨 |
| 回归标签 | 禁用旧标签列表 0 命中；设置页签/入口数量不增 |

> 备注：阈值中的「0 处 <12px」允许极少数图表轴标例外，但需在脚本白名单中逐条注明理由；不允许用白名单掩盖普通 UI 文案。

### 7.3 人工视觉验收清单

- 桌面与 390px 下：设置六页是否有足够呼吸感、字阶主次清晰、没有挤在角落的 10px 字？
- 图标是否同一视觉重量、选中态明确、点击不「发飘」？
- 所有滚动区域是否隐藏原生滚动条并有柔和边缘提示？
- 深色主题是否还有刺眼白块、浅色底残留、低对比灰字？
- 交付组/搜索/收藏是否还出现字节数、MIME、`.zip`、英文价目注记等工具腔？
- 动效是否只做位移/透明度、无布局跳动、reduced-motion 下静止？

---

## 8. 风险、非目标与待确认

**主要风险**

- `web.test.tsx` 与 `e2e-live.mjs` 对 DOM 标签、固定尺寸（设置弹窗当前 1060×840，E2E 校验跨页签不变）、文案有强断言；所有改动先查测试，必要时只改样式不改结构/文案。
- 主题 token 调色会影响四套皮肤观感与既有截图，必须逐主题截图验收，避免「修对比度修丢气质」。
- 字体迁移会改变字体文件缓存键与首屏体积，需确认构建产物与离线 PWA 缓存刷新。
- shadcn CLI / `@shadcn/react` 若在 monorepo 或 React 19 下出现兼容问题，立即停在「Base UI 直接封装」方案，不强行引入。
- 与主线并行开发时，合并前需同步主线并检查热点文件冲突（按波次小提交，降低冲突面）。

**非目标**

- 不新增功能、入口、设置项、卡片或解释长段；不改变信息架构与既有交互语义；
- 不替换 Phosphor / Motion / 自绘 SVG 图表；不引入 Radix、Recharts、Ant Design；
- 不改服务端、协议、数据库、审批/记忆逻辑；
- 不做「工程仪表盘化」或跟风重做；不碰 `docs/prototype` 历史原型。

**核定的设计取舍（2026-12-16）**

1. **shadcn/ui 接入深度**：采用「W0–W3 先用 Base UI 直接收编 + W4 Spike 选择性引入 shadcn 源码与 `@shadcn/react`」；不套用其默认主题、不改用 Lucide。
2. **字体迁移**：切换 `@fontsource-variable/noto-serif-sc`，保留 5 支字体家族；W0 已落地（见 ADR-0044）。
3. **文案减法**：从对话交付卡、收藏、搜索、备份项中移除文件大小 / MIME / `.zip` 等工程信息，只留用户需要的结果信息。
4. **暗色主题伴侣小像**：允许对暗色主题的小像框底色/描边做更融合的适配（不换形象本体）。
5. **主题色与图标动效**：四套主题按低饱和、去黄、减弱红绿对撞方向重调（W0 已落地，见 ADR-0044）；图标保持 Phosphor 单族，新增选择性高幅度签名动效（发送、复制、收藏、搜索、设置、新建、删除、麦克风、刷新、锁/眼睛、星芒等核心触点），参考 MIT 的 Phosphor 动效配方并适配 Motion 15，不自动循环、遵守 reduced-motion 与 44px 命中区。

---

## 9. 技术资料索引

- shadcn/ui 文档：<https://ui.shadcn.com/docs>
- shadcn/ui 主题与 Vite 安装：<https://ui.shadcn.com/docs/theming>、<https://ui.shadcn.com/docs/installation/vite>
- shadcn/ui Base UI 默认（2026-07）：<https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default>
- shadcn/ui Typeset：<https://ui.shadcn.com/docs/typeset>
- Base UI：<https://base-ui.com/react/overview/quick-start>、<https://base-ui.com/react/overview/accessibility>
- Fontsource 变量宋体：<https://www.npmjs.com/package/@fontsource-variable/noto-serif-sc>

---

*附：本次审计的实机截图与自动指标保存在本地临时目录，未提交到仓库；实施时由 `scripts/audit-ui.mjs` 重新生成并纳入验收报告。*
