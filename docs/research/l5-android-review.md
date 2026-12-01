# L5 Android 收尾 独立审查与验收报告

> 审查对象：commit `853f9e1`（feat(phone): L5 Android 收尾——观察截图会话级落盘与恢复指引，9 文件 +225/−7）与 `387793e`（test(phone): 修正换机 persister 测试的声称失实，1 文件 +15/−27）。
> 审查日期：2026-12-01。审查者与实施者无关：不信任提交信息与实施报告的任何声称，逐项按代码现状与测试实际运行结果验证。
> 依据：`docs/research/l5-browser-p1-review.md` 的审查格式与严格度（声称逐项验证表、新发现分级 P1/P2/P3、执行结果）、`docs/research/l5-android-impl.md`（实施报告）、`docs/research/l5-android-driver.md`（调研结论）。
> 边界：只读代码与跑测试，未修改任何仓库代码（本报告除外）；探针脚本在 `/tmp`，已清理。无手机连接，按简报跳过 e2e，全部验证基于代码现状 + backend 测试实际执行。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| 验收判定 | **PASS** —— 必验清单 10 项中 9 项完全达成、1 项带既有豁口（分层红线在 tools.ts 有 b451b24 引入的 type-only 既有 import，非本次引入）；无 P1 |
| 四件收尾 | 落盘构件 ✓ / persister 注入 ✓ / 装配接线 ✓（代码级验证，handle 接缝无测试覆盖，P2-2）/ phone_unavailable 指引 ✓ |
| 硬约束① 截图按会话目录累积 | ✓（sessionId 闭包固定，换机重建沿用同目录） |
| 硬约束② 分层解耦 | **基本 ✓**：本次新增代码零违例；但 `phone-observation/tools.ts:6` 存在 b451b24 引入的 `import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js'`（既有、type-only、非本次引入），853f9e1 提交信息把它说满成目录级「不 import agent/」属过满声称（P2-1） |
| 387793e 修正质量 | ✓ 真走生产路径；代价是 handle 级接线失去全部测试覆盖（P2-2） |
| 新发现 | **6 项**：P1×0、P2×2、P3×4 |
| 执行结果 | `npm run check` exit 0；`npm test` **194/194 pass**（0 fail）；新增测试单跑 7/7；/tmp 探针：PNG 无损往返 PASS、同 snapshotId 静默覆盖（行为确认） |

---

## 1. 必验清单逐项验证（每项 PASS/FAIL + 证据）

### 1.1 「phone-runtime/ 零改动」—— **PASS**

`git show 853f9e1 --stat`：9 文件全部在 `AGENTS.md`、`backend/src/`、`backend/test/` 下，无任何 `phone-runtime/` 路径；`git show 853f9e1 -- phone-runtime/` 输出为空。+225/−7 与声称一致。387793e 仅 `backend/test/phone-screenshot-staging.test.ts`（+15/−27）。手机端 Kotlin/Node 源码零触碰。

### 1.2 「tsc 通过 + 194/194 全绿」—— **PASS（数字核实）**

- `cd backend && npm run check`（tsc --noEmit）：exit 0，无输出错误。
- `cd backend && npm test`：`# tests 194 / # pass 194 / # fail 0`，duration ≈ 7.1s。
- 声称「194/194」与实际一致。注意：实施报告写「含新增 8 个」用例，实际测试文件只有 **7 个** `test()`（见 P3-1）；187 + 7 = 194，数字自洽，7 才是对的。

### 1.3 分层红线 —— **PASS（带既有豁口，非本次引入）**

