# 系统总架构指南 (System Master Architecture)

本项目（**Antigravity Minimap**）为 Antigravity 桌面客户端提供非侵入式的 Codex 风格对话缩略导航与智能视口控制能力。
依托 Antigravity 原生 Sidecar 运行机制与 Chrome DevTools Protocol (CDP) 本地回环调试信道，实现聊天区左侧极简刻度列、悬停连续高斯鱼眼波纹、单轮磨砂预览卡片（提问标题 + AI 回复纯净摘要 + 本地书签）、冷数据按需挂载平滑定位与智能视口防滚屏锁定。

---

## 1. 意图-文档路由索引表 (Documentation Sitemap)

> [!IMPORTANT]
> **新会话启动防失忆协议**：新会话开启时，智能体根据用户改动意图，对照下表定位责任表面与对应业务契约，严禁脱离文档盲目推测修改。

| 变动诉求 / 业务意图 | 责任物理目录 / 表面 | 唯一受信任业务契约 (Spec) | 严禁触碰的物理红线 (Invariants) |
| :--- | :--- | :--- | :--- |
| **视口跳转算法、平滑对齐、到达守护或轨道/卡片布局** | `sidecars/engine/client/panel.js`<br>`sidecars/engine/client/styles.css` | [`docs/specs/VIEWPORT_ANCHORING_SPEC.md`](docs/specs/VIEWPORT_ANCHORING_SPEC.md) | 悬停主视口位移严格恒等于 0px；严禁在悬停时模拟点击展开历史消息；严禁泄漏全局事件监听 |
| **会话日志监听、推送管道与 CDP 信道安全** | `sidecars/engine/main.mjs`<br>`sidecars/engine/transcript.mjs` | [`docs/contracts.md`](docs/contracts.md) | 单向数据流管道；仅注入验证通过的回环 Antigravity 工作台页；严格校验 `convId` 防路径穿越 |
| **插件安装部署、共享 CDP 引导与生命周期** | `manage.py`<br>`install.py`<br>`compat/cdp_bootstrap.py` | [`docs/boundaries.md`](docs/boundaries.md) | 严禁篡改宿主应用包与 `app.asar`；严禁损坏 `config.json` 时覆写清空；严禁误杀非本插件进程 |
| **质量工程、自动化断言与时序稳态测试** | `sidecars/engine/test_e2e.mjs`<br>`tests/` | [`docs/verification.md`](docs/verification.md) | 端到端断言直连真实 Electron 运行时；离线门禁覆盖安全/解析/跨平台引导全单测 |

---

## 2. 表面隔离与拓扑矩阵 (Multi-Surface Isolation Matrix)

```mermaid
flowchart TD
    Hub["<b>Antigravity Minimap 架构中枢</b>"]

    S1["<b>SURFACE_CLI (生命周期管理端)</b><br/><code>manage.py / install.py / compat/cdp_bootstrap.py</code><br/>插件软链、安全解压、配置注册与共享 CDP 引导"]
    S2["<b>SURFACE_SIDECAR (后台守护引擎)</b><br/><code>sidecars/engine/main.mjs & transcript.mjs</code><br/>工作台校验、stat 缓存解析与回环 CDP 桥接"]
    S3["<b>SURFACE_CLIENT (渲染进程注入端)</b><br/><code>sidecars/engine/client/</code><br/>左侧高斯鱼眼刻度列、单轮磨砂预览卡片与视口控制"]

    Hub --> S1
    Hub --> S2
    Hub --> S3
```

| 表面标识 | 物理目录 | 运行环境与权限沙箱 | 架构设计特性 | 单入口门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **SURFACE_CLI** | `manage.py`<br>`install.py` | Python 3 (标准库) | 独立管理工具，零外部依赖，Zip Slip / 损坏配置强保护 | `python3 manage.py status` |
| **SURFACE_SIDECAR** | `sidecars/engine/` | Node.js 原生 ES Module | 宿主底层守护进程，零第三方依赖，stat 增量缓存直出 | `python3 manage.py test --unit-only` |
| **SURFACE_CLIENT** | `sidecars/engine/client/` | Chromium 渲染上下文 | 动态注入 IIFE，读写分离鱼眼、深浅主题自适应与零泄漏清理 | `python3 manage.py test` |

---

## 3. 四维工程真理库索引 (The 4 Pillars of Architecture)

系统架构知识按四维真理库进行解耦分治，按需检索与渐进式加载：

```mermaid
flowchart TD
    Hub["<b>ARCHITECTURE.md (总架构中枢)</b>"]

    Doc1["<b>① 边界与红线 (Boundaries)</b><br/><code>docs/boundaries.md</code><br/>技术栈边界、沙箱与目标页隔离、主视口 0 位移物理铁律"]
    Doc2["<b>② 契约与流向 (Contracts)</b><br/><code>docs/contracts.md</code><br/>数据管道、只读 CDP IPC 协议、TypeScript 类型契约"]
    Doc3["<b>③ 否决与避坑档案 (Anti-Patterns)</b><br/><code>docs/anti-patterns.md</code><br/>暗知识档案：实测沉淀的 18 大核心反模式及根因"]
    Doc4["<b>④ 质量工程与验收准则 (Verification)</b><br/><code>docs/verification.md</code><br/>四大物理不变量、离线安全单测与真实运行时对抗门禁"]
    Spec1["<b>领域业务规范 (RFC)</b><br/><code>docs/specs/VIEWPORT_ANCHORING_SPEC.md</code><br/>视口对齐代数公式、并发跳转与平息收敛状态机"]

    Hub --> Doc1
    Hub --> Doc2
    Hub --> Doc3
    Hub --> Doc4
    Hub --> Spec1
```

### 1. [① 边界与红线 (docs/boundaries.md)](docs/boundaries.md)
* **适用场景**：涉及模块重构、权限与安全边界划分、技术栈约束或跨环境调用时必读；
* **核心内容**：主视口 0 像素位移铁律、目标页指纹隔离、Chromium 沙箱禁止本地文件直读、后台守护宿主托管原则。

### 2. [② 契约与流向 (docs/contracts.md)](docs/contracts.md)
* **适用场景**：涉及接口变更、数据流向改造、新增通信字段或卡片排版更新时必读；
* **核心内容**：底层 `transcript.jsonl` 单一真实源管道（含 AI 回复摘要提取）、只读 CDP IPC 绑定、TypeScript 接口契约。

### 3. [③ 否决与避坑档案 (docs/anti-patterns.md)](docs/anti-patterns.md)
* **适用场景**：排查定位异常、尝试新优化算法或考虑重构方案时必读；
* **核心内容**：记录纯前端刮取、悬停点击、事件泄漏、长列表 flex 居中溢出、主题探测失效、重复简短提问错绑等 18 大反模式及唯一合法解法。

### 4. [④ 质量工程与验收准则 (docs/verification.md)](docs/verification.md)
* **适用场景**：代码变更提交或发布前必读并全绿通过；
* **核心内容**：单入口测试门禁 `python3 manage.py test`（含 `--unit-only` 离线门禁）、四大不可违背物理不变量与持续演进机制。

### 5. [领域业务硬指标规范 (docs/specs/VIEWPORT_ANCHORING_SPEC.md)](docs/specs/VIEWPORT_ANCHORING_SPEC.md)
* **适用场景**：涉及滚动坐标解算、会话切换到达平息守护、新提问流式输出视口锁定与折叠展开并发控制时必读；
* **核心内容**：视口对齐公式、1800ms 平息收敛时间判定、并发跳转序号锁与二维状态机转移矩阵。
