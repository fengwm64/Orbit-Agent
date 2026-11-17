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
