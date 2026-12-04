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

地址固定为 `http://127.0.0.1:4331`，只监听本机。`--restart` 通过本机 `POST /api/shutdown` 检查主会话和后台子任务。忙碌时接口返回 409，空闲时在同一次检查中停止接收新任务，再关闭旧实例。脚本随后在同一端口启动。命令行后台运行必须加 `--background`。

需要 backend 与 frontend 依赖、Node >=22.19、已授权 USB 手机，以及正在运行的 Orbit Phone 电脑连接和无障碍服务。视频使用 WebCodecs H.264，推荐 Chrome/Edge。

模型读取 `backend/.env` 的 `API_KEY`、`BASE_URL`、`DEFAULT_MODEL`，异步任务队列读取同文件的 `REDIS_URL`。端口、浏览器、手机地址、请求超时、缓存容量、`dataDir` 和 `titleGeneration` 集中在 `backend/ui.config.toml`。语音识别等 DeepSeek 服务的 key 只从 `.env` 的 `DEEPSEEK_API_KEY` 读取，由后端注入；`ui.config.toml` 被 git 跟踪，不放任何密钥。联网搜索/抓取（`web_search`/`web_fetch`）的端点、超时、并发与预算集中在 `backend/harness.config.toml` 的 `web` 段。设备连接按需保障：纯联网任务不要求手机在线，首次 phone 工具执行时才建立连接，且每次 phone 工具执行前都验证可用。标题生成默认使用 `deepseek-flash`，提示词、超时、token 上限、标题长度和思考强度均在配置中声明；首条消息先产生截断兜底标题，再通过一次无工具的小模型请求生成标题，手动标题不会被自动覆盖。

## 会话与持久化

每个 conversation 对应一个独立 Pi `SessionManager` JSONL 会话树。新建会话不会清空旧会话；已有空会话时优先复用，避免反复创建空白记录。会话支持手动重命名和确认后删除，运行中的会话禁止删除，删除最后一个会话时自动补一个空会话。不同主会话可以同时运行。同一会话内的用户消息与后台汇报串行执行，已受理的用户消息优先。手机工具与人工手机接管跨会话独占物理设备。单实例 Steel 浏览器由使用它的任务或人工接管会话持有，空闲浏览器会话可先收尾再交接。

`dataDir` 下每个会话保存：

- `conversation.json`：标题、时间、模型、状态、Pi 文件和恢复位置。
- `events.jsonl`：完整工作台事件与 `history_rewound`。
- `pi/`：SDK 原生模型上下文与会话树。
- `observations/`：模型可见观察、PNG Base64 和元数据。
- `requests/`：原始模型请求诊断。

运行目录已被 gitignore，不能通过 HTTP 静态资源访问。密钥在落盘前脱敏。内存 `eventRetention` 只限制全局 SSE 重放窗口，`observationRetention` 只限制内存缓存，不再淘汰磁盘历史。

正常重启后恢复消息、工具卡、观察、请求诊断和 Pi 上下文。重生成使用 `orbit_task_checkpoint` 与 `navigateTree(..., { summarize: false })`，恢复时显式还原活动 leaf；UI 只显示活动分支，不撤销已经执行的手机动作。异常退出留下的未完成任务标记为 `task_interrupted`，不自动续跑模型、等待计时器或手机动作。

附件元数据写入 `user_message.attachments[]`，二进制独立保存在 ArtifactStore。发送带附件的消息时，附件清单文本拼接进模型 prompt、内联图片随请求发送，同时发布 `harness_context` 事件（`kind: attachments`）留存注入的确切清单与图片双轨报告（内联/跳过及原因），执行时间线以「附件上下文注入」节点展示。用 `taskId` 将成功的 `tool_execution_end`（`tool === "artifact_deliver"`）关联到回复，卡片读取 `result.artifactId, name, mimeType, bytes, title?, summary?, isImage, previewable`。工件内容 URL 按当前会话和工件 ID 组成。历史重生成会同步回退交付事件，已存档文件仍在工件列表中。

