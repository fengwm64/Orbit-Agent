# 技术路线 v0.2：小而美的 GUI Personal Agent

> 2026-10-23。前置阅读：[open-doubao 剖析](open-doubao-technical-analysis.md)、[Eta 剖析](eta-technical-analysis.md)、[MVP PRD v0.1](mvp-prd.md)。
> 本文在 PRD v0.1 基础上吸收 Eta 的 Runtime 设计，收敛出最终技术路线；与 PRD 冲突处以本文为准。

---

## 1. 一句话路线

**Node 大脑 + ADB 身体：对话层用 pi-agent-core 落地 Eta 式的 Agent Runtime（turn 语义、steering、瞬时截图、预算注入），执行层用豆馅式的 System 1/System 2 双系统保证"快、准、可校准"，安全上用"审批 + 脱敏 + 独立 Sentinel"三层。**

为什么大脑仍放 Node 端（不随 Eta 做手机端 App）：

1. **求职匹配**：目标是 AI 应用 / Agent 开发 / 后端岗位，Node 服务端的"端云协同"架构比 Kotlin App 更能讲后端能力；
2. **迭代速度**：改 TypeScript 秒级生效，不用每次编译 APK 装机；Eta 那种 863 文件的端侧大一统，单人到实习前做不完，也不符合"小而美"；
3. **生态**：pi、MCP、Web 控制台、调度器都在 Node 生态；模型聚合站是 HTTP API，在哪侧调都一样。

Eta 的价值不在"跑在手机上"，而在它的 Runtime 设计——这些设计是平台无关的，我们用 TS 在 Node 侧实现。

---

## 2. 从两个项目各取什么

### 取豆馅（执行层的"稳"）

| 设计 | 我们的落地 |
|---|---|
| System 1 / System 2 双系统 | 候选本地枚举 → `classify` 门控（阈值初始 0.7，M5 用校准曲线反推）→ 无把握回退视觉模型 |
| "选而不写" | 候选经 Policy 过滤后编号，System 1 只能选 ID；texts 由规划器预生成 |
| 页面指纹新鲜度 | 动作绑定 `(snapshotId, 指纹)`，执行前重新观察比对 |
| 护栏阈值表 | 30 步 / 5 分钟 / 连续无变化 3→视觉、6→暂停 / 同页同动作 >2 次暂停 |
| handover 审批 | 不可逆动作暂停 → 用户批准 → 授权记录随后续请求下发 |
| 客观验收 | 评测用 ADB 读回核对，不信模型自我报告 |
| 快捷指令 | 正则命中"打开 X / 回桌面 / 电量"，零模型调用 |

### 取 Eta（Runtime 的"顺"）

| 设计 | 我们的落地 |
|---|---|
| turn 语义 + steering 边界 | pi `steer()` 在 turn 边界注入；cancel/pause/steer 不互相模拟 |
| 截图是瞬时观察 | Operator 步骤截图只进当次请求，trace 存文件路径不进会话上下文 |
| afterAction 证据回填 | 每个动作执行后自动附轻量再观察（截断版节点树 + `screen_changed`），省一次显式 observe |
| observation_id | 节点编号只在同一快照内有效，跨快照拒绝执行（和指纹互补） |
| Skills 索引注入 + 按需读取 | system prompt 只放名称+描述，`read_skill` 读全文 |
| MEMORY.md 预算注入 + 会话 pin | 画像记忆全量注入（量小）；情景/操作手册按需检索；快照 pin 住保缓存 |
| 敏感数据脱敏不落盘 | trace/会话库中敏感工具的原始参数与结果只存脱敏占位 |

### 明确不做

Xposed / Root / 刷机与定制 OS / PRoot Linux 环境 / 厂商 ROM 适配 / 三协议 Provider 对齐（只做 OpenAI-compatible）/ 手机端 App（P2 再考虑伴生 App）。

---

## 3. 关键外部条件（已确认）

- **模型聚合站**：`https://api.102465.xyz/`，Key 在 `.env`（**不入库、不进日志**）。可用模型：`jev-latest`、`deepseek-flash`、`gpt-6-luna`。
  - **已实测（2026-10-23，见 [model-probe.md](model-probe.md)）**：`deepseek-flash` 文本/视觉可用（视觉须关思考，单步 ~5s，小字识别可靠）；`gpt-6-luna` chat 与 Responses 均可用（缓存生效，延迟有波动）；**`jev-latest` 走 `/typesafe/v1/systemone` 原生协议可用**——真实校准概率、多问题合并 314ms、实际模型 jev-1.14.0；`box` 视觉定位 + assets 图片链路复测已通（869ms，坐标正确）。
