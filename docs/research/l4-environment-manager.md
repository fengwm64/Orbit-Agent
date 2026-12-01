# L4 Environment Manager 调研与方案

> 调研日期：2026-12-01。调研方式：三驱动源码逐读 + 本地参考仓库（Eta / Open-AutoGLM / open-doubao-phone / pi-wiki）+ Anthropic computer-use-demo 外部锚点。
> 前置：L5 三环境已收官（Computer 网关化、Browser P1、Android 收尾），见 `l5-android-review.md` 及 `docs/research/` 各 L5 报告。
> 说明：首轮调研子代理在写报告前遭遇 provider 内部错误，素材经线程恢复完整找回，本报告由主线程据其调研成果撰写并逐项核实引用。

## 0. 结论速览

| 题 | 结论 |
|---|---|
| L4 最小公共协议 | `ensure()`（懒绑定）+ `health()`（体检）+ `dispose()`（收尾）+ 可恢复错误分类；三驱动现状已有八成，缺的只是统一的 `health()` 措辞与错误码族 |
| Artifact Store 归属 | **独立模块（`backend/src/artifacts/`），由 L4 持有并作为唯一写入协调者**；权限模型 Session 私有为默认、显式 grant 才跨会话 |
| 并发调度归属 | **L4 只做粗粒度环境级租约**（同一环境同一时刻单一持有者，Eta `GuiControlCoordinator` 同款）；操作级细粒度协调留在 L5 各驱动内部不动 |
| L4↔L5 边界 | L4 持有**环境描述符 + 驱动工厂**，会话从 L4 取得会话级 `EnvironmentHandle`；三种现状映射收敛为 handle 内部细节 |
| 实施路线 | 第一步：EnvironmentRegistry + 统一 health 探测 + ArtifactStore 收编三个暂存目录；环境租约延后到真实多会话并发出现时再做 |
| 明确不做 | 统一操作级调度器、通用能力协商协议、把 phone 工具定义抽象进 L4、环境池化/预热 |

---

## 1. 现状抽象面盘点（三驱动对照）

### 1.1 接口面

| 面 | ComputerDriver | BrowserDriver | PhoneRuntimeHandle |
|---|---|---|---|
| 入口 | `ensure(): Promise<string>`（懒登记会话） | `ensure(): Promise<string>`（懒建会话） | `tool(name, signal)` / `observeIfInitialized` / `reset()` |
| 操作 | fs 八件套 + `execBash`（经网关） | `observe` / `act` / `collectDownloads` | 委托 `ToolDefinition`（8 个 phone 工具） |
| 生命周期 | `close`（checkpoint 保留 workspace）/ `purge` / `dispose` | `finalizeSession`（idleTtl 与 dispose 共用单飞）/ `dispose` | 无 dispose（物理资源，刻意不设） |
| 空闲语义 | 网关侧 TTL 驱逐（客户端不追踪） | 客户端 idleTtl（默认 60min）主动释放后懒重建 | 每次工具前体检 + 失败全量恢复；无 TTL |
| 外部死亡恢复 | `SessionRebindRequired`（`session_purged`/`session_not_found`）→ 重绑一次 | `SessionEndedError`（410）→ 换新会话重试一次；422 token 失效降级重发 | 体检失败 → `ensureDevice` 全量恢复重建运行时 |
| 可恢复错误 | `ComputerDriverError`（`sandbox_capacity`/`sandbox_unavailable`） | `SteelDriverError`（`browser_unavailable`） | `phone_unavailable`（工具层映射，不终止任务） |
| 会话绑定 | 驱动实例 ↔ 网关 sessionId | 驱动实例 ↔ Steel sessionId | `DeviceIdentity {serial, generation}` |
| 测试注入 | `fetchFn`（driver.ts:38） | `stagingDir`/`contextDir` + Steel 桩 server（test:118,248） | `createRuntime`/`createPersister`/`identity()`/`ensureDevice` |
| Artifact 暂存 | workspace 文件（网关 fs 端点直读直写） | `.data/browser-downloads` + `.data/browser-context`（driver.ts:69-71） | `.data/phone-screenshots/<会话>/`（注入式 persister） |

### 1.2 共性与差异

**共性**（L4 公共协议的现实基础）：三者皆懒初始化、皆有「外部死亡 → 重建重试一次」语义、皆有可恢复错误码、装配层（`prepare-agent.ts:36-54`）每会话各建一份驱动实例。

**差异**（L4 不应抹平的）：空闲语义三态（网关 TTL / 客户端 idleTtl / 无 TTL 体检制）是环境物理属性，不是缺uniformity；操作面完全异构（fs/bash vs DOM 命令 vs GUI 手势），统一操作抽象是伪需求。

### 1.3 最小公共协议

