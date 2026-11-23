# 网关备用模型

核对日期：2026-11-08。配置集中在 `backend/models.toml`；沿用后端 `API_KEY`、`BASE_URL`，默认仍为 `gpt-6-luna`，GUI-Owl 保留。九个精确模型 ID 均已在当前网关 `/models` 中找到。

## 容量与模态

下表容量取自 Pi 内置目录（本项目 `models.toml` 只覆盖思考映射，不再覆盖 contextWindow/maxTokens），单位均为 token。上下文窗口通常包含输入与输出，不能同时用满两列。输出预算也可能包含思考 token，不等于最终回答长度。

| 网关 ID | contextWindow | maxTokens | 厂商声明的输入模态 | 规格来源 |
| --- | ---: | ---: | --- | --- |
| deepseek-flash | 1,000,000 | 384,000 | 文本、图像 | [DeepSeek 模型定价与规格](https://api-docs.deepseek.com/quick_start/pricing/)：当前映射 DeepSeek-V4.1-Flash-1017，公布 1M / 384K |
| hy4 | 1,048,576 | 65,536 | 文本、图像 | [腾讯正式版公告](https://www.tencent.com/tencent-launches-hy4-joining-the-ranks-of-the-worlds-leading-open-source-ai-models/)确认视觉；[OpenRouter 腾讯端点目录](https://openrouter.ai/api/v1/models/tencent/hy4/endpoints)给出精确容量 |
| gpt-5.6-terra | 272,000 | 128,000 | 文本、图像 | [OpenAI 模型页](https://developers.openai.com/api/docs/models/gpt-5.6-terra)；此处为 Pi 内置目录值，`models.toml` 仅覆盖思考映射 |
| kimi-k3 | 1,048,576 | 1,048,576 | 文本、图像、视频 | [K3 接入说明](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart)：默认输出 131,072，可设至 1,048,576；[官方排障说明](https://www.kimi.ai/help/kimi-api/api-troubleshooting)明确实际输出不能超过窗口减输入 |
| LongCat-2.5 | 1,048,576 | 262,144 | 文本、图像、视频 | [模型参数](https://longcat.chat/platform/docs/api/model-params)、[视觉输入](https://longcat.chat/platform/docs/image-video-understanding) |
| mimo-v2.6-flash | 1,048,576 | 131,072 | 文本、图像、视频、音频 | [小米模型页](https://mimo.mi.com/models/en-US/mimo-v2.6-flash)：厂商标 1M / 128K；此处为 Pi 内置目录的二进制值 |
| MiniMax-M3.1-Flash | 1,000,000 | 524,288 | 文本、图像、视频 | [OpenAI 兼容说明](https://platform.minimax.io/docs/api-reference/text-openai-api)、[官方请求 schema](https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json)：推荐输出 131,072，最大 524,288 |
| step-5-preview | 1,000,000 | 64,000 | 文本、图像、视频 | [StepFun 模型页](https://platform.stepfun.ai/docs/en/guides/models/step-5-preview)：1M / 64k |
| mistral-large-4 | 1,048,576 | 262,144 | 文本、图像 | [Mistral 模型页](https://docs.mistral.ai/models/mistral-large)确认视觉及 1M；[OpenRouter Mistral 端点目录](https://openrouter.ai/api/v1/models/mistralai/mistral-large-4-0/endpoints)给出精确容量 |

数值口径：Pi 内置目录对 DeepSeek、MiMo、Step 采用二进制整数边界（如 MiMo 为 1,048,576/131,072），本项目直接沿用，不另行按十进制保守配置。其余使用来源明确给出的整数。Hy4 与 Mistral 的容量来自 OpenRouter 发布的厂商端点元数据，不是当前私有网关的承诺；Mistral 同时存在 524,288 上下文端点，当前网关具体路由仍需上游确认。没有将这些差异伪装成已验证的网关规格。

当前 Pi 输入协议只表达文本和图像，因此这九个模型都登记 `input: ["text", "image"]`。厂商的原生视频、音频能力尚未接入 Orbit，不能仅增加配置枚举就启用。图像登记会让手机截图进入模型请求，避免被当成纯文本模型丢弃。

Pi 的 `maxTokens` 也是默认请求预算；SDK 会根据估算输入扣除上下文与安全余量，特别是 K3 不会直接请求“满窗口输出 + 非空输入”。这仍是本地估算，网关可能有独立配额、路由或 token 上限。扩大窗口不改变 Orbit 现有上下文投影策略，也不意味着每次都会发送或生成这么多 token。

## 推理与协议兼容

九个模型标为具备推理能力。继续通过当前网关的 Chat Completions 使用，不因厂商支持 Responses 就擅自改变网关协议；保留 system 角色及不发送 store 的兼容设置。

DeepSeek、LongCat、MiMo 使用 Pi 的 `deepseek` thinking 格式，在当前会话 `thinkingLevel: off` 时发送 `thinking: {type: "disabled"}`；后续启用推理时会发送 enabled。Terra 使用 OpenAI reasoning_effort，off 映射 none。Kimi、MiniMax 等不可关闭或尚未核实关闭方式的模型不发送禁用参数，保留服务端原生思考模式；没有把 off 强行解释为所有模型都能关闭推理。

Kimi、MiniMax 与 DeepSeek 为回传 assistant 消息启用 `requiresReasoningContentOnAssistantMessages`；Pi 会保留返回的 reasoning 字段与工具调用，缺失时补空 reasoning_content。MiniMax、Kimi、Terra、MiMo 使用 `max_completion_tokens`，其余保持已使用的 `max_tokens`。

## 验证范围

此前九个模型均成功返回过结构化 ping 工具调用。其中 hy4、kimi-k3、MiniMax-M3.1-Flash、step-5-preview 在强制指定函数时 HTTP 400，改用 auto 成功。该结果只证明当时端点与基本工具协议可用，不代表手机任务成功率。

本次在 Pi 加载新配置后另外进行图像输入检查，结果见下方记录。没有通过生成数十万 token 的长回答去验证容量边界，避免不必要的成本；标注的上限依据上述公开资料。

图像实测记录（本次）：经 Pi `streamSimple` 从配置读取模型，向当前网关发送本地生成的 PNG。deepseek-flash、Terra、Kimi、LongCat、MiMo、MiniMax、Step 在 2,048 token 预算下返回蓝色（LongCat 描述为 light blue）。Hy4 在该预算下 finish_reason=length 且无最终文本；改为 8,192 后正确返回三色测试图从左到右 red / green / blue。Mistral 首次将蓝色误判为 Purple，随后对三色图正确返回 red / green / blue。九个模型均接受图像请求并至少一次正确识别测试图；这不是精细截图理解或 GUI 控制能力评测。

本次 `npm --prefix backend run check` 通过；实际 Pi 模型加载与图像请求也验证了模型 JSON、compat 字段和输出参数名称可被当前 SDK 使用。测试调用覆盖了小输出预算，没有验证公开的完整上下文边界，也没有执行手机动作。

## 原有模型复核

同日核对了原有的两款模型：

| ID | contextWindow | maxTokens | Pi 输入 | 推理 / API |
| --- | ---: | ---: | --- | --- |
| gpt-6-luna | 272,000 | 128,000 | text、image | 支持推理，保留 openai-responses；容量为 Pi 内置目录值 |
| GUI-Owl-1.5-8B-Instruct | 32,768 | 32,768（窗口预算，非官方独立输出规格） | text、image | Instruct 非思考版本，保留 openai-completions |

Luna 依据 [OpenAI 官方模型说明](https://developers.openai.com/api/docs/models/gpt-6-luna)：支持图像输入，reasoning.effort 支持 none / low / medium / high / xhigh / max。项目不再人为施加输出限制，也不再显式登记容量——contextWindow/maxTokens 直接沿用 Pi 内置目录；继续沿用 Pi 内置 Responses 协议与推理参数映射。

GUI-Owl 依据作者发布的 [模型卡](https://huggingface.co/mPLUG/GUI-Owl-1.5-8B-Instruct) 与 [config.json](https://huggingface.co/mPLUG/GUI-Owl-1.5-8B-Instruct/raw/main/config.json)：max_position_embeddings=32768，官方 vLLM 示例同样使用 --max-model-len 32768。因此保留 32K 总窗口，没有套用基础模型或其他 Thinking / 大尺寸版本的容量。作者未公布独立最大输出长度；本项目将 maxTokens 设为总窗口预算，实际请求由 Pi 按估计输入及 4,096 安全余量裁减，不再额外限制为 4K。实际可用输出一定少于总窗口，vLLM 服务端还可能设置更低的限制。

两个模型均通过实际 createOrbitSession 加载，确认更新后的容量、模态、推理标记与 API 生效。此次只修改模型元数据，不改变手机工具及上下文保留策略。

原有模型的联网调用检查：使用项目 createOrbitSession、实际配置输出预算和本地三色 PNG。Luna 经 Responses 成功完成请求，但给出的颜色顺序为 Red / blue / green，实际图为 red / green / blue；因此只记录协议与图像请求可执行，不把它当作视觉正确性通过。GUI-Owl 的请求被当前网关以 HTTP 500 / get_channel_failed 拒绝，提示 auto 分组没有该模型的可用渠道；这是当前上游路由不可用，未验证到 GUI-Owl 的实际推理与输出预算是否被服务端接受。配置加载和 TypeScript 检查通过。
