# 手机通信协议 v1

电脑与手机通过 HTTP 通信。服务只监听手机 loopback，经 USB ADB 转发访问。手机监听地址/端口配置在 Android runtime_config.xml；主机地址和请求超时由调用方传入。

## 已实现

GET /health 返回进程内 HTTP 健康状态：

```json
{"protocolVersion":1,"sessionEpoch":"进程启动时生成的 UUID","status":"ok"}
```

GET /capabilities 返回实际无障碍连接状态及已实现能力：

```json
{"protocolVersion":1,"sessionEpoch":"同一进程的 UUID","accessibility":{"connected":false},"capabilities":[]}
```

connected 由系统 onServiceConnected/onUnbind/onDestroy 回调更新，不通过设置开关推测。MVP 2 服务就绪时 capabilities 包含 observe_tree，断开时为空；未实现的截图/动作能力不会出现。

POST /observe（空请求体）返回节点快照，详情见 [MVP 2](../docs/mvp-2.md)。字段包括 protocolVersion、sessionEpoch、snapshotId、windowId、contentVersion、capturedAt、captureMs、packageName、screen、visitedNodes、truncated、nodes。

screen 的 width/height 为设备屏幕像素尺寸，rotation 为 Android 的 0/1/2/3 枚举值。节点 bounds 的 left/top/right/bottom 是屏幕像素坐标。nodes 内 parentId 指向同一快照内最近的已返回祖先；nodeId 仅在所属快照有效。

读取不可用返回 503（accessibility_unavailable 或 no_active_window），服务连接、窗口上下文或屏幕几何在读取期间变化返回 409 observation_changed，错误体含 error 与 message。客户端保留结构化错误，不自动重试。

GET /screenshot 返回 image/jpeg 二进制，X-Orbit-Metadata 头中是紧凑 JSON。元数据含 protocolVersion=1、kind=screenshot、scope=display、mimeType、sessionEpoch、snapshotId、capturedAt、capturedUptimeMs、captureMs、processingMs、byteLength、screen、image、imageToScreen。capabilities 在系统截图能力就绪时加入 screenshot。

imageToScreen 的 scaleX=screen.width/image.width，scaleY=screen.height/image.height；全显示器捕获的两种坐标原点均在左上角。图片坐标不能直接用于屏幕操作，也不能作为节点 ID。

截图错误：429 限流（retryAfterMs、Retry-After），504 超时，409 旋转变化，503 权限/服务/编码不可用；系统返回保护错误时为 403。所有结果 no-store，无占位图片或自动重试。详情见 [设备截图能力](../docs/screenshot.md)。

响应为 UTF-8 JSON，Cache-Control: no-store。未知路径返回 404，不支持的方法返回 405；错误体含 error 字符串。协议不兼容或两次响应的进程标识不同则客户端报错，超时不自动重试。

## 动作接口

POST /actions 执行 kind=click_node、tap、back、input_text、swipe、drag、home 或 open_app。请求必须包含 requestId 与 snapshotId，节点点击再带 nodeId，坐标点击带图片坐标 x/y。各动作附加参数见下文。请求为带 Content-Length 的 UTF-8 JSON，大小上限来自资源配置。

GET /actions/{requestId} 只查询，不执行；ID 使用 URL 编码。模型工具的请求 ID 由宿主使用 SDK 调用 ID 填入，参数中不让模型生成。

结果包含 status、dispatchAttempted、goalVerified=false，可附 afterObservation 或 observationError。pending/unknown 为 HTTP 202，completed/rejected 为 HTTP 200；格式/忙/冲突等使用 HTTP 错误。一次动作会使旧快照失效。完整错误和结果语义见 [动作工具](../docs/actions.md)。

增量能力 `post_action_observation`：动作结果新增 observationStatus=ready/settling/unavailable、observationMeta；completed + settling 仍为 HTTP 200，并携带 observationRetryAfterMs。宿主按该间隔有限查询原 requestId，不重复 POST。观察等待失败不会抹掉已确认的 completed。

ADB 启动后使用 `POST /observe?settle=true&expectedPackage=<目标包名>&originPackage=<原应用包名>`，复用手机端 PostActionObserver；后两个参数可省略。返回协议/进程标识、observationStatus、afterObservation 或 observationError，以及 observationMeta。只读采集可重试，接口不启动应用。普通空参 POST /observe 的一次读取行为保持不变。

后观察模式会先使旧快照失效。其版本竞争恢复有总期限与采集次数上限；键盘/权限窗口和真正窗口切换仍接受硬校验。后观察最终不可用仍返回结构化 HTTP 200，因为这是一次完整的采集结果，不代表存在动作成功事实。调用者自行保留 ADB 命令结果，不能将观察状态冒充动作状态。

