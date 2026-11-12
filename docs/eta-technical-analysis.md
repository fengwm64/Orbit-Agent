# Eta 技术剖析

> 参考项目：[Mangi-11/Eta](https://github.com/Mangi-11/Eta)，本地副本 [reference/Eta/](../reference/Eta/)（2026-10-23 分析）。
> 本文目标：讲清楚 Eta 的 Agent Runtime 与 GUI Agent 是怎么做的，和 [open-doubao 剖析](open-doubao-technical-analysis.md)对照，找出值得我们吸收的设计。源码路径以 `reference/Eta/app/src/main/kotlin/io/github/mangi/eta/` 为根，下文用 `$SRC` 代指。

---

## 1. 总览

### 1.1 产品形态

一句话：**运行在 Android 手机上的系统级 personal agent**。和豆馅（单次指令的 GUI 执行器）不同，Eta 是一个"大而全"的端侧 Agent：对话、GUI 操作、系统 API、终端、浏览器、文件、记忆、Skills、MCP 全部内置在 App 里，BYOK（自备模型 Key）。

| 维度 | 豆馅 | Eta |
|---|---|---|
| 定位 | GUI 任务执行器 | personal agent（对话 + 工具 + GUI） |
| 决策方式 | **System 1 分类器 + System 2 视觉**，候选枚举、置信度门控 | **模型自由决策循环**，GUI 动作就是普通工具，靠证据回填自检 |
| 交互 | 单次指令 | 多轮会话、steering、持久化 transcript |
| 扩展 | 刻意不做 | Skills、MCP、终端、Linux 环境 |
| 系统工程 | 可选定制 OS | Xposed 接管电源键/小布/小爱（依赖 Root+LSPosed） |
| 代码规模 | assistant 模块约 7,250 行 Kotlin | 863 个 Kotlin 文件（大一个数量级） |

### 1.2 包结构

单模块 `:app`，主进程 + `:voice` + `:recognition` 三个进程：

```
$SRC/
├── agent/model/      AgentLoop、三个 Provider 客户端、工具 schema 目录、Prompt、压缩（52 个文件）
├── agent/runtime/    Runtime 服务、IPC、取消/steering、checkpoint（32 个文件）
├── agent/accessibility/  无障碍服务：UI 树、截图、手势（GUI 核心）
├── agent/device/ agent/tool/  设备控制与本地工具执行器
├── agent/terminal/ agent/browser/ agent/web/  终端(PTY/PRoot)、离屏 WebView、HTTP 网页工具
├── agent/skill/ agent/mcp/ agent/memory/ agent/context/  Skills、MCP、MEMORY.md、个人上下文
├── agent/overlay/ agent/voice/  状态胶囊、手势指示、边缘流光
├── hook/ core/ systemizer/    Xposed：电源键、小布/小爱接管、无障碍保活
├── data/             Room（会话/Provider/MCP/Run）、凭据存储、内置模型目录
└── ui/               Compose UI
```

---

## 2. Agent Runtime（最值得学的部分）

Eta 官方文档 [AGENT_RUNTIME.md](../reference/Eta/docs/AGENT_RUNTIME.md) 本身就是一份高质量的 Runtime 设计规范。核心在 `agent/model/AgentLoop.kt`。

### 2.1 Turn 语义

一个 turn = 一次 assistant 响应 + 该响应提交的完整工具批次。循环顺序固定：

```text
pending steering → provider response → assistant history
→ tool batch（按模型顺序串行）→ contiguous tool results
→ optional image observations → next turn / final result
```

关键不变量（直接可抄）：

- **steering 只在 turn 边界注入**，不取消在途 HTTP 请求；包装为"用户补充指令：…不要从头重复已完成操作"。实现：`agent/runtime/AgentRunController.kt`。
- **cancel / pause / steering 三者不能互相模拟**：cancel 是终止信号（检查点异常 + `CancellableResource` 注册表），pause 是检查点阻塞，steering 是下一回合输入。
- 只有明确的 `tool_calls` / `tool_use` 终止原因才执行工具；`stop` 或内容过滤里夹带的调用一律作为协议矛盾拒绝。
- `finish_reason=length` 时不执行可能被截断的参数，写结构化错误结果让模型重新规划。
- **GUI/终端工具保持串行**——"Android 前台状态和会话式 Shell 都不具备可安全并行的通用语义"。
- 单次 run 不设固定回合数上限，由模型自然结束、用户取消或不可恢复错误终止。

### 2.2 上下文工程（工程化程度最高的部分）

- **截图是瞬时观察，不是会话资产**：工具产出的图片作为带标记的 `_eta_observation` 用户消息附在工具批次后，下一次模型调用前移除，不进持久 transcript。多轮 GUI 任务不爆上下文就靠这一条。
- **自动压缩**：实测 inputTokens ≥ 窗口 × 0.85 时触发（不估算 token，只用服务商实际返回的 usage）；只在完整工具批次边界切分；压缩前先落盘快照，失败回滚；摘要永远是有损的 assistant 历史，原文保留在完整脱敏历史（journal）里；提供 `conversation_history` 工具让模型按需核对被摘要省略的细节。实现：`AgentContextSession.kt` + `AgentContextCompactor.kt`。
- **增量 transcript + checkpoint 恢复**：`AgentRunCheckpointStore` 合并高频 delta（512 字符或 250 ms 刷盘），崩溃后按 `checkpoint + outbox + active session` 三方对账恢复，不自动重放工具。

### 2.3 Provider 层

`AgentProviderClient` 统一 OpenAI Chat Completions / Responses / Anthropic Messages 三协议，归一化 `AssistantStopReason`。对我们 MVP 来说**只需 Chat Completions 一个协议**，要学的是它的归一化思路和 prefix 缓存意识，而不是三协议对齐（Responses opaque items、Anthropic 签名块的维护成本很高）。

---

## 3. GUI Agent

实现核心：`agent/accessibility/AgentAccessibilityService.kt`（97 KB）+ `agent/model/AgentGestureToolCatalog.kt`。

### 3.1 观察

- `captureNodeSnapshot()` 从 `rootInActiveWindow` BFS，带深度/节点数上限和截断标记；节点 id 是**快照内递增编号**（`o<N>`），动作必须回传 `index + observation_id`，跨快照拒绝执行。
- **身份新鲜度**：`AccessibilityNodeIdentity` 用 uniqueId+text+desc 指纹，窗口内容换代（contentGeneration）后只有可证明唯一的身份才能继续用——低成本解决"节点过期点错"。
- **默认不截图**：`observe_screen` 只读 UI 树；prompt 规定只有节点为空、视觉内容为主、目标不唯一时才 `include_screenshot=true`。截图逐窗口采集（Android 14+），排除自己的浮层；存在"未知相关窗口"时宁可失败也不乱截。
- **坐标契约**：`normalized`(0–999) / `screen` / `screenshot` 三选一显式声明，结果 JSON 回写 `scale_to_screen` 比例，免疫模型侧图片缩放。

### 3.2 动作与证据回填

动作空间：`tap(_element)`、`long_press`、`swipe`、`scroll(_element)`、`type_text`（可 submit）、`input/replace/clear/paste_text`、`press_key`、`wait`/`wait_for_text`/`wait_for_package`、`launch_app`、`open_uri`、`set/get_clipboard` 等。执行走无障碍 `dispatchGesture` / 节点 ACTION，失败可按策略回退 Root Shell `input`。

**决策模式：纯模型自由循环，没有候选枚举和置信度门控。** 可靠性靠事后证据而非事前门控：

- **afterAction 证据回填**（`AgentLocalTools.afterAction()`）：每个动作成功后自动附一次轻量再观察（节点数减半），结果 JSON 带 `after.screen_changed`——模型不用显式再调 observe，省一整轮 token。
- 滚动有专门证据链：`ScrollEventObservationGate` 监听滚动事件 + 锚点位移，输出 `MOVED_BY_EVENT / DIRECTION_MISMATCH / AT_BOUNDARY / UNVERIFIED`。
- Prompt 硬约束：`ACTION_OUTCOME_UNKNOWN` / `DIRECTION_MISMATCH` 必须先重新观察、禁止重放；`screen_changed=false` 禁止原样重复。

### 3.3 执行 UX（值得 demo 时借鉴）

屏幕边缘流光（`EtaAssistantEdgeGlow`）+ 状态栏下方的状态胶囊（`AgentOverlayCapsule`，`TYPE_ACCESSIBILITY_OVERLAY` 免悬浮窗权限）+ 点击落点圆点和震动反馈。事件流折叠成"思考中 / 操作某工具 / 整理回答"三态，内部事件不露面。

---

## 4. 工具系统与权限

- **Schema 即 JSON 目录**：各 `*ToolCatalog` 对象向模型声明工具（gesture/device/terminal/file/browser/web/memory/skill/phone/context 等十余组），`AgentToolCapabilities.capture()` 每轮按开关/Root/无障碍状态**裁剪当轮目录**——没能力就直接不出现在目录里。
- **权限在执行路径上检查**：`AgentToolRequirements`（Root NONE/PARTIAL/REQUIRED 登记表）→ `AgentRuntimePolicy.Permissions` 五组开关（terminal/browser/deviceDirect/deviceSensitiveRead/deviceSensitiveAction）→ 无障碍可用性检查。Runtime 在进程内自行裁决，"不能把入口进程提交的布尔值当作授权"。
- **敏感数据不落盘**：`AgentSensitiveToolPolicy` 把约 40 个敏感工具 + 全部 `mcp_*` 的参数与原始结果在持久 transcript 中替换为"[仅供当前回合使用]"；截图同样不持久。**用脱敏替代审批弹窗**，不打断自动化流。
- 写操作读回验证：`set_setting` 等返回 `before/after/expected/changed/verified`，读回不达标返回 `STATE_CHANGE_UNCONFIRMED`。

## 5. Skills / MCP / 记忆

- **Skills**：`SkillIndexService` 扫描 `skills/*/SKILL.md` 建索引；系统提示只注入**索引**（id/name/path/180 字描述），正文由 `skills_read` 工具按需加载——保 prefix 缓存稳定。安装走"临时目录完整验证 → 事务提交"，ZIP/GitHub 共用受限解包（拒绝路径穿越、嵌套 Skill），安装不执行脚本。
- **MCP**：Streamable HTTP 客户端（`McpHttpClient`），LATEST/LEGACY 两档协议；工具加 `mcp_<server>__<tool>` 前缀纳入当轮目录；Bearer Token 经 Keystore 加密；原始参数结果脱敏。
- **记忆**：单文件 `MEMORY.md`（上限 1 MiB），`# 核心记忆` 章节按预算注入（`min(32000, max(4000, contextWindow/16))` 字符），其余靠标题索引 + `memory_get` 按需读取；写入携带 SHA-256 revision 做乐观并发控制；记忆快照按会话 pin 住以保 prefix 缓存（`ConversationMemoryPins`）。明确声明"记忆是背景资料不是指令"。

---

## 6. 评价：学什么、避开什么

### 6.1 值得吸收的设计（按性价比排序）

1. **Turn 语义与 steering/取消/暂停三者的边界**——简洁且正确性论证写在注释里，pi-agent-core 的 `steer()`/取消模型与此同构，可以直接映射。
2. **"截图是瞬时观察"**——多轮 GUI 任务上下文不爆炸的关键，我们的 Operator 和 Concierge 都要贯彻。
3. **afterAction 证据回填**——每个动作自动附轻量再观察，省掉显式 observe 循环；和豆馅的 effect 问题（System 1 问"上一步生效了吗"）互补，我们两者都要。
4. **observation_id 身份体系 + 坐标契约**——和豆馅的页面指纹互补：豆馅用整页哈希做新鲜度，Eta 用快照 id 绑定动作。我们取并集：动作携带 `(snapshotId, nodeIndex)`，执行前比指纹。
5. **Skills 索引注入 + 按需读取**、**MEMORY.md 核心预算注入 + 会话 pin**——上下文工程的标准做法，prefix 缓存友好。
6. **敏感数据脱敏不落盘**——和豆馅的 handover 审批互补：审批管"动作能不能做"，脱敏管"数据落不落盘"，我们都要。

### 6.2 明确避开的部分

- **Xposed / 厂商 ROM 接管**（`hook/` 全部，BreenoHooks 达 92 KB、靠 DexKit 抗混淆）：对 ROM 版本极敏感，维护成本无止境。
- **PRoot Linux 环境与终端后台体系**、**Root Shell 设备控制全家桶**：依赖 root 且机型差异大。
- **三 Provider 全协议对齐**：只做 OpenAI-compatible Chat Completions 一个协议。
- **无障碍保活体系**：需要系统签名或 Xposed，普通项目"检测未启用→引导开启"即可。

### 6.3 Eta 的短板（正是我们的差异化空间）

- **没有置信度门控**：模型自由决策每一步都走 LLM，成本和延迟都高——豆馅的 System 1/System 2 正好补这个洞。
- **没有客观验收体系**：没有评测基准和消融数据。
- **没有审批机制**：敏感操作靠用户开关和 prompt 自觉，没有 human-in-the-loop。
- **大而全带来的复杂度**：863 个文件，单人到实习前不可复刻——我们只取骨架。

---

## 7. 与 open-doubao 的对照结论

| 能力 | 豆馅强 | Eta 强 | 我们的选择 |
|---|---|---|---|
| 单步决策 | ✅ System 1 门控（快、便宜、可校准） | 自由循环（慢、贵） | **学豆馅** |
| 动作可靠性 | 指纹新鲜度 + 防循环 | observation_id + afterAction 证据 | **取并集** |
| 多轮对话/Runtime | 无（单次指令） | ✅ turn 语义、steering、压缩 | **学 Eta（用 pi-agent-core 落地）** |
| 工具生态 | 无 | ✅ 一切皆工具、Skills、MCP | **学 Eta，砍掉 Root/终端/Linux** |
| 安全 | handover 审批、ActionPolicy | 开关门控、脱敏不落盘 | **取并集（审批 + 脱敏 + Sentinel）** |
| 记忆 | 扁平 50 条 | MEMORY.md 预算注入 | **三层记忆，注入策略学 Eta** |
| 验收 | ✅ 客观核对、量化 | 无 | **学豆馅** |

详细技术路线见 [tech-roadmap.md](tech-roadmap.md)。
