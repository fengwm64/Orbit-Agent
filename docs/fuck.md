| 类别 | 工具名 | 接受参数 | 返回 | 简介 |
|---|---|---|---|---|
| 观察 | `phone_observe` | 无 | 统一观察：`observationId`、应用信息、屏幕信息、组件列表、观察质量等 | 采集截图和无障碍信息，通过感知子代理生成当前界面的组件列表。 |
| 操作 | `phone_click` | `observationId`、`componentId` | 动作结果及 `afterObservation` | 点击指定组件；后端根据组件绑定选择节点或坐标执行。 |
| 操作 | `phone_input_text` | `observationId`、`componentId`、`text`、`mode` | 动作结果及 `afterObservation` | 向可编辑组件输入文字；`mode` 为 `insert` 或 `replace`，不会自动发送。 |
| 操作 | `phone_swipe` | `observationId`、`startX`、`startY`、`endX`、`endY`、`durationMs` | 动作结果及 `afterObservation` | 执行一次滑动；坐标是整个屏幕的 0～1 比例，时长为 100～1500 毫秒。 |
| 操作 | `phone_drag` | `observationId`、`startX`、`startY`、`endX`、`endY`、`durationMs`、`holdMs` | 动作结果及 `afterObservation` | 按住后拖拽；坐标为屏幕比例，`holdMs` 为移动前按住的时间。 |
| 导航 | `phone_back` | `observationId` | 动作结果及 `afterObservation` | 执行一次 Android 系统返回。 |
| 导航 | `phone_home` | `observationId` | 动作结果及 `afterObservation` | 执行一次 HOME，返回桌面。 |
| 应用 | `phone_apps` | `query`（可选） | 可启动应用列表、包名和默认桌面信息 | 查询设备上的应用；可按名称或包名筛选。 |
| 应用 | `phone_app_scope` | `app`、`reason` | 当前应用范围状态 | 声明本阶段目标应用及原因，不会启动应用。 |
| 应用 | `phone_open_app` | `observationId` | 动作结果、导航核验结果及 `afterObservation` | 启动已通过 `phone_app_scope` 声明的目标应用。 |
| 应用 | `phone_allow_window` | `observationId`、`reason` | 临时窗口授权状态 | 授权对当前系统弹窗或其他必要窗口执行一次业务动作。 |
| 任务管理 | `task_state` | `objective`、`targets`、`acceptance` | 已提交的任务状态 | 记录完整目标清单和验收条件。每个目标包含 `key`、`label`、`status`，可选 `initialBounds`、`note`。 |
| 调度 | `agent_wait` | `durationMs`、`reason` | 等待结果；工作台手机模式下还包含 `afterObservation` | 可取消地等待指定时间，然后恢复 Agent；等待上限由配置决定。 |
| 示例 | `roll_dice` | `sides` | `sides`、`value` | 掷一次 2～1000 面的骰子，返回随机结果。 |