# Antigravity Minimap

**Codex-style minimalist conversation minimap for Google Antigravity Desktop.**  
**专为 Google Antigravity 桌面端打造的 Codex 风格极简对话缩略导航插件。**

> Retracted to a whisper-quiet column of 6px ticks in the left gutter when idle; expands into a liquid Gaussian fisheye wave on hover with a single-turn frosted preview card (your prompt + AI reply summary + local bookmark) and instant click-to-jump.

---

## ✨ Highlights / 核心特性

- **Zero-Clutter Idle State / 平时完全收回**：不悬停时缩成聊天区左侧一排 `6px` 细横线（静默热区仅 `20px` 宽，不挡正文），清晰标记当前阅读楼层与已收藏书签。
- **Liquid Gaussian Fisheye / 连续高斯鱼眼动效**：监听连续 `pointermove` + `requestAnimationFrame`（读写分离零强制回流），支持 70~300+ 轮超长对话自由滚动与斜向防穿靶宽容，零阶梯卡顿。
- **Prompt + AI Reply Preview / 同时预览提问与 AI 回复**：自动解析本地 `transcript.jsonl`（兼容撤回/重试分支剪枝），悬浮卡片单行显示提问标题 + 三行 AI 回复纯净摘要（自动剥离 Markdown 符号），窄屏右侧分屏自动收窄或左翻防裁切。
- **Local Bookmarks / 重要楼层书签**：卡片右上角一键收藏关键轮次（`localStorage` 内存缓存持久化，清空自动回收空键），当前楼层与已书签状态双重区分。
- **Adaptive Light & Dark Theme / 深浅主题实时自适应**：自动识别宿主主题属性、`oklch`/`color(srgb)`/空间语法颜色与系统浅深切换，实时同步磨砂卡片与刻度对比度。
- **Zero Dependencies & Strict Local Security / 零依赖纯本地安全**：无需 `npm install` 或 `pip install`，运行时零外网请求；严格校验 Antigravity 宿主工作台页与会话 ID，绝不注入第三方网页或本地开发预览页。

---

## 📸 Visual Flow / 交互预览

- **Idle（静默态）**：聊天视口左侧边缘呈现细长刻度列，当前所在轮次高亮显示，已收藏轮次以琥珀色标记。
- **Hover（悬停展开）**：光标靠近刻度列即展开连续高斯鱼眼波纹，并在侧方浮出单轮磨砂卡片（提问标题 + 3 行 AI 回复摘要 + 书签开关），主视口保持 `0px` 位移。
- **Click（一键直达）**：点击刻度或卡片即可平滑跳转；命中被宿主虚拟折叠的早期历史时自动按需展开并精准锚定。

<p align="center">
  <img src="assets/preview.jpg" alt="Antigravity Minimap Hover Preview" width="600" />
</p>

---

## 🖥️ Platform & Theme Matrix / 平台与主题验证状态

| Platform / Theme | Status | Notes |
| :--- | :---: | :--- |
| **macOS + Dark Mode** | ✅ Verified | 实机完整验证（流畅滑动、跳转、书签） |
| **Light Mode** | 🧪 Code-ready | 已实现宿主主题标记、`oklch`/`rgb` 亮度探测与动态切换监听，欢迎反馈 |
| **Windows / Linux** | 🧪 Code-ready | 跨平台共享 CDP 引导脚本已通过 Windows / Linux / macOS CI 单元测试，欢迎实机反馈 Issue |

---

## 🚀 Quick Start / 快速开始

### 1. Git Clone & Install (Recommended / 推荐本地源码安装)

```bash
git clone https://github.com/a845627922-bit/antigravity-minimap.git
cd antigravity-minimap
python3 manage.py install
```

### 2. One-Line Install / 一键在线安装

