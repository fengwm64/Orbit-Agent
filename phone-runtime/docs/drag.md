# 拖拽工具

`phone_drag` 操作滑块或移动对象；`phone_scroll` 按方向与距离滚动列表、正文和翻图。二者共享动作管线，但拖拽表达“先按住，再移动”的意图，并保留整屏 0..1 坐标。

```js
phone_drag({
  observationId: "最近可操作的截图观察",
  reason: "移动滑块到目标位置",
  startX: 0.25, startY: 0.4,
  endX: 0.55, endY: 0.4,
  holdMs: 200,
  durationMs: 500
})
```

以上只是参数示意，不能当成任意手机亮度滑块的固定坐标。起终点均为整个显示画面的 0..1 比例，区别于 `phone_tap` 的截图像素坐标与 `phone_scroll` 的方向/距离语义。设备映射为 `fraction * (screenSize - 1)`。起终点必须不同，`holdMs` 为 0..1500 整数毫秒，`durationMs` 为 100..1500 整数毫秒；所有参数显式提供，没有隐藏的默认时长。后者仅指移动时长，不包含按住时间。

先用截图观察控件位置、轨道与触点。起点应落在实际触点上，终点沿轨道选择。控件方向、轨道留白、步长和非线性映射会影响最终数值，不能把整屏横坐标当成数值百分比。

## 实现与结果

Pi 工具 → PhoneActionQueue 的共享动作队列 → PhoneClient → `POST /actions` 的 `kind=drag` → ActionController → AndroidActionDriver。

`holdMs=0` 直接执行一次移动笔画；大于零时先发送零位移的保持笔画，再通过 `continueStroke` 续接移动笔画并松手。两段之间保持同一触点，不是“长按松手，再滑动”，也不是只延迟手势开始。参考 [Android StrokeDescription](https://developer.android.com/reference/android/accessibilityservice/GestureDescription.StrokeDescription#continueStroke(android.graphics.Path,%20long,%20long,%20boolean))。

一个逻辑动作使用一个 requestId，只消耗一次旧快照，只在最终松手完成后执行后观察。续接前核验仍属于当前动作与连接；原连接断开后不能继续注入移动。第一段被系统拒绝为 rejected；按下后续接被拒绝、取消或异常为 unknown，可能已有副作用，不能盲目重拖。两段都不会自动重试。零位移保持笔画在本机出现过提前完成回调，因此续接还受单调时钟的按住时间下限约束；这是非阻塞定时调度，延迟期间不抬手，实际续接前仍检查动作和连接。快照归属、窗口和几何检查、去重、有限后观察与诊断录制沿用现有实现。

`completed + ready` 表示手势完成且新观察已登记，不表示亮度、音量已经达到目标。应核验后观察的实际值或截图；界面未暴露数值时，只能报告有证据的视觉变化。测试脚本可用只读系统诊断确认真实值，这不是模型工具绕过 GUI 写入设置。

能力查询返回 `drag` 时手机端支持此动作。更新方式：`npm --prefix phone-runtime/host run update`。新后端进程会自动注册 `phone_drag`，工作台显示“拖拽控件”，录制回放保留参数、截图与后观察布局。