```ts
interface EnvironmentDriver {
  readonly type: 'computer' | 'browser' | 'phone';
  ensure(signal?: AbortSignal): Promise<string>;      // 懒绑定，返回环境侧绑定 id
  health?(signal?: AbortSignal): Promise<HealthReport>; // 可选体检；缺省由首次操作失败代偿
  dispose(): Promise<void>;                            // 收尾（取件/release/checkpoint），不抛
}
interface HealthReport { status: 'healthy' | 'degraded' | 'unavailable'; detail?: string }
```

现状缺口：Computer/Browser 无独立 `health()`（靠首次操作失败暴露），Phone 的体检藏在 `ready()` 内部。L4 统一探测只需求驱动暴露已有信息，不新增真实探测逻辑。

---

## 2. 六层模型中 L4 的职责边界

| L4 该做 | L4 不该做 |
|---|---|
| 环境注册表（type → 工厂 + 配置） | 工具声明与 schema（L3，`backend/src/tools/`） |
| 会话 → EnvironmentHandle 的映射与缓存 | 执行协议细节（L5：after 链/重绑规则/adb 保障） |
| 统一健康探测面（聚合三驱动状态给工作台/诊断） | 抹平三环境空闲语义差异 |
| ArtifactStore 持有（跨环境工件交换的唯一通道） | 操作级读写协调（留在驱动内部） |
| 环境级租约（未来：同一环境跨会话互斥） | 环境池化/预热（单用户 Personal Agent 无此需求） |

L4 输入：会话 id + 环境类型 + 配置。输出：`EnvironmentHandle`（内含驱动实例句柄 + ArtifactStore 作用域 + 生命周期回调）。装配层 `prepare-agent.ts` 改为从 L4 取 handle，不再直接 new 驱动。

---

## 3. 成熟设计参考

| 项目 | 环境管理做法 | 对 Orbit 的启示 |
|---|---|---|
| **Eta**（`reference/Eta`） | `agent/` 下按环境分包（device/browser/terminal/phone…）；`GuiControlCoordinator`：「手机界面只有一个操作所有者；锁只保护所有权，模型推理和工具执行不在锁内运行」（GuiControlCoordinator.kt:21）；`ExecutionLeaseRegistry` 管任务运行引用与停止通知 | **环境级粗粒度所有权锁是成熟先例**——锁只判归属，不串行化操作本身；推理与执行都在锁外 |
| **Open-AutoGLM**（`reference/Open-AutoGLM`） | `DeviceFactory`：ADB/HDC/IOS 多态工厂，全局单例，无状态转发 | 工厂模式对，但没有生命周期/会话概念——Orbit 的懒绑定 + 恢复语义比它丰富，不必学 |
| **open-doubao-phone** | 桌面端只是 Tauri 查看器，Agent 完全在设备上自治 | 反例：环境即设备本身时无 host 侧管理层——Orbit 的三沙盒都在 host 侧可管，是不同的架构前提 |
| **pi-wiki 06**（`archive/pi-wiki`） | `DefaultResourceLoader` 是「发现与诊断，不是 Agent」；资源=指令/skills/模板/扩展 | Pi 的资源模型不覆盖沙盒；但「发现与诊断先于会话创建」的思路适用于 L4 环境注册表 |
| **Pi SDK**（`reference/pi/packages/agent/README.md:110-118`） | `executionMode: parallel/sequential` 按工具声明；批次内含 sequential 工具则整批串行 | L3 已解决「同轮批内」并行；L4 要解决的是「跨任务/跨会话」互斥——两者正交，不冲突 |
| **Anthropic computer-use-demo** | agent loop 跑在被控容器内、单会话、组件弱分离（README 自认） | 反面锚点：环境层吞掉 agent 循环会导致弱分离；L4 必须保持在 harness 之外、只做编排 |

---

## 4. 三道设计题

### a) Artifact Store 归属 —— 推荐：独立模块、L4 持有

**推荐**：新建 `backend/src/artifacts/store.ts` 独立模块；L4 的 `EnvironmentManager` 是它唯一的持有者与写入协调者。

理由：三驱动的暂存缝（`createPersister` 工厂 / `stagingDir`/`contextDir` 注入 / 网关 fs）已经存在，收编点就是「注入统一 ArtifactSink 接口」；独立模块保留将来抽服务的门，L4 持有则避免「横切层人人可写」的失序。

接口草案（保持小）：

```ts
interface ArtifactStore {
  put(scope: SessionScope, name: string, data: Uint8Array): Promise<ArtifactRef>;   // 会话私有
  get(requester: SessionScope, ref: ArtifactRef): Promise<Uint8Array | undefined>;  // 权限判定点
  grant(from: SessionScope, ref: ArtifactRef, to: SessionScope, mode: 'ro' | 'rw'): Promise<void>;
}
```

