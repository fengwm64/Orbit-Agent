# L4 M1 独立审查与验收报告

> 审查对象：commit `f57cfdb`（feat(environment): L4 M1 EnvironmentManager 与聚合式 EnvironmentHandle，6 文件 +323/−32）。
> 审查日期：2026-12-01。审查者与实施者无关：不信任提交信息与实施报告的任何声称，逐项按代码现状与测试实际运行结果验证。
> 依据：`docs/research/l5-android-review.md` 的审查格式与严格度；方案出处 `docs/research/l4-environment-manager.md`；实施报告 `docs/research/l4-m1-impl.md`。
> 边界：只读代码与跑测试，未修改任何仓库文件（本报告除外）；探针脚本在 `/tmp`，已清理。无真实设备/沙盒连接，按简报以代码现状 + 全量测试实际执行为证。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| 验收判定 | **PASS** —— 必验 9 项全部达成；「三环境行为零变化」核心断言成立（L5 目录零 diff + 构造参数逐字等价）；无 P1 |
| 行为零变化 | ✓ L5 五目录 diff 为空；三驱动构造参数逐字比对等价（含 createPersister 条件展开的 '' 语义等价性） |
| 四决策点 | ✓ 聚合式 handle / 每会话 new / dispose 跳 phone / beginTask 扇出，全部落地且测试覆盖 |
| 分层红线 | ✓ environment/ 无 workspace/、app/ 依赖；反向仅 prepare-agent.ts；phone-observation/ 红线（f2129a7 已修）不回归 |
| driverOf 黑魔数 | 确认风险真实：探针实测缺 driver 时 computer 装配成功（失败推迟到首次工具执行）、phone 装配期 TypeError——故障时机不一致（P2-1） |
| 测试质量 | 8 项断言与声称基本相符；两处用例名过满（P2-3），实施报告已如实披露，非失实 |
| 新发现 | **7 项**：P1×0、P2×3、P3×4 |
| 执行结果 | `npm run check` exit 0；`npm test` **203/203 pass**（0 fail / 0 skipped）；195 既有 + 8 新增数字自洽 |

---

## 1. 必验清单逐项验证

### 1.1 「三环境行为零变化」核心断言 —— **PASS**

- `git diff f57cfdb~1 f57cfdb -- backend/src/computer backend/src/browser backend/src/agent backend/src/phone-observation backend/src/devices` 输出为空（exit 0）——L5 五目录零改动 ✓。提交文件清单（`git show --name-only`）恰好 6 个：AGENTS.md、environment/ 三文件、prepare-agent.ts、environment.test.ts，无一落在 L5 目录。
- 三驱动构造参数逐字比对（旧 [prepare-agent.ts:39-54](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/prepare-agent.ts:39) vs 新工厂 prepare-agent.ts:32/44-51/65-70）：
  - `ComputerDriver({ gatewayUrl: harnessConfig.computer.gatewayUrl })` 一字不差 ✓
  - `BrowserDriver` 五字段（baseUrl/token=loadSteelToken()/viewport/maxCommandsPerBatch + persistContext、idleTtlMs 两个条件展开）一字不差 ✓；`loadSteelToken()` 调用点从装配体移进 `create()`，仍在 `prepareWorkspaceAgent` 同步流内、同一失败模式（缺 `STEEL_API_TOKEN` 时 prepareWorkspaceAgent rejects）✓
  - `PhoneRuntimeHandle` 四参数等价：`identity()` 闭包仍惰性读 `options.phoneDevice`（换机 generation 递增可见性保留）✓；`ensureDevice` 透传不变 ✓
  - **createPersister 等价性**：旧代码 `options.sessionId ? { createPersister … }`；新代码 `manager.handle(options.sessionId ?? '')` → 工厂入参 `sessionId ? { createPersister … }`。`undefined → '' → falsy → 不注入`，与旧 `undefined → falsy → 不注入` 等价；真实会话 id 恒为 UUID（见 1.9）不可能为 `''`，无第三态 ✓
