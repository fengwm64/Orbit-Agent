# 观察的上下文投影

主 Agent 接收截图与紧凑观察：observationId、image（图片像素尺寸）、actionable、inputFocusVerified 与 stability；完整观察、几何与计时留在宿主 details。组件列表、无障碍原始数据只供设备执行绑定和开发者诊断使用，不返回给模型。

连续手机操作在队尾回收紧邻上一张手机截图和对应观察文本，保留动作回执。队尾间隔按当前投影文本的 UTF-8 字节数估算。远处的截图继续保留，直到水位线推进。

图像数、上下文压力或预计缓存收益达到阈值时，水位线批量移除观测或用户消息中的旧图、大体积旧浏览器 DOM 快照正文及较长的旧 `computer_bash` 命令输出。最新含图消息、当前受保护的用户附件图片、最新有效浏览器观察（含有效 DOM 快照的浏览器结果）及最近一条较长命令输出分别受到保护；已进入水位线的受保护用户附件在后续新用户轮次保持稳定，直到下一次水位线推进才解除保护。`browser_act` 的命令回执与观察文本分段，前者始终保留，大快照替换也保留 URL、标签页、待处理对话框与 epoch 行；`computer_bash` 输出替换保留尾部退出码行。PNG、JPEG、WebP 附件按 `harness.config.toml` 的 `attachments` 预算附在用户消息中。

手机端截图先按系统当前可见的系统栏内缩去掉状态栏与导航栏（手势导航按系统上报的条带裁剪，沉浸全屏不裁），再按 720P 预算（`screenshot_max_edge=1280`、`screenshot_max_pixels=921600`）把内容区缩到不超过 720×1280，后端原样以 PNG Base64 发送（`detail: original`），不做二次缩放。观察里的 `image.width/height` 就是设备截图像素尺寸；模型按此坐标系给出 `phone_tap` 的点击坐标，后端原样透传，**手机端按 `imageToScreen`（含内容区偏移）映射回原始屏幕像素执行**，模型不做任何换算。

`task_plan` 和 `task_progress` 将完整任务快照放在宿主 `details` 中，请求保留每次工具回执。SDK 参数校验错误的重复参数文本在首次投影时裁剪。

投影只修改请求副本。队尾回收记录与水位线保存在 Pi 会话分支中，重开或回卷时随分支恢复。新用户轮次沿用所在分支的状态。SDK 上下文压缩保持关闭（`compaction.enabled: false`）。

`model_input.projection.decision` 包含投影模式、估算预算和回收量。每次推进水位线会发布 `harness_context` 的 `context_projection` 事件。请求前缀一致性见 `model_input`，上游缓存实际读量见 `model_input_usage`。

开发者布局展示将融合组件转换为只读的显示节点，可在原图上叠加组件框，也可切换查看原始无障碍。该转换不进入模型请求。

## 等待与循环提醒

下载、安装、加载等异步任务启动后，即使 `actionable=true`，也应等待后核验进度，而不是反复点击进度控件。等待时长由模型按预期耗时与实际进展选择，等待上限仍由 harness 配置约束；无进展时检查原因或请求用户介入。

Pi 的 `transformContext` 在观察投影后检查本轮工具调用历史。相同工具且参数相同达到 `harness.config.toml` 的 `loopDetection.repeatThreshold` 时，会在触发该次连续重复的工具结果请求副本末尾追加纯文本循环提醒，并仅在首次触发时为对应 `callId` 发布 `harness_context` 诊断事件（`kind: loop_warning`，携带注入的确切正文，见 `src/agent/events.ts`）。已触发的循环提醒随对应 `callId` 稳定保留，后续更换参数或追加新的用户消息也不会改写历史提示词前缀。手机动作比较执行参数，只排除 `observationId`；其他工具比较完整参数，忽略对象键顺序。不同工具或不同执行参数打断连续计数，新的用户消息重置计数。提醒不修改原始记录、不标记工具失败，恢复策略由系统提示统一定义。
