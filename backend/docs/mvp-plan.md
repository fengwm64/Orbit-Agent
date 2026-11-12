# 后端 MVP 路线

与手机端路线独立验证，在执行层可用后汇合。

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| B0：骨架 | TypeScript 入口与职责边界 | 类型检查通过，入口可运行并退出 |
| B1：最小 Agent | Pi 会话、模型配置、一个无手机副作用的小工具、事件输出 | 一次请求完成模型→工具→模型；可取消，错误明确返回 |
| B2：手机观察 | devices 适配与只读观察工具 | 连接手机端 MVP 2，模型可描述当前页面；分别记录观察耗时与模型耗时 |
| B3：操作闭环 | 点击/返回工具、任务状态与执行记录 | 连接手机端 MVP 3，完成观察→动作→核验；不会因未知动作状态自动重复点击 |
| B4：扩展学习 | 按独立实验加入 Skills、MCP、记忆，再考虑 MAS | 每项扩展有具体用例、可关闭且能独立验证 |

当前 B0/B1 已完成：真实 gpt-6-luna 调用验证通过，类型检查和 3 项本地集成测试通过。B1 包含独立配置加载、内存会话、骰子工具、事件输出、失败检测、取消与清理。运行配置统一使用 API_KEY、BASE_URL、DEFAULT_MODEL，不在代码中提供回退值。

项目从零实现，不复用之前理解概念时的 demo。B2/B3 再与 phone-runtime 的对应 MVP 汇合。

B2 的 PhoneObserver、phone_observe 工具和本地 phone-host 依赖已实现，通过类型检查、Pi 循环测试和 2026-11-05 的真实 gpt-6-luna 手机观察闭环验证。单次工具耗时 65ms，完整两轮模型任务约 6.9s。手机地址和请求超时由 CLI 显式传入，不修改原有三个模型环境变量。

独立 phone_screenshot 也已通过真实视觉模型验证：工具 110ms，两轮模型任务约 8s，模型仅依据图片识别出标题、按钮、背景与禁用状态。节点工具名称不变；图片结果与节点结果分开，原始样本和限制见 phone-runtime/docs/screenshot.md。

B3 已完成节点点击、坐标点击和系统返回闭环。当前通过 `phone_key` 的 `BACK` 执行系统返回，复用动作管线，接受节点或截图快照，执行后核验返回后的页面。两条真实 gpt-6-luna 路径分别是 phone_observe→phone_click_node 和 phone_screenshot→phone_tap；点击含后观察耗时约 237ms/250ms。两者共享设备端快照、串行执行和去重，详见 phone-runtime/docs/actions.md。

输入工具 phone_input_text 通过设备 IME 输入连接实现，模式明确为 insert/replace，复用动作去重与后观察，不使用 ACTION_SET_TEXT。详见 phone-runtime/docs/input-text.md。