- 生命周期等价：旧 `dispose` 顺序 computer→browser→吞错→agent.dispose，新 `env.dispose()` 循环 `[computer, browser, phone(跳过)]` 逐个 `.catch(() => {})`，顺序与吞错语义一致 ✓；旧 `beginTask` 的 `handle.reset()` 变为 phone 环境 `beginTask() { handle.reset(); }` + computer/browser no-op 扇出，净效应一致 ✓。驱动构造时机同为装配期急切（manager.handle() 内三工厂即刻 create，旧代码也是装配体内 new）✓。

### 1.2 四决策点落地 —— **PASS**

| 决策点 | 证据 |
|---|---|
| ① 聚合式 EnvironmentHandle | [handle.ts:11-18](/Users/fwm/projects/Orbit-Agent/backend/src/environment/handle.ts:11)：computer/browser/phone 三驱动真实引用一次取齐；prepare-agent.ts:105-110 装配层 `env.*` 取用；`observeAfter` 仍直用 `env.phone.observeIfInitialized`（L3 通道不进 L4）✓ |
| ② 每会话 new、幂等缓存 | prepare-agent.ts:101-105 在 `prepareWorkspaceAgent` 内构造 manager（无模块级状态）；[manager.ts:22-46](/Users/fwm/projects/Orbit-Agent/backend/src/environment/manager.ts:22) 同 sessionId 命中 cache 返回同一 handle、工厂只 create 一次；测试 1/2 覆盖 ✓ |
| ③ dispose 跳 phone | [manager.ts:38](/Users/fwm/projects/Orbit-Agent/backend/src/environment/manager.ts:38) `if (environment.kind === 'phone') continue;` + 生产工厂 `async dispose() {}` 双保险；types.ts:12-14 注释明写物理资源语义 ✓ |
| ④ beginTask 扇出 | manager.ts:34 遍历三环境；生产工厂 phone→`handle.reset()`（prepare-agent.ts:76）、computer/browser no-op（:37/:56）✓ |

### 1.3 分层红线 —— **PASS**

- `environment/` 的全部外向 import：`computer/driver.js`、`browser/driver.js`、`agent/phone-runtime-handle.js`，**均为 `import type`**（manager.ts:1-3、handle.ts:1-3）——无 workspace/、无 app/ ✓。
- 反向引用：`src/` 内 import environment/ 的只有 [prepare-agent.ts:11-12](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/prepare-agent.ts:11) ✓（测试文件除外）。
- `phone-observation/` 既有红线不回归：目录内 `agent/`、`workspace/`、`app/` import 全为零（grep 验证；f2129a7 的 N-A1 解耦维持——`createDeferredPhoneTools` 参数为目录内定义的结构化 `LazyPhoneRuntime`，tools.ts:23/48）✓。

### 1.4 driverOf 类型断言黑魔数 —— **风险确认（P2-1），仅分析不改**

[manager.ts:50-51](/Users/fwm/projects/Orbit-Agent/backend/src/environment/manager.ts:50)：

```ts
function driverOf<T>(environment: SessionEnvironment): T {
  return (environment as unknown as { readonly driver: T }).driver;
}
```

`SessionEnvironment`（types.ts:16-22）没有 `driver` 字段，但三个生产工厂（prepare-agent.ts:35/54/73）与测试桩（environment.test.ts:18）都放了 `driver`——接口外的鸭子约定，TS 无法检查。**探针实测**（/tmp，已清理）缺 `driver` 的合规工厂：

- **computer**：装配**成功**——`createComputerTools(undefined)` 只是闭包引用，无属性解引用；失败推迟到首次 computer 工具执行，TypeError 深埋工具层（最阴险）。
- **browser**：装配期抛 `TypeError: Cannot read properties of undefined (reading 'batchLimit')`（tools.ts:121 急切读 `driver.batchLimit`），但报错位置指向 tools.ts 而非忘放 driver 的工厂。
- **phone**：装配期抛 TypeError（prepare-agent.ts:107 读 `env.phone.observeIfInitialized`）。

