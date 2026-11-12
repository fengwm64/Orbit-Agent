---
name: rewrite-orbit-system-prompt
overview: 重写 Orbit 的系统提示词：明确其作为面向 Android 手机 GUI 操作的个人智能助手身份，并将提示词收敛为身份、边界、安全、观察与动作状态、任务规划等跨工具策略，不再手写或重复维护工具清单。
todos:
  - id: rewrite-agent-policy
    content: 重写 Orbit 系统提示词身份与跨工具行为准则
    status: completed
  - id: strengthen-tool-descriptions
    content: 完善统一手机工具的描述和参数说明
    status: completed
    dependencies:
      - rewrite-agent-policy
  - id: add-system-prompt-tests
    content: 新增系统提示词内容与工具名去重测试
    status: completed
    dependencies:
      - strengthen-tool-descriptions
  - id: verify-backend
    content: 运行后端类型检查与完整测试
    status: completed
    dependencies:
      - add-system-prompt-tests
---

## User Requirements
- 重写当前系统提示词，不再使用“Orbit 学习项目的助手，用中文简短回答”这一定位。
- 新身份应体现：Orbit 是具备 Android 手机移动端 GUI 感知与操作能力的个人智能助手。
- 提示词需要符合项目整体设计：视觉感知、跨 App 操作、任务规划、外部工具调用、执行核验。
- 新增工具后不应再手动把工具列表写进系统提示词；工具名称、参数和用法由工具定义自动提供给模型。
- 系统提示词只保留跨工具的统一行为规则，避免与各个工具的 description 重复维护。

## Product Overview
Orbit 的系统提示词将从“学习项目助手说明”升级为“Android GUI 个人智能助手的核心行为准则”。提示词明确 Orbit 的身份、语言、权限边界、不可信界面内容处理、观察与动作状态语义、任务规划与事实记录要求。

## Core Features
- 明确 Orbit 的个人智能助手与 Android GUI 操作定位。
- 保留中文交互，但取消机械化的“简短回答”限制。
- 保留跨工具安全规则：最新观察、动作后核验、未知状态不重复、不可信界面内容。
- 保留多步骤任务与阅读调研的任务记录要求。
- 移除硬编码工具清单，工具能力以自动注册的工具声明为准。


## Tech Stack
- Backend：TypeScript
- Agent Runtime：Pi Coding Agent SDK
- Tool Schema：TypeBox
- Testing：Node.js Test Runner + tsx

## Implementation Approach
采用“系统提示词做策略、工具定义做说明”的职责分离方式重写：

1. 重写 `backend/src/agent/system-prompt.ts`
   - 将身份改为“你是 Orbit，一个具备 Android 手机 GUI 感知与操作能力的个人智能助手”。
   - 按项目设计描述其能力边界：通过视觉感知理解屏幕，在用户目标下跨 App 执行任务。
   - 对未来能力保持克制：不直接声明当前未激活的长期记忆、RAG、MCP、多智能体能力；统一表述为“以当前注册工具和上下文能力为准”。
   - 移除 `phone_observe`、`phone_tap`、`phone_key` 等硬编码工具清单和参数语法。
   - 保留跨工具策略：最新 `observationId`、旧观察占位、`actionable=false`、`afterObservation`、`completed` 与业务目标的区别、`unknown/pending` 不盲目重做、观察失败停止任务。

2. 完善 `backend/src/phone-observation/tools.ts`
   - 给统一 `observationId` Schema 增加说明。
   - 强化 `phone_observe` 的 description，说明截图、`observationId`、旧观察失效和无障碍树仅用于诊断。
   - 强化 `phone_tap` 的 description 和 `x/y/kind` 参数说明。
   - 更新统一包装层中 `phone_input_text`、`phone_swipe`、`phone_drag`、`phone_key`、`phone_open_app` 的描述，使自动工具声明本身足够完整。
   - 不修改底层 `phone-actions.ts` 中已有的详细描述，避免重复维护。

3. 保持 `backend/src/agent/create-session.ts` 不变
   - 当前已经通过 `tools: tools.map(tool => tool.name)` 和 `customTools: tools` 自动注册工具。
   - 工具列表会继续自动进入模型请求，不需要在系统提示词中手动渲染。

4. 新增提示词测试
   - 校验提示词包含 Android、GUI、个人智能助手等身份关键词。
   - 校验提示词不再包含“学习项目的助手”“用中文简短回答”。
   - 校验提示词不硬编码 `phone_*`、`agent_*`、`roll_*` 等工具名。
   - 校验核心跨工具语义仍存在：`observationId`、`afterObservation`、`actionable`、`unknown/pending`。

## Implementation Notes
- 不修改 `reference/pi`，避免改动第三方运行时。
- 不引入动态系统提示词生成器；当前工具声明已由 Pi 自动传递，额外拼接工具列表只会增加 prompt token 和维护成本。
- 提示词保留必要的状态协议字段，但不写具体工具调用语法。
- 系统提示词应明显短于当前版本，降低每轮固定 token 开销。
- 工具描述修改只影响模型可见声明，不改变设备协议、动作执行或返回结构。
- 遵循项目硬切换规范，不保留旧的“学习项目助手”文案。

## Architecture Design
```text
ToolDefinition.description / parameters
        ↓
createOrbitSession(customTools)
        ↓
Pi 自动向模型声明工具能力

system-prompt.ts
        ↓
systemPromptOverride
        ↓
提供身份、边界和跨工具行为准则
```

## Directory Structure

```text
backend/
├── src/
│   └── agent/
│       └── system-prompt.ts
│           # [MODIFY] 重写为 Orbit Agent 核心策略提示词。
│           # 包含身份定位、中文交互、不可信界面内容、观察状态语义、动作结果核验和任务记录规则。
│           # 删除所有硬编码工具清单和具体工具参数语法。
│
│   └── phone-observation/
│       └── tools.ts
│           # [MODIFY] 完善自动工具声明中的 description 和参数说明。
│           # 让 phone_observe、phone_tap 及统一包装工具无需依赖系统提示词也能说明自身用法。
│
└── test/
    └── system-prompt.test.ts
        # [NEW] 系统提示词回归测试。
        # 校验新身份、移除旧定位、不硬编码工具名，并保留关键跨工具状态语义。
```

## 验证方式
```bash
npm run check --prefix backend
npm test --prefix backend
```