两种观察现在还包含 actionable：表示采集时是否已登记为可操作快照，不保证之后仍有效。截图含 windowId；没有活动窗口时仍可用于视觉观察，但不可用于坐标点击。

## 接口清单

| 阶段 | 接口草案 | 用途 |
| --- | --- | --- |
| MVP 1（已实现） | `GET /health`、`GET /capabilities` | 协议版本、进程会话、无障碍服务连接状态 |
| MVP 2（已实现） | `POST /observe` | 返回节点快照，携带耗时与截断标记 |
| 点击与返回（已实现并验证） | `POST /actions`、`GET /actions/{requestId}` | 串行派发动作与查询结果，避免超时后重复动作 |
| 截图（已实现并验证） | `GET /screenshot` | 图片二进制响应与几何信息 |

健康检查成功不等于无障碍服务可用；能力查询必须报告实际状态。API 版本不兼容时客户端明确报错。

观察快照计划包含 `sessionEpoch`、`snapshotId`、`windowId`、`contentVersion`、`capturedAt` 与节点列表。进程重启必须更换 sessionEpoch，节点 ID 仅在所属快照中有效。

动作包含 `requestId` 和预期快照标识。执行端先核验，再派发；明确区分拒绝、已派发、完成和状态未知。动作后的观察失败应单独报告，不能把已执行动作伪装成可安全重试的失败。

截图返回观察坐标与设备坐标的映射信息，避免缩放或旋转造成误点。原始时钟只用于所在设备内的耗时；主机与手机不能直接相减墙上时间计算延迟。

实现每个接口时再加入请求/响应示例与契约验证，当前不预生成多语言类型或发布包。

observation_changed 错误可附带 diagnostics，包含起止内容版本、读取窗口与耗时、有界事件样本，以及 capturedObservation。后者仅为诊断树，actionable=false、consistency=changed_during_read，未注册为可执行快照。客户端保留该字段供录制分析，不把 HTTP 409 变成成功观察。


观察现在区分窗口上下文与局部内容事件。内容事件不会直接返回 409，而是返回 consistency=best_effort；未检测到相关事件为 no_relevant_events，均不代表原子一致性。quality 包含 contextVersion、startContentVersion、endContentVersion、unknownEvents、ignoredEvents、eventsTruncated。contentVersion 是该窗口的最近内容版本，不能跨窗口或连接直接比较。best_effort 快照登记成功时仍可操作，节点点击必须继续通过目标重验证；窗口事件使两类旧快照失效。详见 [观察策略](../docs/observation.md)。


模拟输入通过 `POST /actions` 的 kind=input_text 执行，参数为 requestId、snapshotId、nodeId、text、mode（insert / replace）。text 可为空以支持 replace 清空。仅支持节点快照和已聚焦的普通编辑框；capabilities 中 input_text 表示平台提供了 Android 13+ 无障碍 IME 能力，不代表当前已有活动编辑器。观察新增 focused 与 hint，系统显示提示文字时 text=null。JSON 输入采用 UTF-8；请求大小上限及去重/查询语义沿用动作协议。详见 [输入说明](../docs/input-text.md)。


单次滑动使用 `POST /actions`，kind=swipe，参数为 requestId、snapshotId、startX、startY、endX、endY、durationMs。坐标为整个显示画面的 0..1 比例，适用于节点和截图快照，设备映射到屏幕有效像素范围；时长为 100..1500 整数毫秒，起终点不得相同。capabilities 包含 swipe 时可用。结果与去重/快照消耗语义沿用动作接口，completed 不保证内容滚动。详见 [滑动工具](../docs/swipe.md)。


控件拖拽使用 `POST /actions` 的 `kind=drag`，参数与 swipe 相同，另需 `holdMs`（0..1500 整数毫秒）；`durationMs` 为移动时长（100..1500 整数毫秒）。capabilities 的 `drag` 表示可用。按住和移动保持同一触点，整个逻辑动作共用 requestId、快照消耗及后观察；中途失败可能已部分执行，不能自动重派。详见 [拖拽工具](../docs/drag.md)。

## 应用目录与导航

GET /apps 返回设备可启动应用的显示名称和 packageName，以及 homeApp。节点观察、截图元数据和动作后观察包含设备解析的 appName；截图还包含 packageName。

动作 kind=home 返回桌面，kind=open_app 携带 packageName 通过系统启动入口打开应用。两者使用 requestId、snapshotId，继续执行快照有效性、窗口身份和请求去重校验。打开请求完成不保证应用已显示，宿主应继续观察确认界面。
