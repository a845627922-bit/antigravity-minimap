# ① 边界与红线 (Boundaries & Constraints)

本文档定义 Antigravity Minimap 插件的系统架构边界、安全隔离红线、模块职责与不可逾越的物理约束。

---

## 1. 核心架构红线 (Non-negotiable Constraints)

1. **主视口绝对静止红线 (Zero Scroll Displacement)**：
   * 鼠标悬停左侧刻度列、展开高斯鱼眼波纹、查看单轮磨砂预览卡片与切换书签，属于 **100% 纯读操作**；
   * 悬停交互期间，主视口位移严格恒定为 `0 像素`（`viewportScrollDelta === 0`），绝对禁止触发任何导致宿主重新计算滚动高度的模拟点击或 `scrollIntoView()`。
2. **沙箱隔离与目标页安全红线 (Strict Workbench Target & Path Isolation)**：
   * 页面注入层（`client/`）运行在 Chromium 渲染进程沙箱中，**严禁直接调用 `fetch("file://...")`**；所有本地日志访问必须由后台 Node.js Sidecar 引擎完成；
   * Sidecar 在注入脚本或注册 CDP 绑定前，必须同时通过 **严格 `new URL()` 回环主机校验**（`127.0.0.1` / `localhost` / `[::1]`）与 **Antigravity 宿主工作台 DOM 指纹只读探针**，严禁向第三方网页或本地开发预览页（如 `localhost:3000`）注入或暴露对话数据；
   * Sidecar 与日志读取器入口强制校验会话 ID（`/^[a-f0-9-]{1,128}$/i`）并检验解析路径落在 `brain` 目录内，彻底阻断路径穿越；渲染端不再拥有任何写盘 CDP 绑定（已移除废弃的 `__agyTimelineSavePrefs`）。
3. **冷热数据解耦红线 (Cold Metadata Decoupling)**：
   * 左侧刻度列与悬浮预览卡片消费内存中经截断精简的轻量元数据（提问摘要 + AI 回复纯净摘要），严禁为了显示缩略图而强行将早期节点展开挂载进宿主 DOM；
   * 仅当用户**显式单击某一轮折叠刻度或预览卡片**时，才允许按需触发宿主展开该轮次并平滑定位。
4. **后台守护托管与安全卸载红线 (Host Daemon Ownership & Safe Process Control)**：
   * 插件后台引擎由 Antigravity 宿主插件系统在系统底层静默托管（`sidecar.json`），严禁在会话任务层挂起常驻守护进程；
   * 生命周期脚本仅允许精确匹配属于 `antigravity-minimap` 目录的 `node` 进程，严禁宽泛 `pkill` 或查杀 Antigravity 宿主进程；当 `config.json` 存在但解析失败时，必须立即中止并报错提示用户检查/备份，严禁静默覆写清空。

---

## 2. 模块职责与技术栈边界 (Module Responsibilities)

| 模块层级 | 物理位置 | 技术栈 | 职责与架构规范 |
| :--- | :--- | :--- | :--- |
| **宿主层 (Host)** | Antigravity 桌面端 | Electron / React | 宿主原生黑盒，严禁修改客户端二进制、重签名或篡改 `app.asar`；通过共享外部 CDP 引导模块（[`compat/cdp_bootstrap.py`](../compat/cdp_bootstrap.py)）以引用计数方式无侵入开启 `127.0.0.1` 回环动态端口。 |
| **引擎层 (Sidecar)** | `sidecars/engine/main.mjs`<br>`sidecars/engine/transcript.mjs` | Node.js 原生 ES Module | 负责校验回环工作台页、基于 `stat` 缓存解析底层会话日志（含提问与 AI 回复 Markdown 清洗）并执行 CDP 单向推送。零外部依赖，带 `tick()` 重入锁与 SHA-1 完整内容指纹。 |
| **注入层 (Client)** | `sidecars/engine/client/` | 原生 JS / CSS | 运行在渲染窗口内部，负责左侧高斯鱼眼刻度列、单轮磨砂预览卡片、本地书签内存缓存、深浅主题动态自适应、窄屏防裁切布局与智能视口锚定；严格零事件/闭包泄漏。 |
| **测试门禁 (Testing)** | `tests/`<br>`sidecars/engine/test_e2e.mjs` | Node.js / Python unittest / CDP | 离线单测覆盖日志解析、安全边界、Zip Slip 与跨平台引导；端到端测试直连 Electron 真实工作台验证物理不变量。 |
| **生命周期管理 (CLI)** | `manage.py`<br>`install.py`<br>`uninstall.sh` / `.ps1` | Python 3 标准库 / Shell / PowerShell | 插件安装、安全解压、配置注册、精确启停与共享 CDP 引用计数卸载。零外部包依赖。 |
