# agent

`create-session.ts` 使用 Pi 的 createAgentSession，显式配置模型、内存会话、资源与注入的工具集合；`events.ts` 将选定 SDK 事件转换为 JSON Lines。

ReAct 循环由 Pi 执行。此层不直接操作 ADB 或 HTTP，不导入学习 demo。

## 上下文诊断

create-session.ts 接入 context/project.ts 的统一观察投影与 diagnostics/model-input.ts 的 SDK 请求钩子。投影只作用于请求副本，原始会话与录制保持完整；task_state 由模型记录本轮目标清单，投影只保留最近版本。运行时约束集中在 backend/harness.config.json。详见 [上下文管理与对照](../../docs/context-management.md)。
