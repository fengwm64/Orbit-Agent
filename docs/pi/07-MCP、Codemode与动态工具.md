# 07. MCP、Codemode 与动态工具

MCP 是理解 Pi 扩展架构的最佳案例。它不是塞在 `main.ts` 里的特殊工具协议，而是一个 built-in extension：加载后连接 server，把远程 tools 适配为普通 `ToolDefinition`，最终仍经过 Agent 的 schema 校验、hook、执行和 session 持久化。

核心入口：

- [`packages/mcp/src/client.ts`](../../reference/pi/packages/mcp/src/client.ts)：独立 MCP JSON-RPC client。
- [`coding-agent/src/extensions/mcp/index.ts`](../../reference/pi/packages/coding-agent/src/extensions/mcp/index.ts)：MCP built-in extension。
- [`extensions/mcp/tools.ts`](../../reference/pi/packages/coding-agent/src/extensions/mcp/tools.ts)：MCP tool -> Pi tool adapter。
- [`extensions/codemode/index.ts`](../../reference/pi/packages/coding-agent/src/extensions/codemode/index.ts)：codemode built-in extension。
- [`extensions/tool-search/index.ts`](../../reference/pi/packages/coding-agent/src/extensions/tool-search/index.ts)：deferred tool discovery。
- [`packages/agent/examples/mcp-codemode/`](../../reference/pi/packages/agent/examples/mcp-codemode/)：最小的跨包示例。

## 7.1 为什么 MCP 在 Pi 中是扩展

内置扩展清单见 [`src/extensions/index.ts`](../../reference/pi/packages/coding-agent/src/extensions/index.ts)：`llama.cpp`、`codemode`、`tool-search`、`mcp`。后面三者是 `replaceable`，这意味着第三方扩展注册同名功能时，可以接管而不是与内置实现重复运行。

将 MCP 做成 extension，而不是写死到 Agent core，有四个工程收益：

1. `@pi-agent-core` 保持通用，不依赖 MCP transport 或配置文件。
2. 不需要 MCP 的 SDK 宿主不必支付连接和工具目录成本。
3. MCP tools 与本地工具共享同一套 `tool_call` / `tool_result` 权限和审计 hook。
4. 可以替换内置 MCP 实现、从 extension 动态注册 server，或完全禁用它。

CLI 默认加载 built-ins；SDK 默认不加载。SDK 宿主若需要 MCP，应主动把 `createMcpExtension()`，以及视 exposure 需要的 codemode/tool-search factory 加到 `DefaultResourceLoader`。这一差异是初次嵌入时最常见的困惑之一。

## 7.2 从配置到动态工具的完整链

```mermaid
sequenceDiagram
    participant R as ResourceLoader
    participant X as MCP extension
    participant C as McpClient / transport
    participant S as MCP server
    participant AS as AgentSession
    participant L as Agent loop

    R->>X: 加载并执行 extension factory
    AS->>X: session_start
    X->>C: 创建连接
    C->>S: initialize / notifications/initialized
    S-->>C: capabilities + tool list
    X->>AS: registerTool(mcp__server__tool)
    L->>AS: 模型请求或工具搜索选中工具
    L->>X: AgentTool.execute()
    X->>C: tools/call
    C->>S: JSON-RPC request
    S-->>C: CallToolResult
    X-->>L: ToolResultMessage
```