- `PhoneScreenshotStaging`/`SCREENSHOT_STAGING_DIR` 全仓库引用：生产代码仅 `backend/src/workspace/prepare-agent.ts:5`（import）与 `:53`（构造）；其余为测试 `backend/test/phone-screenshot-staging.test.ts:7`、定义文件自身、AGENTS.md/研究文档的文字引用。**声称成立**。
- 新增 `screenshot-staging.ts` 的 import：`node:fs/promises`、`node:path`、`@orbit/phone-host`（type）、`./runtime.js`（type）——零 workspace/agent 依赖 ✓；`runtime.ts` 维持原依赖（`@orbit/phone-host` type、`devices/phone-action-queue` type）✓。
- **但**目录级检查：`phone-observation/tools.ts:6` 存在 `import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js'`。`git log -L` 确认由 `b451b24`（联网工具轮次，早于本次两提交）引入，type-only，用于 `createDeferredPhoneTools` 参数类型。workspace/ import 全目录为零。→ 目录级「无 agent import」不成立；本次提交未新增任何违例。提交信息「phone-observation/ 只依赖 devices/ 与 tools/ 的既有类型，不 import workspace/、agent/」对 touched files 准确、对整个目录过满（P2-1）。
- 落盘路径不进 `UnifiedObservation`：接口（`runtime.ts:4-13`）无路径字段，构造（`:43-49`）不写入 ✓。

### 1.4 落盘正确性 —— **PASS**

| 检查点 | 结论 | 证据 |
|---|---|---|
| persist 失败不影响观察返回 | PASS | 双保险：`runtime.ts:38-41`（外层 try/catch 吞异常 + console.warn）与 `screenshot-staging.ts:15-24`（构件内 try/catch 返回 undefined）；测试「disk on fire」rejection 不冒泡（test:118-120） |
| 文件名 snapshotId 唯一性声称 | **可验证且为真**（实施报告以为不可验证，实际可从代码证） | `AccessibilityScreenshotSource.kt:42`：`CapturedScreenshot(UUID.randomUUID().toString(), …)`——snapshotId 是设备端每次 capture 新生成的 UUID；`RuntimeHttpServer.kt:72`：`put("captureId", result.frame.snapshotId)`——**captureId 就是 snapshotId 同值**，「一一对应」实为「同一值」，声称成立 |
| PNG 数据写入保真 | PASS | `Buffer.from(Uint8Array)` 逐字节拷贝（`screenshot-staging.ts:19`）；/tmp 探针：4096 随机字节（含 PNG 魔数头）落盘读回逐字节一致 |
| 无论 commitEligible 都暂存 | PASS | `runtime.ts:34-41`：commit 失败（非异常）后仍执行 persist；测试覆盖 commitEligible 路径。注：`commitCapture` **抛异常**时 observe 整体抛出、截图不落盘——与提交信息「observe 成功即暂存」口径一致，非缺陷 |

### 1.5 会话目录正确性 —— **PASS**

- `workspace.summary().id` 确为 conversation id：`workspace.ts:94-98` `summary()` 返回 `id: this.options.store?.id ?? this.workspaceId`；`session-registry.ts:99-105` 构造 Workspace 时传入 `store`，故 `summary().id = store.id`（`conversation-store.ts:42`：目录级 `randomUUID`，随会话持久）。`ui.ts:56` `sessionId: workspace.summary().id` 接线正确，未改任何签名链 ✓。
- 换机沿用同一目录：`prepare-agent.ts:52-53` 工厂闭包固定 `options.sessionId`；`phone-runtime-handle.ts:110` 每次 `initialize()` 生产分支调 `createPersister()`——多次初始化创建多个 staging 实例但 sessionId 相同、目录相同，行为正确（简报预留的细节确认无误）。注意 `:106-107`：注入 `createRuntime` 测试桩时 `createPersister` 被静默忽略——这正是 853f9e1 原测试失实的根因（见 1.7）。
- 无 sessionId 不落盘：`prepare-agent.ts:53` 条件展开 ✓。生产唯一调用方 `ui.ts` 恒传 sessionId；`tasks/run-task.ts` 不装配手机工具，一次性 CLI 路径无手机观察，「不落盘」声称平凡成立。

### 1.6 looksLikeConnectionFailure 正则质量 —— **PASS（误伤面当前为零，潜在面见 P3-2）**