## 异步子任务

主代理通过 `task_create` 派发独立工作，使用 `task_status` 查询状态，使用 `task_cancel` 取消。每个子任务使用独立 Pi 会话、环境和联网预算。默认开放联网、Computer 和 Browser。REST 可以显式指定手机能力，受同一个物理设备占用规则约束。`task_resume` 为已结束的任务创建新代次并复用原 Pi 历史。

Pi 历史、SQLite 账本和侧聊 JSONL 保存在 `[subagent].sqlitePath` 所在目录。BullMQ 通知执行，Redis Stream 唤醒已登记的命令。Stream 写端关闭离线队列，重连与周期对账从 SQLite 补派，Stream 从最后一次写入起一小时后过期。普通命令和 `ask_human` 回答在 Pi JSONL 中出现带对应 `msgId` 的完整条目后才记为 `applied`。回答与取消按当前代次和问题 ID 裁决。

命令和续跑的 REST 请求及 `task_send`、`task_resume` 可指定预期的 `runSeq`。代次冲突时 REST 返回 409 和当前任务。续跑在 SQLite 事务内核对最新代次已终结后创建下一代。待答与终态任务各自携带 `unreadToken`，附带 token 的已读请求仅标记仍匹配的当前代次和未读事件。

工作台通过系统 Perl 的 `flock` 在账本目录取得实例锁，再打开 SQLite 并恢复任务。进程退出时由内核释放锁。子任务的终态及授权工件清单在同一个 SQLite 事务内提交，父会话从提交时起可读取整批工件。

主代理通过 `task_group` 开组、封组。任务组成员固定到派发时的代次，状态和标题随组返回。封组后等固定成员全部结束，生成一次全员汇报。普通子任务按同一会话合批。自动汇报可交付该批次已授权的工件，也可通过 `report_deliver_markdown` 合成 Markdown 文件。同批同名文件复用首次交付的工件，交付事件保留 `report_deliver_markdown` 工具名且同一工件只登记一次交付。用户停止的批次记录为 `paused_by_user`。失败批次按 `[subagent]` 配置退避重试，耗尽后记录为 `report_failed`。崩溃恢复使用 Pi 会话里的批次标记识别已注入或已回复的汇报。

REST 会话快照附带子任务、任务组和全局 `cursor`。子任务详情附带侧聊事件、命令及全局游标，可从该游标续接 SSE 的 `async_task_event`、`async_task_command_updated`、`async_task_group_updated` 和任务状态更新。REST 与 SSE 共用账本中的任务 `version`。会话摘要中的 `runningSubagentCount` 包括排队、执行和收尾中的子任务，`unreadSubagentCount` 统计最新代次里尚未读的终态与待回答子任务。

## 页面行为

- 左栏按日期分组显示会话标题和真实状态；桌面左右栏可拖拽和折叠，中小屏使用抽屉或对话/手机视图。
- 中栏保留流式 Markdown、执行过程、精简工具状态、任务列表、ask_human、消息复制/编辑、模型与思考强度选择。完成后过程默认折叠，最终答复保持可见；中央不重复显示会话标题和任务指标，工具卡不展开原始参数/结果。
- 输入支持 Enter 发送、Shift+Enter 换行和 IME；编辑重生成替换活动 UI 分支，但不撤销手机动作。
- 右栏仅保留实时状态、暂停/恢复、全屏、折叠和画面；观察页展示截图、App/采集时间与点击位置，不堆叠设备诊断指标。暂停或折叠不会停止 Agent。
- 历史观察按需读取当前会话的持久化截图，支持放大和点击 pin；实时画面与历史观察明确分开。
- 页面刷新通过全局 SSE 与磁盘快照恢复。A/B 会话按 `conversationId` 分桶，使用 cursor 续传、每会话 sequence 去重，切换不重连事件流。
- “导出事件”保存当前会话活动事件 JSONL；“原始上下文”打开当前会话的请求诊断页面。

