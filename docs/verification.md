# ④ 质量工程与验收准则 (Quality Standards & Invariant Gate)

本文档确立 Antigravity Minimap 的自动化测试哲学、不可违背的四大物理不变量、分层裁决经济学与验收门禁。

所有代码变更提交前，**必须本地运行并通过自动化测试门禁（退出码 0）**。

---

## 1. 测试分层与经济学裁决准则 (Testing Layering & Pragmatic Economics)

```mermaid
flowchart TD
    subgraph TestingTrophy ["🏆 分层裁决模型 (The Pragmatic Testing Model)"]
        L1["<b>① 核心物理红线与视口端到端 (E2E Smoke / 20%)</b><br/>• 范围：左侧刻度悬停 0 位移、Hover Intent 防误弹、书签持久化、非末轮跳转 0 回弹<br/>• 手段：CDP 直连真实 Electron 工作台黑盒验证"]
        L2["<b>② 跨系统安全集成与契约单测 (Integration / 50%)</b><br/>• 范围：回环 URL 校验、convId 防路径穿越、Zip Slip 与损坏 config.json 保护、跨平台共享 CDP 引导<br/>• 手段：Node + Python 离线自动化单测，CI 三平台强制运行"]
        L3["<b>③ 纯算法与文本清洗单测 (Unit / 30%)</b><br/>• 范围：撤回分支剪枝、AI 回复 Markdown 清洗、流式 SHA-1 签名、载荷截断、双语字典<br/>• 手段：毫秒级纯函数白盒单测"]
        L4["<b>🚫 纯视觉与微调：不写脆弱样式快照 (0%)</b><br/>• 范围：阴影透明度、细微字重与圆角微调"]
    end
```

---

## 2. 唯一指定测试门禁 (Execution Command)

```bash
# 完整验收门禁（语法校验 + 离线安全/解析/引导单测 + 实机 Electron E2E）
python3 manage.py test

# 离线全量门禁（GitHub Actions Windows/Linux/macOS CI 强制执行，无需运行 Antigravity）
python3 manage.py test --unit-only
```

`manage.py test --unit-only` 自动串联执行：
1. `node --check` 校验 `main.mjs`、`transcript.mjs`、`test_e2e.mjs`、`client/panel.js`、`client/i18n.js` 语法；
2. `node tests/test_transcript.mjs` 运行日志解析、撤回剪枝、安全目标页过滤、防路径穿越、stat 缓存、流式签名与双语词典单测；
3. `python3 -m unittest discover -s tests -v` 运行跨平台共享 CDP 引导、Zip Slip 拦截、超时参数、损坏 `config.json` 保护与 macOS 端口校验脚本语法检查。

---

## 3. 四大核心质量准则与不可违背的物理不变量 (The 4 Quality Invariants)

1. **真实运行时保真准则 (Live Runtime Fidelity)**：E2E 必须依托动态调试端口（`DevToolsActivePort`）经回环校验与工作台 DOM 探针直连真实 Electron 桌面实例。
2. **时序稳态与无回弹准则 (Temporal Stability & Anti-Rebound)**：
   - 悬停刻度列、展开高斯鱼眼波纹、预览卡片与点击书签期间，主视口位移严格恒为 `0 像素`（`viewportScrollDelta === 0`）；
   - 点击非末轮刻度跳转后，在 $350\text{ms} \sim 420\text{ms}$ 观察窗口内视口不得被后台钩子拽回底部；
   - 会话切换到达守护须在 $1800\text{ms}$ 内平息退出。
3. **对抗性与破坏性韧性准则 (Chaos & Disruption Resilience)**：
   - 高速划过（`< 40ms`）必须被 Hover Intent 拦截，杜绝误弹卡片；
   - 预览卡片横向坐标必须完全落在视口内（不溢出右屏裁切书签按钮）；
   - 连续两次热注入必须通过 `__agyTimelineCleanup()` 完整卸载旧实例，确保单实例零重复挂载。
4. **避坑档案代码级活体锁定 (Anti-Regression Living Lock)**：严格对应 [`docs/anti-patterns.md`](anti-patterns.md) 的 AP-01 至 AP-18，任何已修复缺陷须伴随反向测试断言。

---

## 4. 端到端六大校验环节 (`sidecars/engine/test_e2e.mjs`)

| 校验环节 | 验证对象 | 硬性断言指标 (Hard Assertions) | 判定通过标准 |
| :--- | :--- | :--- | :--- |
| **[1/6] 源码装配** | `client/` 注入资产 | `styles.css` + `i18n.js` + `panel.js` 装配无异常 | 成功装配自执行脚本 |
| **[2/6] 端口与工作台校验** | 回环 CDP 通道 | `isCandidatePageTarget` + 工作台 DOM 探针 | 仅接入真实 Antigravity 工作台窗口 |
| **[3/6] 热注入与幂等重载** | 渲染进程上下文 | 连续两次注入 `exceptionDetails` 为空，单实例校验 | `styles === 1 && handles <= 1 && menus <= 1` |
| **[4/6] Minimap 悬停静止与防误弹** | 左侧刻度列 & 预览卡片 | 1. `fastPassBlocked === true`<br>2. `tickCount === turns.length`<br>3. `railExpanded && menuVisible && hasTitle && hasReplyNode && hasBookmarkBtn`<br>4. `fitsViewportX === true`<br>5. `viewportScrollDelta === 0` | 高速划过不误弹；正常悬停呈现单轮磨砂卡片且不溢出视口，主视口 0 位移 |
| **[5/6] 书签持久化与自然跳转** | 书签交互 & 刻度点击 | 1. `bookmarkToggledAndPersisted === true`<br>2. `tickClicked === true`<br>3. `noHighlightPollution === true` | 书签双向同步刻度与 `localStorage` 并还原现场；点击无旧高亮污染 |
| **[6/6] 回归门禁** | 稳态、空会话与撤回剪枝 | 1. `cleanTextExtracted === true`<br>2. `noBottomRebound === true`<br>3. `emptySessionGuarded === true`<br>4. `arrivalAnchorVerified === true`<br>5. `noStuckLoading === true`<br>6. `rollbackGuardVerified === true` | 胶囊剥离纯净、非末轮跳转无回弹、空会话轨道隐身且悬停静默、到达守护对齐、无卡死加载态、撤回日志剪枝成立 |
