# Pi 源码入门：从一次 Prompt 到可扩展 Coding Agent

> 分析对象：[`reference/pi`](../../reference/pi)，提交 `36be9c612`（2026-10-23）。
>
> 目标：不是学会几个 `pi` 命令，而是能沿着一次用户输入追到模型请求、工具执行、会话落盘和下一轮请求，并知道应在哪一层扩展或修改行为。

Pi 是一个 TypeScript monorepo。它的成品是 Coding Agent CLI，但核心并不绑定终端：同一套会话与 Agent Runtime 同时被交互式 TUI、print/JSON 模式、RPC 和 TypeScript SDK 使用。

## 先建立正确的地图

初学者最容易犯的错误，是从 7,000 多行的 `interactive-mode.ts` 开始读，然后把界面代码误认为 Agent 的核心。建议先把 Pi 看成四层：

```mermaid
flowchart TD
    I[CLI / TUI / Print / RPC / SDK] --> S[AgentSession\nPi 产品层：会话、扩展、压缩、工具装配]
    S --> A[Agent\n通用运行时：状态、事件、队列、取消]
    A --> L[agentLoop\n模型流、工具批次、下一回合调度]
    L --> M[ModelRuntime + pi-ai\n认证、模型选择、Provider、流式协议]
    S --> P[SessionManager\nJSONL 树、分支、上下文投影]
    S --> E[ResourceLoader + ExtensionRunner\n资源发现、扩展生命周期]
```

这四层的职责边界比文件数量更重要：

| 层 | 主要对象 | 它负责什么 | 它不负责什么 |
| --- | --- | --- | --- |
| 产品会话层 | `AgentSession` | 持久化、系统提示词、资源、扩展、压缩、重试 | Provider HTTP 协议细节 |
| 通用运行时层 | `Agent` | 内存状态、事件订阅、abort、steer/follow-up 队列 | JSONL 会话树和 TUI |
| 循环层 | `runLoop()` | 调模型、解析 tool call、执行工具、何时再来一轮 | 内建工具如何读写文件 |
| 模型层 | `ModelRuntime`、`Models`、`Provider` | 鉴权、模型目录、协议适配、流式响应 | Agent 回合调度 |

一个需要反复记住的结论：**`agent.state.messages` 不是 Pi 的最终会话真相。** Pi 在每次模型请求前都由 `SessionManager.buildSessionProjection()` 重建权威上下文，以纳入分支、压缩摘要和 context edit。

## 推荐阅读顺序

下面是一条由浅入深的主线。每章都包含“读哪些文件”“运行时发生什么”“读完应验证什么”。

| 阶段 | 文档 | 先解决的问题 | 建议时长 |
| --- | --- | --- | --- |
| 0 | [00-准备与仓库地图](00-准备与仓库地图.md) | Pi 有哪些包，如何从源码运行和定位代码？ | 30 分钟 |
| 1 | [01-从 SDK 开始](01-从-SDK-开始.md) | `createAgentSession()` 到底创建了什么？ | 45 分钟 |
| 2 | [02-Agent 核心循环与事件](02-Agent-核心循环与事件.md) | 一次输入如何变成多个 turn，事件怎样流动？ | 90 分钟 |
| 3 | [03-模型流与工具调用](03-模型流与工具调用.md) | tool schema、流式输出、并行工具、hook 如何拼起来？ | 90 分钟 |
| 4 | [04-会话树与上下文投影](04-会话树与上下文投影.md) | 为什么 Pi 用 append-only JSONL 树，而不是数组？ | 90 分钟 |
| 5 | [05-上下文压缩与异常恢复](05-上下文压缩与异常恢复.md) | 上下文爆满时如何保留历史，又不破坏 tool call 配对？ | 75 分钟 |
| 6 | [06-资源、系统提示词与扩展](06-资源、系统提示词与扩展.md) | Skills、AGENTS.md、扩展从发现到绑定如何工作？ | 120 分钟 |
| 7 | [07-MCP、Codemode 与动态工具](07-MCP、Codemode与动态工具.md) | MCP 为什么是扩展而非硬编码功能？ | 75 分钟 |
| 8 | [08-CLI、TUI、Print 与 RPC](08-CLI、TUI、Print与RPC.md) | 四种入口为什么能共用同一 Agent Session？ | 60 分钟 |
| 9 | [09-模型、Provider 与认证](09-模型、Provider与认证.md) | Provider 适配和认证在哪里结束、Agent Runtime 从哪里开始？ | 75 分钟 |
| 10 | [10-继续深入与练习路线](10-继续深入与练习路线.md) | 接下来读什么，怎样验证自己真的理解？ | 持续 |

