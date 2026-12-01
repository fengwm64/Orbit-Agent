# L4 M1 实施报告：EnvironmentManager 与聚合式 EnvironmentHandle

> 实施日期：2026-12-01。方案依据：`docs/research/l4-environment-manager.md`（L4 调研与方案）。
> 性质：装配收敛重构，三环境行为零变化（L5 驱动代码零改动）。

## 1. 改动清单

| 文件 | 改动 |
|---|---|
| `backend/src/environment/types.ts` | 新增。`EnvironmentKind` / `EnvironmentDescriptor`（kind/label/endpoint）/ `SessionEnvironment`（驱动单元：dispose + beginTask）/ `EnvironmentFactory`（descriptor + create(sessionId)） |
| `backend/src/environment/handle.ts` | 新增。聚合式 `EnvironmentHandle`（computer/browser/phone 真实驱动引用 + beginTask 扇出 + dispose 聚合）与 `AggregateEnvironment` 内部装配形状 |
| `backend/src/environment/manager.ts` | 新增。`EnvironmentManager`：持有三环境工厂，`handle(sessionId)` 每会话幂等（同 id 同 handle、工厂只 create 一次）；dispose 时 phone 跳过、computer/browser 各自吞错 |
| `backend/src/workspace/prepare-agent.ts` | 装配层改造。三驱动构造原样迁入 `defaultFactories()` 生产缺省工厂；`options.computer`/`options.browser` 删除，改为 `options.environments`（三环境按需注入缝，硬切换）；tools/beginTask/dispose 全部改经 `env.*` |
| `backend/test/environment.test.ts` | 新增。8 个测试（见 §3） |
| `AGENTS.md` | mermaid Host 子图加 `M[EnvironmentManager<br/>L4 环境注册/句柄]` 节点（A→T→M→C）；「当前阶段」加一条事实陈述 |

未改动（硬约束达成）：`computer/`、`browser/`、`phone-observation/`、`agent/`（含 `phone-runtime-handle.ts`）、`phone-runtime*` 全部零改动；`environment/` 不 import `workspace/`，只有装配层单向引用 `environment/`。无新增依赖。

## 2. 四个已拍板决策点的落地

1. **聚合式 EnvironmentHandle** ✅ — handle 内含 computer/browser/phone 三驱动真实实例（`driverOf` 从 SessionEnvironment 取出 `driver` 字段暴露），装配层一次 `handle()` 取齐；`prepareWorkspaceAgent` 内 tools 装配改用 `env.computer/env.browser/env.phone`，`observeAfter` 仍直用 `env.phone.observeIfInitialized`（L3 观察策略通道，不进 L4）。
2. **EnvironmentManager 每会话 new 一个** ✅ — 在 `prepareWorkspaceAgent` 内构造，无跨会话状态（cache 生命周期 = 一次装配调用）；`handle(sessionId)` 幂等由 manager 内 cache 承担。
3. **SessionEnvironment.dispose 对 phone 是 no-op** ✅ — phone 工厂 create 出的环境 `dispose` 为空实现，`types.ts` 接口注释明写物理资源语义（PhoneRuntimeHandle 每次工具前体检即闲置语义，L5 已定，L4 不抹平）；manager 的 dispose 也显式跳过 phone。
4. **beginTask() 扇出** ✅ — handle.beginTask 遍历三环境：phone 环境 beginTask 内调 `handle.reset()`（原 `prepare-agent.ts` 的 `handle.reset()` 并入），computer/browser 为 no-op。

## 3. 测试结果

`npm run check`（tsc）通过；`npm run test` **203/203 全绿**（195 既有 + 8 新增），无失败无跳过。

新增 `backend/test/environment.test.ts` 覆盖：

1. 同 sessionId 两次 `handle()` 幂等：返回同一实例、三工厂各只 create 一次
2. 不同 sessionId 各自 create：驱动实例按会话隔离
3. handle 聚合断言：computer/browser/phone 属性即工厂产出的 driver
4. beginTask 扇出：三环境各收到一次任务边界（phone 桩可扩 reset 计数）
5. dispose 聚合：computer/browser dispose 被调且异常被吞，phone 无收尾调用
6. descriptor 形状：kind/label/endpoint 齐备且工厂与环境一致
7. AggregateEnvironment.environments 数组（扇出载体）
8. 装配层注入缝：`prepareWorkspaceAgent({ environments: { 三桩工厂 } })` 全链路跑通——beginTask 扇到三桩驱动、dispose 收尾 computer/browser 且 phone no-op、桩工厂只 create 一次

既有测试不受影响：`workspace.test.ts` 等桩 `prepareAgent` 不触碰装配层；`device-switch.test.ts` 直接构造 `PhoneRuntimeHandle` 不受影响；`tool-catalog.test.ts`/`agent-loop.test.ts` 直接 new 驱动构造工具表，不经装配层。

## 4. 遗留与边界

- **测试注入缝按环境粒度**：`options.environments` 支持三环境整体或按环境注入（生产路径缺省工厂兜底），比原 `options.computer/browser`（只盖两环境）更完整；仓库内无既有测试使用旧注入字段，硬切换无破坏。
- **sessionId 缺省 ''**：无会话 id 时 phone 工厂不注入 `createPersister`（保留现状语义，逻辑迁进工厂闭包）。
- **M1 明确不做**（与调研稿一致）：跨会话环境状态、统一 `ensure()`/`health()` 探测面、环境级租约、Artifact Store——待后续里程碑。
- **descriptor.endpoint 现为服务地址**：computer=网关 URL、browser=Steel baseUrl、phone=phoneAddress；后续 L4 统一探测若需要更细的标识（如会话 id）再扩字段。
- 历史观察：`EnvironmentManager.cache` 在单会话装配内只会命中一次（装配层只调一次 `handle()`），幂等语义主要服务测试与将来多入口取 handle 的场景。
