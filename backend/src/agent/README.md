# agent

`create-session.ts` 使用 Pi 的 createAgentSession，显式配置模型、内存会话、资源与注入的工具集合；`events.ts` 将选定 SDK 事件转换为 JSON Lines。

ReAct 循环由 Pi 执行。此层不直接操作 ADB 或手机 RPC，不导入学习 demo。

模型流使用 Pi AgentSession 原生自动重试；传输错误、限流和服务端临时错误按 harness.config.toml 的二进制指数退避策略重试，取消与非重试型错误立即结束。fetch 包装保留 Undici/socket 的原始名称、cause 与 code，auto_retry_start/auto_retry_end 和 assistant_message 将错误原因写入会话事件。失败响应由 Pi 从后续模型投影中移除，部分工具调用不会执行。

## 上下文诊断

create-session.ts 接入 context/project.ts 的观察投影与 diagnostics/model-input.ts 的 SDK 请求钩子。队尾截图回收记录与大快照水位线随 Pi 会话分支保存。投影只修改请求副本，任务计划和进度回执原样保留。运行时约束集中在 backend/harness.config.toml。详见 [上下文管理](../../docs/context-management.md)。