故障时机三环境不一致且报错错位。更稳的形状（分级建议）：
1. **首选（M2 顺手做）**：接口泛型化 `SessionEnvironment<T> { readonly driver: T; … }` + `EnvironmentFactory<T>`，manager 构造参数直接收 `EnvironmentFactory<ComputerDriver>` 等具体类型，`handle.computer = computer.create(id).driver` 全程类型安全，删除 driverOf。
2. **次选（一行改动）**：driverOf 内运行时守卫 `if (!driver) throw new Error('SessionEnvironment 缺 driver：' + environment.kind)`——把推迟/错位失败变成即时、定位准确的装配期错误。
3. 备选：`create()` 返回 `{ environment, driver }` 元组——显式但啰嗦，不推荐。

不构成 P1 的理由：当前全部四处（三生产工厂 + 测试桩）都放了 driver，触发需要未来新工厂作者忘记一个接口上看不见的约定；且 M1 之内无触发路径。

### 1.5 测试质量（8 项逐个核对）—— **PASS（两处用例名过满，见 P2-3）**

| # | 用例 | 断言 vs 声称 |
|---|---|---|
| 1 | 幂等 | `again === handle` + 三工厂 `created.length === 1`——与声称相符 ✓ |
| 2 | 会话隔离 | 不同 id 各 create、驱动实例互 !==——相符 ✓ |
| 3 | 聚合驱动 | `handle.computer/browser/phone` === 工厂产出 driver——真验证聚合透传 ✓ |
| 4 | beginTask 扇出 | 断言只数了三桩 `beginTask:1`；**用例名「phone.beginTask 内部调驱动 reset」未被断言验证**（桩的 beginTask 不调 reset；生产 env 的 `handle.reset()` 接线在单测与装配层均无覆盖）——实施报告 §3 已如实披露「phone 桩可扩 reset 计数」，非失实，但用例名过满（P2-3） |
| 5 | dispose 聚合 | 覆写 computer/browser dispose 抛错 → 调用计数仍 1 且不冒泡（吞错验证），phone 计数 0——与声称相符，质量好 ✓ |
| 6 | descriptor 形状 | kind/label/endpoint 齐备且工厂与环境一致——相符 ✓ |
| 7 | environments 数组 | 白箱 cast 访问 private `cache` 断言 length 3——声称相符，但白箱脆弱（P3-2） |
| 8 | 装配层注入缝 | **真调生产 `prepareWorkspaceAgent` + 三桩工厂**：装配成功本身即证明桩 driver 流进了 createComputerTools/createBrowserTools/createDeferredPhoneTools（透传发生）；行为级验证是 beginTask/dispose 扇出到桩（`phone.created.length===1` 等断言相符）。**未验证工具层拿桩驱动执行**（无工具 execute），用例名「传到工具层」略过满——但测试内注释（:122-123）与实施报告 §3 均如实写明「只验证装配成功且扇出到达桩驱动」，非失实（P2-3） |

无 L5 Android 那类「断言验证的不是声称」的失实；两处过满都在用例名层面且两处披露诚实。

### 1.6 亲自跑 check + 全量测试 —— **PASS**

- `cd backend && npm run check`（tsc --noEmit）：exit 0，无错误输出。
- `cd backend && npm test`：`# tests 203 / # pass 203 / # fail 0 / # skipped 0`，duration ≈ 8.5s——声称「203/203」与实际一致。
- 数字自洽：L5 Android 审查时点 194 + f2129a7 补 1（phone-screenshot-staging.test.ts「handle 接缝」用例，+55）= 195 既有；195 + 8 新增（environment.test.ts 恰 8 个 `test(`）= 203 ✓。
- 既有桩无破坏：`workspace.test.ts`、`device-switch.test.ts`、`session-persistence.test.ts` 等全部在 SessionRegistry/Workspace 层 stub `prepareAgent`（grep 逐一确认），不触碰 `prepareWorkspaceAgent` 签名；`tool-catalog.test.ts`/`agent-loop.test.ts` 直接 new 驱动构造工具表。全仓库 `options.computer`/`options.browser` 旧字段引用为零——硬切换无破坏、无残留 ✓。

