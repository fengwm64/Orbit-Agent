# 09. 模型、Provider 与认证

Pi 支持多个模型厂商，但 Agent Loop 不应知道 OpenAI、Anthropic、Google 或本地服务器各自的 HTTP 细节。Pi 的分层方式是：

```text
AgentLoop
  -> StreamFn
  -> coding-agent ModelRuntime
  -> pi-ai Models
  -> Provider adapter
  -> 某厂商的 HTTP/SSE/WebSocket 协议
```

主要文件：

- [`packages/ai/src/types.ts`](../../reference/pi/packages/ai/src/types.ts)
- [`packages/ai/src/models.ts`](../../reference/pi/packages/ai/src/models.ts)
- [`packages/coding-agent/src/core/model-runtime.ts`](../../reference/pi/packages/coding-agent/src/core/model-runtime.ts)
- [`packages/coding-agent/src/core/provider-composer.ts`](../../reference/pi/packages/coding-agent/src/core/provider-composer.ts)
- [`packages/ai/src/providers/`](../../reference/pi/packages/ai/src/providers/)

## 9.1 先分清 `Model`、`Provider`、`Models`、`ModelRuntime`

| 名称 | 所在层 | 职责 |
| --- | --- | --- |
| `Model` | `pi-ai` | 一个可调用模型的静态/动态描述：provider、id、api、输入能力、context window、成本等 |
| `Provider` | `pi-ai` | 拥有认证语义、模型目录和具体 stream/generate/classify 能力的实现 |
| `Models` | `pi-ai` | 多 Provider 的运行时集合；分派请求并统一认证/headers/context |
| `ModelRuntime` | `coding-agent` | Pi 产品层模型注册、配置、凭据、扩展 Provider、virtual model、选择与路由 |

把 `ModelRuntime` 看作“Pi 的模型控制平面”，把 `Models` 看作“多 Provider 请求分发层”。

## 9.2 请求究竟怎样走到 Provider

一次普通 Agent 请求的调用链：

```mermaid
sequenceDiagram
    participant Loop as agentLoop
    participant MR as ModelRuntime
    participant M as pi-ai Models
    participant P as Provider
    participant API as 厂商 API

    Loop->>MR: streamSimple(model, transcript, options)
    MR->>MR: request-time auth / virtual route
    MR->>M: streamSimple(...)
    M->>M: normalize context, 解析 credential/headers/baseUrl
    M->>P: provider.streamSimple(...)
    P->>API: SSE / WebSocket / SDK request
    API-->>P: provider events
    P-->>Loop: AssistantMessageEventStream
```