连接层 `McpClient.connect()` 的职责是通用 JSON-RPC：启动 transport、发送 `initialize`、校验协商协议版本、保存 server capabilities 和 instructions、发送 `notifications/initialized`。源码见 [`mcp/client.ts`](../../reference/pi/packages/mcp/src/client.ts#L204)。它支持 stdio 与 streamable HTTP transport；MCP extension 决定如何把 Pi 配置变成 transport。

MCP extension 在 `session_start` 后后台连接启用的 servers。连接成功后，`registerTools()` 将 server tool 转为 Pi tool 并调用 `pi.registerTool()`；工具出现/撤回时会刷新 registry。这样远程 server 的动态工具列表无需重启整个 Agent。

## 7.3 工具名称和配置边界

Pi 将一个 server 名为 `filesystem`、工具名为 `read_file` 的 MCP tool 注册为：

```text
mcp__filesystem__read_file
```

用户级配置在 `~/.pi/agent/mcp.json`，项目级配置在 `<project>/.pi/mcp.json`。项目配置只在 project trust 授予后读取；同名项目 entry 可以覆盖用户级 entry。最小 stdio/HTTP 形状：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

完整规则、OAuth、超时和 server 管理命令见 [`docs/mcp.md`](../../reference/pi/packages/coding-agent/docs/mcp.md)。值得注意的安全边界：`command` 是可执行文件加 `args`，不是 shell command string；项目 MCP 配置本身也需要像项目扩展一样被信任。

## 7.4 Exposure：大工具目录如何不淹没模型

外部 MCP server 可能有数百个工具。把它们全部直接放入每次模型请求，既消耗 tokens，又降低工具选择质量。Pi 用 exposure 把“已注册”与“当前直接声明”分开：

| exposure | 模型如何抵达工具 | 适合场景 |
| --- | --- | --- |
| `codemode`（默认） | 写 JavaScript，通过 codemode 的 discovery/call API 间接调用 | 一般 server、需要批处理或过滤结果 |
| `deferred` | `tool_search` 找到匹配项后，下一次请求才直接声明 | 大 server，但希望最终让模型直接调用 |
| `direct` | 立刻像内建工具一样声明，也可在 codemode 调用 | 小而高频的 tool set |
| `hidden` | 注册但不可达 | 临时禁用、按单工具规则筛选 |

`toolExposure` 可以覆盖单个工具或模式。例如一个 server 默认 `deferred`，但只让 `search_code` 直接暴露。细节见 MCP 文档的 “Control tool exposure”。

这里是 Pi 工具架构的一个重要结论：**registered 并不意味着 declared。** `direct` 只是一个入门体验优化；大规模工具系统应有按需发现/加载策略。

## 7.5 Codemode 解决的不是“让模型会写 JS”

codemode 把一段 JavaScript 作为一个 AgentTool 执行在 QuickJS/WASM sandbox 中。脚本能发现和调用其它 tools，并把过滤、聚合、循环和并发放在一次 tool call 内完成。

例如模型不必进行“搜索 -> 看结果 -> 再搜索 -> 再汇总”的多次 LLM 回合，而可以让脚本：

```js
const candidates = await searchTools("find issue and pull request tools");
const details = await Promise.all(
  candidates.slice(0, 3).map(async ({ name }) => ({ name, declaration: await describeTool(name) })),
);
return details;
```

实际 API 与 sandbox 限制请看 [`docs/codemode.md`](../../reference/pi/packages/coding-agent/docs/codemode.md)。概念上，codemode 有三层价值：

- **压缩工具目录**：模型先只知道 `codemode`，需要时再发现 namespace/tools。
- **减少模型回合**：程序完成列表、过滤、聚合、并发调用等机械工作。
- **保持同一安全管线**：脚本里的工具调用仍通过 Pi 的嵌套工具执行路径，不绕过 `beforeToolCall`/`afterToolCall`。

最后一点尤其重要。`AgentSession._executeNestedToolCall()` 会用 `runToolCall()` 调用嵌套工具，而不是裸调 `tool.execute()`。因此权限扩展能同时管住“模型直接调用 MCP 工具”和“codemode 脚本调用 MCP 工具”。

## 7.6 Tool search 和 codemode 的差异

两者都是对大目录的延迟暴露策略，但它们交给模型的控制形式不同：

| 能力 | tool_search | codemode |
| --- | --- | --- |
| 结果 | 将匹配的真实工具直接加载到后续模型请求 | 在脚本中调用远程/本地工具并返回处理后的结果 |
| 模型后续行为 | 普通 tool calling | 编写并执行 JS |
| 适合 | 模型需要对一个发现后的工具进行交互式多轮调用 | 多个工具调用可由脚本批处理、过滤、汇总 |
| transcript | 加载的工具声明留在该 branch | script 本身和最终 result 进入历史 |

MCP extension 检测到 `codemode` 或 `deferred` exposure 时，会按需激活对应 built-in extension。它们都注册为默认 inactive，避免无 MCP 场景把无用工具塞入 loadout。

## 7.7 写一个最小 MCP adapter 时要保留什么

[`packages/agent/examples/mcp-codemode/tools.ts`](../../reference/pi/packages/agent/examples/mcp-codemode/tools.ts) 很适合做最小参考。把 MCP tool 适配成 `AgentTool` 时，至少要保留：

1. **名称合法化**：Provider 对 tool name 的字符和长度可能有限制。
2. **input schema**：把 MCP JSON schema 变为 Pi/TypeBox 可接受的 object schema。
3. **输出转换**：将 MCP content 转为 Pi 的 `TextContent | ImageContent`；保留 `structuredContent`。
4. **错误语义**：MCP 的 `isError` 是结果字段，不一定是 transport exception；应成为工具结果的 `isError`。
5. **进度与取消**：将 MCP progress notification 映射成 `onUpdate`，将 Agent abort signal 传给 MCP 请求。

只要走上述 adapter，MCP 仍是一个普通 AgentTool；不需要在 agent loop 增加 `if (tool.name.startsWith("mcp"))` 之类的分支。

## 7.8 MCP 资源与幂等性

MCP extension 还能暴露 resources，例如列出资源、列出 URI templates、读取资源。对网络不稳定的处理也体现工程判断：读取类请求可在短暂 HTTP 故障后重试一次；工具调用通常不自动重试，因为 server 可能已经执行了有副作用的操作。

这不是 MCP 专属规则，而是所有外部工具应采用的思维方式：**只有能证明是只读或幂等的操作，才适合透明重试。** MCP annotations（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）可供权限扩展使用，但不应被当作绝对安全证明。

## 7.9 带读练习

1. 在 [`mcp/client.ts`](../../reference/pi/packages/mcp/src/client.ts) 追踪 `connect()` 到第一次 `requestInternal("initialize", ...)`，列出 connection state 的变化。
2. 在 [`extensions/mcp/index.ts`](../../reference/pi/packages/coding-agent/src/extensions/mcp/index.ts#L387) 找到 `registerTools()`，确认它如何处理服务端撤回的工具。
3. 给一个有 200 个工具的 MCP server 选择 exposure：哪些工具应 `direct`，哪些应 `deferred`，哪些应 `hidden`？说明 token 成本和权限影响。
4. 阅读 [`examples/sdk/14-codemode-mcp.ts`](../../reference/pi/packages/coding-agent/examples/sdk/14-codemode-mcp.ts)，解释为什么 SDK 示例需要显式 `bindExtensions()`。

下一章从底层扩展回用户入口，说明 CLI、TUI、print 和 RPC 怎样复用同一个 `AgentSession`：[08. CLI、TUI、Print 与 RPC](08-CLI、TUI、Print与RPC.md)。
