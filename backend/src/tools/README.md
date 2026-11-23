# tools

将设备能力包装为 Pi 工具：名称、描述、参数 schema、执行函数、模型可见结果和宿主 details。参数验证在工具入口完成，设备状态与快照验证由执行层继续负责。

模型结果与宿主结果分离：`content` 只放模型下一步需要的紧凑纯文本和最新截图，不包装 JSON，不回显完整参数，不携带诊断字段。观察使用统一的“观察 / 截图尺寸 / 稳定性 / 可操作 / 输入焦点已核验”文本；完整观察、设备协议、动作状态和计时放在 `details.summary`，工作台和上下文投影只读取结构化 details，不解析模型文本。

此目录不包含 ADB 命令或 HTTP 实现。MCP 工具与本地工具可以注册给同一个 Agent，但不必先把本地工具全部转成 MCP。

手机动作共用 phone-action-result.ts；观察层在动作后附加同一路径采集的截图和元数据，保留原生派发事实。PhoneActionQueue 将原生与 ADB 动作放在同一个串行队列中。

工具及参数说明遵循 [Harness 提示词编写准则](../../docs/prompt-writing.md)。授权、敏感操作和人工接管策略由 [系统提示](../agent/system-prompt.ts) 统一定义，工具不重复声明政策。

catalog.ts 不是第二处工具声明：它只按注册顺序把各 tools/*.ts 的 name/label/description/parameters 投影给工作台 Schema 标签页，随 `/api/bootstrap` 下发。

phone_tap 与 phone_drag 都使用当前观察的截图像素坐标；拖拽由后端按观察的 imageToScreen 转换为设备 RPC 所需的整屏比例。phone_scroll 只接受方向与可见内容比例，条件 Schema 分别限制纵向 0.1–0.9、横向 0.1–0.8，由设备按内容区生成手势并消除 fling。详见 [拖拽说明](../../../phone-runtime/docs/drag.md) 与 [滚动说明](../../../phone-runtime/docs/scroll.md)。

`task_plan` 在多步任务开始时接收目标与有序步骤（`id`、`title`），最后一步核验用户目标。`task_progress` 每次只接收当前 `stepId`、`done` 或 `blocked`，以及一条短 `evidence`。Harness 管理进度。完成时推进下一步，受阻时停在原步骤，恢复后可用同一 ID 报告完成。模型收到简短回执，工作台从 `details.summary` 读取完整快照。新用户任务开始时清空执行中的计划。

`agent_wait` 以可取消的异步计时器挂起本轮。等待期间不调用模型或操作手机，到时由 Pi 继续；手机会话的唤醒结果附带一次新观察。时长上限来自 `backend/harness.config.json`。工作台通过 `tool_execution_update` 显示预计唤醒时间与等待说明。计时不跨进程持久化。

`ask_human` 不操作手机，等待用户在工作台回答，不设自动超时。工作台经 `POST /api/questions/<toolCallId>/answer` 提交答复，手机会话在答复后附带一次新观察。`createHarnessTools` 注入回答通道和观察能力；取消任务会中止等待。设备层不负责识别需要人工接管的界面。
