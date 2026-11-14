# 本地 Agent 工作台

工作台将连续对话、可读的执行事件和实时投屏放在同一页面。保留原有 CLI 与诊断录制入口，不改变手机动作和快照校验。

## 启动

macOS 双击项目根目录 `Orbit-Workspace.command`，自动选择本机较新的 Node、构建前端、启动后端并打开 Chrome。脚本保证固定端口只有一个实例：已在运行时只报告状态，不会另起服务。常用选项：

```sh
./Orbit-Workspace.command                       # 前台启动（Ctrl+C 停止）
./Orbit-Workspace.command --background          # 后台运行，等待就绪，日志 traces/workspace.log
./Orbit-Workspace.command --status              # 只查看当前实例
./Orbit-Workspace.command --restart --background --no-open   # 保存会话记录后同端口重载
./Orbit-Workspace.command --serial 10AFCX0JSF0081X          # 多台设备时指定手机
```

`--restart` 会先确认没有运行中的任务、把会话事件导出到 `traces/workspace-events-*.jsonl`，只停止本项目旧进程再在同一端口重启；端口被其它程序占用时直接报错，不会停止无关服务。也可以直接调用底层脚本：

```sh
npm --prefix backend run ui -- --open
npm --prefix backend run ui -- --serial 10AFCX0JSF0081X
```

需要现有 backend 依赖、Node >=22.19、已授权 USB 手机，以及正在运行的 Orbit Phone 电脑连接和无障碍服务。本机默认 Node 过旧时，在命令前加 `env PATH=/opt/homebrew/opt/node/bin:$PATH`。

地址为 `http://127.0.0.1:4317`，仅监听本机，适用于远程桌面连接这台 Mac 后使用。视频使用 WebCodecs H.264，推荐 Chrome/Edge。前端依赖统一由 backend 的 npm ci 安装；无需安装 FFmpeg、Electron 或更新手机 APK，复用现有 scrcpy 官方便携包缓存。

模型仍读取 `backend/.env` 的 `API_KEY`、`BASE_URL`、`DEFAULT_MODEL`。监听端口、浏览器名称、手机连接地址/设备端口、请求超时、事件保留数量等集中在 `backend/ui.config.json`；视频参数和 scrcpy 版本继续使用 `phone-runtime/host/src/mirror/config.json`。

## 页面行为

- 左侧按任务显示用户消息与 Orbit 回复框；过程文字、工具卡片、最终答复和任务状态都在同一个框内。执行中展开过程，完成后默认折叠，最终答复仍可见；失败/停止时保留过程便于检查。工具原始参数和结果可逐项展开。不会输出模型内部思考。回复支持列表、表格、链接和代码块，原文与渲染内容分开保存。
- 每条回复框右上角显示该次模型调用的耗时和 Input / Output / Cache。Input 包含缓存，Cache 是其中命中的缓存读取；缺失字段显示 `—`，历史事件估算时间显示 `≈`。新事件记录 Pi SDK 的原生 `durationMs`，不改用整轮任务耗时。
- 顶部显示准备、运行、停止、结束和失败状态，以及当前步骤、模型轮数、已结束的工具调用次数与耗时。不生成虚假的完成百分比。
- 工具错误标为“需恢复”，由模型继续处理。循环结束显示“本轮结束”，不等于宿主已经独立验证业务目标成功。
- 支持后续追问，复用同一 Pi 会话、工具上下文和会话亲和 ID；“新建会话”清空整个上下文，修改历史消息则回退到指定轮次。任务串行，运行时可起草下一条消息，但不能并行发送。
- 已发送用户消息右下角提供编辑与复制图标。编辑后原文进入输入框，“保存并重新生成”替换该条用户消息，移除该轮旧回复和之后的对话，Pi 上下文同步回退；取消可恢复原草稿。复制操作有明确反馈，查看或修改草稿不提交任务。
- 输入框支持选择模型，发送时携带 `model`。模型列表来自默认模型与 models.json 的自定义模型、modelOverrides，先由 Pi 校验；当前可选 Luna 和 GUI-Owl。运行中锁定选择，服务端也拒绝并行任务。通过 Pi `session.setModel(..., { persist: false })` 原位切换，保留对话、工具和会话 ID，不修改 .env 或全局默认。新建会话保留所选模型，服务重启重新读取 DEFAULT_MODEL。上游请求仍使用 BASE_URL/API_KEY，各模型的协议、能力与窗口限制沿用原定义。
- “停止”取消当前模型与工具等待；已提交的手机动作不能撤销。取消或失败后可以继续对话。
- agent_wait 等待期间显示“等待中”和剩余秒数；harness 到时通过工具结果恢复同一 Pi 循环，不轮询模型；手机会话下唤醒结果附带一次新观察，观察失败则停止任务。停止任务会取消计时，刷新或关闭浏览器不会取消后台等待；服务关闭/重启不保留计时器。时长上限由 backend/harness.config.json 配置。
- 消息区域独立于输入区滚动，流式增长、输入框增高、窗口缩放和执行过程折叠均保持底部跟随。主动向上滚动会暂停跟随，“回到最新消息”恢复；发送新消息或新建会话也恢复跟随。历史 SSE 回放按网络背压发送，长会话刷新不会因正常积压超过 1MB 直接断开。
- 刷新浏览器会从服务端重建执行记录，断开页面不取消任务。SSE 自动重连，通过 sequence / Last-Event-ID 补发尚未收到的事件。
- “导出事件”保存当前页面接收的 JSONL。它包含工具摘要，不替代 CLI `--record` 保存的完整节点、截图和离线回放。
- “观察手机”工具卡片支持“查看布局”：在右侧按原坐标绘制历史节点，可搜索、点选检查和放大；数据按需加载，不再次查询手机。见 [无障碍可视化](observation-view.md)。
- 右侧独立显示实时视频，支持暂停、恢复、全屏。USB 或解码断开会显示原因和重连按钮，不会把旧帧冒充为实时画面。静止页面不要求持续产出 30 fps。
- 视频流不自动进入模型上下文，模型仍按需调用 `phone_observe`（返回截图与统一观察）。

