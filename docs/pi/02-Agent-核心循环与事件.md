# 02. Agent 核心循环与事件

这一章先离开 `coding-agent` 的产品细节，阅读可复用包 `@earendil-works/pi-agent-core`。如果要把 Pi 的 Agent Runtime 迁到别的产品、聊天界面或任务系统，这里是最有价值的一层。

主要文件：

- [`packages/agent/src/types.ts`](../../reference/pi/packages/agent/src/types.ts)：协议和 hook 合约。
- [`packages/agent/src/agent.ts`](../../reference/pi/packages/agent/src/agent.ts)：有状态的外观对象。
- [`packages/agent/src/agent-loop.ts`](../../reference/pi/packages/agent/src/agent-loop.ts)：真正的模型/工具循环。
- [`packages/agent/README.md`](../../reference/pi/packages/agent/README.md)：带事件序列的紧凑规格。

## 2.1 先区分 `Agent` 和 `agentLoop`

两者名字很像，职责不同：

| 对象 | 定位 | 是否保存状态 | 最适合谁用 |
| --- | --- | --- | --- |
| `Agent` | 面向应用的有状态 API | 保存 messages、工具、队列、listeners、abort controller | 大多数 SDK/产品层 |
| `agentLoop()` / `runAgentLoop()` | 一次 run 的纯编排核心 | 接收 context snapshot，返回这次新增 messages | 需要直接控制循环的宿主或测试 |

