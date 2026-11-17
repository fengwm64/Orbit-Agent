# 网关会话亲和兼容

Orbit 为模型请求补充 `session-id` HTTP 头，值复用 Pi 的逻辑会话 ID。它适配上游反馈的提取约定：从 client_metadata.session_id、turn metadata 或 session-id 提取会话标识，再结合客户端 API Key ID 做 SHA-256 隔离。

这里的提取顺序和哈希方式是上游网关约定，不是 OpenAI 官方缓存协议。Orbit 只提供逻辑会话 ID，API Key ID 的解析、哈希和账户隔离由上游处理，不把 API Key 放入会话标识。

## 为什么要补

当前 Pi 1.4.0 的 Responses 适配器本来就将 sessionId 用于 prompt_cache_key，并在当前配置下发送 `session_id` 和 `x-client-request-id`。但上游提供的提取规则使用的是 `session-id`：下划线和连字符是不同的 HTTP 字段，HTTP 头名称大小写不敏感不会让它们等价。

本地真实 Pi HTTP 测试复现了旧代码没有 session-id；修正后工具前后两轮都能收到同一个 ID。故障点是字段兼容缺失，不能将所有缓存未命中都归因于 Pi 没有会话 ID。

## 实现边界

`src/agent/session-affinity.ts` 包装 Pi 的 streamFunction，通过已有 headers 选项添加 session-id。每次都读取当前请求 options.sessionId，不缓存第一次的 ID，也不按模型轮次生成新 ID。原有 headers、回调、请求体和 prompt_cache_key 由 Pi 继续管理。

选择请求头这一条受支持的提取路径即可，不向 Responses 或 vLLM 的 JSON 请求体加入非标准 client_metadata，不猜测 turn metadata 的私有结构，不冒充 Codex User-Agent。

- 同一 Pi Session 的工具循环、后续用户 prompt 使用同一个 ID。
- 新建 Orbit 任务默认创建新的内存会话，ID 不同，避免所有任务共用一个全局标识。
- GUI-Owl 的 Chat Completions 也携带 session-id；其协议和工具解析设置保持原样。
- 这是逻辑会话路由标识，不是每次 HTTP 请求唯一的追踪 ID。
- 当前 CLI 没有跨进程会话恢复。重启 CLI 会新建会话；本改动不会自动恢复历史消息，也不宣称已实现持久会话存储。

## 如何观察

backend_started 输出 sessionId，便于与上游亲和路由日志关联。assistant_message 新增 Pi 归一化 usage：input、output、cacheRead、cacheWrite、totalTokens。日志和工作台请求记录均能看到，不输出 API Key 或完整请求头。

Pi 的 input 是扣除缓存读取/写入之后的输入数。计算缓存读取占比时，分母应是 input + cacheRead + cacheWrite，不能直接用 input。服务端没有返回缓存明细时，Pi 可能归一化为 0，所以 0 本身不足以区分“确实未命中”和“上游没提供统计”。

验证应分两层：

1. **客户端契约：** 同一会话各轮的 session-id 相同，Responses prompt_cache_key 与它一致，新会话 ID 不同。本地 Responses 和 Chat Completions 集成测试覆盖这些行为。
2. **真实缓存：** 使用同一会话保留相同前缀，查看网关收到的 ID、亲和键及路由，再核验服务实际返回的缓存明细。会话亲和不会保证缓存始终存在，也不能修复被修改的历史前缀或已经失效的 KV 缓存。

历史截图裁剪仍会改变部分请求前缀，本次没有为了缓存而长期携带全部旧图。

OpenAI 标准缓存字段及前缀复用的说明见 [官方 Prompt caching 文档](https://developers.openai.com/api/docs/guides/prompt-caching)；上游自定义会话路由需按其实际实现验证。

## 实测记录（2026-11-05）

客户端修改前，本地真实 Pi 骰子循环的两轮请求均缺少 session-id；修改后两轮头值均与 Pi Session ID、prompt_cache_key 一致。19 项后端测试和 TypeScript 检查通过；新增会话亲和测试还覆盖了多个用户 prompt、新任务隔离和 usage 事件，GUI-Owl 原生工具集成测试也检查了该头。

真实网关测试使用同一个 API Key，没有改变账号配置：

| 实验 | 输入 tokens | 返回缓存 tokens |
| --- | --- | --- |
| 真实 Pi，同一会话三轮 | 2763 / 2783 / 2804 | 0 / 0 / 0 |
| 原始 Responses，两次完全相同的长请求 | 11024 / 11024 | 0 / 10880 |

第二个实验第二轮缓存读取约 98.7%，耗时从 3954ms 降为 2652ms。它携带相同的 session-id 和 prompt_cache_key，证明这条 Luna 链路能够报告实际缓存命中。短请求没有命中的原因尚未确定；不能把两个不同实验的结果直接解释为某个确定的长度阈值，或证明此前所有未命中都由请求头缺失导致。

上游排查可关联的逻辑会话 ID：短 Pi 实验 `01a1abae-c6a5-73fb-b18d-41ccfd25273f`；长请求对照 `dba62ea0-786d-45ac-add7-2e8402f1c7aa`。核验收到的 session-id、生成的亲和键、路由目标和原始供方 usage，再判断具体未命中原因。

### 真实 Pi 路径的进一步对照

对相同的长请求，原始 Responses 的 stream=true 和 stream=false 均报告 cached_tokens=10880，说明至少该对照中的流式通道能传回缓存统计。

真实 Pi 使用默认目录输出上限 128000 时，同一会话两轮输入为 11660 / 11680 tokens，均未报告命中。临时仅将输出预算设为 32 的另一组真实 Pi 实验，第二轮报告 cacheRead=11520、非缓存 input=160。两组实验会话 ID 不同，不能据此断言 128000 是唯一根因。

项目现通过 Pi 原生 modelOverrides 将 gpt-6-luna 的 maxTokens 显式配置为 4096，位置为 backend/models.json；这是当前任务的单轮输出预算，不是模型能力上限或上下文窗口，不在代码中按模型名写死。需要长篇输出时可调整该配置。GUI-Owl 的配置保留。

最终按正式项目配置、不临时覆盖请求选项复测：

| 轮次 | 总输入 tokens | cacheRead | 非缓存 input | 任务耗时 |
| --- | --- | --- | --- | --- |
| 首轮 | 11660 | 0 | 11660 | 5505ms |
| 同一 Pi 会话后续轮 | 11680 | 11520 | 160 | 1848ms |

第二轮缓存读取约 98.6%。这是通过正式会话工厂及真实 Luna 服务得到的结果，并非本地模拟。会话 ID 为 `01a1abb6-3459-7170-810e-e244c0a31e33`，北京时间 20:36:47–20:36:54。此结果证明当前配置在该实验中能够命中，不保证所有短请求、截图任务或后续轮次都命中；旧配置未命中的全部原因仍需上游路由/缓存日志确认。
