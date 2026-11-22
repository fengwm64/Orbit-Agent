# 手机通信协议 v2

Host 与 Android 同步使用 v2；旧 APK 明确报错并要求运行一键更新脚本。服务监听手机 loopback，经 USB ADB 转发访问。

- `GET /health`：协议版本、进程 sessionEpoch、服务状态。
- `GET /capabilities`：无障碍连接及 screen_capture、手势、导航、输入能力。
- `GET /apps`：可启动应用目录与 homeApp。
- `GET /logs`：本进程最近日志行（`lines` 查询参数控制条数，默认与上限来自设备配置）。手机端进程常驻 logcat 采集本进程日志写入环形缓冲，本端点只读缓冲，不需要 READ_LOGS 权限。
- `POST /capture`：纯截图采集。可传 navigation、afterGesture 查询参数选择现有预算与手势后稳定检查。
- `POST /capture/commit?epoch=...&captureId=...`：登记候选截图；返回 valid 和失败 reason。
- `POST /actions`：执行动作；`GET /actions/{requestId}` 查询原请求结果。

采集成功返回 application/octet-stream：4 字节大端 JSON 长度、UTF-8 JSON、PNG 字节。JSON 包含 captureId、sessionEpoch、commitEligible、stability、dynamicRegions（模型可见截图的图片像素坐标）、screenshot.metadata 和 timings；不能提交时含 reason。截图元数据包含显示器、采集时间、屏幕尺寸/旋转、图像尺寸、内容区 crop（裁掉系统栏）与 imageToScreen（含偏移），不包含应用或无障碍窗口身份。

动作共同参数为 requestId、kind。除 open_app 外的动作还必须携带 snapshotId 绑定快照；kind 支持 tap、key、open_app、input_text、scroll、swipe、drag；tap 使用图片像素坐标，scroll 使用 direction 与 distance（可见内容比例 0.1..0.9，横向 0.8），swipe/drag 使用全屏比例坐标，输入使用 text/mode，不传节点 ID。具体请求形状见 host/src/client/phone-client.d.mts。

原生动作返回 status、dispatchAttempted、goalVerified=false 及可选 error。设备不负责动作后观察；backend 使用同一 capture/commit 路径附加 afterObservation。POST 结果丢失时只查询原 requestId，不能重复派发。completed 只表明原生提交完成，实际效果由截图核验。

快照绑定服务代际、显示器、屏幕几何、时效和视觉证据。连接重置、过期、消费、几何变化会拒绝动作。点击前比较目标区域；原先静止区域变化会拒绝，已记录动态区域按视觉策略处理。权限和条款属于人工接管决策，不由视觉校验代替。
