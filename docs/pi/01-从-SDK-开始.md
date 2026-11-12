# 01. 从 SDK 开始

最短的 Pi 程序不需要 TUI，不需要自己写 Agent Loop：

```ts
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

try {
	session.subscribe((event) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			process.stdout.write(event.assistantMessageEvent.delta);
		}
	});

	await session.prompt("What files are in the current directory?");
	console.log(session.getLastAssistantText());
} finally {
	session.dispose();
}
```

这是 [`examples/sdk/01-minimal.ts`](../../reference/pi/packages/coding-agent/examples/sdk/01-minimal.ts) 的缩减版。它是本教程最重要的起点：之后所有 CLI、TUI、RPC 的复杂性，都是围绕这个 `AgentSession` 追加的能力。

## 1.1 这段代码实际创建了什么

`createAgentSession()` 定义在 [`core/sdk.ts`](../../reference/pi/packages/coding-agent/src/core/sdk.ts#L191)。在未传覆盖项时，它负责组合：

```text
SettingsManager          配置层
ModelRuntime             模型目录、认证、Provider 请求
SessionManager           JSONL 或内存会话树
DefaultResourceLoader    扩展、skills、prompt、theme、context files
Agent                    通用 Agent Runtime
AgentSession             Pi 的会话编排层
```

这不是一个单纯的“聊天对象”。`AgentSession` 同时拥有：当前模型、工具 loadout、持久会话、队列、压缩状态和扩展运行时。SDK 文档把它描述为一个 conversation 的所有者，见 [`docs/sdk.md`](../../reference/pi/packages/coding-agent/docs/sdk.md#session-lifecycle)。

可以把工厂拆成两段理解：

```mermaid
sequenceDiagram
    participant Host as 你的程序
    participant SDK as createAgentSession
    participant MR as ModelRuntime
    participant SM as SessionManager
    participant RL as ResourceLoader
    participant AS as AgentSession
    participant A as Agent

    Host->>SDK: createAgentSession(options)
    SDK->>MR: 创建/复用模型与认证运行时
    SDK->>SM: 创建/恢复会话树
    SDK->>RL: 发现资源并加载扩展
    SDK->>A: 创建通用 Agent
    SDK->>AS: 连接 Agent、SessionManager、资源与工具
    SDK-->>Host: { session, ... }
```

阅读 [`sdk.ts`](../../reference/pi/packages/coding-agent/src/core/sdk.ts) 时，先抓这三个位置：

1. `createAgentSession()`：SDK 入口和默认值处理。
2. 创建 `Agent` 的代码（约 `403` 行）：它把 `modelRuntime.streamSimple()` 作为模型流函数。
3. 创建 `AgentSession` 的代码（约 `453` 行）：它把通用 Agent 接回 Pi 特有的 session、扩展和工具系统。

## 1.2 `prompt()` 不是直接调 Provider

`await session.prompt(...)` 表示“从产品会话层发起一个 run，并等它稳定下来”，不等价于“一次 HTTP 请求”。一次 prompt 可能包含：

```text
输入预处理
-> 多次模型请求
-> 多批工具调用
-> 自动压缩或可恢复重试
-> 已排队的 steer/follow-up
-> 最终 settled
```

`AgentSession.prompt()` 位于 [`agent-session.ts`](../../reference/pi/packages/coding-agent/src/core/agent-session.ts#L2092)。它先处理扩展命令、prompt template、skill invocation 和图片，再根据运行状态决定：

- 当前空闲：验证模型/认证，启动一个新 run。
- 当前正在流式执行：调用方必须明确要求 `steer` 或 `followUp`，Pi 不替你猜测语义。

这条边界非常值得复用到自己的 Agent 产品中：并发输入不是“小功能”，它会决定用户新消息是打断当前任务、下一回合纠偏，还是等待任务自然结束。

## 1.3 订阅事件，而不是轮询文本

最小示例订阅 `message_update + text_delta`，因此终端能逐字输出。完整事件并不只有文本：

| 事件 | 何时发出 | SDK 宿主典型用途 |
| --- | --- | --- |
| `agent_start` / `agent_end` | 一次低层 run 的边界 | 切换 loading 状态、记录 run |
| `turn_start` / `turn_end` | 一次模型回复及其工具批次边界 | 展示 turn、做审计 |
| `message_start` / `message_update` / `message_end` | system/user/assistant/toolResult 生命周期 | 流式渲染、持久化、测试 |
| `tool_execution_start/update/end` | 工具的执行生命周期 | 显示进度、权限检查、日志 |

事件定义在 [`packages/agent/src/types.ts`](../../reference/pi/packages/agent/src/types.ts)，事件由 [`Agent.processEvents()`](../../reference/pi/packages/agent/src/agent.ts#L575) 依次处理。一个容易忽略的性质是：**listener 按注册顺序 `await`**。因此事件既是 UI 通知，也是一个有顺序保证的协议边界；不要在 listener 中执行无限等待或重入 `prompt()`。

如果宿主想等真正不会再自动继续的时刻，关注 session 的 `agent_settled`，而不只是低层的 `agent_end`。自动重试、队列或压缩恢复可能发生在两者之间，详见 SDK 文档的事件小节。

## 1.4 最小化副作用：in-memory session 与工具选择

默认 session 是持久化的，默认工具会按当前 `cwd` 创建。做实验时常用内存会话和最小工具集：

```ts
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({
	cwd: process.cwd(),
	sessionManager: SessionManager.inMemory(),
	tools: ["read", "grep", "find", "ls"],
});

try {
	await session.prompt("Summarize the TypeScript files in this project.");
} finally {
	session.dispose();
}
```

这个模式来自 [`examples/sdk/05-tools.ts`](../../reference/pi/packages/coding-agent/examples/sdk/05-tools.ts)。它体现两个工程原则：

- session 存储和 Agent 行为可分离。测试或短任务不必创建 JSONL 文件。
- 工具权限由启动进程权限决定，最小工具集是降低风险和复杂度的直接手段。

`tools` 传的是工具名，SDK 会用 `cwd` 构建对应实现。内建工具工厂见 [`core/tools/index.ts`](../../reference/pi/packages/coding-agent/src/core/tools/index.ts)。

## 1.5 模型选择的最小概念

模型不是通过全局单例硬编码的。`ModelRuntime` 提供模型查询和认证上下文：

```ts
import { createAgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel("anthropic", "claude-opus-4-5");

if (model) {
	const { session } = await createAgentSession({
		modelRuntime,
		model,
		thinkingLevel: "medium",
	});
	// ...
}
```

完整例子见 [`examples/sdk/02-custom-model.ts`](../../reference/pi/packages/coding-agent/examples/sdk/02-custom-model.ts)。这里暂时只建立一个边界：`AgentSession` 选择“本次 conversation 用什么模型”，而 `ModelRuntime` 解决“模型是否存在、如何认证、如何调用对应 Provider”。第 9 章会继续这条线。

## 1.6 生命周期必须闭合

每个 SDK 示例都在 `finally` 中调用 `session.dispose()`，不是样板代码：它会 abort 活跃工作、解除订阅、使扩展 context 失效并清理 session 绑定资源。长期进程若频繁切换项目或会话，应使用 `AgentSessionRuntime`，而不是手动复用一个已经绑定旧 cwd 的 session。

相关类在 [`agent-session-runtime.ts`](../../reference/pi/packages/coding-agent/src/core/agent-session-runtime.ts#L74)。它负责 `newSession()`、`switchSession()`、`fork()` 和导入时安全地替换整个 `AgentSession`。

## 1.7 本章带读任务

按顺序做下面四个小任务，不需要改 Pi 源码：

1. 打开 [`01-minimal.ts`](../../reference/pi/packages/coding-agent/examples/sdk/01-minimal.ts)，找出它何时订阅、何时 prompt、何时 dispose。
2. 在 [`sdk.ts`](../../reference/pi/packages/coding-agent/src/core/sdk.ts) 找到 `Agent` 的 `streamFn` 来自哪里。为什么 SDK 不直接调用某个 `fetch()`？
3. 打开 [`docs/sdk.md`](../../reference/pi/packages/coding-agent/docs/sdk.md#configuring-a-session)，列出 factory 可以替换的四个边界：model、settings、session、resource。
4. 思考：若你要嵌入 Pi 到 Web 服务，为什么 `SessionManager.inMemory()` 不等价于“无状态服务”？提示：Agent 和工具仍可能有进程外副作用。

下一章进入通用 Agent，解释 `prompt()` 启动后每个事件和 turn 的真实顺序：[02. Agent 核心循环与事件](02-Agent-核心循环与事件.md)。
