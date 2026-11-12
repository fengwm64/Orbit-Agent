**后观察实现与验证，2026-11-07**

已实现 [后观察方案](post-action-observation-plan.md)，最终 Debug APK 已安装到 vivo V2445A，电脑连接与无障碍均就绪。已读取手机安装包与本地构建的 SHA-256，二者一致；完整校验在 [verification.json](../artifacts/post-action-flow-final-20261107/verification.json)。原工作台 4317 的内存会话保留，新版后端预览位于 http://127.0.0.1:4318/。

**最终实现。**

- PostActionObserver 统一等待、采集、提交与有限重采；原生动作和 ADB 启动后的观察共用它。总期限与采集次数双上限，窗口探测和节点读取也受剩余期限约束。
- 采集与提交之间再等待窗口上下文短暂收敛，连续内容事件不延长此阶段。导航等待为实际采集预留预算，不把整个期限花在等目标前台。
- SnapshotStore 用所有者令牌覆盖动作收尾，原子登记新快照并推进登记版本；收尾前发起的普通读取不能事后补登记。快照失效原因与相关事件有界保存。
- ActionController 即时保存原生结果；completed + settling 不再被查询误报为 unknown。PhoneClient 在同一工具总期限内只 GET 原请求，不重新 POST；后观察等待异常保留已确认的 completed。
- 模型接收新树和精简恢复信息，完整事件、前后窗口、连接代际与只读诊断树放入 details 录制。工作台可显示后观察恢复或不可用摘要。
- 当前窗口硬校验、30 秒快照 TTL、节点身份规则保留。没有加入阅读 Skill、自动重派动作或无上限等待。

相关代码：[PostActionObserver](../android/app/src/main/java/dev/orbit/phone/observation/PostActionObserver.kt)、[采集控制器](../android/app/src/main/java/dev/orbit/phone/observation/ObservationController.kt)、[快照提交](../android/app/src/main/java/dev/orbit/phone/action/SnapshotStore.kt)、[动作状态](../android/app/src/main/java/dev/orbit/phone/action/ActionController.kt)、[宿主等待](../host/src/client/phone-client.mjs)、[ADB 启动](../../backend/src/devices/app-launcher.ts)、[模型投影](../../backend/src/tools/phone-action-result.ts)。

**自动验证。**

| 范围 | 结果 | 关键覆盖 |
| --- | --- | --- |
| Android | 55 项通过 | 窗口竞争、持续内容变化、采集/窗口探测阻塞、期限、提交竞争、迟到事件、A→B→A、断连与旧回调、预算预留、HTTP 与诊断序列化 |
| host | 33 项通过 | settling 有限查询、断线、进程变化、总期限与用户取消，不重复 POST |
| backend | 45 项通过 | 共享动作队列、ADB 后观察、诊断投影、真实 Pi 工具循环，以及原有会话/录制/守卫回归 |
| 构建与检查 | 通过 | TypeScript、Debug APK、Android lint |

新增真实 Pi SDK 集成测试使用本地模型协议与手机 HTTP 模拟服务：一次 `phone_key` 的 `BACK` 内先收到 completed + settling，再查询取得 ready；第二次模型请求直接包含新观察。断言只有一次动作 POST、一次查询、两次模型调用，未增加“先调用观察”的模型回合。这验证 SDK 接入，不冒充真实上游模型成功率。

**最终真机固定流程。**

[可视化回放](../artifacts/post-action-flow-final-20261107/replay.html)、[工具统计](../artifacts/post-action-flow-final-20261107/summary.json)、[验收数据](../artifacts/post-action-flow-final-20261107/verification.json)。

流程通过实际 Pi 工具包装调用手机，动作决策由固定测试脚本提供，没有调用语言模型：HOME → ADB 打开小红书 → 进入搜索输入 → 输入关键词 → 提交搜索 → 分别打开两列中的两篇不同帖子 → 各自滑动并返回。坐标点击使用实时节点边界与新截图的几何映射，不使用历史截图权限。未点赞、评论或发送消息，也不声称完成三篇内容调研。

| 指标 | 结果 |
| --- | --- |
| 总耗时 | 10.782 秒 |
| 工具调用 | 15 次 |
| 动作 | 11 次，全部 completed + ready |
| 独立节点观察 | 1 次初始读取，后续无需补调 |
| 按需截图 | 2 次，用于搜索卡片坐标点击 |
| 内部恢复 | 2 次进入详情各采集两次后成功 |
| 后观察最终不可用 | 0 次 |
| 详情身份核验 | 两篇标题均在实际动作后节点树中确认 |

两次重采的完整事件都是 com.xingin.xhs 的 TYPE_WINDOW_STATE_CHANGED，类名为 com.xingin.matrix.notedetail.NoteDetailActivity。它们是进入详情的真实窗口切换，应该拒绝当时不一致的候选，再重采；本次没有靠放松窗口校验“提高成功率”。

开发中还捕获了进入搜索页后快照立即失效的样本，位于 `post-action-flow-20261107`。当时尚无提交前保护与完整失效明细，不能断言一定是键盘导致。该样本促成提交前上下文收敛、失效原因记录以及迟到事件测试。早期 12 动作短链路位于 `post-action-native-20261107`，不与最终固定流程混为同一版本或同一测试。

**完整模型案例未完成。**

三篇阅读任务也进行了重录，见 [失败回放](../artifacts/xhs-read-three-post-action-20261107/replay.html)。这轮总计 344.5 秒，模型响应耗时合计 341.7 秒；操作前的两次响应分别约 30.5 秒和 35.3 秒，触发既有的 30 秒快照 TTL。最后一次模型流约 89 秒后以 terminated 结束，任务失败，尚未定位具体网络或上游原因。

这轮发生于基本重采与状态拆分接入后、最终真机收尾调整之前，不能作为最终版本的完整业务验收，也不能与前一天 194.8 秒案例计算提速比例。未为凑出成功结果而增加 TTL、切换模型或伪造三篇阅读成果。最终固定流程与本地 Pi 集成测试证明的是后观察链路可用及恢复不需要额外模型回合。

ready 保证的是本次观察已校验并登记，仍不保证页面永远不变、网络加载完整或任务目标达成。旧节点树累积、卡片身份消歧和调研完整度仍是独立待办。