- **开发机**：macOS 26.6.2，16 GB 内存，Node v22.16.0，adb 已就绪；pnpm 用 `corepack enable pnpm` 启用。不再需要 KVM/sudo 那套（[dev-environment.md](dev-environment.md) 是旧 Ubuntu 机器的，需补一份 macOS 版，见 M0）。
- **真机**：Pixel 6a（Android 13 起，可升 15）。满足全部 ADB 需求；Android 14+ 的虚拟屏方案（ShellDisplayService）也可行；不需要解锁/root。

---

## 4. 模块设计（低耦合、高内聚）

```
orbit-agent/                     # pnpm monorepo
├── packages/
│   ├── core/       # 纯类型与协议：Screen/Element/Action/Candidate/Plan/Decision/事件/错误码
│   ├── device/     # DeviceDriver 接口 + AdbDriver + FakeDriver（JSON 页面图）
│   ├── executor/   # Operator：TaskController / Planner / Candidates+Policy / Decider(S1) / Vision(S2)
│   ├── sentinel/   # Sentinel.review()：规则层 → 分类器层；只依赖 core 类型 + classify 接口
│   ├── memory/     # SQLite+FTS5：画像 / 情景 / 操作手册；注入预算与 pin
│   ├── agent/      # Concierge：pi Agent、人格、工具路由、skills 加载、MCP 接入
│   ├── server/     # Hono 网关(HTTP+WS) + Scheduler(croner) + 会话持久化
│   ├── web/        # React 控制台：对话 / 任务时间线+实时截图 / 审批 / 记忆 / 审计 / 设置
│   └── eval/       # 任务集 YAML + 运行器(快照重置、客观核对) + Markdown/JSON 报告
├── skills/         # 手写 SKILL.md（应用操作手册、daily-brief 工作流）
└── docs/
```

**依赖方向单向无环**：`core ← device / sentinel / memory`，`executor ← device + sentinel`，`agent ← executor + memory`，`server ← agent`，`web → server`，`eval ← executor + device`。
跨包只通过 `core` 的接口通信（`DeviceDriver`、`Decider`、`Sentinel`、`MemoryStore`），每个接口都能用 Fake 实现跑单测——这就是低耦合的检验标准。

**四个角色的信任边界**（沿用 PRD）：Concierge（对话/记忆/路由，deepseek-flash）、Operator（固定流程的状态机，护栏写死在代码里）、Sentinel（与 Operator 隔离，只看动作+目标+授权，不接受"说服"）、Reflector（任务后异步提炼记忆/手册）。

---

## 5. MVP 迭代计划

节奏：每里程碑 = 一个可演示的版本，走完整 git 流程（见第 6 节）。假设 10-23 开工，Pixel 6a 约 11 月初到货。

### M0 环境与连通性（2~3 天）

1. macOS 环境：cmdline-tools + sdkmanager 装 platform-tools/emulator/API 35 google_apis **arm64-v8a** 镜像（M3 上 Hypervisor.framework 原生虚拟化；**勿选 x86_64**——要走转译且 Play 商店镜像无 arm64）；AVD 2GB 内存无界面运行；关动画；装 ADBKeyboard 验中文输入；补写 macOS 版环境文档。
2. monorepo 骨架（pnpm workspaces + TS + Vitest + ESLint），`git init` + main 保护 + `.gitignore`（`.env`、trace、截图、node_modules）。
3. ~~聚合站连通性探针~~ ✅ 全部完成（`scripts/probe-models.mjs`，结果见 [model-probe.md](model-probe.md)）：deepseek-flash 文本/视觉、gpt-6-luna chat/Responses、jev-latest 原生 systemone 均验证通过。
4. 完成标准：模拟器链路冒烟通过 + 模型探针通过（✅ 已达标）。

### M1 能动起来（第 1 周）——纯视觉闭环

- `device`：AdbDriver 全动作（dump 读树/screencap/input/ADBKeyboard/monkey 开应用/等待稳定），FakeDriver；
- `executor`：Planner（输出 app/steps/texts/urls）→ 主循环（NoopDecider = 只用视觉模型）→ 指纹新鲜度 → 护栏 → afterAction 证据回填 → 总结；
- CLI 入口 + trace JSONL。
- 验收：只用视觉模型完成任务 1（改屏幕超时）、4（建联系人）、9（浏览器搜索问答）。

### M2 双系统 + 护栏 + 评测（第 2 周）