## HTTP 接口

- `GET /api/bootstrap`：serverId、cursor、会话摘要、模型能力与工具 Schema 目录（名称、标签、描述、参数 schema）。
- `POST /api/conversations`：新建空会话，已有空会话时复用。
- `PATCH /api/conversations/:id`：手动重命名。
- `DELETE /api/conversations/:id`：确认后停止接收上传，中止接收中的请求并等待在途写入结束。删除会话数据、工件原件和相关授权，并尽力清理当前绑定的 Computer 沙盒，返回替代会话 ID。
- `GET /api/conversations/:id`：状态、活动分支完整事件与 `asyncTasks`。
- `POST /api/conversations/:id/uploads` 以原始字节上传单个文件，`X-File-Name` 为 `encodeURIComponent(file.name)`，`Content-Type` 为文件 MIME。201 返回 `artifactId, name, safeName, mimeType, bytes, sha256, isImage, previewable, contentUrl`。Computer 同步成功附 `sandboxPath`，失败附 `sandboxSyncError`，原件仍可下载。超过 64 MiB 返回 413，并发上传达到配置上限时返回 429。
- `POST /api/conversations/:id/messages` 接受 `{prompt?, attachments?: string[]}` 及模型设置。正文和附件至少有一项。附件 ID 必须归本会话所有或已被授权，未知或未授权返回 404。
- `POST /api/conversations/:id/messages/:taskId/regenerate` 使用相同消息格式。省略 `attachments` 时沿用原消息附件，显式传空数组可清除附件。
- `GET /api/conversations/:id/artifacts` 返回 `{artifacts: [...]}`，每项包含元数据、来源和当前活动分支中的 `delivered` 状态。
- `GET /api/conversations/:id/artifacts/:artifactId/content` 以流式响应下载。加 `?inline=1` 可预览服务端按扩展名确认的类型，光栅图还须通过文件头检查。`maxBytes` 为可选的正整数字节上限，文本预览取前 128 KiB 加一个字节以判断截断。
- `GET /api/conversations/:id/tasks` 返回 `{ tasks }`，`GET /api/conversations/:id/tasks/:taskId` 返回 `{ task }`。
- `POST /api/conversations/:id/tasks` 接受必填的 `instruction` 与可选的 `title`、`capabilities`、`model`、`groupId`，返回 201 `{ task }`。
- `POST /api/conversations/:id/tasks/:taskId/commands` 接受 `{ runSeq, type, text }`。受理时返回 202。代次已变化或当前代次已停止接收命令时返回 409，`reason` 分别为 `run_seq_mismatch` 或 `task_already_finished`。
- `POST /api/conversations/:id/tasks/:taskId/resume` 接受 `{ runSeq, instruction, capabilities? }`，返回新代次的 `{ task }`。代次已变化或当前代次尚未终结时返回 409，`reason` 分别为 `run_seq_mismatch` 或 `task_not_terminal`。
- `POST /api/conversations/:id/tasks/:taskId/cancel` 接受 `{ runSeq }`，返回 `{ task, outcome }`。代次已变化时返回 409，`outcome` 为 `run_seq_mismatch`。这三个操作均要求正整数 `runSeq`。
- `POST /api/conversations/:id/tasks/:taskId/read` 接受 `{ runSeq?, token }`。只有与当前代次的 `task.unreadToken` 严格相等的非空 `token` 才会清除未读状态。
- `GET /api/conversations/:id/tasks/:taskId/detail` 返回任务、历史事件、命令及 SSE 游标。副作用核验列表同时位于 `task.pendingSideEffects` 和顶层 `pendingSideEffects`。每个代次的终态事件可从 SQLite 账本恢复。
- `POST /api/conversations/:id/tasks/:taskId/side-effects/:effectId/resolve` 接受 `{ resolution, note?, runSeq? }`，其中 `runSeq` 对应副作用记录的来源代次。`resolution` 支持 `verified_done`、`verified_not_done` 和 `approve_once`。成功返回 `{ task, effect }` 并推送 `async_task_updated`。会话归档、代次不匹配或已核验/授权时返回 409，任务或副作用不存在时返回 404。
- `GET /api/conversations/:id/task-groups` 返回 `{ groups }`。组的 `version` 随成员加入、成员状态变更、封组和建批递增，更新通过 `async_task_group_updated` 推送。
- `POST /api/conversations/:id/cancel` 停止当前主会话 turn。
- `POST /api/conversations/:id/questions/:toolCallId/answer`。
- `GET /api/conversations/:id/observations/:observationId`。
- `GET /api/conversations/:id/model-requests[/:requestId]`。
- `GET /api/events`：带 conversationId 和全局 cursor 的 SSE。
- `GET /api/video`：设备级只读 scrcpy H.264 流。

