# 滚动工具

`phone_scroll` 按方向和距离滚动当前画面，用于阅读列表与正文、翻页和横向切换。模型只表达滚动意图，设备根据截图内容区生成手势。

```json
{"observationId":"最近的可操作截图观察","reason":"继续阅读下方评论","direction":"up","distance":0.5}
```

- `direction`：`up` 查看下方内容，`down` 查看上方内容，`left`/`right` 横向切换。
- `distance`：滚动距离占可见内容区（截图去掉系统栏后的区域）的比例，0.1..0.9；横向 0.1..0.8。阅读常用 0.4–0.6，整屏翻页可用 0.8–0.9。
- 没有像素坐标和时长参数；滚动量由方向和距离直接表达，不由手势速度间接决定。

普通观察和 afterObservation 的快照都可使用，但必须已登记为 actionable。

## 坐标与手势

设备使用快照的内容区 `crop`：以内容中心为基准，沿滚动轴取 `distance × 内容边长` 的行程。垂直 0.9 距离保留 5% 上下边距；横向限制为 0.8，保留 10% 左右边距，避免端点落入系统返回手势区。内容区中心可能落在页面中央控件上，若该区域不接收滚动，换一个方向或先操作遮挡物。

手势由 `AndroidActionDriver.scroll` 合成：按目标速度换算移动时长（不低于最短时长），并在终点沿原方向 2px 低速续接收尾。收尾让 UP 前的采样速度归零，避免 ScrollView 把拖动放大成 fling；同一手势在系统设置列表中实测从 1.9 倍放大降到约 1 倍。参数来自 `runtime_config.xml`：

- `action_scroll_speed_px_per_s`：移动速度，默认 1800 px/s。
- `action_scroll_min_ms`：最短移动时长，默认 250ms。
- `action_scroll_settle_ms`：终点低速收尾，默认 100ms。

手动遥控的原始滑动仍使用 `kind=swipe`（全屏 0..1 起终点与 durationMs），不经过语义滚动。

## 执行与核验

Pi 工具 → PhoneActionQueue 的串行队列 → PhoneClient → `POST /actions` 的 `kind=scroll` → ActionController → AndroidActionDriver。设备验证快照时效、代际及屏幕几何，然后按内容区生成一条 Path。滚动与点击共享手势派发和完成/取消回调。

动作派发后旧快照失效；成功返回动作结果与 afterObservation。手势取消或网络结果未知时不得自动重发，应查询原请求或重新观察。超时查询逻辑沿用 host 客户端。

`completed` 只表示手势完成，不代表页面滚动量精确或已到达底部；滚动动画和网络加载可能晚于后观察，需要时补一次观察。`distance` 是目标值，页面边界、回弹和列表阻尼会影响实际位移。

能力查询仍以 `swipe` 表示系统已授予手势能力。更新方式：`npm --prefix phone-runtime/host run update`。

底层参考：[Android AccessibilityService.dispatchGesture](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService#dispatchGesture(android.accessibilityservice.GestureDescription,%20android.accessibilityservice.AccessibilityService.GestureResultCallback,%20android.os.Handler))。