- 正则（`tools.ts:13-15`）：`/fetch failed|econnrefused|etimedout|econnreset|ehostunreach|enetunreach|timeout|timed out|socket|forward|tunnel|超时|连接/i`。
- 到达 `phoneUnavailableText` 的真实错误源（`createDeferredPhoneTools` catch，仅包 `handle.tool()` 初始化链）：`PhoneUnreachableError`（`phone-client.mjs:152`「无法连接手机端…ADB 转发正常」→ 含「连接」✓ 正确命中）、`fetch failed` TypeError（`phone-client.mjs:21` ✓）、`AbortSignal.timeout` 的 TimeoutError（含 timeout ✓）、`verify()` 两类中文错误（无障碍未启用/需升级——均不含关键词，探针验证不误伤 ✓）、forwardPhone/ensureAccessibility 的 ADB 错误（本质均连接类 ✓）。
- 「连接」子串的潜在误伤：`input_unavailable` 文案「设备没有可用输入连接能力。」（`runtime.ts:92`）含「连接」，但该错误在工具执行层抛出、**不经过** phone_unavailable 文本路径，当前零误伤。含「超时」的非连接文案同理（探针：假想文案「观察超时不稳定」会命中，现存代码无此路径）。P3-2 记录。
- isError/rejected 语义：`tools.ts:55-61` 仅改文本，`isError: true` + `status: 'rejected'` + `dispatchAttempted: false` 原样保留，不终止任务 ✓（diff 逐行核对，只有 content 一行变化）。

### 1.7 测试质量（387793e 修正后）—— **PASS（接缝覆盖见 P2-2）**

- 新「createPhoneRuntime 接线」测试（test:128-144）**真走生产路径**：无 createRuntime 桩，直接 `createPhoneRuntime(client, { persister })`；stub client 的 `status()` 形状按真实 `PhoneStatus`（`health.sessionEpoch` + `capabilities.accessibility.connected` + `capabilities[]`），与 `phone-runtime.ts:11-14` 的 `verify()` 读取字段一一吻合；断言 observe 一次 → persist 一次（`persisted=['snap-7']`）。387793e 的声称属实。
- 其余 6 个用例逐个核对断言与声称：①落盘成功（真 fs、PNG 魔数、路径含 sessionId/snapshotId）②失败返回 undefined 不抛（真 blocker 文件）③目录常量④正则 8 正 4 反（真实正则求值）⑤phone_unavailable 双路径（真 PhoneRuntimeHandle + ensureDevice 抛错 → 真 `createDeferredPhoneTools` catch 路径）⑥ObservationRuntime 三态（有/抛/无 persister）。**无第二处「断言与声称不符」**。
- 853f9e1 原换机测试的失实已由 387793e 如实披露并验证：原测试同时提供 `createRuntime` 桩与 `createPersister`，而 `phone-runtime-handle.ts:106-107` 的 createRuntime 分支根本不调 createPersister——计数全来自 createRuntime 桩，断言消息「各取一次 persister」失实；且原 stub 的 capabilities 形状错误（`connected` 在顶层而非 `accessibility.connected`）。387793e 的修正诚实且方向正确。
- 既有测试无破坏：`phone-runtime-handle.test.ts`、`observations.test.ts`、`unified-runtime.test.ts` 未改动，全量 194/194 通过；`ObservationRuntime` 第 5 参可选、`createPhoneRuntime` options 可选，4 参旧调用兼容。

### 1.8 AGENTS.md 两句事实 —— **PASS**

| 句子 | 结论 | 证据 |
|---|---|---|
| 「Android 侧无空闲释放/TTL 语义…每次工具前体检 + 失败恢复即是正确的闲置语义」 | ✓ | `phone-runtime-handle.ts:55-66`：`ready()` 每次 `check()` 体检、失败落恢复路径；全链无 TTL/idleTtl 代码；与 Computer VM TTL、Browser idleTtl 确为本质不同 |
| 「phone_observe 截图经 SCREENSHOT_STAGING_DIR（.data/phone-screenshots/<会话>/，gitignored）按会话目录落盘暂存，将来由 L4 统一收编」 | ✓ | `screenshot-staging.ts:7` 常量；`git check-ignore`：`.gitignore:7 backend/.data/` 命中 `backend/.data/phone-screenshots/x.png`；工作台经 `Orbit-Workspace.command` `cd backend` 后启动，相对路径落在 backend/.data ✓；「L4 收编」为规划陈述不作核验 |