旧的无会话作用域接口已移除。HTTP 继续校验 Host、Origin、请求体和 CSP；只托管 `frontend/dist` 的受控入口与构建 assets，不提供任意文件读取。

子任务 Worker 消费前，启动恢复在 SQLite 中结算旧代次，并以主会话 Pi JSONL 核对派发锚点和汇报批次。已确认派发的未结束代次标为中断并置为未读；收尾中的代次有完整终态回复时记为完成。续跑创建新代次，并为旧会话末尾缺失的工具回执追加错误结果。有外部副作用的调用需先用只读工具核验，或由用户为同一工具和参数授予一次重试。

## 验证

```sh
npm --prefix backend run check
npm --prefix backend test
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix phone-runtime/host test
```

后端测试使用临时数据目录与假模型上游，覆盖跨重启上下文隔离、重生成后的分支恢复、中断幂等恢复、多主会话并发、观察持久化、SSE 背压和跨站拒绝。前端测试覆盖事件投影、SSE 合并、Markdown 安全和视频协议。视觉验收通过固定 4331 服务与 Playwright 执行，截图保存在 `traces/workspace-visual/`。

### 个人文件资料库与会话引用

资料库默认持久化在 `.data/library/`。资料库文件以 `fileId` 标识。收藏和引用都会复制原件，因此删除会话后仍可下载收藏，删除资料库文件后仍可读取和重生成已引用它的历史消息。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /api/library/files?q=<keyword>` | 返回 `{ files }`，按创建时间倒序。可省略搜索词，搜索时按展示名或安全文件名做大小写不敏感的子串匹配。 |
| `POST /api/library/files` | 原始文件字节，头部使用 `X-File-Name: encodeURIComponent(file.name)` 和文件的 `Content-Type`。服务端确认 MIME 和预览资格。201 返回文件元数据。 |
| `GET /api/library/files/:fileId/content` | 默认下载。`inline=1` 仅对允许预览的类型生效，`maxBytes=<正整数>` 可限制返回前缀长度。与会话工件共用安全响应头和流式传输。 |
| `DELETE /api/library/files/:fileId` | 成功返回 204，无此文件返回 404。 |
| `POST /api/conversations/:id/artifacts/:artifactId/save-to-library` | 无需请求体。复制该会话可读的上传或交付工件，201 返回新文件元数据。未知或未授权的工件返回 404。 |
| `POST /api/conversations/:id/attachments/from-library` | JSON 只接受 `{ fileId: string }`。201 返回会话上传响应及 `libraryFileId`。使用返回的 `artifactId` 加入消息的 `attachments`。沙盒同步失败时附 `sandboxSyncError`，仍可发送。会话或文件不存在时返回 404。 |

文件元数据包含 `fileId, name, safeName, mimeType, bytes, sha256, isImage, previewable, createdAt, contentUrl`。所有写请求均校验同源。上传、收藏和引用共用 `attachments.maxConcurrentUploads` 个写槽。资料库与会话工件的下载、预览共用独立的 `attachments.maxConcurrentReads` 个读槽。任一类超限均返回 429。单文件超过 64 MiB 返回 413。
