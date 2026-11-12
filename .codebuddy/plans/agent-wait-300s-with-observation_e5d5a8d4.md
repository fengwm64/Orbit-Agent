---
name: agent-wait-300s-with-observation
overview: 升级现有 agent_wait：保持 harness 非阻塞计时与到时唤醒同一 Pi 循环，将最大等待时间设置为 300 秒，并确保手机模式下唤醒结果自动附带最新观察。
todos:
  - id: raise-max-wait
    content: 将 harness.config.json 等待上限改为 300000ms，并更新 agent-wait.ts 工具描述
    status: completed
  - id: harden-wake-merge
    content: 收敛 harness-tools.ts 唤醒结果合并与观察失败 stopTask 语义
    status: completed
    dependencies:
      - raise-max-wait
  - id: update-tests
    content: 更新超限用例为 300001，新增唤醒附带观察的成功与失败测试
    status: completed
    dependencies:
      - raise-max-wait
      - harden-wake-merge
  - id: update-docs
    content: 更新 tools/README.md、backend/README.md、docs/workspace.md 中等待工具说明
    status: completed
    dependencies:
      - raise-max-wait
  - id: verify
    content: 运行 backend typecheck 与全部测试验证
    status: completed
    dependencies:
      - update-tests
      - update-docs
---

## 用户需求
为 Agent 提供一个"等待/睡眠"工具：Agent 可主动设置等待时长（例如等待应用下载完成），到时间后由 harness 唤醒 Agent 继续思考，唤醒时附带一次新的观察（observation）。等待时长必须有上限，定为 300 秒。

## 产品概述
等待能力作为 harness 侧工具（非手机 RPC 动作）提供给模型。等待期间后端挂起工具执行、不轮询模型、不占用手机；到时后工具返回结果，Pi 循环自动发起下一轮模型调用。手机会话下唤醒结果附带新观察；用户停止任务可随时取消计时。

## 核心功能
- agent_wait 工具：参数为 durationMs（等待毫秒数）与 reason（等待原因及到时检查项），schema 强校验
- 上限控制：最大等待 300000ms（300s），超限参数被 schema 拒绝
- 到点唤醒：计时结束返回 phase=resumed 结果，自动恢复 Agent 下一轮思考
- 唤醒观察：手机会话（CLI 与工作台）下，唤醒结果附带 afterObservation 新观察；观察失败则停止任务（stopTask + isError），不假装成功
- 取消语义：用户停止/关闭会话立即取消计时，取消后不再产生唤醒结果
- 状态展示：等待进度通过 tool_execution_update 发布，工作台显示 waiting 状态、预计唤醒时间与原因

## 技术栈
- 语言/运行时：TypeScript + Node.js（`node:timers/promises`、`AbortSignal`）
- 框架：@earendil-works/pi-coding-agent（ToolDefinition、Pi 循环），typebox 做参数 schema
- 测试：node:test + node:assert，真实 Pi 会话打桩 HTTP server
- 全部复用现有后端架构，不引入新依赖

## 实现思路
现状：`agent_wait` 工具已存在（backend/src/tools/agent-wait.ts），走 harness 侧可取消异步计时器（backend/src/runtime/timer.ts），手机会话经 `createHarnessTools(afterWait)`（backend/src/agent/harness-tools.ts）在唤醒后附带观察，CLI（backend/src/app/main.ts）与工作台（backend/src/workspace/prepare-agent.ts）均已接线。因此本任务**不新建第二个等待工具**，只做收口升级：

1. **上限提到 300s**：`backend/harness.config.json` 的 `wait.maxDurationMs` 由 60000 改为 300000。现有代码已从该配置读取，无需改读取链路。
2. **描述与语义澄清**：更新 agent-wait.ts 的 description，向模型明确：计时在 harness 侧、可被取消、上限 300s、到时自动恢复、手机会话下唤醒附带新观察、计时结束不代表目标就绪仍需验证。
3. **结果合并健壮性**（harness-tools.ts）：确保 resumed 摘要与 afterObservation 诊断都保留在返回 details 中；观察失败路径维持 stopTask/isError 语义，取消错误（throwIfAborted）原样上抛不被吞掉。
4. **测试**：agent-wait.test.ts 中超限用例 60001 改为 300001；新增 createHarnessTools(afterWait) 聚焦测试——成功路径返回 phase=resumed 且含 afterObservation，失败路径返回 isError + stopTask。
5. **文档**：tools/README.md 第 15 行"不自动观察手机"表述已过时，改为"手机会话下唤醒附带新观察"；同步 backend/README.md 与 backend/docs/workspace.md 注明上限 300s。
6. 运行 backend typecheck 与全部测试。

## 实现注意事项
- **性能**：等待为 O(1) 挂起（`node:timers/promises` setTimeout + AbortSignal），无轮询、无忙等；唤醒只触发一次 afterWait 观察，避免 N+1 设备请求。
- **兼容性**：工具名、参数名、执行模式（sequential）均不变；非手机会话无 afterWait 时行为保持原样（仅计时，无观察）。
- **爆炸半径**：不触碰 Android Kotlin 与 phone-runtime host；不改 workspace 状态机，仅复用现有 waiting 状态发布逻辑。
- **日志/隐私**：观察诊断只放 details（供录制），不重复塞进模型 content；reason 字段走 workspace 既有 secrets 脱敏链路。

## 架构设计
保持现有分层：工具层（agent-wait.ts）→ harness 装配层（harness-tools.ts，可选 afterWait 包装）→ 会话入口（main.ts / prepare-agent.ts）→ 运行时（timer.ts / observation）→ 状态投影（workspace.ts）。无新架构模式，无需 Mermaid 图。

## 目录结构
```
backend/
├── harness.config.json              # [MODIFY] wait.maxDurationMs 60000 → 300000（300s 上限）
├── src/tools/agent-wait.ts          # [MODIFY] 更新 description 文案：harness 侧计时、可取消、300s 上限、手机会话唤醒附带观察
├── src/agent/harness-tools.ts       # [MODIFY] 收敛唤醒结果合并：保留 wait 摘要+观察诊断，观察失败维持 stopTask/isError，取消异常原样上抛
├── test/agent-wait.test.ts          # [MODIFY] 超限用例改 300001；新增 afterWait 成功（resumed+afterObservation）与失败（isError+stopTask）用例
├── src/tools/README.md              # [MODIFY] 修正第 15 行过时表述，注明手机会话唤醒观察与 300s 上限
├── README.md                        # [MODIFY] 同步 agent_wait 上限 300s 说明
└── docs/workspace.md                # [MODIFY] 同步 waiting 状态与 300s 上限说明
```