- Candidates 枚举 + Policy 过滤（≤200）+ System 1 Decider（jev-latest 优先，三问题合并一次请求：next/done/effect）+ 置信度门控 + 失败降级视觉；
- handover 审批（CLI/Web 确认）；Sentinel 规则层（应用读写禁三级 + 密码框暂停 + Submit 限搜索框）+ 审计记录；
- `eval` 运行器 v0：快照重置 + 客观核对 + 10 个任务 × 3 次 + A/B 配置（纯视觉 vs 双系统）首批数据；
- **Pixel 到货后真机跑一遍**。

### M3 个人助理（第 3 周）

- `agent`：pi Agent 多轮对话、人格、`phone_task`/`remember`/`forget`/`search_memory`/`schedule_*`/`notify` 工具、steering；
- `memory`：画像全量注入 + 情景 FTS 检索 + Reflector 任务后反思；
- `server`：Hono 网关 + WS 推送 + Scheduler（定时任务默认只读）；
- `web` 控制台 v1：对话、任务时间线+实时截图、审批、记忆页；
- 验收：场景 S4（记忆+指代）、S6（定时简报）、S7（不碰手机回答）。

### M4 安全与扩展（第 4 周）

- Sentinel 分类器层（irreversible / in_scope / injected 三问）；Skills 索引注入 + `read_skill`；操作手册提炼与检索（任务 16 步数下降）；phone-mcp 对外暴露（Claude Code 可驱动手机）；接入一个外部 MCP。

### M5 数据与打磨（第 5 周）

- 16+ 任务 × 3 次完整报告；消融 A~E；置信度校准曲线（反推阈值）；README（架构图+演示 GIF）；简历要点数字落位。

---

## 6. Git 工作流与质量关口

**分支模型**（轻量 Git Flow）：

- `main` 受保护：只经 PR 合并，禁止直接 push；每个里程碑合并后打 tag（`m0`、`m1`…）；
- 功能分支 `feat/m1-adb-driver`、`fix/...`，完工即删；
- 提交信息用 Conventional Commits（`feat(executor): add candidates builder`），一个提交只做一件事。

**每个 MVP 版本的质量关口（Definition of Done）**：

1. `pnpm test` 全绿（状态机、prompt 解析、Policy、护栏单测用 FakeDriver + Faux Provider，不依赖真机真模型）；
2. `pnpm eval --smoke` 在模拟器上跑通核心任务子集；
3. **haku subagent 代码审查**：每个里程碑 PR 由 haku 做独立审查（架构一致性、耦合度、安全边界、测试覆盖），审查意见逐项闭环后才能合并；haku 定义见 `.codebuddy/agents/haku.md`（2026-10-23 已创建）。
4. 合并后更新 `docs/CHANGELOG.md` 与里程碑数据页。

**纪律**：`.env` 与任何 key 永不入库；trace/截图目录 gitignore；参考项目 `reference/` 只读、不进我们自己的 git 历史（或单独 subtree 忽略）。

---

## 7. 风险与待验证

| 事项 | 状态/对策 |
|---|---|
| ~~聚合站 `jev-latest` 协议形态未知~~ | ✅ 已验证：`/typesafe/v1/systemone` 原生协议（校准概率 + 多问题合并 314ms + jev-1.14.0）。**pi-ai 1.4.0 的 `classify()` 可直接用**（已核对源码）：`createProvider` 注册自定义 provider，`baseUrl: https://api.102465.xyz/typesafe/v1` + classifier api `typesafe-system-one`，URL 拼接后正好命中聚合站路径——无需 fork、无需 patch。注意 npm `latest` tag 是 1.4.0，`npm pack` 默认可能装到 `legacy-node20`(0.74.2，无 classify)，**依赖必须精确锁 1.4.0** |
| ~~`box` 视觉定位被站点网关拒绝~~ | ✅ 10-23 复测已支持（869ms，归一化坐标 + confidence 0.68）。JevVision 式视觉 tap 重新进入 P1 候选；带图调用 input ≈3.3k tokens，S1 主循环仍默认纯文本，M2 定位仍以 S2 为主 |
| 聚合站稳定性（gpt-6-luna chat 延迟 1.5~39s 波动） | 所有模型调用带超时重试与降级链；trace 记录每次失败；Concierge 默认 deepseek-flash |
| ~~deepseek-flash 截图小字~~ | ✅ 已实测：小字识别可靠，无需半屏分截；视觉步须关思考（~5s vs 45s+） |
| macOS 模拟器性能 | 16 GB 内存宽裕；仍无界面运行 + scrcpy 看画面 |
| 范围膨胀 | 严格 P0；每里程碑必须可演示；想加的东西先记 `docs/backlog.md` |