### 1.7 AGENTS.md 两处改动 —— **PASS（一句不精确，P2-2）**

- 架构图：Host 子图加 `M[EnvironmentManager<br/>L4 环境注册/句柄]`，`A --> T --> M --> C`——图首既有「图为长期目标形态」声明，节点与链路（Workspace→prepareAgent→EnvironmentManager→驱动→PhoneClient）是现状的合理投影 ✓。
- 当前阶段句：「EnvironmentManager（backend/src/environment/）每会话发放聚合式 EnvironmentHandle……三环境行为与 L5 收官时一致」——前半与后半均经 1.1/1.2 验证为实 ✓。**但「computer/browser/phone 三环境驱动工厂收敛进该目录」不精确**：`environment/` 只持有协议（types/handle/manager），生产缺省工厂 `defaultFactories()` 实际定义在 [prepare-agent.ts:23-81](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/prepare-agent.ts:23)——按图索骥会找错地方（P2-2，建议改为「工厂协议与管理器收敛进该目录，生产缺省工厂在装配层」）。

### 1.8 实施报告 l4-m1-impl.md 抽查 —— **PASS**

§1 六文件改动描述逐一对得上代码；「未改动（硬约束达成）」经 1.1 diff 为空证实；「无新增依赖」成立（package.json 不在提交内）。§2 四决策点与代码一致。§3「195 既有 + 8 新增」数字自洽；测试清单与实际用例名一致，且 §3 第 4 项如实披露桩未验证 reset。§4 遗留五条全部属实——尤其「cache 在单会话装配内只会命中一次（装配层只调一次 handle()）」经代码证实（prepare-agent.ts:105 唯一调用点）：幂等语义当前只服务测试与将来多入口，声称诚实。commit stat「6 文件 +323/−32」与 git 一致。

### 1.9 遗留与风险 —— **两项均确认安全（P3 记录）**

- **`''` 哨兵碰撞**：真实会话 id 两条来源均为 `randomUUID()`——[conversation-store.ts:42](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/conversation-store.ts:42)（持久会话）与 [workspace.ts:31](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/workspace.ts:31)（无 store 回退，同为 UUID）。`''` 只在 `options.sessionId === undefined` 时出现；生产唯一调用方 [ui.ts:56](/Users/fwm/projects/Orbit-Agent/backend/src/app/ui.ts:56) 恒传 `workspace.summary().id`。理论零碰撞；且 manager 每装配一个、只调一次 handle()，不存在两个「无会话」装配共享 cache 的路径。✓
- **per-env 注入缝**：注入 computer 不注入 phone 时，phone 走生产工厂，闭包引用 `options.phoneDevice`/`ensureDevice`——两者是 `prepareWorkspaceAgent` options 的必填字段（TS 强制），行为明确：`PhoneRuntimeHandle` 构造与 `reset()`/`observeIfInitialized` 均不触设备（[phone-runtime-handle.ts:54](/Users/fwm/projects/Orbit-Agent/backend/src/agent/phone-runtime-handle.ts:54) `this.current?.reset()` 空安全），装配安全、首次 phone 工具执行才走真实 `ensureDevice`。混合注入语义确定，仅建议文档点明（P3-1）。

---

## 2. 新发现分级

### P1（必修）—— 无

### P2（建议修）—— 3 项