在 SDK 装配时，`Agent` 的 `streamFn` 被指向 `ModelRuntime.streamSimple()`；然后第 2、3 章的 `streamAssistantResponse()` 只面对 `AssistantMessageEventStream`。`ModelRuntime.streamSimple()` 位于 [`model-runtime.ts`](../../reference/pi/packages/coding-agent/src/core/model-runtime.ts#L731)，而 `pi-ai` 具体的集合分派位于 [`models.ts`](../../reference/pi/packages/ai/src/models.ts)。

这让 Agent Loop 得以把 Provider 错误、停止原因、thinking block、tool call、usage 全部当作统一协议处理。

## 9.3 Provider 合约的重要部分

`Provider` 接口在 [`packages/ai/src/models.ts`](../../reference/pi/packages/ai/src/models.ts) 中定义。对聊天路径最重要的部分是：

```ts
interface Provider<TApi extends Api = Api> {
	readonly id: string;
	readonly name: string;
	readonly auth: ProviderAuth;
	getModels(): readonly Model<TApi>[];
	stream(model, context, options): AssistantMessageEventStream;
	streamSimple(model, context, options): AssistantMessageEventStream;
}
```

Provider 还可支持 image generation、classifier、模型刷新和 credential-specific filtering。不要以为“接入一个模型”只是在代码里加一个 endpoint；认证方式、模型目录、请求头、重试、流协议、thinking/tool-call 格式都属于 Provider 合约。

## 9.4 认证在哪里解决

请求选项中的 `apiKey`、headers、环境覆盖、abort signal、timeout、retry、identity 都定义在 [`pi-ai/src/types.ts`](../../reference/pi/packages/ai/src/types.ts)。`Models` 在请求前解析 Provider 的认证配置，并把结果与 Model/base URL/headers 合并后交给对应 Provider。

Coding Agent 的 `ModelRuntime` 再负责产品层的凭据来源，例如：

- 用户保存的 API key；
- OAuth token 与刷新；
- 环境变量、models.json、扩展注册的 Provider；
- 请求时针对 virtual model 的路由。

因此，认证失败应尽量在 `ModelRuntime`/`Models` 变成诊断性错误，而不是让每个工具或 TUI 自己判断“是不是没有 key”。`AgentSession` 在启动 run 前也会做必要的模型/认证验证，给用户更早、更明确的反馈。

## 9.5 为什么流函数的失败合同很严格

`StreamFn` 在 [`packages/agent/src/types.ts`](../../reference/pi/packages/agent/src/types.ts) 的说明要求：模型/运行时失败不要直接 throw/reject，而应返回 `AssistantMessageEventStream`，并以 final assistant message 的 `stopReason: "error" | "aborted"` 编码失败。

这样所有上层消费者都能保持同一条事件序列：

```text
message_start -> message_end(error assistant) -> turn_end -> agent_end
```

如果 Provider adapter 随意抛异常，持久化、TUI、RPC 和自动恢复都会出现不一致分支。Agent 类仍有最后的 catch 防线，但那是兜底，不应成为正常 Provider 失败路径。

## 9.6 模型目录、选择和 virtual model

`ModelRuntime.create()` 读取内建/配置/认证相关资源，并把模型注册为 Pi 可选模型。CLI 的 `buildSessionOptions()`、`resolveCliModel()` 和 model resolver 负责把用户输入的 provider/model/name pattern 解析成具体 `Model`。

virtual model 是更进阶的选择：session 中可以保持逻辑模型选择，而在每次请求时根据对话、失败状态或策略路由到物理模型。`AgentSession._installAgentRequestProjection()` 会在每个请求前进行这种路由，并让压缩阈值使用实际物理模型的 context window。

入门阶段不需要立刻实现 virtual model，但要理解它为何必须发生在 request time：同一 session 的下一次请求可能需要不同物理模型，不能只在启动时固定一个 endpoint。

## 9.7 新增 Provider 时的正确阅读路线

如果目标是支持新的兼容服务，按以下顺序读，不要先复制一个巨大 API adapter：

1. [`docs/custom-provider.md`](../../reference/pi/packages/coding-agent/docs/custom-provider.md)：先确认需求是配置兼容 endpoint，还是确实需要新 Provider 代码。
2. `pi-ai` 中相近的 `providers/*.ts`：理解模型元数据和 auth。
3. 对应 `api/*.ts`：理解原始协议如何归一化为 `AssistantMessageEventStream`。
4. [`provider-composer.ts`](../../reference/pi/packages/coding-agent/src/core/provider-composer.ts)：理解 Pi 如何叠加配置/扩展 Provider。
5. 用 faux/fixture 测试先验证 stop reason、tool call 和错误流，而不是立刻拿真实密钥试。

不要手改 [`models.generated.ts`](../../reference/pi/packages/ai/src/models.generated.ts)。它是生成物；仓库规则要求修改生成器/模型数据源后再生成。

## 9.8 常见分层错误

| 错误 | 为什么有问题 | 应放的位置 |
| --- | --- | --- |
| 在 Agent Loop 里判断 `provider === "openai"` | 打破统一流协议，扩展每个 Provider 都会污染 loop | Provider adapter / pi-ai |
| 在 TUI 里读取 API key | UI 无法服务 SDK/RPC，认证难审计 | ModelRuntime / credential storage |
| 用模型名称字符串判断图片能力 | 名称不稳定，配置/扩展模型会失效 | `Model.input` / limits metadata |
| Provider 直接抛网络错误 | 打断正常 agent event 生命周期 | 规范化为 error stream |
| 在 session 创建时永久固定 virtual route | 后续上下文与失败状态无法参与选路 | 每次 request 前路由 |

## 9.9 带读练习

1. 在 [`models.ts`](../../reference/pi/packages/ai/src/models.ts) 找到 `streamSimple()`，列出它在调用具体 Provider 前合并了哪些请求信息。
2. 打开一个熟悉的 Provider 文件，例如 [`providers/openai.ts`](../../reference/pi/packages/ai/src/providers/openai.ts)，从 factory 返回值找到它使用的 API adapter。
3. 阅读 [`model-runtime-auth-options.test.ts`](../../reference/pi/packages/coding-agent/test/model-runtime-auth-options.test.ts)，说明认证配置为什么是 request-time concern。
4. 设想公司内部 OpenAI-compatible 网关：先判断它是否只需要 custom model/config，还是需要新的 Provider adapter；写下判断标准。

最后一章把各条阅读线收拢成实践路线和进一步源码地图：[10. 继续深入与练习路线](10-继续深入与练习路线.md)。
