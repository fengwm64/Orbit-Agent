# 后端 MVP 路线

与手机端路线独立验证，在执行层可用后汇合。

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| B0：骨架 | TypeScript 入口与职责边界 | 类型检查通过，入口可运行并退出 |
| B1：最小 Agent | Pi 会话、模型配置、一个无手机副作用的小工具、事件输出 | 一次请求完成模型→工具→模型；可取消，错误明确返回 |
| B2：手机观察 | devices 适配与只读观察工具 | 连接手机端 MVP 2，模型可描述当前页面；分别记录观察耗时与模型耗时 |
| B3：操作闭环 | 点击/返回工具、任务状态与执行记录 | 连接手机端 MVP 3，完成观察→动作→核验；不会因未知动作状态自动重复点击 |
| B4：扩展学习 | 按独立实验加入 Skills、MCP、记忆，再考虑 MAS | 每项扩展有具体用例、可关闭且能独立验证 |

B0–B3 已完成。运行配置统一使用 API_KEY、BASE_URL、DEFAULT_MODEL，不在代码中提供回退值；运行时参数集中在 `backend/harness.config.toml` 与 `backend/ui.config.toml`。项目从零实现，不复用之前理解概念时的 demo。

B2 的融合观察已实现：`phone_observe` 一次调用返回精简观察元数据与 PNG 截图，无障碍树只进入诊断记录；设备截图协议见 [设备截图能力](../../phone-runtime/docs/screenshot.md)。

B3 已完成坐标点击、系统返回与应用启动闭环。点击统一为 `phone_tap`（模型可见截图的图片像素坐标，后端透传、手机端映射），系统返回通过 `phone_key` 的 `BACK` 执行；动作结果附带 `afterObservation` 供模型核验，`task_plan` 建立计划，`task_progress` 更新当前步骤。设备动作的快照校验、串行执行与去重见 [动作工具](../../phone-runtime/docs/actions.md)。

输入工具 `phone_input_text` 通过设备 IME 输入连接实现，模式明确为 insert/replace，复用动作去重与后观察，不使用 ACTION_SET_TEXT。详见 [输入说明](../../phone-runtime/docs/input-text.md)。

B4 尚未开始：Skills、MCP、记忆与多智能体均未接入，Pi 资源加载器显式关闭了这些扩展来源。