- **P2-1 driverOf 鸭子约定**：接口外的 `driver` 字段约定 + `as unknown as` 黑魔数；探针实测缺 driver 时 computer 装配成功（失败推迟到首次工具执行、最難定位）、phone/browser 装配期 TypeError 且报错位置错位（指向 tools.ts/prepare-agent.ts 而非漏放 driver 的工厂）。建议按 1.4 方案 1（接口泛型化，M2 顺手）或方案 2（driverOf 运行时守卫，一行）收紧。
- **P2-2 AGENTS.md 工厂归属不精确**：「三环境驱动工厂收敛进该目录」——生产工厂实际在 prepare-agent.ts:23-81，`environment/` 只有协议与管理器；AGENTS.md 是现状文档，建议一句话改准。
- **P2-3 用例名过满（两处）**：environment.test.ts:65 用例名称「phone.beginTask 内部调驱动 reset」但断言只数 beginTask 计数（生产 env 的 `handle.reset()` 接线无任何测试覆盖——单测桩不调 reset、装配测试不触 reset）；:106 用例名「把桩驱动传到工具层」但未验证工具层执行。实施报告与测试内注释均已如实披露，故非失实；建议改用例名或在桩里补 reset 计数（L5 Android 审查 387793e 同款问题，本次程度轻——披露在先）。

### P3（记录）—— 4 项

- **P3-1 混合注入语义未文档化**：per-env 注入允许「桩 computer + 生产 phone」组合；行为确定（懒初始化，装配不触设备），建议在 `environments` 注入缝的 JSDoc 里点明缺省兜底是生产工厂。
- **P3-2 白箱测试**：environment.test.ts:102 cast 访问 manager private `cache`——重构改字段名时编译期不报错、运行期才炸；容忍但记录。
- **P3-3 装配测试桩保真度**：test 8 的 phone 桩无 `observeIfInitialized`（装配后 observeAfter 为 undefined）、browser 桩无 `batchLimit`（maxCommands 为 undefined）——装配缝测试可接受，但意味着 harness observeAfter 接线与 browser actPolicy 均未被该测试行使（均为既有覆盖缺口，非本次引入）。
- **P3-4 L4→L5 类型耦合边**：`environment/` 对 `agent/phone-runtime-handle.js` 的 type-only import（handle.ts:3）是 L4 聚合接口对 L5 具体类型的耦合——M1「聚合式」决策的固有代价，当前红线（禁 workspace/app）不禁止它，M3 统一探测面时再评估是否抽窄。

---

## 3. 执行结果

| 执行 | 结果 |
|---|---|
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误输出 |
| `cd backend && npm test`（全量） | `# tests 203 / # pass 203 / # fail 0 / # cancelled 0 / # skipped 0`，duration ≈ 8.5s |
| 数字核对 | 195 既有（194@L5 审查 + 1@f2129a7）+ 8 新增 = 203 ✓；environment.test.ts 恰 8 个 `test(` ✓ |
| /tmp 探针 1（缺 driver 流入 handle） | handle.computer/browser/phone === undefined 静默成立——黑魔数风险实证 |
| /tmp 探针 2（装配故障时机） | computer 缺 driver：装配成功（推迟失败）；phone 缺 driver：装配抛 TypeError——时机不一致实证 |
| 探针清理 | /tmp/l4m1-probe*.test.ts 已删除；仓库零改动（本报告除外，git status 仅既有未跟踪 docs/research/ 文件） |

---

## 4. 处置记录（2026-12-01，主线程）

- **P2-1 已修**（`56db5ce`）：`SessionEnvironment<T>`/`EnvironmentFactory<T>` 泛型化，`driver` 成为接口契约；manager 构造参数收 `EnvironmentFactory<ComputerDriver>` 等具体类型，`driverOf` 删除。忘放 driver 从运行期静默/错位失败变为编译期报错（tsc 在改造当场即抓出测试桩的松散类型，泛型化自身完成验证）。
- **P2-2 已修**：AGENTS.md 改为「环境协议与管理器收敛进该目录，生产缺省工厂在装配层」。
- **P2-3 已修**：两处用例名如实化；装配测试重写为「桩 computer/browser + 生产 phone 工厂」，`beginTask → handle.reset()` 生产接线从零覆盖变为真实行使。
- **P3-1 顺手修**：`environments` 注入缝 JSDoc 点明未注入环境走生产缺省工厂。
- P3-2/P3-3/P3-3/P3-4 维持记录不改（白箱断言、桩保真度边界、L4→L5 type-only 耦合）。

修正后全量复验：`npm run check` exit 0；`npm test` **203/203** 全绿。
