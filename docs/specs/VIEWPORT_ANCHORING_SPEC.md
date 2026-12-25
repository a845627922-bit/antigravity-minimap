# 智能视口对齐与到达平息规范契约 (Viewport Anchoring & Arrival Guard RFC)

本文档确立 Antigravity Minimap 客户端视口智能锚定、跨会话到达平息守护、流式输出防滚底与折叠历史并发按需展开的代数模型与状态机规范。

---

## 1. 业务目标与不变法则 (Context & Invariants)

* **领域核心目标**：在宿主长列表虚拟化与异步自动滚底（autoscroll）机制下，提供跨会话切换直达末轮提问头部、左侧缩略刻度一键直达与人工干预毫秒级释放的确定性控制。
* **物理与业务不变量 (Invariants)**：
  1. **悬停纯读 0 位移铁律**：鼠标悬停左侧刻度列、滑动鱼眼波纹与浏览单轮磨砂预览卡片期间，主视口位移严格恒为 $0\text{px}$（`viewportScrollDelta === 0`），严禁触发模拟点击或调用 `scrollIntoView()`（长轨道跟随仅允许直接调整轨道自身的 `handle.scrollTop`）；
  2. **到达守护有界收敛**：跨会话切换的到达纠偏守护必须在首次对齐后的 $1800\text{ms}$ 窗口内平息退出，整体守护硬超时上限为 $4500\text{ms}$，严禁永久常驻争用主线程；
  3. **人工交互即刻让权**：一旦捕获真实用户的滚轮（`wheel`）、触摸（`touchstart`）或导航按键（顶层单次具名监听 `keydown`），视口控制权必须在 1 帧（$\le 16\text{ms}$）内全量释放；
  4. **指纹比对与并发序号锁**：仅在末尾卡片提问文本指纹发生实质改变时判定为新提问；连续点击不同折叠轮次时由递增序号 `activeJumpSeq` 立即取消旧展开循环，杜绝竞态与加载态卡死。

---

## 2. 代数计算模型 (Mathematical Grounding)

### 2.1 元素视口顶部零贴合目标滚动高度
为保证目标提问卡片精确对齐至聊天视口起始阅读位置，目标滚动高度定义如下：

$$\text{TargetScrollTop} = \text{clamp}\Big(\text{Viewport}.\text{scrollTop} + (\text{ElementRect}.\text{top} - \text{ViewportRect}.\text{top}),\; 0,\; \text{MaxScroll}\Big)$$

* **偏移容差阈值**：
  $$\Delta_{\text{scroll}} = |\text{Viewport}.\text{scrollTop} - \text{TargetScrollTop}| > 5\text{px}$$
  当且仅当视口偏离大于 $5\text{px}$ 时执行纠正，消除次像素（Sub-pixel）抖动。

### 2.2 到达平息与超时时限公式
* **平息稳态窗口**：
  $$t_{\text{current}} - t_{\text{first\_aligned}} > 1800\text{ms}$$
* **绝对超时熔断上限**：
  $$t_{\text{current}} - t_{\text{session\_arrival\_start}} > 4500\text{ms}$$

---

## 3. 视口控制核心状态机 (State Machine Matrix)

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> PENDING_SWITCH: sidebar_click (登记 targetConvId)
    PENDING_SWITCH --> ALIGNING_GUARD: conv_matched (activeConvId === targetConvId 且卡片挂载)
    PENDING_SWITCH --> IDLE: timeout_4500ms
    ALIGNING_GUARD --> SETTLED: elapsed_1800ms (平息收敛)
    SETTLED --> IDLE: 正常浏览态
    ALIGNING_GUARD --> USER_RELEASED: wheel / touchstart / keydown (人工介入)
    IDLE --> NAVIGATING_EXPAND: tick_or_card_click (递增 activeJumpSeq)
    NAVIGATING_EXPAND --> NAVIGATING_EXPAND: new_click (取消旧 seq，启动新 seq)
    NAVIGATING_EXPAND --> IDLE: target_card_aligned (定位完成并清 loading)
    IDLE --> STREAM_LOCKED: new_prompt_sent (末尾指纹实质变化)
    STREAM_LOCKED --> IDLE: stream_finished / wheel
