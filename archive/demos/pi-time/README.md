# Pi 时间工具 Demo

手机 ADB 封装练习见 [ADB.md](ADB.md)，包括独立观察命令及 `demo:phone` Agent 模式。

用一个 `get_current_time` 工具观察真实的 Pi SDK 执行循环：

```text
session.prompt()
  → 第一次模型调用，模型请求 get_current_time
  → Pi 校验参数并执行工具
  → Pi 将工具结果交回模型
  → 第二次模型调用，模型给出回答
```

## 运行

需要 Node >= 22.19.0。这个目录是独立 npm 项目，依赖精确锁定 Pi 1.4.0。

```bash
cd demos/pi-time
npm ci --ignore-scripts
npm run check
npm run demo:offline
npm run demo
```

本机默认 Node 是 22.16.0，另有 Homebrew Node 23.11.0 可用。当前机器可以在上述目录先执行以下命令，再运行 npm：

```bash
export PATH="/opt/homebrew/opt/node/bin:$PATH"
node --version
```

离线模式使用 Pi 自带的 Faux Provider：两次模型响应是预设的，SDK 循环、参数校验和读取系统时间的工具都真实执行。它用来理解和验证执行机制，不证明模型会自主选择工具。

真实模型模式读取项目根目录已有的 `.env`：

```dotenv
AGGREGATOR_BASE_URL=https://api.102465.xyz
AGGREGATOR_API_KEY=填写自己的密钥
PI_DEMO_MODEL=gpt-6-luna
```

`PI_DEMO_MODEL` 可选，默认 `gpt-6-luna`。GPT 模型使用聚合站的 Responses 接口，其他模型使用 OpenAI-compatible Chat Completions 接口。模型接口差异交给 Pi 的 Provider 适配层处理。真实模式会调用远端模型并产生 API 费用。

DeepSeek 的兼容配置显式设置 `supportsDeveloperRole: false`，使 Pi 将指令消息编码为 `system`。自定义 Provider 经过聚合站时，Pi 无法仅凭域名自动识别所有模型差异；`reasoning: true` 表示模型具备推理能力，并不意味着它接受 `developer` 角色。

可以传入自己的提问：

```bash
npm run demo -- "请查询 UTC 当前时间，并告诉我日期和时间。"
```

离线模式的工具参数固定为 `Asia/Shanghai`。时间来自本机系统时钟，因此主机时间是否准确也会影响结果。

## 阅读顺序

1. `time-tool.ts`：名称、描述、TypeBox 参数与 `execute()`；`content` 给模型，`details` 给程序。
2. `demo.ts` 的 `createAgentSession()`：用 `customTools` 注册工具，用 `tools` 选择当前可用的工具。
3. `session.subscribe()`：查看 turn 和 tool 事件。
4. `session.prompt()`：这里没有手写工具循环，循环由 Pi 执行。

正常情况下，输出会有两个 `turn_start`，中间包含一次 `tool_execution_start` 和 `tool_execution_end`。`turn_end` 表示一次模型响应及其工具批次结束。

示例只开放时间工具。会话存放于内存，配置目录为运行期间创建的临时目录，正常退出时清理。执行上限为 60 秒、4 个 turn；`Ctrl+C` 请求取消。

工具使用 SDK 的 `ToolDefinition`，与直接使用 `pi-agent-core` 的 `AgentTool` 接口相近；SDK 的执行函数额外支持扩展上下文参数。此示例仅声明需要使用的前三个参数。

参考本地文档：

- [SDK](../../reference/pi/packages/coding-agent/docs/sdk.md)
- [ToolDefinition](../../reference/pi/packages/coding-agent/src/core/extensions/types.ts)
- [Agent 核心循环](../../docs/pi/02-Agent-核心循环与事件.md)
