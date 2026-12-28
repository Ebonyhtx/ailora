# Ailora 浏览器伴侣（Chrome / Edge MV3 扩展 v2.0.0）

在 Chrome 侧栏直接与 Ailora 对话，并让 Ailora 通过 Chrome 原生调试协议（CDP 1.3）实时协助你查看、滚动、搜索与操作当前网页（需 Chrome / Edge `>= 116`；旧版 `v1.x` 用户请重新加载已解压扩展）。

## 安装步骤

1. 在 Ailora 顶栏进入 **浏览 → 本机 Chrome**，点击下载扩展压缩包并解压（压缩包内已自动写入当前服务端地址 `server-defaults.json`，也可直接使用仓库内的 `extensions/ailora-browser/`）。
2. 在 Chrome / Edge 打开 `chrome://extensions`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 并选择解压后的文件夹。
3. 点击浏览器右上角的 Ailora 头像图标（或按 `Alt+Shift+A`）打开侧栏，点击 **一键连接 Ailora**（如需手动配对，可展开「手动填写连接地址或配对码」）。

## 安全边界

- 声明权限为 `debugger`、`tabGroups`、`scripting`、`tabs`、`storage`、`sidePanel`、`alarms` 与 `http(s)://*/*`；仅在协同操作时临时附着 CDP（显示浏览器顶部调试条），空闲 30 秒后自动分离，并将协同标签页归入 `Ailora` 标签组以便一眼辨识。
- 严格排除内网/私有地址与 Ailora 自身页面；不导出浏览器 Cookie、登录态或密码，涉及付款、删除与外发信息时仍会停下来请你确认。
- 本机标签操作只发生在你的 Chrome 窗口与侧栏内，不会把画面重复镜像到云端「浏览」画布；随时可在侧栏输入框上方将「协同浏览」切换为「仅对话」，或点「停止」立刻结束当前网页操作。
