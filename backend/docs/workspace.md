# 本地 Agent 工作台

工作台将持久化会话历史、连续对话、执行记录和手机实时状态放在同一页面。前端使用 React + TypeScript + Vite，生产资源由 backend 静态托管；手机动作与快照校验保持独立。交互只通过 web 工作台进行，不提供 CLI 前端。

## 启动

macOS 双击项目根目录 `Orbit-Workspace.command`，或执行：

```sh
./Orbit-Workspace.command                       # 前台启动（不打开浏览器）
./Orbit-Workspace.command --open                # 前台启动并打开浏览器
./Orbit-Workspace.command --background          # 后台运行并等待就绪
./Orbit-Workspace.command --status              # 只查看状态
./Orbit-Workspace.command --restart --background
./Orbit-Workspace.command --serial <设备序列号>
```

地址固定为 `http://127.0.0.1:4331`，只监听本机。脚本不启动第二个实例、不递增端口、不启动 Vite 开发服务器；`--restart` 先检查全局任务，再只停止本项目旧进程并在同端口重启。命令行后台运行必须加 `--background`。

需要 backend 与 frontend 依赖、Node >=22.19、已授权 USB 手机，以及正在运行的 Orbit Phone 电脑连接和无障碍服务。视频使用 WebCodecs H.264，推荐 Chrome/Edge。

模型读取 `backend/.env` 的 `API_KEY`、`BASE_URL`、`DEFAULT_MODEL`。端口、浏览器、手机地址、请求超时、缓存容量、`dataDir` 和 `titleGeneration` 集中在 `backend/ui.config.toml`。语音识别等 DeepSeek 服务的 key 只从 `.env` 的 `DEEPSEEK_API_KEY` 读取，由后端注入；`ui.config.toml` 被 git 跟踪，不放任何密钥。联网搜索/抓取（`web_search`/`web_fetch`）的端点、超时、并发与预算集中在 `backend/harness.config.toml` 的 `web` 段。设备连接按需保障：纯联网任务不要求手机在线，首次 phone 工具执行时才建立连接，且每次 phone 工具执行前都验证可用。标题生成默认使用 `deepseek-flash`，提示词、超时、token 上限、标题长度和思考强度均在配置中声明；首条消息先产生截断兜底标题，再通过一次无工具的小模型请求生成标题，手动标题不会被自动覆盖。

## 会话与持久化

每个 conversation 对应一个独立 Pi `SessionManager` JSONL 会话树。新建会话不会清空旧会话；已有空会话时优先复用，避免反复创建空白记录。会话支持手动重命名和确认后删除，运行中的会话禁止删除，删除最后一个会话时自动补一个空会话。A 运行时允许查看 B 和起草，但全局执行槽拒绝并行提交。

`dataDir` 下每个会话保存：

- `conversation.json`：标题、时间、模型、状态、Pi 文件和恢复位置。
- `events.jsonl`：完整工作台事件与 `history_rewound`。
- `pi/`：SDK 原生模型上下文与会话树。
- `observations/`：模型可见观察、PNG Base64 和元数据。
- `requests/`：原始模型请求诊断。

运行目录已被 gitignore，不能通过 HTTP 静态资源访问。密钥在落盘前脱敏。内存 `eventRetention` 只限制全局 SSE 重放窗口，`observationRetention` 只限制内存缓存，不再淘汰磁盘历史。

正常重启后恢复消息、工具卡、观察、请求诊断和 Pi 上下文。重生成使用 `orbit_task_checkpoint` 与 `navigateTree(..., { summarize: false })`，恢复时显式还原活动 leaf；UI 只显示活动分支，不撤销已经执行的手机动作。异常退出留下的未完成任务标记为 `task_interrupted`，不自动续跑模型、等待计时器或手机动作。

## 页面行为

- 左栏按日期分组显示会话标题和真实状态；桌面左右栏可拖拽和折叠，中小屏使用抽屉或对话/手机视图。
- 中栏保留流式 Markdown、执行过程、精简工具状态、任务列表、ask_human、消息复制/编辑、模型与思考强度选择。完成后过程默认折叠，最终答复保持可见；中央不重复显示会话标题和任务指标，工具卡不展开原始参数/结果。
- 输入支持 Enter 发送、Shift+Enter 换行和 IME；编辑重生成替换活动 UI 分支，但不撤销手机动作。
- 右栏仅保留实时状态、暂停/恢复、全屏、折叠和画面；观察页展示截图、App/采集时间与点击位置，不堆叠设备诊断指标。暂停或折叠不会停止 Agent。
- 历史观察按需读取当前会话的持久化截图，支持放大和点击 pin；实时画面与历史观察明确分开。
- 页面刷新通过全局 SSE 与磁盘快照恢复。A/B 会话按 `conversationId` 分桶，使用 cursor 续传、每会话 sequence 去重，切换不重连事件流。
- “导出事件”保存当前会话活动事件 JSONL；“原始上下文”打开当前会话的请求诊断页面。

## HTTP 接口

- `GET /api/bootstrap`：serverId、cursor、会话摘要、模型能力、全局活动任务与工具 Schema 目录（名称、标签、描述、参数 schema）。
- `POST /api/conversations`：新建空会话，已有空会话时复用。
- `PATCH /api/conversations/:id`：手动重命名。
- `DELETE /api/conversations/:id`：确认后物理删除会话数据，返回替代会话 ID。
- `GET /api/conversations/:id`：状态与活动分支完整事件。
- `POST /api/conversations/:id/messages`。
- `POST /api/conversations/:id/messages/:taskId/regenerate`。
- `POST /api/conversations/:id/cancel`。
- `POST /api/conversations/:id/questions/:toolCallId/answer`。
- `GET /api/conversations/:id/observations/:observationId`。
- `GET /api/conversations/:id/model-requests[/:requestId]`。
- `GET /api/events`：带 conversationId 和全局 cursor 的 SSE。
- `GET /api/video`：设备级只读 scrcpy H.264 流。

旧的无会话作用域接口已移除。HTTP 继续校验 Host、Origin、请求体和 CSP；只托管 `frontend/dist` 的受控入口与构建 assets，不提供任意文件读取。

## 验证

```sh
npm --prefix backend run check
npm --prefix backend test
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix phone-runtime/host test
```

后端测试使用临时数据目录与假模型上游，覆盖跨重启上下文隔离、重生成后的分支恢复、中断幂等恢复、全局串行、观察持久化、SSE 背压和跨站拒绝。前端测试覆盖事件投影、SSE 合并、Markdown 安全和视频协议。视觉验收通过固定 4331 服务与 Playwright 执行，截图保存在 `traces/workspace-visual/`。
