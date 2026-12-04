# tools

将设备能力包装为 Pi 工具：名称、描述、参数 schema、执行函数、模型可见结果和宿主 details。参数验证在工具入口完成，设备状态与快照验证由执行层继续负责。

模型结果与宿主结果分离：`content` 只放模型下一步需要的紧凑纯文本和最新截图，不包装 JSON，不回显完整参数，不携带诊断字段。观察使用统一的“观察 / 截图尺寸 / 稳定性 / 可操作 / 输入焦点已核验”文本；完整观察、设备协议、动作状态和计时放在 `details.summary`，工作台和上下文投影只读取结构化 details，不解析模型文本。

此目录不包含 ADB 命令或 HTTP 实现。MCP 工具与本地工具可以注册给同一个 Agent，但不必先把本地工具全部转成 MCP。

手机动作共用 phone-action-result.ts；观察层在动作后附加同一路径采集的截图和元数据，保留原生派发事实。PhoneActionQueue 将原生与 ADB 动作放在同一个串行队列中。

工具及参数说明遵循 [Harness 提示词编写准则](../../docs/prompt-writing.md)。授权、敏感操作和人工接管策略由 [系统提示](../agent/system-prompt.ts) 统一定义，工具不重复声明政策。

catalog.ts 不是第二处工具声明：它只按注册顺序把各 tools/*.ts 的 name/label/description/parameters 投影给工作台 Schema 标签页，随 `/api/bootstrap` 下发。

phone_tap 与 phone_drag 都使用当前观察的截图像素坐标；拖拽由后端按观察的 imageToScreen 转换为设备 RPC 所需的整屏比例。phone_scroll 只接受方向与可见内容比例，条件 Schema 分别限制纵向 0.1–0.9、横向 0.1–0.8，由设备按内容区生成手势并消除 fling。详见 [拖拽说明](../../../phone-runtime/docs/drag.md) 与 [滚动说明](../../../phone-runtime/docs/scroll.md)。

`task_plan` 在多步任务开始时接收目标与有序步骤（`id`、`title`，可选 `status`、`evidence`），最后一步核验用户目标。创建或重规划可记录已有进度。连续的已核验前置步骤可标为 `done`，首个未完成步骤可标为 `blocked` 或进入 `in_progress`，后续步骤保持 `pending`。`task_progress` 每次只接收当前 `stepId`、`done` 或 `blocked`，以及一条短 `evidence`。Harness 管理进度。完成时推进下一步，受阻时停在原步骤，恢复后可用同一 ID 报告完成。模型收到简短回执，工作台从 `details.summary` 读取完整快照。新用户任务开始时清空执行中的计划。

`agent_wait` 以可取消的异步计时器挂起本轮。等待期间不调用模型或操作手机，到时由 Pi 继续；若本会话已使用手机，唤醒结果附带一次新观察（纯联网任务不因此建立设备连接）。时长上限来自 `backend/harness.config.toml`。工作台通过 `tool_execution_update` 显示预计唤醒时间与等待说明。计时不跨进程持久化。

`ask_human` 不操作手机，等待用户在工作台回答，不设自动超时。工作台经 `POST /api/questions/<toolCallId>/answer` 提交答复，若本会话已使用手机，答复后附带一次新观察。`createHarnessTools` 注入回答通道和观察能力；取消任务会中止等待。设备层不负责识别需要人工接管的界面。

`web_search` / `web_fetch` 不操作手机：后端经 DeepSeek Search/Fetch API 检索与抓取（`src/web/deepseek-web.ts`），模型只看瘦身文本——搜索给标题、网址、站点、日期、权威度标签与摘要（清洗上游杂讯：标题「A - A」重复拼接只留一份、摘要开头重复标题行去掉、实体匿名占位符换类别标签、条目间空行分隔），抓取给标题与截断后的 Markdown（图片只留 alt）；完整结构放 `details.summary`。两者声明 `executionMode: 'parallel'`：同轮纯联网批次并发执行，与手机动作同批时整批串行。端点、超时、并发与预算集中在 `harness.config.toml` 的 `web` 段；一批超过参考规模只警告（`harness_context` 事件 `kind: web_budget` + 该批源序第一个结果的提醒文本），任务累计到硬阈值后同类调用不再发往上游（同时发布 `kind: web_budget_block` 事件）。密钥只从 `backend/.env` 的 `DEEPSEEK_API_KEY` 读取。手机工具经懒加载代理注册：创建会话不触碰手机，首次执行才建立连接，初始化失败返回可恢复的 `phone_unavailable`（不终止任务）。