## 结构

```text
frontend/                        浏览器界面，无模型凭据
  ├─ POST /api/messages         提交本轮任务
  ├─ GET /api/events            SSE 文本、工具、生命周期
  └─ GET /api/video             scrcpy H.264 包流 → WebCodecs → canvas

backend/src/workspace/
  ├─ workspace.ts               一个 Pi 会话、串行任务、取消、内存事件日志
  ├─ prepare-agent.ts           绑定同一设备，复用 phone runtime
  └─ http-server.ts             本机 HTTP、静态文件、事件续接、视频响应

phone-runtime/host/src/mirror/
  └─ video-stream.mjs           ADB reverse → 独立 scrcpy-server → Node TCP
```

HTTP 同源接口还包括 `GET /api/state`（含模型选项、实际模型与能力声明）、`GET /api/observations/<工具调用 ID>`、`POST /api/cancel`、`POST /api/reset`。`POST /api/messages` 与 `POST /api/messages/<taskId>/regenerate` 接受 prompt 和可选 model，model 只能来自配置列表，非法选择返回 400，运行中提交返回 409。修改目标已不在当前历史中时返回 409，不降级为追加消息。只提供列出的静态资源，不提供任意文件读取；拒绝其他 Host 和跨站操作，模型密钥不发往前端。SSE、历史快照和视频有各自的生命周期。

历史修改通过每轮之前的 Pi 状态条目保存回退点，再用 `session.navigateTree(..., { summarize: false })` 切换活动分支，不调用额外模型，也不把弃用分支摘要带回上下文。会话 ID 和亲和 ID 不变。Pi 内部保留会话树，只有活动分支发给模型；工作台事件日志移除旧分支，通过 `history_rewound` 通知所有页面同步重建，事件 sequence 保持递增。主动回退产生的序号间隙不误报为日志淘汰。

对话回退不撤销手机动作，重新生成前会清理旧快照与宿主请求缓存，历史观察显示缓存也同步移除旧分支。Agent 必须依据当前设备状态继续。准备失败、尚未向 Pi 提交消息的轮次同样可修改；过期或已删除的历史轮次不可编辑。

模型选择与历史修改涉及后端升级，现有内存会话所在的旧进程不会自动获得能力。可用 `npm --prefix backend run ui -- --port <空闲端口>` 启动新版预览，保留原进程。常规启动入口仍读取 ui.config.json 的端口。

投屏使用固定版本的 scrcpy-server，由手机硬件编码，Node 原样转发，浏览器解码；不轮询截图、不在电脑重新编码。使用唯一 scid、独立 reverse 隧道和临时 JAR，不覆盖 Orbit 的 8765 forward。停止、关闭页面或启动失败时清理属于该视频连接的资源。直接使用的是 scrcpy 的内部协议，升级固定版本前必须同步核验协议与解析测试。实现依据：[官方协议说明](https://github.com/Genymobile/scrcpy/blob/v5.0.1/doc/develop.md)、[5.0.1 Streamer 源码](https://github.com/Genymobile/scrcpy/blob/v5.0.1/server/src/main/java/com/genymobile/scrcpy/device/Streamer.java)。

## 当前边界

一个进程、一个会话、一台设备。会话与事件日志保存在内存，重启后清空；默认最多保留最近 10000 个事件，超出范围的重连会提示历史缺失。没有数据库、会话列表或多用户调度。多个浏览器页面共享同一会话，每个打开视频的页面会建立独立视频通道；通常保留一个页面即可。

## 验证

2026-11-06 在 vivo V2445A / Android 15 上验证：浏览器收到并绘制 574×1280 的 H.264 画面；默认 Luna 一次 `phone_observe` 返回 30 个节点，工具 67 ms、整轮约 6.9 s。追问正确回答上轮口令，未再次调用工具。两轮共记录 74 个事件，其中 44 个文本增量，见 `phone-runtime/artifacts/workspace-ui-smoke/events.jsonl`。

已核验刷新恢复、暂停/恢复投屏、临时视频资源清理。自动测试覆盖真实 Pi 会话复用、重复任务拒绝、准备阶段/请求阶段取消、失败后继续、新建会话、SSE 续接、跨站操作拒绝与任意 TCP 分片/旋转协议解析。检查入口：

最终启动版本的再次观察为 51 ms、整轮约 12.5 s，界面累计显示缓存读取 2816 tokens；这属于该次实测，并非缓存命中保证。事件见同目录 `final-run.jsonl`，界面见 `workspace.png`。后端检查通过，后端 33 项与 host 22 项测试通过。

```sh
npm --prefix backend run check
npm --prefix backend test
npm --prefix phone-runtime/host test
```