```

| 当前状态 | 触发事件 | 守卫断言条件 (Guard) | 目标状态 | 副作用动作 (Action) |
| :--- | :--- | :--- | :--- | :--- |
| `IDLE` | `sidebar_click` | 目标行有效且包含会话标识 | `PENDING_SWITCH` | 记录 `targetArrivalConvId`，重置对齐时钟，启动守护 RAF 循环 |
| `PENDING_SWITCH` | `raf_tick` / `observer` | `activeConvId === targetArrivalConvId` 且 `userCards.length > 0` | `ALIGNING_GUARD` | 计算末轮卡片目标位置并执行纠正；记录 `firstAlignedTime = now` |
| `PENDING_SWITCH` | `raf_tick` | `now - sessionArrivalStartTime > 4500ms` | `IDLE` | 判定超时，强制退出到达守护 |
| `ALIGNING_GUARD` | `raf_tick` / `scroll` | `now - firstAlignedTime > 1800ms` 且无持续偏离 | `SETTLED` | 退出到达守护，取消 RAF，完全交还宿主控制权 |
| `ALIGNING_GUARD` | `scroll` | `diff > 5px` 且未捕获人工滚动 | `ALIGNING_GUARD` | 抵消宿主异步延迟 autoscroll，重置 `viewport.scrollTop = finalTop` |
| `ANY` | `wheel` / `touchstart` / `keydown` | 捕获物理人工滚动事件 | `USER_RELEASED` | 置 `userInteractedWithScroll = true`，立刻取消 RAF 并释放锁定 |
| `IDLE` | `tick_or_card_click` | 点击折叠状态冷轮次 | `NAVIGATING_EXPAND` | 递增 `activeJumpSeq`，标记 `isNavigatingTurn = true`，为对应 `.agy-tick-row` 与 `.agy-codex-reply` 挂载 `.is-loading` 并启动按需展开轮询 |
| `NAVIGATING_EXPAND` | `poll_tick` | 目标卡片已挂载且 `myJumpSeq === activeJumpSeq` | `IDLE` | 平滑滚动至目标卡片，`finally` 清除刻度与卡片加载态并延时释放导航态 |

---

## 4. 故障恢复与边界降级 (Fault Recovery Matrix)

| 异常破坏场景 | 侦测机制 (Detection) | 强制处置行为 (Action) | 最终一致性保证 (Consistency) |
| :--- | :--- | :--- | :--- |
| **宿主 React 异步滚底反咬** | 切换后 500~1500ms 视口偏离末轮头部 $> 5\text{px}$ | 在 $1800\text{ms}$ 平息窗口内通过 RAF 纠正对齐 | 最终稳定在末轮卡片起始行 |
| **会话切换旧卡片 DOM 延迟卸载** | `activeConvId !== targetArrivalConvId` | 阻断卡片对齐计算，持续等待活跃容器完成切换 | 杜绝基于上一会话旧卡片误算坐标 |
| **历史加载按钮处于 React 禁用态** | `loadBtn.disabled === true` | 以 $60\text{ms}$ 步长自适应轮询，最长等待 $1200\text{ms}$ 解除 | 避免 `while` 循环早退导致展开假死 |
| **用户连续快速点击多个折叠刻度** | `myJumpSeq !== activeJumpSeq` | 立即终止旧展开循环并在 `finally` 释放旧加载态 | 仅执行最后一次点击目标，零并发错乱 |
| **多轮重复简短提问（如多个“继续”）** | 倒序单调匹配（`scanTurns`） | 从最新 DOM 卡片向前回溯收紧候选节点上界 | 最新卡片精准绑定最新轮次，不误绑旧折叠轮 |

---

## 5. 机械化断言与测试防线 (Verification Contract)

* **关联自动化测试套件**：[`sidecars/engine/test_e2e.mjs`](../../sidecars/engine/test_e2e.mjs)
* **硬性物理断言对**：
  1. `viewportScrollDelta === 0`：悬停鱼眼展开与单轮磨砂卡片展示期间主视口绝对静止；
  2. `arrivalAnchorVerified === true`：跨会话切换后视口对齐末轮卡片头部；
  3. `noBottomRebound === true`：点击非末轮刻度跳转后观察窗口内不回弹至末轮；
  4. `noStuckLoading === true`：折叠轮次展开结束后 `.agy-tick-row.is-loading` 彻底清理。
