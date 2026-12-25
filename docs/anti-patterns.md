# ③ 否决与避坑档案 (Anti-Patterns & Dead Ends)

本文档记录系统演进中经过实测否决的技术方案与反模式（Anti-Patterns），禁止在后续开发演进中重新引入。

---

## 避坑总览表

| 否决方案编号 | 方案名称 | 致命缺陷现象 | 真实技术根因 | 唯一合法解决方案 |
| :--- | :--- | :--- | :--- | :--- |
| **AP-01** | **纯前端 DOM 刮取** | 长对话缩略导航残缺，只能看到最后 2~3 轮。 | 宿主原生实现了虚拟化列表与顶部消息冷折叠，早期历史根本不在前端 DOM 树上。 | **底层直通**：由 Sidecar 读取底层 `transcript.jsonl`，获得 100% 完整会话与 AI 回复摘要。 |
| **AP-02** | **悬停/启动时模拟点击展开** | 鼠标一放上去，画面瞬间跳回早期轮次；滚动条剧烈伸缩、正文闪烁。 | 触发宿主全量排版重排算法，强行篡改了宿主内部的视口滚动锚点。 | **冷热解耦**：全量元数据内存直出；悬停 100% 纯读，绝不触发点击或 `scrollIntoView()`。 |
| **AP-03** | **粗粒度固定轮询等待** | 点击早期折叠轮次时，出现明显迟滞与卡顿。 | 固定长延时与宿主实际渲染节奏脱节，多次重试累积等待时间。 | **高频状态侦听**：结合按钮 `aria-label` 与卡片计数短步长轮询，命中即刻跳转。 |
| **AP-04** | **每次渲染粗暴重建刻度 DOM** | 鼠标划过刻度或滚动正文时轨道闪烁、滚动位置重置回顶部。 | 销毁已有 DOM 导致浏览器重新布局（Reflow），丢失轨道状态。 | **特征签名守卫 + 事件委托**：比对 `renderedRailSignature`，无结构变化时仅增量更新类名与属性，单委托点击监听挂在轨道容器上。 |
| **AP-05** | **在会话层启动常驻 Daemon** | 宿主界面出现常驻后台任务旋转卡片，引发视觉干扰。 | 带常驻守护标识的进程会被宿主前端渲染为未完成的阻塞任务。 | **系统托管**：Sidecar 引擎由宿主插件系统底层静默托管（`sidecar.json`）。 |
| **AP-06** | **使用含瞬态 Query 的 URL 作为会话真理** | 视口滚动或参数变动后，轮次从全量骤降回 2~3 轮。 | 宿主滚动会动态修改 query，以此作为 SessionKey 会误清空内存缓存。 | **单一真理 ID**：以正则校验过的 `convId` 作为唯一会话标识；客户端主动请求时 Sidecar 无条件 `force` 全量推送。 |
| **AP-07** | **零防抖悬停与整屏伪元素桥接** | 鼠标快速划过即误弹卡片，移开后无法关闭。 | 无 Hover Intent 防抖且过大透明热区侵占正文交互。 | **意图防抖 + 窄热区 + 看门狗**：90ms 悬停防抖、静默态 `20px` 窄热区、斜向移动宽容，并配合 Click Outside、ESC、Window Blur 与全局指针坐标看门狗。 |
| **AP-08** | **单点绑定局部视口容器与固定死时限守护** | 切换新会话后，多数会话仍被宿主强推到底部。 | SPA 切换销毁旧视口 DOM 导致局部监听脱管；固定死延时在长会话加载慢时提前超时。 | **Body 级生命周期感应与动态就绪收敛**：全局 `document.body` 级 Observer 穿透接管新视口 + `1800ms` 平息收敛守护。 |
| **AP-09** | **会话 ID 探测单纯依赖 URL pathname** | 侧边栏切换会话时插件失感。 | Electron 宿主内存路由下 `pathname` 常恒为 `"/"`。 | **多源级联探测**：以 `[data-cascade-id]`（视图容器与侧边栏选中行）为首要来源，路径正则兜底。 |
| **AP-10** | **凭挂载卡片总数判定新提问 & 主动跳转未解绑锁定** | 展开折叠历史被误判成新提问拽回末轮，或处于末轮点早期轮次无效。 | 展开顶部历史同样令 `userCards.length` 变大；未解除 `sessionArrivalPending` / `streamLockActive`。 | **末尾卡片指纹比对 + 主动导航全量解绑 + 胶囊剥离**：仅末尾内容实质变化触发新提问锁定；点击跳转即刻置 `isNavigatingTurn = true`。 |
| **AP-11** | **耦合排版工具类名与空会话状态机漏判** | 宿主 `pt-4` 改为 `pt-6` 后定位瘫痪；新建对话仍残留上一会话刻度。 | 选择器硬编码耦合布局类名；空 `convId` 漏掉状态重置。 | **语义选择器嵌套去重 + 空会话全量重置**：`getUserCards` 联合 `data-testid` 与特征类去重；空会话推流 `[]` 并给轨道挂 `.is-empty`。 |
| **AP-12** | **全文档盲查加载按钮 & 假死早退** | 折叠轮次点击后加载按钮短暂 `disabled` 即中断卡死。 | 全局扫描误命中侧栏按钮；遇到 `disabled` 直接 `break`。 | **视口作用域收敛 + 繁忙态轮询 + 并发序号锁**：限定 `getViewport()` 内检索，容忍 `disabled` 最多 `1200ms`，以 `activeJumpSeq` 防连点竞态并在 `finally` 清理加载态。 |
| **AP-13** | **自顶向下顺序追加解析 transcript.jsonl** | 撤回（Undo/Rewind）重发后出现重复幽灵轮次且新轮次无法定位。 | `transcript.jsonl` 为 append-only 日志，撤回时追加较小/相等 `step_index` 的新事件。 | **非系统事件 `step_index` 回滚感知出栈剪枝 + 精确匹配优先**。 |
| **AP-14** | **用 `url.includes('localhost')` 宽松匹配 CDP 目标页** | 误注入 `https://evil.com/?localhost` 或用户本地预览页（`http://localhost:3000`），暴露私密对话。 | 子串匹配无法区分域名、查询串与宿主工作台页。 | **严格 `new URL()` 回环校验 + 工作台 DOM 指纹只读探针**：未通过工作台校验绝不注册 CDP 绑定或注入脚本。 |
| **AP-15** | **切会话重复绑定匿名全局事件且清理遗漏** | 长时间切换会话或热重载后内存持续上涨、按键回调倍增、旧闭包无法 GC。 | `setupScrollController` 每次重建 viewport 都向 `window` 挂新匿名 `keydown`，清理函数遗漏旧 viewport 监听、定时器与全局引用。 | **顶层单次具名监听 + 全量解绑清单**：`keydown` 在 `initClient` 仅绑定一次；切换 viewport 先 `detachScrollController`；`__agyTimelineCleanup` 清理全部监听器、定时器、Observer 与全局挂载。 |
| **AP-16** | **可滚 Flex 容器使用 `justify-content: center`** | 70~300+ 轮超长对话时，前半段早期刻度溢出到 `scrollTop < 0` 死区，用户永远滚不到第 1 轮。 | CSS Flexbox 在 `justify-content: center` 下超出容器高度的内容会向主轴负方向溢出，浏览器无法滚动至负坐标。 | **安全居中布局**：容器设 `justify-content: flex-start`，首项 `margin-top: auto`、末项 `margin-bottom: auto`，短列表居中、长列表从第 1 轮到末轮 100% 可滚可达。 |
| **AP-17** | **仅用逗号 `rgba?` 正则 + 低不透明阈值探测主题** | 浅色模式下误判为深色导致白色刻度几乎看不见，或动态切主题无反应。 | 现代 Chromium / Tailwind 广泛使用 `oklch(...)`、`color(srgb ...)` 与空格语法 `rgb(r g b / a)`；`alpha > 0.1` 会被半透明浮层误导；未监听宿主属性和 `prefers-color-scheme` 变更。 | **宿主标记优先 + CSS Color 4 / Canvas 解析 (`alpha >= 0.85`) + 响应式监听**：同步监听 `html`/`body` 属性与 `matchMedia` 变更事件。 |
| **AP-18** | **正向首次匹配重复简短提问（如多轮 `"继续"`）** | 最近发送的 `"继续"` 被错绑到已折叠的旧轮次，点击跳转失准。 | 宿主虚拟列表始终挂载底部最新连续后缀，正向搜索会优先命中排在前面的折叠旧轮次。 | **倒序单调绑定**：`scanTurns` 从最新 DOM 卡片向前回溯单调收紧上界匹配，优先绑定最新轮次并严格保持时间顺序。 |