`Agent` 在 [`agent.ts`](../../reference/pi/packages/agent/src/agent.ts#L194) 中维护 `AgentState`。最重要的字段是：

```ts
interface AgentState {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	tools: AgentTool<any>[];
	messages: AgentMessage[];
	readonly isStreaming: boolean;
	readonly streamingMessage?: AgentMessage;
	readonly pendingToolCalls: ReadonlySet<string>;
	readonly errorMessage?: string;
}
```

`Agent.prompt()` 不能在已有 run 时重入；它会把输入正规化、复制 context 顶层数组、创建 abort controller，再调用 `runAgentLoop()`。这样 UI 和应用代码得到简单 API，而复杂的 turn 调度留在 `agent-loop.ts`。

## 2.2 最小输入怎样进入循环

从 `await agent.prompt("hello")` 开始，按下面顺序读源码：

```text
Agent.prompt()                       agent.ts:382
  -> normalizePromptInput()
  -> runPromptMessages()
  -> runWithLifecycle()
       -> runAgentLoop()             agent-loop.ts:111
          -> declareToolChanges()
          -> 发 agent_start / turn_start / 输入 message 事件
          -> runLoop()               agent-loop.ts:172
```

`normalizePromptInput()` 会把字符串转成标准 user message：

```ts
{
	role: "user",
	content: [{ type: "text", text: input }],
	timestamp: Date.now(),
}
```

支持图片时，图片块会和 text 一起放入 user message。注意：这是 Agent core 的标准 message，产品层还可以通过 TypeScript declaration merging 增加自己的 message role。

### 为什么 `runWithLifecycle()` 很关键

`runWithLifecycle()`（[`agent.ts`](../../reference/pi/packages/agent/src/agent.ts#L526) 附近）统一处理：

- 单 run 排他性；
- `AbortController` 的创建；
- `state.isStreaming`、`streamingMessage`、`errorMessage` 的重置；
- 未捕获错误转为模型可见的 assistant error/aborted message；
- 等 listener 完成后才让 `waitForIdle()` resolve。

这解释了一个微妙语义：`agent_end` 表示循环不会再发事件，但 Agent 未必已经变为 idle，因为 `agent_end` 的异步订阅者仍可能在执行。

## 2.3 `runLoop()` 为什么是双层循环

主循环在 [`agent-loop.ts`](../../reference/pi/packages/agent/src/agent-loop.ts#L172)。它没有用一个简单的 `while (toolCalls)`，而是分成内外两层：

```text
外层：Agent 自然停止时，决定是否消费 follow-up 或显式继续一次
  内层：处理工具批次、steering、下一次 Provider 请求
```

可将实现读成下面的伪代码：

```ts
pending = await getSteeringMessages();

while (true) {                                  // outer: follow-up
	let hasMoreToolCalls = true;
	while (hasMoreToolCalls || pending.length) {  // inner: tools / steering
		if (lastTurn) {
			apply(await prepareNextTurn(lastTurn));
			emit(turn_start);
		}

		append(preparedMessages, pending);
		apply(await prepareRequest(...));
		assistant = await streamAssistantResponse(...);

		if (assistant is error/aborted) end;
		toolResults = await executeToolCallsIfAny(assistant);
		decision = await finishTurn({ assistant, toolResults });
		emit(turn_end);

		if (decision === end) end;
		pending = await getSteeringMessages();
	}

	followUps = await getFollowUpMessages();
	if (followUps.length) { pending = followUps; continue; }
	if (explicitContinuation) continue;
	break;
}
emit(agent_end);
```

这样设计解决了两类不同的输入语义：

- **工具与 steering**：当前 assistant 已说完，工具也已返回；下一次模型调用必须立即看到它们。
- **follow-up**：只有 Agent 本来准备停止时，才应该把它当作新的后续任务，而非插进尚未完成的工具工作中。

## 2.4 事件序列是 Agent 的公共协议

普通文本回答的事件顺序：

```text
agent_start
turn_start
message_start(user)
message_end(user)
message_start(assistant partial)
message_update(assistant delta) ...
message_end(assistant final)
turn_end
agent_end
```

带工具调用时：

```text
assistant message_end
tool_execution_start
tool_execution_update ...                 # 工具选择报告进度时才有
tool_execution_end
message_start(toolResult)
message_end(toolResult)
turn_end
turn_start
下一次 assistant response
```

可视化地看，一个 turn 的边界是：

```mermaid
sequenceDiagram
    participant U as 用户/宿主
    participant A as Agent
    participant P as Provider
    participant T as 工具

    U->>A: prompt(user message)
    A->>P: transcript + tool declarations
    P-->>A: assistant 流式 delta
    A-->>U: message_start/update/end
    alt assistant 请求工具
        A-->>U: tool_execution_start
        A->>T: execute(args)
        T-->>A: result / progress
        A-->>U: tool_execution_update/end
        A-->>U: toolResult message_start/end
        A->>P: assistant + toolResult 的下一次请求
    end
    A-->>U: turn_end
    A-->>U: agent_end 或下一 turn
```

### `streamAssistantResponse()` 的三个阶段

在 [`agent-loop.ts`](../../reference/pi/packages/agent/src/agent-loop.ts#L390) 中，先不要被 Provider 细节干扰，只跟 `for await (const event of response)`：

1. `start`：把 partial assistant message 暂时放进当前 context，发 `message_start`。
2. `text_delta`、`thinking_delta`、`toolcall_delta` 等：替换 partial message，发 `message_update`。
3. `done` 或 `error`：调用 `response.result()` 获得权威 final message，替换 partial message，发 `message_end`。

因此，不能把某次 `message_update` 当作最终存档；最终 `message_end` 才是可持久化的回答。`Agent.processEvents()` 也正是在 `message_end` 才将消息推入 `state.messages`。

## 2.5 三个队列控制点

`Agent` 的 [`PendingMessageQueue`](../../reference/pi/packages/agent/src/agent.ts#L147) 支持两种 drain 策略：`"one-at-a-time"`（默认）和 `"all"`。它被用于两条语义不同的队列。

| API | 消费时机 | 适合的交互 |
| --- | --- | --- |
| `agent.steer(message)` | 当前 assistant 的工具批次结束后、下一个模型请求前 | “不要改那个文件，改 README” |
| `agent.followUp(message)` | Agent 将要自然结束时 | “完成后再生成一份测试计划” |
| `agent.abort()` | 立即 abort 当前 run | 用户主动取消、宿主超时 |

`continue()` 又是一个容易误解的 API：它不是“随便再请求一次模型”。当前 transcript 最后一条必须能转为 `user` 或 `toolResult`，因为 Provider 不接受以 assistant 结尾的请求。若最后一条是 assistant，`continue()` 只有在已有 steering 或 follow-up 时才有东西可继续。

## 2.6 四个 hook 放在什么时间点

`AgentLoopConfig` 的 hook 合约在 [`types.ts`](../../reference/pi/packages/agent/src/types.ts)；不要一开始全用，先理解它们的时机：

| Hook | 时机 | 合理用途 |
| --- | --- | --- |
| `prepareRequest` | 每个 Provider 请求前 | 从外部存储重建 canonical context、切换模型 |
| `beforeToolCall` | schema 校验后、真正执行前 | 权限检查、审计、阻断危险调用 |
| `afterToolCall` | 工具执行后、结果事件前 | 过滤敏感内容、修正错误标记、附加 metadata |
| `finishTurn` | assistant 与所有 tool result 完成后、`turn_end` 前 | 主动结束或保证再请求一轮 |
| `prepareNextTurn` | 已经决定继续、下一 turn 开始前 | 压缩、刷新 system prompt / 工具 / context |

两个边界尤其重要：

- `prepareRequest` 不轮询队列。它只准备“这一请求要用的 context/model”。
- `finishTurn({ action: "continue" })` 并不是无限循环开关；它只保证至少有一个后续 Provider 请求。若无条件返回它，才会造成无限 run。

## 2.7 取消和错误不是例外分支

`streamFn` 的合同要求：请求/模型/运行时失败不应以 rejected promise 逃出，而应尽量编码为 `AssistantMessageEventStream` 的 final assistant message，stop reason 为 `error` 或 `aborted`。这让 UI、session 和扩展仍能看到完整生命周期。

循环也做了最后防线：如果 `streamAssistantResponse()` 的 final message 是 `error` 或 `aborted`，它仍会调用 `finishTurn`、发 `turn_end` 与 `agent_end`，但不会继续工具或队列调度。

## 2.8 带读练习

1. 在 [`agent.ts`](../../reference/pi/packages/agent/src/agent.ts#L382) 逐行追 `prompt()` 到 `runWithLifecycle()`，写下何处防止并发 `prompt()`。
2. 在 [`agent-loop.ts`](../../reference/pi/packages/agent/src/agent-loop.ts#L172) 标出外层 `while` 和内层 `while` 各自退出的条件。
3. 打开 [`agent-loop.test.ts`](../../reference/pi/packages/agent/test/agent-loop.test.ts)，找一条关于 steering 或 follow-up 的测试，并反推它依赖哪一个循环边界。
4. 假设前端在 `message_update` 就把 assistant 内容写入数据库。流结束后会遇到什么重复/不一致问题？用 `start -> delta -> done` 的流程回答。

下一章把模型流和工具调用接到这条循环上：[03. 模型流与工具调用](03-模型流与工具调用.md)。
