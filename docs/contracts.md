# ② 契约与流向 (Contracts & Data Pipelines)

本文档定义 Antigravity Minimap 插件的数据流向管道、只读进程间通信（IPC）协议与核心类型契约。

---

## 1. 全局数据流向管道 (Data Flow Architecture)

系统的唯一真实数据源（Single Source of Truth）为宿主本地持久化日志，整体采用**单向数据流管道**架构：

```mermaid
flowchart TB
    subgraph HostFS ["💾 宿主底层持久化 (Source of Truth)"]
        Transcript["~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl<br/>(100% 真实全量对话历史与 AI 回复)"]
        DevToolsPort["DevToolsActivePort<br/>(127.0.0.1 回环动态调试端口)"]
    end

    subgraph SidecarEngine ["⚙️ 引擎服务层 (sidecars/engine/main.mjs & transcript.mjs)"]
        WorkbenchGuard["目标页安全校验<br/>(new URL 回环检验 + 只读工作台 DOM 指纹探针)"]
        Scanner["会话感知与日志解析器<br/>(stat 增量缓存 / 回滚分支剪枝 / AI 回复 Markdown 清洗 / SHA-1 指纹)"]
        CdpHost["CDP WebSocket 桥接客户端<br/>(主帧导航过滤 / 脚本句柄去重 / 载荷截断精简)"]
    end

    subgraph InjectedClient ["🎨 页面注入层 (sidecars/engine/client/panel.js)"]
        Receiver["window.__agyReceiveFullTurns(convId, turns)<br/>(内存全量元数据仓库)"]
        DOMReconcile["DOM 挂载探针 (scanTurns)<br/>(倒序单调精确优先匹配 + 胶囊剥离，区分已挂载与折叠)"]
        ActiveSpy["视口活跃度解算器 (updateActiveNode)<br/>(rAF 节流滚动监听 + 长轨道轻量滚动跟随)"]
        AnchorController["智能提问锚定控制器 (checkAndApplyViewAnchoring)<br/>(会话切换直达末轮头部 / 新提问防下滚锁定 / 并发跳转序号锁)"]
        UIEntry["左侧高斯鱼眼刻度列 & 单轮磨砂预览卡片<br/>(#agy-timeline-handle / #agy-timeline-menu / localStorage 书签)"]
    end

    DevToolsPort -->|校验纯数字端口| WorkbenchGuard
    WorkbenchGuard -->|仅放行 Antigravity 工作台| CdpHost
    CdpHost <==>|只读查询 & 推送信道| Receiver
    Transcript -->|stat 缓存读取| Scanner
    Scanner -->|推送精简轮次数组| CdpHost
    Receiver --> DOMReconcile
    DOMReconcile --> ActiveSpy
    DOMReconcile --> AnchorController
    ActiveSpy --> UIEntry
```

---

## 2. 进程间通信协议 (CDP IPC Bindings)

| 绑定方法 / 评估表达式 | 发起方 | 接收方 | 载荷参数 | 契约职责与说明 |
| :--- | :--- | :--- | :--- | :--- |
| `window.__agyReceiveFullTurns(convId, turns)` | Sidecar | Client | `convId: string`<br>`turns: Array<TrimmedTranscriptTurn>` | 将解析并精简后的全量会话轮次（含 `preview` 与 `replyPreview`，`fullText`/`cleanText` 截断上限 240 字）推入客户端内存；当 `convId === ''` 时推入 `[]` 重置为空会话。 |
| `__agyTimelineRequestTurns(convId)` | Client | Sidecar | `convId: string` | 客户端路由切换或初始化时主动请求当前会话最新数据；Sidecar 入口强制校验 `/^[a-f0-9-]{1,128}$/i`（非法直接返回 `[]`），合法时无条件 `force` 推送全量数据。 |
| 多源会话 ID 探测表达式 | Sidecar | Client | 无 (只读查询) | Sidecar 每 1.2 秒（带重入锁）探测 `[data-testid="conversation-row-sidebar"][data-selected="true"]`、`[data-testid="conversation-view"]` 的 `data-cascade-id` 与 `/c/<id>` 路径。 |

> [!NOTE]
> 为遵循最小权限原则，v2.0.0 已移除旧版未使用的 `__agyTimelineSavePrefs` 写盘绑定；渲染进程对宿主文件系统保持严格零写权限。持久化偏好仅由 Sidecar 只读加载并经白名单清洗后同步。

---

## 3. 核心 TypeScript 接口契约 (Type Contracts)

```typescript
/**
 * 缩略导航单轮会话节点契约
 */
export interface TimelineTurnNode {
  index: number;              // 轮次编号（从 1 开始递增）
  userText: string;           // 纯净提问摘要（最多 120 字符）
  fullText?: string;          // 截断指纹（最多 240 字符，用于跨 DOM 精确匹配）
  cleanText?: string;         // 剥离引用标签后的纯净提问指纹（最多 240 字符）
  stepIndex?: number;         // 底层 transcript 内部步骤索引（同时作为本地书签稳定键）
  responseText: string;       // AI 回复纯净摘要（剥离 Markdown 符号，最多 180 字符）
  timeStr: string;            // 时间戳标记（HH:mm，可选）
  element: HTMLElement | null;// 当前是否挂载在宿主 DOM 树上（null 表示被宿主冷折叠）
  topPercent: number;         // 相对主视口滚动高度百分比
  isActive: boolean;          // 是否为当前视口正在阅读的活跃轮次
  isFolded?: boolean;         // 是否为未载入 DOM 的早期冷数据
}

/**
 * 用户配置偏好契约（白名单字段）
 */
export interface TimelinePreferences {
  disableAutoScrollOnSend: boolean; // 禁止发送提问或模型输出时强制滚底
  language: 'zh' | 'en' | 'auto';   // 多语言界面偏好
}
```