* **macOS / Linux**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/a845627922-bit/antigravity-minimap/main/install.py | python3
  ```
* **Windows (PowerShell)**:
  ```powershell
  irm https://raw.githubusercontent.com/a845627922-bit/antigravity-minimap/main/install.py | python
  ```

安装完成后，**彻底退出并重新打开 Antigravity**（macOS 请通过生成的 `/Applications/Antigravity Launcher.app` 或 `~/Applications/Antigravity Launcher.app` 启动）。

### 3. Clean Uninstall / 纯净卸载（零残留）

```bash
python3 ~/.gemini/config/plugins/antigravity-minimap/manage.py uninstall
```

或使用平台卸载脚本：
- **macOS / Linux**: `bash ~/.gemini/config/plugins/antigravity-minimap/uninstall.sh`
- **Windows (PowerShell)**: `powershell -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\antigravity-minimap\uninstall.ps1"`

---

## 🔒 Security, Local CDP & Persistence Disclosure / 安全机制与系统持久化透明说明

为在不篡改原版 `Antigravity.app` 签名与 `app.asar` 的前提下开启本机调试信道，安装脚本会通过 `compat/cdp_bootstrap.py` 配置跨平台共享 CDP 引导，具体写入位置与还原机制透明说明如下：

- **本地回环动态端口**：仅传入 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`，由操作系统分配随机高端口并严格仅监听本机回环地址，不对外网或局域网暴露；Sidecar 引擎严格校验页面回环主机名与 Antigravity 工作台 DOM 指纹，**绝不会**向第三方网页或本地开发预览页（如 `localhost:3000`）注入脚本或暴露对话数据。
- **共享引用计数底座**：CDP 引导目录（`~/.gemini/antigravity/cdp-bootstrap/`）与 macOS 标识（`com.moumouye.antigravity-cdp` / `com.moumouye.antigravity-cdp-launcher`）故意保留与上游 `moumouye` 系列插件兼容的公共命名空间，通过 `consumers.json` 引用计数共享同一套引导；本插件的安装目录与 `config.json` 注册键独立使用 `antigravity-minimap`，不会删除或覆盖原版 `antigravity-timeline` 文件，**但启用本插件前请先禁用原版 `antigravity-timeline`，避免同页注入冲突**。
- **macOS 持久化项**：写入登录自启代理 `~/Library/LaunchAgents/com.moumouye.antigravity-cdp.plist`，并在 `/Applications/Antigravity Launcher.app`（无写权限时回退至 `~/Applications/Antigravity Launcher.app`）生成无侵入启动器。
- **Windows 持久化项**：向桌面/开始菜单/任务栏中的 `Antigravity.lnk` 快捷方式追加上述回环 CDP 参数（原始参数完整备份在 `windows-shortcuts.json`），并在注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 写入登录自检键 `AntigravityCdpGuard`。
- **Linux 持久化项**：在 `~/.local/share/applications/` 生成带回环 CDP 参数的用户级 `.desktop` 启动入口（备份原文件内容）。
- **卸载自动还原**：执行卸载时会自动从 `consumers.json` 注销 `antigravity-minimap`；当不再存在其他依赖该共享 CDP 底座的插件时，自动卸载并删除 macOS `LaunchAgent` 与 `Antigravity Launcher.app`、恢复 Windows 快捷方式原始参数并删除 `Run` 注册表项、还原 Linux `.desktop` 文件。

---

## 🧪 Running Tests / 运行测试

```bash
# Offline syntax checks + transcript/engine security tests + Python bootstrap tests
python3 manage.py test --unit-only

# Transcript & engine security unit tests only
node tests/test_transcript.mjs

# Live E2E verification (requires running Antigravity with loopback CDP enabled)
python3 manage.py test
```

---

## 🙏 Credits & License / 致谢与协议

- Built on top of the non-invasive CDP launcher, transcript parser, and viewport anchoring engine from [moumouye/antigravity-timeline](https://github.com/moumouye/antigravity-timeline) (MIT License).
- Released under the [MIT License](LICENSE).