如果只想在一小时内掌握骨架，请读第 0、1、2、3 章，并对照 [`packages/coding-agent/examples/sdk/01-minimal.ts`](../../reference/pi/packages/coding-agent/examples/sdk/01-minimal.ts)。

## 一次 Prompt 的总流程

先不管所有细节，一次普通输入可以压缩成下面这条链：

```text
UI / SDK
  -> AgentSession.prompt()
  -> 处理命令、模板、skill、系统提示词与工具 loadout
  -> Agent.prompt()
  -> runAgentLoop() / runLoop()
  -> prepareRequest(): SessionManager 重建权威上下文
  -> transformContext() -> convertToLlm() -> ModelRuntime.streamSimple()
  -> Provider 返回流式 assistant message
  -> 若有 toolCall：校验 -> hook -> execute -> toolResult
  -> 下一 turn，或 agent_end
```

源码锚点：

- CLI 入口：[`packages/coding-agent/src/cli.ts`](../../reference/pi/packages/coding-agent/src/cli.ts) 和 [`main.ts`](../../reference/pi/packages/coding-agent/src/main.ts#L574)
- SDK 装配：[`core/sdk.ts`](../../reference/pi/packages/coding-agent/src/core/sdk.ts#L191)
- 会话编排：[`core/agent-session.ts`](../../reference/pi/packages/coding-agent/src/core/agent-session.ts#L379)
- 通用 Agent：[`packages/agent/src/agent.ts`](../../reference/pi/packages/agent/src/agent.ts#L194)
- 主循环：[`packages/agent/src/agent-loop.ts`](../../reference/pi/packages/agent/src/agent-loop.ts#L172)
- 会话投影：[`core/session-manager.ts`](../../reference/pi/packages/coding-agent/src/core/session-manager.ts#L543)
- 模型请求：[`core/model-runtime.ts`](../../reference/pi/packages/coding-agent/src/core/model-runtime.ts#L731)

## 术语表

| 术语 | 在 Pi 中的精确定义 |
| --- | --- |
| message | 发送给模型或在 Agent 中流转的消息。标准角色是 `system`、`user`、`assistant`、`toolResult`。 |
| transcript | 通过 system message 重放后得到的模型可见对话；system message 也承载工具声明增量。 |
| turn | 一条 assistant response 加上它请求的整批工具执行和 tool results。 |
| run | 从一次 `prompt()` 或 `continue()` 开始，到 `agent_end` 为止；一个 run 可有多个 turn。 |
| steer | 当前 turn 完成后、下一次模型请求前插入的用户消息。 |
| follow-up | Agent 原本自然结束时才被取出的用户消息。 |
| session entry | JSONL 文件中的树节点；它不等同于一条模型 message。 |
| projection | 从当前 session branch 计算出的模型上下文，已经应用压缩和 context edit。 |
| active tool | 当前直接声明给模型、并放入 `agent.state.tools` 的工具。 |
| callable tool | 可以被嵌套调用的工具集合；它可能比 active tool 更大。 |

## 阅读方法

1. **先读小文件和测试，再进大文件。** `agent-loop.ts` 虽然接近 1,000 行，但它比 `interactive-mode.ts` 更接近行为定义；配套读 [`packages/agent/README.md`](../../reference/pi/packages/agent/README.md) 和 `packages/agent/test/`。
2. **沿数据结构走，不沿目录走。** 先跟 `AgentMessage`、`AgentEvent`、`AgentTool`、`SessionEntry` 四种值的生成和消费点。
3. **区分“声明”和“执行”。** 例如 `ToolDefinition` 描述 schema、提示词和 renderer；真正交给通用循环执行的是 `AgentTool`。
4. **把事件当作协议。** UI、持久化和扩展都是同一条 `AgentEvent` 流的消费者，事件顺序不是装饰性的日志。
5. **优先读不依赖真实 API Key 的测试。** 不要为了学习源码先调用真实 Provider；`faux` provider 和单元测试足以看清多数状态转换。

## 暂时不要读的部分

这些代码重要，但不适合作为起点：

- [`modes/interactive/interactive-mode.ts`](../../reference/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts)：终端交互层很大，等理解事件再读。
- [`packages/ai/src/models.generated.ts`](../../reference/pi/packages/ai/src/models.generated.ts)：生成的模型目录，不解释运行时架构。
- 具体 Provider adapter，例如 `api/openai-responses.ts`：先理解统一 `Provider` 合约。
- `chord`、`durable`、`env`：它们构成另一条“耐久/远程执行”架构支线，见最后一章。

下一步：[从准备与仓库地图开始](00-准备与仓库地图.md)。