（「将来由 L4 Artifact Store 统一收编」是前瞻陈述，非事实声称，不计入失实。）

### 1.9 遗留与风险 —— **确认（分级见新发现）**

- `.data/phone-screenshots/` 无清理策略：属实，随会话累积无上限；已知等 L4（P3-3，按 LAN/遗留约定只记录不催办）。
- 多实例并发写同会话目录：`Orbit-Workspace.command`/AGENTS.md 约束单实例单端口；同会话双开在架构上不可达。snapshotId 唯一性由设备端 UUID 保证（见 1.4），文件名冲突实际不可达（P3-4 记录理论面）。

### 1.10 Browser vs Android 暂存文件名对比分析（只分析不改）—— **结论：等价安全，Android 把唯一性押在设备端**

- Browser（`browser/driver.ts:418`）：`${sessionId.slice(0,8)}-${Date.now().toString(36)}-${name}`——`name` 是下载文件名，同一会话可重复下载同名文件，故必须加时间戳前缀防冲突。
- Android：裸 `${snapshotId}.png`——snapshotId 由设备端每次 `capture()` 现生成（`AccessibilityScreenshotSource.kt:42` `UUID.randomUUID()`），**同设备同 snapshotId 重拍不可能**（每次新 UUID）；**跨设备换机**后两台设备的 UUID 空间独立，碰撞概率 2^-122 量级，可忽略；会话内换机写同一会话目录但 ID 不同，不冲突。
- 残余理论风险（P3-4）：①文件名冲突时 `writeFile` **静默覆盖**旧证据，无任何检测（/tmp 探针确认行为）；②唯一性完全依赖设备实现——若未来设备端改用非 UUID ID（或自定义 ROM/仿真正在说谎），host 侧 `PhoneClient` 只校验 string 类型不校验 UUID 形状，覆盖会无声发生。Browser 的前缀方案在 host 侧自防冲突，Android 方案把信任交给设备端——在「设备是我们自己的 Kotlin 代码 + UUID.randomUUID 语义稳定」前提下等价安全。

---

## 2. 新发现（分级）

| 编号 | 级别 | 内容 | 位置/证据 |
|---|---|---|---|
| N-A1 | **P2** | 分层红线既有违例 + 提交信息目录级声称过满：`phone-observation/tools.ts:6` 有 `import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js'`（b451b24 引入、type-only、非 853f9e1 新增），与用户硬约束「phone-observation/ 不得 import agent 运行时层」冲突；853f9e1 提交信息「phone-observation/ …不 import workspace/、agent/」按目录级口径失实（对本次 touched files 准确）。建议：后续轮次把 `createDeferredPhoneTools` 的 handle 参数类型改为结构化接口（如 `{ tool(name, signal): Promise<ToolDefinition> }`）或移到装配层，并修正文案口径 | `tools.ts:6`；`git log -L 6,6` 证 b451b24 引入 |
| N-A2 | **P2** | handle 级 persister 接线零测试覆盖：387793e 删除失实旧测试后，`phone-runtime-handle.ts:110` 的 `createPersister() → createPhoneRuntime` 接缝（853f9e1 声称的核心装配点）无任何测试——新测试直接调 `createPhoneRuntime` 绕过 handle；「同一会话换机重建沿用同一会话目录」仅由代码阅读证实。且注入 `createRuntime` 时 `createPersister` 被静默忽略（`:106-107` 分支），该语义无文档亦无测试。建议：补一个走 handle 默认分支的测试（stub `ensureDevice` + 桩 `createAdbAppLauncher` 依赖或提取该依赖），或在 handle 注释中写明「createRuntime 注入时 createPersister 不生效」 | `phone-runtime-handle.ts:105-111`；test 全文件无 handle×persister 用例 |
| N-A3 | **P3** | 实施报告三处数字/口径失实（代码与提交无恙）：①「8 个用例，见下」实际 7 个（187+7=194 自洽）；②测试清单第 7 条描述的「stub /health /capabilities 走生产路径」在 853f9e1 时点不实（387793e 已修正代码，但 l5-android-impl.md 未随改，仍留着已被推翻的旧描述） | `docs/research/l5-android-impl.md:19,26,33` |
| N-A4 | **P3** | `looksLikeConnectionFailure` 的「连接/超时」子串潜在误伤面：`input_unavailable` 文案「设备没有可用输入连接能力。」含「连接」，假想非连接文案「观察超时不稳定」命中正则——当前错误流（仅 handle.tool 初始化链）无实际误伤，但未来把执行层错误也接入该文案时可能误配 redroid 指引 | `tools.ts:13-15`；`runtime.ts:92`；探针 |
| N-A5 | **P3** | `.data/phone-screenshots/` 无清理策略，随会话无限累积（已知项，等 L4 Artifact Store 统一收编生命周期；按约定只记录） | `screenshot-staging.ts:6-7` |
| N-A6 | **P3** | 文件名裸 snapshotId + `writeFile` 静默覆盖：唯一性完全押在设备端 UUID（当前成立）；无 host 侧防御性前缀或冲突检测。与 Browser 暂存命名对比的分析见 §1.10——等价安全，记录理论面 | `screenshot-staging.ts:17,19`；探针（同 snapshotId 二次 persist 覆盖为 3 字节，无告警） |

