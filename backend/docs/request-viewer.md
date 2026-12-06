# 原始模型上下文查看器

工作台输入区下方的“原始上下文”打开 `/context.html?conversation=<id>`。可按时间选择当前会话的一次 SDK 请求，切换 Plain text 与 JSON，复制当前视图或下载完整请求 JSON。

采集点为 Pi SDK `onPayload`，已经完成上下文投影与模型协议编码。该数据是本地准备交给网关的请求体，不证明网关实际转发内容或模型隐藏上下文，不包含请求 URL 或认证头。已配置密钥若出现在正文中会脱敏。

Plain 按字段和消息顺序展开工具结果 JSON；JSON 保留请求体结构。两种屏幕视图都折叠 `data:image` Base64，下载保留完整数据。

RequestStore 默认把最近的请求保存在内存中，容量由 `observationRetention` 控制。SSE 只发送请求标识、角色、模型和时间。`GET /api/conversations/:id/model-requests` 列出索引，`GET /api/conversations/:id/model-requests/:requestId` 按需返回正文。

在 `ui.config.toml` 中启用 `debugRequests` 后，调试记录保存到 `dataDir` 同级的 `debug/requests/<conversationId>/`，所有会话共享 `debugRequestsMaxBytes` 配额。达到上限时淘汰最旧的文件。工作台通过 `capabilities.debugRequests` 报告该开关。