权限模型：默认会话私有；跨会话访问必须显式 `grant`（对应用户原话「不能仅凭一个 Artifact ID 就允许任意环境访问」）；环境维度不单独设权限——环境经由所属会话的 scope 访问，会话即信任边界。三个暂存目录先原位收编（路径不变、Store 负责 manifest 与鉴权），后续再谈迁移。

**备选**：完全放进 L4 内部子模块——少一个目录，但 Store 会被环境编排逻辑裹住，跨环境交换时职责不清；不推荐。

### b) 并发调度归属 —— 推荐：L4 粗粒度环境租约，操作级留给 L5

**推荐**：L4 只做「同一环境同一时刻只有一个任务持有」的环境租约（Eta `GuiControlCoordinator` 风格：锁只保护所有权归属，推理与操作都在锁外）；各驱动内部既有细粒度机制（Browser inFlight 计数 + finalize 单飞 + after 链、Computer 网关 409 容量、Phone 串行动作队列）原样保留。

理由：三种环境的真实并发约束是物理属性（Steel 单会话、redroid 单屏、Gondolin 容量上限），L4 凭空「调度」不出不存在的并行度；Pi 的 `executionMode` 已在同轮批内区分了并行/串行（web 工具 parallel、phone/browser 工具 sequential），L4 租约解决的是另一正交维度（跨任务/跨会话争用同一环境）。现状单用户工作台串行任务（Workspace 串行任务槽）已让租约暂时无用武之地——**故租约延后实施，只在此定下方向**。

**备选**：L4 做操作级读写协调（读并行/写互斥分类表）——需要给所有操作打读写标签，三环境操作语义异构，成本高收益低；明确不推荐。

### c) L4↔L5 接口边界 —— 推荐：描述符 + 工厂，会话取 EnvironmentHandle

**推荐**：L4 持有环境描述符（type、能力、端点、健康态）与驱动工厂；会话首次用到某环境时经 L4 取得会话级 `EnvironmentHandle`，三种现状映射（对话↔Steel 会话、对话↔设备、会话↔VM）全部收敛为 handle 内部细节，由各驱动自管。`prepare-agent.ts` 的驱动构造迁入 L4 工厂，测试注入点（`fetchFn`/`stagingDir`/`createRuntime`）原样透传。

理由：与现状「每会话一份驱动实例」完全兼容（工厂模式即现状的显式化），零迁移风险；描述符让工作台的设备/沙盒状态面板有统一的读取面（现在 `ui.ts` 零散探测）。

**备选**：L4 直接持有驱动实例池跨会话共享——Computer 的网关会话本来就跨会话可复用，但 Browser/Phone 的会话语义（登录态、设备绑定）跨会话共享会引入状态泄漏；不推荐。

---

## 5. 实施路线（按风险/收益排序）

| 步 | 内容 | 规模预估 | 时机 |
|---|---|---|---|
| **M1（第一步）** | `EnvironmentManager`（注册表 + 描述符 + 工厂）+ `EnvironmentHandle`；`prepare-agent.ts` 改经 L4 装配；三环境行为零变化（纯重构 + 装配收敛） | 中（新模块 ~200 行 + 装配改造 + 测试迁注入点） | 立即可做 |
| **M2** | `ArtifactStore` 收编三暂存目录（manifest + Session 权限判定 + grant）；落盘路径迁移到 Store 命名空间 | 中 | M1 验收后 |
| **M3** | 统一健康探测面（工作台状态面板读 L4 聚合的 HealthReport） | 小 | M2 后按需 |
| **M4（延后）** | 环境租约（跨会话环境互斥）——多会话并发真实出现才做 | 小（锁逻辑简单，接入面大） | 触发条件：工作台支持并行任务或多用户 |
| **不做** | 统一操作级调度器、能力协商协议、环境池化、phone 工具定义上移 L4 | — | — |

**验收基线**（对照 L5 惯例）：M1/M2 各做真实环境端到端（三环境各跑一次经 L4 的工具调用 + 一次 Artifact 跨环境取回：手机截图 → computer bash 读该文件路径成功）+ 独立审查（glm-5.3 全量，报告入 `docs/research/l4-mN-review.md`）+ 全量测试绿 + `AGENTS.md` 现状段更新。

## 6. 风险与注意

- **最大风险是过度建设**：L4 很容易滑向「大一统抽象」（统一操作接口/能力协商），本报告的每一条「不做」都是从 L5 三环境实战教训（三种空闲语义、三套恢复规则）得出的边界。
- M1 是纯装配重构，验收标准里「三环境行为零变化」必须用既有 195 个测试全绿 + 端到端双重保障。
- ArtifactStore 迁移涉及 `.data/` 既有数据兼容：旧目录原位收编（路径不变）优先于搬迁，避免一次变更同时动「鉴权 + 存储」两件事。
