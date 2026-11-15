# 原始模型上下文查看器

工作台输入区下方的“原始上下文”打开 `/context.html?conversation=<id>`。可按时间选择当前会话的一次 SDK 请求，切换 Plain text 与 JSON，复制当前视图或下载完整请求 JSON。

采集点为 Pi SDK `onPayload`，已经完成上下文投影与模型协议编码。该数据是本地准备交给网关的请求体，不证明网关实际转发内容或模型隐藏上下文，不包含请求 URL 或认证头。已配置密钥若出现在正文中会脱敏。

Plain 按字段和消息顺序展开工具结果 JSON；JSON 保留请求体结构。两种屏幕视图都折叠 `data:image` Base64，下载保留完整数据。

RequestStore 将元数据与正文按 conversation 持久化到 `dataDir`，内存正文缓存容量复用 `observationRetention`。SSE 只发送请求标识、角色、模型和时间；`GET /api/conversations/:id/model-requests` 列出索引，`GET /api/conversations/:id/model-requests/:requestId` 按需返回正文。服务重启和内存淘汰后仍可读取，活动分支回退后不再展示被移除分支的请求。
