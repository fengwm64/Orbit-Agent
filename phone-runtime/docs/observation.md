# 无障碍观察：窗口校验与内容质量

phone_observe 仍通过手机端 /observe 读取节点。观察只遍历一次，不要求界面停止发事件，不自动切到截图，也不通过延长 TTL 或固定长等待来掩盖失败。

## 一次观察的流程

1. 保存服务连接及窗口上下文版本，读取当前窗口头部（ID、应用、屏幕几何）。
2. 串行读取有界节点树，再读取一次窗口头部。
3. 核验服务连接、窗口版本、前后窗口与节点树所属窗口。窗口切换、几何变化或服务重连返回 observation_changed。
4. 内容事件只影响质量。返回节点和质量标记，符合快照登记条件时 actionable=true；动作前仍需核验目标。

这不是 Android 的原子事务。边界检查后页面仍可变化，所有动作都需要后续核验。没有相关事件也不等于证明整棵树严格一致。

## 事件如何分类

ObservationChanges 管理窗口上下文、每个窗口的内容版本、来源不明版本和有界事件历史，不依赖厂商或应用包名特判。

| 事件 | 当前处理 |
| --- | --- |
| TYPE_WINDOWS_CHANGED / TYPE_WINDOW_STATE_CHANGED | 保守地推进上下文版本，使读取中的观察失败，并使此前节点/截图快照失效 |
| 当前窗口的内容、滚动、文字或焦点事件 | 推进该窗口内容版本，返回 best_effort，不丢弃整页 |
| 已知其他窗口的局部事件 | 单独记账；不推进当前窗口内容版本，计入 ignoredEvents |
| 缺少窗口 ID 的事件 | 标记 unknownEvents，返回 best_effort，不声称无变化 |
| 历史缓存不足或窗口版本记录被淘汰 | 保守标记不确定，不伪装成未变化 |

SystemUI 没有被整体忽略，权限弹窗等窗口事件仍然有效。当前窗口的时钟、角标或其他动态内容仍保留在节点树中，没有删除任何节点文字。

窗口事件目前采用保守分类，尚未对“只有标题变化”等细节进一步放宽。旋转、应用及活动窗口也通过头部身份比较校验。窗口离开后又回来但最终 ID 相同的情况，可由上下文事件版本识别。

## 返回字段

```json
{
  "consistency": "best_effort",
  "contentVersion": 33,
  "quality": {
    "contextVersion": 6,
    "startContentVersion": 30,
    "endContentVersion": 33,
    "unknownEvents": false,
    "ignoredEvents": 0,
    "eventsTruncated": false
  },
  "actionable": true
}
```

- no_relevant_events：读取期间未检测到当前窗口内容变化或来源不明事件，并非原子一致性保证。
- best_effort：读取期间检测到内容变化或无法完整判断来源。它是成功返回的观察，不是重试或截图回退指令。
- contentVersion 记录该窗口最近的内容事件版本；跨窗口、跨连接不能直接比较。quality.contextVersion 表达当前窗口上下文版本。
- actionable 只说明快照返回时已成功登记，不能保证之后仍有效。被动作消耗、窗口事件、TTL 或缓存淘汰仍可使快照失效。

硬冲突的 diagnostics 仍保留事件与 capturedObservation；诊断树始终 actionable=false、consistency=changed_during_read，不能用于执行。

## 与动作及 Agent 的关系

节点点击沿用已有重新读取、唯一身份匹配、refresh、启用/可见/开关状态检查。best_effort 不会跳过这些检查，不会自动改为坐标点击。截图坐标校验保持原有规则，窗口事件使两类旧快照失效。

SnapshotStore.invalidate 只清理快照并推进登记版本，保持正在执行动作的占用状态，避免窗口事件让中途观察变成可操作快照。

动作后的静默等待仍有上限，只关注当前窗口、窗口上下文与来源不明事件；其他窗口的局部变化不再延长它。达到上限仍只读取一次；内容事件不造成重复读取。

Pi 的手机工具声明顺序执行，避免同一轮并发观察/动作相互消耗快照。系统提示和工具说明明确 best_effort 的含义。runTask 继续让模型接收工具错误，统计 toolErrors，而不再因一次历史工具错误把最终循环锁定为失败；模型错误、取消仍会失败。task_completed 仍只表示循环完成，不证明用户目标达成。

## 从参考项目学到什么

本轮对照的是本地 reference 目录的版本：

| 项目 | 相关实现 | 本项目采用的经验 |
| --- | --- | --- |
| Eta | AgentAccessibilityService.captureNodeSnapshot / validateNode；AccessibilityNodeIdentity | 按窗口区分内容变化；把是否能执行的判断落到刷新后的唯一目标，不能因为页面其他部分变化就否定整页 |
| open-doubao-phone | AndroidPhone.observe；TargetCheck.sameTarget | 观察后重新读取，核验目标和窗口；节点遍历涉及多次 Binder 调用，应离开主线程 |
| Open-AutoGLM | phone_agent/agent.py | 主要使用逐步截图，不能直接解决无障碍事件问题；保留“动作后再观察”的闭环 |

代码是独立实现，没有引入参考工程依赖或保留跨请求的原生节点句柄。节点读取仍在 HTTP/动作工作线程执行，事件回调只处理元数据。

参考源码：[Eta 观察和节点校验](../../reference/Eta/app/src/main/kotlin/io/github/mangi/eta/agent/accessibility/AgentAccessibilityService.kt)、[Eta 身份规则](../../reference/Eta/app/src/main/kotlin/io/github/mangi/eta/agent/accessibility/AccessibilityNodeIdentity.kt)、[豆包目标比较](../../reference/open-doubao-phone/android/app/src/main/java/com/moonrailgun/opendoubao/assistant/core/TargetCheck.kt)、[豆包观察](../../reference/open-doubao-phone/android/app/src/main/java/com/moonrailgun/opendoubao/assistant/phone/AndroidPhone.kt)、[AutoGLM 循环](../../reference/Open-AutoGLM/phone_agent/agent.py)。

## 验证（2026-11-05）

- 单元/HTTP 测试覆盖内容风暴、其他窗口通知、未知来源、缓存截断、服务解绑、窗口切换与往返、旋转、读取前后窗口不匹配，以及 best_effort 快照进入节点动作和后观察。
- 动作测试继续覆盖身份/状态变化拒绝和去重；新增窗口失效不解除活动动作占用的测试。Pi 本地集成测试覆盖观察错误→模型再次观察→正常结束，toolErrors=1。
- 真机桌面模型任务一次 phone_observe 成功：57 个节点，best_effort，actionable=true，设备端读取 343ms，工具 403ms；两轮完整任务 55.992 秒，零工具错误、零截图。模型正确定位设置 n22 和日历 n0。这是单次结果，不是性能基准。
- 对照旧诊断两次都因内容事件被拒绝，本轮同类内容版本从 30 到 33，仍返回可用观察。新回放见 artifacts/desktop-observation-improved/replay.html，旧诊断作为对照保留。
- 立即从 App 返回桌面时的真实窗口切换被拒绝，诊断原因为 window_context_changed；没有用内容放宽规则跳过窗口保护。

- Orbit Phone 自带计数按钮完成原生观察→节点点击→后观察验证，计数增加一次；复用动作前旧快照被拒绝。
- 桌面设置图标的原生语义点击返回 completed，但后观察和稍后复查均仍为桌面，没有认定打开设置成功，也没有重复派发动作。本轮没有解决该桌面控件的点击效果问题；completed 仍只表示系统接受动作。观察可用与应用实际响应动作需分别验证。
