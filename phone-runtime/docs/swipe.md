# 单次滑动工具

`phone_swipe` 用真实无障碍手势浏览搜索列表、滚动帖子正文或横向翻图。它沿用动作执行管线，不引入 ADB 输入命令、额外服务或依赖。

## 参数与坐标

```json
{"observationId":"最近的可操作截图观察", "reason":"向上浏览下一段内容", "startX":0.5,"startY":0.8,"endX":0.5,"endY":0.3,"durationMs":400}
```

这是手指向上滑，通常查看下方内容；反向查看上方。横向翻图时保持 Y 不变，改变 X。坐标相对整个画面，原点左上，宽高均归一化为 0..1，**不是 phone_tap 的截图像素坐标**。设备映射为 `x * (screen.width - 1)` / `y * (screen.height - 1)`，因此 1 仍在最后一个有效像素内。

普通截图观察和 afterObservation 的快照都可使用，但必须已登记为 actionable。起终点必须不同，所有坐标须为有限数且在 0..1 内，durationMs 为 100..1500 的整数，无静默默认时长。

选择内容区内的起终点，避开状态栏、导航区、键盘、按钮和其他可滚动子区域。普通阅读可采用 400ms，保留上下屏重叠。短距离慢滑和快速长滑的惯性不同；工具不保证恰好滚动一屏。折叠正文可能需要先点“展开”，滑动不能替代展开。

## 执行与核验

宿主使用 Pi 调用 ID 作为 requestId，POST /actions 的 kind=swipe；capabilities 的 swipe 表示系统已授予手势能力。设备验证快照时效、代际及屏幕几何，然后构造一条 Path，通过 dispatchGesture 派发一次直线手势。点击与滑动共享手势派发和完成/取消回调。

所有动作串行、按 requestId 去重。派发后旧快照失效；成功返回 afterObservation，后观察失败独立报告。手势取消或网络结果未知时不得自动重发，应查询原请求或重新观察。超时查询逻辑沿用 host 客户端。

completed 只表示手势完成，不代表页面滚动、已读完或已到底。滚动动画/网络加载可能晚于后观察：对比前后可见文本，需要时补一次观察或截图。不要仅凭一次画面未变就判定到底或反复滑动。

录制自动保存工具参数、状态和动作后截图观察，可使用现有 replay.html 查看；回放不再次执行手势。

底层参考：[Android AccessibilityService.dispatchGesture](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService#dispatchGesture(android.accessibilityservice.GestureDescription,%20android.accessibilityservice.AccessibilityService.GestureResultCallback,%20android.os.Handler))。

## 本轮验证（2026-11-05）

- Android 34 项单元测试、host 13 项、backend 18 项及 TypeScript 检查通过；APK 构建并安装成功。
- 契约覆盖截图快照的比例坐标映射、非法坐标/时长/零距离拒绝、快照消耗、屏幕几何变化、能力缺失、HTTP 路由及 requestId 去重；通用动作测试继续覆盖未知状态与断连。
- 默认模型已切回 gpt-6-luna（Responses），真实骰子闭环通过。GUI-Owl 元数据及 Chat Completions 集成测试保留，尚未实现子代理调度。
- Luna 真机小红书首页测试：一次 observe + 一次 swipe，零工具错误，滑动及后观察约 899ms，前后可见帖子发生变化。整个 Agent 任务约 15.2 秒；这些是单次记录，不是稳定性能基准。
- 录制：`phone-runtime/artifacts/swipe-xhs-luna/replay.html`。该测试为首页列表，并未验证搜索流程。

- 图文详情原生适配器验证：使用截图快照执行一次上滑，手势及后观察约 1.06 秒，原本仅显示图片的页面出现标题和正文。录制包含前后截图：`phone-runtime/artifacts/swipe-xhs-detail-native/replay.html`。这是直接工具测试，未运行模型任务生命周期，因此回放摘要的 outcome 为 incomplete，但工具调用均已返回。
- 详情 Luna 尝试在完成打开和重新观察后遇到网关 `Connection error`，尚未发起滑动；失败录制保留在 `swipe-xhs-detail-luna`。不能将原生详情验证称为 Luna 详情闭环通过。
