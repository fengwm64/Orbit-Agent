# Orbit 工作台

左侧连续对话与执行记录，右侧只读实时投屏。使用原生 ES Modules、CSS、EventSource 和 WebCodecs，HTTP 服务由 backend 提供。消息组件使用 Marked 和 DOMPurify，并通过现有 esbuild 打包；不引入前端框架或 CDN。

在项目根目录双击 `Orbit-Workspace.command`，或执行：

```sh
npm --prefix backend run ui -- --open
```

在这台 Mac 上访问 `http://127.0.0.1:4331`，推荐 Chrome 或 Edge。远程桌面时直接使用这个页面，无需另外打开 scrcpy 原生窗口。

## 模块

- `index.html` / `styles.css`：双栏工作台与窄屏布局。
- `src/app.mjs`：HTTP/SSE 连接、任务状态、输入与操作入口。
- `src/chat/conversation.mjs`：按事件呈现消息、气泡和工具卡片，支持展开参数/结果。
- `src/chat/markdown.mjs`：Markdown 解析与受限内容渲染。
- `src/chat/reply-metrics.mjs`：单条回复的时间与 token 用量口径。
- `src/chat/model-selector.mjs`：输入框模型选择，保留待发送选择，运行时锁定。
- `src/chat/message-actions.mjs`：已发送用户消息的编辑/复制图标与复制反馈。
- `src/chat/message-editor.mjs`：历史消息修改与重新生成、取消恢复草稿与提交期间的草稿保护。
- `src/chat/phone-layout.mjs`：按视频比例与可用高度计算投屏侧栏宽度，响应窗口大小、画面旋转和全屏变化。
- `src/conversation.mjs`：生成的浏览器入口，保留原 URL，避免升级时重启后端会话；不要直接编辑。
- `src/observation/inspector.mjs`：按需加载历史节点树、布局与列表联动、只读属性检查和放大。
- `src/observation/model.mjs`：坐标裁剪、节点标签与搜索/交互筛选，不依赖 DOM。
- `src/video/player.mjs`：H.264 浏览器解码、帧绘制、暂停与恢复。
- `src/video/protocol.mjs`：scrcpy 5.0.1 分包、旋转会话与 SPS 解析，不依赖 DOM。

模型配置和 API Key 留在 backend；前端不读取 `.env`，不直接请求模型，也不绕过既有手机动作与快照校验。视频只供人查看，不自动变成模型输入。

详细说明与验证见 [工作台](../backend/docs/workspace.md)。

桌面导航栏高 44px，页面外边距 8px、两栏间距 10px。投屏侧栏随画面尺寸收放，其余宽度留给对话；侧栏限制在 256–480px，且不超过桌面可用宽度的 44%。窄屏切为上下排列。尺寸规则集中在 CSS 变量中，布局组件不读取手机接口，也不重新连接视频。

“观察手机”卡片的“查看布局”可检查无障碍诊断采集到的结构化节点，支持按采集时坐标还原与点选查看。Agent 只接收截图。数据流、保留范围见 [观察可视化](../backend/docs/observation-view.md)。

## 回复排版

每轮用户任务对应一个带边框的 Orbit 回复框，包含过程文字、工具调用、最终答复和任务状态。执行过程中展开“执行过程”；任务完成后默认折叠，最终答复保持可见，可手动重新展开查看工具参数、结果和“查看布局”。失败和停止时保留过程展开，便于检查原因。按 taskId 归组，工具按 taskId + toolCallId 区分，避免多轮对话串扰。

回复支持标题、粗体、引用、列表、表格、行内代码和代码块。用户输入保持原文。流式文本独立保留 Markdown 源码，每个动画帧至多渲染一次，最终消息立即完成渲染；不能从已经排版的 DOM 文本拼接下一段。

每条回复气泡右上角展示该次模型调用的耗时、Input、Output 和 Cache，而非整个任务的累计统计。耗时优先使用 Pi 的单次响应 `durationMs`，不包含此前的工具执行；未保存该字段的事件可由请求开始/消息结束时间估算，显示 `≈`。流式阶段显示“生成中”，没有返回的用量显示 `—`。Input 是总输入（Pi 的 input + cacheRead + cacheWrite），Cache 是其中命中的 cacheRead，悬停可查看口径与缓存写入量。

归组后，回复框右上角显示当前/最终模型响应的统计，中间模型响应的各自统计保留在展开的执行过程中；整轮任务的耗时与调用次数显示在框内底部，不混为单次模型耗时。刷新恢复也按同样规则重建已完成的折叠状态。

输入框左下角可选择模型，选项由服务端根据 `DEFAULT_MODEL` 和 `backend/models.json` 生成。所选模型随下一条消息生效，任务运行时锁定；切换模型继续使用同一个 Pi 会话与手机上下文，新建会话保留当前选择，重启服务后读取环境变量中的默认模型。旧版后端不具备此能力时，选择器只显示当前模型并禁用。

已发送的用户消息右下角显示编辑与复制图标。编辑将原文带回输入框，“保存并重新生成”替换该轮消息，移除该轮旧回复和之后的对话；Pi 的活动上下文同步回退，刷新或其他页面重连也只显示新分支。取消或提交成功时恢复原草稿，网络等待期间新写入的草稿不会被清空。运行中可起草修改，待任务结束或停止后提交。旧版后端没有历史修改能力时禁用编辑，避免误把修改追加为新消息。复制保留原文的换行和格式标记，成功/失败均有反馈。

回退对话不能撤销已执行的手机动作。重新生成时清空旧快照与宿主请求缓存，Agent 根据当前手机状态重新观察和操作。

使用 [Marked](https://marked.js.org/) 解析，并使用 [DOMPurify](https://github.com/cure53/DOMPurify) 清理输出。原始 HTML 以文本显示，图片显示替代文字，链接限制为 HTTP(S)/mailto，代码和表格在气泡内部滚动。

`npm run ui` 会通过 preui 自动打包消息组件。修改 `src/chat/` 后，也可在项目根目录执行：

```sh
npm --prefix backend run build:ui
```

依赖由 backend/package.json 与 lockfile 固定，复用已有 Marked/esbuild，只额外安装 DOMPurify；frontend 无需单独 npm install。只生成一个浏览器 ES 模块，不生成 source map。


工作台只运行一个实例，前端和 API 共用配置端口4331。不额外启动前端服务，不用递增端口保留旧实例。更新时先停止原服务，再使用同一启动命令；重复启动会明确退出，不自动换端口。
