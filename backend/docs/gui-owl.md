# GUI-Owl 备用模型配置

默认模型现已在 backend/.env 和 .env.example 中切回 gpt-6-luna。GUI-Owl-1.5-8B-Instruct 保留在 backend/models.json，供后续子代理选用；当前尚未接入子代理调度。API_KEY、BASE_URL 保持现有配置，不新增环境变量。没有下载模型权重或安装推理框架。

backend/models.json 使用 Pi 原生配置登记模型：

- 图像与文字输入，Instruct 非思考模式。
- 上下文 32768 tokens，来自官方模型配置和部署示例。
- 项目单次输出上限配置为 4096 tokens；这是可调整的项目设置，不是宣称模型只能生成 4096 tokens。
- 使用 Chat Completions；system 角色，不发送 developer、reasoning_effort 或 store 字段。
- 不配置网关价格；Pi 对未配置费用的默认估算不能当成真实账单或免费推理。

createOrbitSession 加载这个项目文件，并将 BASE_URL 注入 provider。模型名来自 DEFAULT_MODEL，协议来自对应模型元数据，没有按模型名写分支或静默回退到 Luna。内置 gpt-6-luna 仍可通过修改 DEFAULT_MODEL 选回，继续使用其 Responses 元数据。backend_started 现在记录实际选中协议，不再固定打印 openai-responses。

## 网关验证记录

2026-11-05 服务端配置调整后，真实 Pi 工具循环已通过：模型调用一次 roll_dice，工具返回 4，模型下一轮回答“掷出的点数是 4”。共两轮、一次工具调用、零工具错误，约 5.6 秒。以下 HTTP 400 为调整前的诊断记录，当前已解除。

缓存也已实测：连续三次发送相同的 2804-token 文字请求，第二、三次均返回 `prompt_tokens_details.cached_tokens=2688`，约占输入的 95.9%。三次请求耗时分别约 1463 / 568 / 582 ms。首轮缓存明细为 null；不能把未提供统计直接解释为实际零命中。这个固定前缀实验确认服务链路支持缓存，不代表手机任务每轮均有相同命中率；历史截图裁剪会改变部分前缀。目前应用事件日志没有输出 usage。

模型列表包含精确的 GUI-Owl-1.5-8B-Instruct ID。普通文字请求在 /responses 和 /chat/completions 均返回 HTTP 200。

真实 Pi 骰子工具测试返回 HTTP 400：

```text
"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set
```

Responses 路径带工具时虽然返回 HTTP 200，但得到的是包含 `<tool_call>` 标记的普通 output_text，不是 function_call，因此不能据此宣布 Agent 工具循环成功。当前没有执行手机操作。

这是服务端工具解析配置缺失，客户端改模型名、角色或协议不能自动补上。需要部署方为模型启用自动工具调用及匹配其 chat template 的解析器。该模型官方模板使用 Hermes 风格的 `<tool_call>` JSON，通常可使用：

```sh
--enable-auto-tool-choice --tool-call-parser hermes
```

具体须与服务端 vLLM 版本和实际模板匹配。第三方网关需要其部署方调整。调整后重新运行：

```sh
cd backend
npm start -- "请只调用一次 roll_dice 掷六面骰子，再根据工具结果报告点数。"
```

应看到 tool_execution_start / tool_execution_end 和第二轮模型回答，才算工具闭环接通；本次复测已满足。不在客户端执行模型文本中的任意 XML/JSON 来掩盖服务端配置问题。

参考：[官方模型卡](https://huggingface.co/mPLUG/GUI-Owl-1.5-8B-Instruct)、[官方模型配置](https://huggingface.co/mPLUG/GUI-Owl-1.5-8B-Instruct/blob/main/config.json)、[官方聊天模板](https://huggingface.co/mPLUG/GUI-Owl-1.5-8B-Instruct/blob/main/chat_template.json)、[vLLM 工具调用部署说明](https://docs.vllm.ai/en/stable/features/tool_calling/)。

图像实测也通过：使用已有小红书截图，只读调用正确识别“广州美食攻略”，HTTP 200，单次约 3.8 秒。项目本地集成测试覆盖自定义模型的 Chat Completions、system 角色、max_tokens、图像能力元数据及两轮原生工具调用；18 项后端测试通过。该本地测试不代表远端未启用解析器的服务已经具备工具能力。