---

## 深度剖析（关键防线摘录）

### AP-14：为什么不能只靠 URL 判断 CDP 注入目标？
Electron 桌面客户端运行期间可能同时打开内嵌浏览器预览或本地开发服务器页面（如 `http://localhost:3000`）。即便改用 `new URL()` 严格校验回环主机，仍无法仅凭主机名区分“Antigravity 工作台窗口”与“用户自己的本地 Web 服务”。
因此必须在调用 `Runtime.addBinding` 和注入 `panel.js` 之前，先执行一次只读 `Runtime.evaluate` 探针，校验目标 DOM 具备 Antigravity 宿主工作台语义标识（如 `[data-testid="conversation-view"]`、`[data-testid="conversation-row-sidebar"]`、`[data-testid="autoscroll-viewport"]`），未命中立即关闭连接且绝不暴露任何绑定接口。

### AP-16：为什么长列表 Flex 居中会导致顶部刻度不可达？
当 `#agy-timeline-handle` 同时设置 `display: flex; flex-direction: column; justify-content: center; max-height: 68vh; overflow-y: auto` 且内部存在 150 个刻度行时，总高度远超 `68vh`。在 Flexbox 布局中，`justify-content: center` 会把超出部分均分向顶部和底部溢出，顶部溢出部分位于负滚动坐标，原生滚动条无法上滚触达。
改为 `justify-content: flex-start` 并在 `.agy-tick-row:first-child` 设置 `margin-top: auto`、`.agy-tick-row:last-child` 设置 `margin-bottom: auto` 后：内容不足一屏时自动上下平分居中；内容超出一屏时 Flexbox 规范自动将 `auto` margin 归零，第 1 轮精准贴顶 `scrollTop = 0`，所有 300+ 轮均完整可达。

### AP-18：为什么重复简短提问必须采用倒序单调匹配？
用户在长会话中常连续多次发送 `"继续"`、`"好"`、`"改一下"`。在 Antigravity 虚拟化列表中，DOM 挂载的始终是会话末尾连续的若干轮，较早的 `"继续"` 处于折叠未挂载状态。若从索引 `0` 正向查找首个文本匹配的节点，DOM 中最新的 `"继续"` 卡片会被错绑给早已折叠的第 2 轮，而最新轮次反而变成假折叠态。
采用倒序单调遍历（从最后一张 DOM 卡片向前，依次收紧候选节点上界 `upperBound`），可以天然贴合虚拟列表后缀挂载特性，确保重复提问精准落位到真实轮次。