---

## 3. 执行结果（全部真实执行）

| 动作 | 结果 |
|---|---|
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误 |
| `cd backend && npm test` | **194/194 pass，0 fail**（duration ≈ 7.1s） |
| `cd backend && npx tsx --test test/phone-screenshot-staging.test.ts` | 7/7 pass（0 fail） |
| `git show 853f9e1 --stat` / `git show 853f9e1 -- phone-runtime/` | 9 文件 +225/−7；phone-runtime/ 零改动确认 |
| `git show 387793e --stat` | 1 文件 +15/−27，仅测试文件 |
| /tmp 探针：PNG 无损往返（4096 随机字节含魔数头，逐字节比对） | PASS |
| /tmp 探针：同 snapshotId 二次 persist | 静默覆盖为 3 字节（行为确认，无告警）→ P3-6 证据 |
| /tmp 探针：正则误伤面（7 条现存非连接文案 + 1 条假想文案） | 现存 7 条全部不命中；假想「观察超时不稳定」命中（P3-4 证据） |
| `git check-ignore backend/.data/phone-screenshots/x.png` | 命中 `.gitignore:7 backend/.data/` |
| `git log -L 6,6:backend/src/phone-observation/tools.ts` | agent import 由 b451b24 引入（非本次） |
| Kotlin 侧核读：snapshotId 生成与 captureId 关系 | `AccessibilityScreenshotSource.kt:42`（UUID）；`RuntimeHttpServer.kt:72`（captureId := snapshotId 同值） |
| e2e（真机/redroid 实连） | **跳过**（审查环境无设备连接，按简报约定说明即可；全部分析基于代码现状与单测） |

---

## 4. 验收判定

**PASS。**

- 四件收尾全部按声称落地且经代码级逐项验证：会话目录累积（硬约束①）成立；新增代码分层干净（硬约束②在本次增量上成立）。
- 测试与类型检查数字真实：194/194、tsc exit 0；387793e 的修正诚实（原失实已披露并修正为真生产路径）。
- 无 P1（无错误实现、无现行失实声称——两处「过满/失实」均落在文档口径与既有 import，且其中目录级分层声称的偏差不涉及本次新增代码）。
- P2×2 建议下轮处理：N-A1（分层既有违例 + 文案口径修正）、N-A2（handle 接缝补测/补注释）；P3×4 记录即可（其中 N-A3 是实施报告数字随 387793e 更新即可关闭的纯文案项）。
