# agent

`create-session.ts` 使用 Pi 的 createAgentSession，显式配置模型、内存会话、资源与注入的工具集合；`events.ts` 将选定 SDK 事件转换为 JSON Lines。

ReAct 循环由 Pi 执行。此层不直接操作 ADB 或 HTTP，不导入学习 demo。

## 上下文诊断

create-session.ts 接入 context/ 的可切换投影与 diagnostics/model-input.ts 的 SDK 请求钩子。默认策略和保留规模来自 backend/context.config.json；原始会话不被投影改写。task_state 由模型记录本轮目标清单，evidence 模式将清单附在最近工具结果中。详见 [上下文管理与对照](../../docs/context-management.md)。
