# L5 Browser Driver P0 独立审查与验收报告

> 审查对象：commit `4f89ad1`（L5 Browser P0：backend 接入 Steel 沙盒）
> 审查日期：2026-11-30。审查者与实现者无关，按代码现状审查，不追溯出处。
> 依据：`docs/research/l5-browser-driver-poc.md`（响应形状唯一权威）、`docs/research/l5-browser-driver.md`（方案）、`sandbox/steel/README.md`（L6 事实）、`backend/src/computer/`（同类 Driver 参照）。
> 边界：只碰 VM130 服务面与只读排障；未改任何仓库代码（仅新增本报告）；临时探针脚本在 `/tmp`，已清理。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| 验收判定 | **FAIL（有条件）** —— 生命周期 / 410 换绑 / 并发守卫 / token / 无 SDK / 响应形状 / dialog 语义均实测正确，但**两条对外宣称的核心能力端到端不工作**（浏览器截图到不了模型；下载取件闭环未接线） |
| 硬约束 | 8 条中 5 条 PASS，3 条 PARTIAL（#5 取件接线、#6 locator schema、#7 文档失实） |
| 新发现 | **8 项**：P0×2、P1×2、P2×4 |
| 执行结果 | `npm test` 155/155、`npm run check`(tsc) exit 0、`browser-e2e.mjs` 两轮各 14 PASS、Steel 终态无活跃会话（410 权威） |
| 并发审计 | 410 换绑、并发双 410、dispose 竞态、路径注入、schema 校验均以真实 Steel + 真实 Driver 探针实测通过 |

---

## 1. 硬约束逐条结论

| # | 约束 | 结论 | 证据 |
|---|---|---|---|
| 1 | 不引入 steel-sdk；薄 fetch；Bearer 正确 | **PASS** | `backend/package.json` 依赖未变；`package-lock.json` 无 `steel-sdk`；`steel-client.ts:184` `Authorization: Bearer` |
| 2 | 响应形状以 PoC 为准（扁平、无 held/epochChanged）；命令级错误 HTTP 200 + `results[].ok:false` 透传；`browser_act` 不吞错 | **PASS** | `SteelCommandsResponse` 接口扁平无 held/epochChanged；探针：bogus click → `ok:false / stale_ref` 原样进 outcomes；`tools.ts:135-149` 逐条透传且 `isError` 置位但保留 observation |
| 3 | 会话懒绑定；create 不碰 Steel；410→换绑一次且守卫正确 | **PASS** | `ensure()` 懒建（`driver.ts:136-141`）；探针：外部顶会话后 observe 命中 410→换绑成功；并发双 410→最终仅 1 个 live 会话（守卫收敛，无双开） |
| 4 | dialog 从不自动应答；观察透出 dialog + 显式应答指引；act schema 含应答字段 | **PASS** | `tools.ts:90-92` 观察文本给出 `dialog` 命令应答指引；schema 含 `dialog`(`^d-\d+$`) 与 `action`；无任何自动应答路径 |
| 5 | 取件闭环：strip `/files`、sha256、release 在取件之后、dispose 只 release 且失败不阻塞 | **PARTIAL** | `collectDownloads`（`driver.ts:225`）实现本身正确（探针：strip 前缀 + sha256 + 大小校验 + 路径注入被列表门控拦截）；`dispose` 只 release（`driver.ts:274`）。**但 `collectDownloads` 全仓无调用方**，生产路径永不执行 → 页面下载在 release 时被静默丢弃。见 P0-2 |
| 6 | 工具 schema：外壳锁、内层宽松防漂移；批上限 10 一致 | **PARTIAL** | 外壳 `additionalProperties:false` ✓；命令对象 `additionalProperties:true`（评估可接受，见 P2-1）；批上限 schema `maxItems:10` 与 driver `maxCommands` 一致（探针：11 条被拒）✓。**但 locator 内层对象 `additionalProperties:false` 且缺 `label/placeholder/alt/title/exact`，比 Steel 真实 locator 更窄**，探针实测合法 locator 被 SDK 拒绝。见 P1-1 |
| 7 | 文档零失实：AGENTS.md 23 工具、README 补正、e2e 口径 | **PARTIAL** | catalog 实测 23 工具 ✓；README 补正内容与 PoC 一致 ✓（但格式破坏了表格，P2-3）；e2e `1280×632`/`410` 口径 ✓。**但 AGENTS.md 称「下载取件…在 release 之前完成」与现状不符**（取件从未执行）；commit 称 e2e「16 检查」实为 14。见 P0-2 / P1-2 |
| 8 | token 不出现在任何被跟踪文件 | **PASS** | 以 `backend/.env` 实际 token 值全量 `git grep` → 无命中；`.env` 未跟踪；`STEEL_API_TOKEN` 仅以变量名出现在 `.env` 读取处 |

---

## 2. 审计发现

### P0（进 P1 前必修）

#### P0-1 浏览器截图永远不会到达模型（上下文投影 kind 不匹配）
- **位置**：`backend/src/tools/result.ts:14-18`（`observationOf`）、`backend/src/agent/context/project.ts:17,30`、`backend/src/browser/tools.ts:102`。
- **事实**：`projectContext` 仅当 `observationOf(message)` 为真才把某条 toolResult 视为「当前观察」，从而保留其一张截图；`observationOf` 只认 `summary.kind === 'phone_observation'` 或 `summary.afterObservation`。浏览器工具用的是 `kind: 'browser_observation'`（observe）与 `kind: 'browser_act'`（act，观察嵌在 `summary.observation`，不是 `afterObservation`）。因此浏览器消息**从不被认定为当前观察**，`current` 恒为 -1，投影第 30 行把**所有图片（含最新一张）全部丢弃**。
- **实测**：用真实 `BrowserDriver` 执行 `browser_observe`，工具结果 content 为 `['text','image']`；经 `projectContext` 后 `image` 数量 = **0**。对照 `phone_observe`（kind 正确）同法投影保留 1 张。
- **影响**：`browser_observe`/`browser_act` 的工具描述明确承诺「读取截图」「坐标动作按最新截图尺寸给像素」，但模型**永远看不到截图**——VLM 视觉通道失效、`mouse` 坐标动作无法基于画面使用；同时投影未把旧观察替换为占位符（因 `observationOf` 为假，`project.ts:32` 不替换），历史浏览器快照文本会一直累积在上下文里，与手机侧「只留最新观察」的预算策略相反。
- **判定**：P0。要么在 `observationOf`/投影识别 `browser_observation`/`browser_act`，要么给浏览器观察定义独立的投影分支。

#### P0-2 下载取件闭环未接线，页面下载在 release 时被丢弃
- **位置**：`backend/src/browser/driver.ts:225` `collectDownloads`；`backend/src/workspace/prepare-agent.ts:61-66` dispose 仅 `browser.dispose()`。
- **事实**：`collectDownloads`（strip `/files` → sha256 → 落 `.data/browser-downloads`）实现完整且经探针验证正确，但**全仓无任何调用方**（`grep -rn collectDownloads` 仅命中定义与注释）。`dispose()` 只做 release，没有下载名清单、没有调用取件。release 会清空 `/files`，因此任务期间页面产生的任何下载在 dispose 后**永久丢失**。
- **影响**：方案 §5.5 与 §7-P0 明确要求「文件取件挂任务收尾」；AGENTS.md 也宣称「下载取件（strip `/files` 前缀、sha256 校验）在 release 之前完成」。当前代码既未在收尾调用取件，也无从获得下载名，**该宣称与现状不符**，下载能力实际不可用。
- **判定**：P0。需接线（在 act 记录 `wait download` 结果 → dispose 前 `collectDownloads` → 再 release），或明确将文件通道后置并同步修正 AGENTS.md / commit 描述，避免失实。

### P1（P1 内修）

#### P1-1 locator 内层 schema 过窄，合法 Steel locator 被 SDK 拒绝
- **位置**：`backend/src/browser/tools.ts:52-59`。
- **事实**：locator 对象 `additionalProperties:false`，仅允许 `role/name/text/css/testid/nth`。PoC §2.1 确认 Steel 还接受 `label/placeholder/alt/title/exact`。`validateToolArguments` 在工具执行前按 schema 校验（`pi-agent-core` `agent-loop.js:498`），因此模型给出 `{label:'Submit'}`、`{placeholder:'Email'}`、`{alt:'logo'}` 等**合法目标会在到达 Steel 前被拒**。
- **实测**：`validateToolArguments` 对上述三种 locator 均报 `commands.0.target: must not have additional properties / schema is false`；`ref` 字符串与 `css` 通过。
- **影响**：与硬约束 #6「内层宽松防 Steel 漂移」的设计意图相反——内层实为最严格的一层，且字段集小于真实能力；模型只能用 ref 或 css 兜底，`role+name` 之外的常见定位方式不可达。建议内层 `additionalProperties:true`（与命令对象同策略）或补齐 PoC 列出的全部 locator 字段。
- **判定**：P1（有 ref/css 兜底，不阻塞主链路）。

#### P1-2 `browser-e2e.mjs` 绕过 Driver，是服务烟测而非 Driver 端到端
- **位置**：`backend/scripts/browser-e2e.mjs:9-25`。
- **事实**：脚本只 import `node:fs/crypto/path`，用裸 `fetch` 直连 Steel，**从不 import `backend/src/browser/*`**。它验证的是 Steel 服务契约（create/commands/files/release/410），不触达 `BrowserDriver`、`SteelClient`、`tools.ts` 的任何一行。文件头却称「L5 Browser Driver P0 端到端验证」。
- **影响**：commit 以「e2e 两轮 PASS」作为 P0 达标证据，但该证据**不覆盖 Driver 代码本身**（P0-1 的投影缺陷、P0-2 的取件未接线都无法被它发现）。另 commit 称「16 检查」，脚本实际 `check()` 14 处。本次审查用真实 Driver 探针补上了这一层（见 §3），但这些验证不在仓库内、不可回归。
- **判定**：P1。补 Driver 级 e2e（或单测）覆盖 observe/act/collectDownloads/410 换绑，并修正计数描述。

### P2（记录）

#### P2-1 命令对象 `additionalProperties:true` 的安全性评估（任务点名要审）
- **结论：可接受，不构成风险。** Steel 对未知字段返回 422 `Unrecognized key`（PoC §2.1），由 `classifySteelError` 归为 `SteelRequestRejected`，经 `executePreparedToolCall` 转成 `isError` 工具结果交还模型（`pi-agent-core` `agent-loop.js:590-599`），任务不终止——「错误而透传」符合设计。`command` 未做枚举，理论上可发 `eval` 任意 JS，但 eval 是 Steel 有意提供的命令、运行在隔离浏览器内，且模型本就握有 `computer_bash`/`computer_*` 同等能力，无新增攻击面。LAN 可信前提下无额外风险。

#### P2-2 `browser_observe` 把整段截图 base64 塞进 `details.summary`
- **位置**：`tools.ts:102` `details: { summary: { kind:'browser_observation', ...observation } }`（含 `screenshot.base64`）。
- **事实**：`visibleResult`（`events.ts:40`）把 `details.summary` 写入工具事件；实测真实 observe 的 `summary` JSON 含 `screenshot.base64`（真实页 ~58KB 级）。对照手机侧 `observationResult`（`result.ts:9-13`）把 base64 放在 `capture.screenshot.data`，`summary` 不含 base64。`browser_act` 已正确置 `screenshot: undefined`（`tools.ts:149`），observe 未做同样裁剪。
- **影响**：事件/日志体积翻倍、内存冗余。建议 observe 的 `summary` 去掉 base64（与 act 一致）。

#### P2-3 `sandbox/steel/README.md` 补正段落插入表格中间，破坏渲染
- **位置**：`sandbox/steel/README.md` 在 `| 截图 | … |` 行之后、`| /files 上传→… |` 行之前插入了一段 `>` 引用块。
- **影响**：Markdown 表格被引用块截断，后 4 行（`/files` 上传、release 后、直连 3101、重启 VM）失去表头，渲染为破碎的独立表格。补正**内容**与 PoC 一致（✓），仅**格式**受损。建议移到表格之后。

#### P2-4 `epoch` 数值已采集但从不用于「会话被换」检测
- **位置**：`driver.ts:102` 透传 `epoch`；全仓无 epoch 比较逻辑。
- **事实**：方案 §5.1 把 `epochChanged` 列为「session 被换」的权威信号（部署版无该字段，只有 `epoch` 数值）。当前实现仅在观察里透出 epoch，未做跨任务/跨请求的数值变化检测。单实例 + 410 换绑已覆盖会话失效主路径，故影响低，但设计承诺的 epoch 监控未落地。记录即可。

#### P2-5 浏览器模块零单测
- **事实**：`backend/test/` 有 `computer-driver.test.ts`，但无任何 `browser-*` 测试；`withSession` 换绑、`ensure` 单飞、`dispose` 竞态等并发守卫仅由本次临时探针覆盖，不可回归。
- **判定**：P2（本次探针已证正确），建议随 P1 补单测，防止后续改动回退并发正确性。

---

## 3. 并发 / 正确性审计（真实 Steel + 真实 Driver 探针）

所有探针在 `/tmp` 运行、结束后清理，未改仓库。

| 场景 | 结果 |
|---|---|
| 410 换绑（外部顶掉会话后 observe） | 命中 410 → 自动换新会话并重试成功，绑定 id 变化 ✓ |
| **并发双 410**（同时两个 observe 都打到已死会话） | 两调用均 fulfilled；换绑后**全局仅 1 个 live 会话**（无「双开/孤儿」），守卫「仅当绑定仍是失败会话才清空」生效 ✓ |
| **dispose 与在飞 ensure 竞态** | dispose 后 `sessionId=undefined`；dispose 期间在飞 create 被 settleEnsure 等待并 release，**无泄漏**（0 live）✓ |
| dispose 后迟到 ensure | 抛 `浏览器驱动已关闭`（closed 守卫）✓ |
| `collectDownloads` 正常取件 | strip `/files`、sha256、大小一致、落暂存目录 ✓ |
| `collectDownloads` 路径注入（`../../../tmp/pwned.txt`） | 被文件列表门控拒绝，未写出沙盒外 ✓ |
| `browser_act` 部分失败批 | 返回 `ok:false/stale_ref` 原样 + 新观察；`isError` 置位但内容含 observation，模型可继续（SDK 对 throw 亦转 isError 结果，`agent-loop.js:590`）✓ |
| schema 批上限 | 11 条被拒 `must not have more than 10 items` ✓ |
| schema locator | `{label}/{placeholder}/{alt}` 被拒（见 P1-1）；`ref`/`css`/额外命令字段通过 ✓ |

---

## 4. 执行结果（全部真实执行）

| 动作 | 结果 |
|---|---|
| `cd backend && npm test` | **155/155 pass**，exit 0 |
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误 |
| `node scripts/browser-e2e.mjs` 第 1 轮 | 14 PASS / 0 FAIL，`browser-e2e PASS` |
| `node scripts/browser-e2e.mjs` 第 2 轮 | 14 PASS / 0 FAIL（tab id 递增 t31→t32，可重复） |
| `git show 4f89ad1 --stat` | 13 文件、908 行，与描述一致 |
| token 零泄漏 | 以实际 token 值 `git grep` 无命中；`.env` 未跟踪 ✓ |
| 无 steel-sdk | `package.json`/`package-lock.json` 均无 ✓ |
| Steel 终态 | 列表 44 行（1 idle + 43 released）；对 idle 行发 commands → **410**（权威判定无活跃会话）✓；探针会话均已 release |

> 说明：e2e 实际 14 项检查（commit 称 16，见 P1-2）。e2e 为 Steel 服务烟测，未覆盖 Driver 代码。

---

## 5. P0 验收判定

**FAIL（有条件）**。

**已达成且经实测确认**：工具注册 23 个且 catalog 一致；会话懒绑定；410 换绑与并发守卫正确（含双 410 收敛、dispose 竞态无泄漏）；dialog 从不自动应答且观察透出应答指引；响应形状与 PoC 一致、命令级错误 HTTP 200 透传；批上限 10；token 零泄漏、无 steel-sdk；`npm test`/`tsc`/e2e 全绿；Steel 干净终态。

**未达成（导致 FAIL 的 P0）**：
1. **P0-1 浏览器截图永远到不了模型**（投影 kind 不匹配）——承诺的视觉观察与坐标动作端到端失效，且旧快照文本不受投影裁剪。
2. **P0-2 下载取件闭环未接线**——`collectDownloads` 是死代码，页面下载在 release 时丢失，与 AGENTS.md 宣称不符。

**建议**：在进入 P1 前修 P0-1（投影识别浏览器观察）与 P0-2（接线取件或明确后置并修正文档）；P1-1（locator schema）、P1-2（Driver 级 e2e/单测）随 P1 完成；P2 记录不阻塞。安全类发现（P2-1）按 LAN 可信、用户决定暂缓，仅记录。

---

## Round 2 复判（2026-11-30）

> 复判对象：commit `e39d8e6`（修复轮）。复判者独立工作，未派子代理，未改仓库代码（仅追加本节）；探针脚本在 `/tmp`（`orbit-probe-round2.ts`、`orbit-probe-regress.ts`、`orbit-probe-regress2.mts`、`orbit-probe-schema.mts`、`orbit-probe-strip.mts`）。
> 关键要求：本轮 P0 复验**全部走真实 `BrowserDriver` + 真实 `createBrowserTools` + 真实 `projectContext`**，对真实 Steel（VM130 192.168.211.240:8443），非 mock、非裸 fetch。

### R2.0 结论速览

| 项 | 结论 |
|---|---|
| 上轮 6 项修复 | 6/6 真实落地（P0×2 修复有效，P1×2 已修，P2×2 已修） |
| P0-1 端到端复验 | **PASS**（真实 Driver：最新浏览器观察保留 1 图，旧观察变占位；手机/浏览器交错最新者胜，双向都验） |
| P0-2 端到端复验 | **PASS（主路径）**（真实 Driver：act 记录→dispose 取件→落盘 sha256 一致→release 在最后；失败不阻塞且 `console.error` 醒目） |
| 新发现 | **2 项**：P1×1（部分取件失败被吞、整批报失且已落盘文件被误报丢失）、P2×1（无截图观察顶掉上一张真实截图） |
| P0 复判终判 | **PASS**（两条 P0 均真实修复并有端到端证据；新发现为 P1/P2，不阻塞 P0 通过） |
| 回归 | `npm test` 171/171、`npm run check` 0 错、e2e 两轮各 14 PASS、Steel 终态 410 权威无活跃会话 |

### R2.1 上轮 6 项逐条复判（对照 §2）

| 编号 | 上轮判定 | 本轮结论 | 证据 |
|---|---|---|---|
| P0-1 截图到不了模型 | FAIL | **已修复** | `result.ts` 新增 `screenObservationOf`（识别 phone_observation / browser_observation / browser_act.observation / afterObservation）；`project.ts:17,32` 改用它；`changesScreen` 加入 `browser_observe`/`browser_act`。端到端见 R2.2a |
| P0-2 取件闭环未接线 | FAIL | **已修复**（主路径） | `driver.ts` act 记录 `outcome.file`→`pendingDownloads`；`dispose` 先 `pickupFiles` 再 `releaseSession`。端到端见 R2.2b；但部分失败语义有缺陷，见 N1 |
| P1-1 locator 过窄 | PARTIAL | **已修复** | `tools.ts:52-64` 补 `label/placeholder/alt/title/exact`，内层 `additionalProperties:true`。探针：未知字段 `{label,unknownLocatorKey}` 被保留、不再报错 |
| P1-2 e2e 绕过 Driver | PARTIAL | **已修复** | 新增 `browser-driver.test.ts`（10 例，真实 Driver + 本地 mock Steel）、`browser-tools-schema.test.ts`（2 例）、`context-policy.test.ts` +4 浏览器投影例；`browser-e2e.mjs` 头注释改为「Steel 服务契约烟测」、计数 14（`grep check(` 实测 14 处调用 + 1 处注释） |
| P2-2 observe summary 含 base64 | 记录 | **已修复** | `tools.ts:107` `screenshot: undefined`；探针：真实 observe 的 `summary` 无 base64、`content` 仍含 image |
| P2-3 README 表格破碎 | 记录 | **已修复** | 4 行移到 smoke 表格之后，表格完整渲染（`README.md:118-124` 后接引用块） |

> 说明：上轮 P2-1（命令对象宽松）、P2-4（epoch 未用于换绑检测）、P2-5（浏览器模块零单测）——P2-5 已被本轮单测覆盖；P2-1/P2-4 状态不变（P2-1 仍可接受，P2-4 仍仅透出 epoch）。

### R2.2 两条 P0 的端到端复验（真实 Driver）

**可复现步骤**（token 从 `backend/.env` 读，脚本不进仓库）：
```sh
cd backend && ./node_modules/.bin/tsx /tmp/orbit-probe-round2.ts
```

#### a) 截图到模型（P0-1）

真实序列：`browser_observe` → `browser_act(navigate)` → `browser_observe`，三份真实工具结果喂 `projectContext`：

```
PASS P0-1a 投影后仅保留 1 张截图 — images=1
PASS P0-1a 最新观察文本保留 — 页面：https://example.com/ — Example Domain | 当前标签页：t48 | 截图尺寸：1280…
PASS P0-1a 旧浏览器观察文本变占位符 — 该观察已被替换；仅最新观察代表当前状态。
PASS P0-1a 旧 browser_act 文本变占位符 — 该观察已被替换；仅最新观察代表当前状态。
PASS P0-1a 保留的是最新那张截图 — len=78716
```

手机/浏览器交错（双向）：
```
PASS P0-1b 交错后仅 1 张 — images=1
PASS P0-1b 最新浏览器观察胜出 — expect browser o2
PASS P0-1b 手机观察文本被占位 — 该观察已被替换… / 该观察已被替换…
PASS P0-1b 反序（手机在后）手机观察胜出 — images=1
```
结论：P0-1 **真实修复**——浏览器截图确实到达模型、旧观察（含旧快照文本）被占位、最新者胜（手机↔浏览器双向成立）。

#### b) 取件闭环（P0-2 主路径）

真实 Driver 经 `browser_act` 用 `eval` 触发页内下载 + `wait download`：
```
[probe] download act text:
命令结果（顺序执行，遇错即停）：
eval: ok. 值："clicked"
wait: ok. 文件 round2.txt（35B）
PASS P0-2a act 拿到下载文件 — file=round2.txt（35B）
[browser] 下载取件完成：round2.txt（35B，sha256 e557afad6294…）→ …/8c4750f7-…-round2.txt
PASS P0-2a dispose 取件成功并有日志
PASS P0-2a 落盘内容 sha256 一致 — e557afad6294 vs e557afad6294 bytes=35
```
取件顺序：`pickupFiles`（列表 + GET）严格在 `releaseSession` 之前（`driver.ts:290-303`；单测 `browser-driver.test.ts:166-175` 以请求序断言 `fileGetIndex < releaseIndex`）。

失败路径（act 记录的文件在 dispose 前被 `DELETE /files` 清掉，模拟列表已无该文件）：
```
[probe] DELETE /files status=204
[browser] 1 个下载取件失败，已随 release 丢失：ghost.bin — 下载文件 ghost.bin 不在会话文件列表中，无法取件。
PASS P0-2b 取件失败日志醒目（console.error 前缀 [browser]）
PASS P0-2b 取件失败不阻塞 dispose — 973ms
PASS P0-2b 失败后仍 release — [{"id":"…","status":"released"}]
```
结论：P0-2 主路径 **真实修复**——act 记录 → dispose 取件 → sha256 落盘 → release 最后；失败不阻塞 release 且 `console.error('[browser] …')` 醒目。**但部分失败的原子性有缺陷，见 N1。**

### R2.3 新发现（回归扫描修复 diff 本身）

#### N1（P1）取件部分失败：整批吞掉，已落盘文件被误报「丢失」
- **位置**：`backend/src/browser/driver.ts:238-257` `pickupFiles` 顺序 `for` 循环，任一文件抛错即整函数 reject；`dispose`（`driver.ts:295-301`）只在**整个 `pickupFiles`** 成功时才逐条打「取件完成」日志，失败时统一打「N 个下载取件失败，已随 release 丢失：<全部名字>」。
- **事实**：`pickupFiles` 循环中前面文件已 `writeFile` 落盘并 `push` 进 `downloads`，但后续文件抛错 → 整批 reject → `downloads` 返回值丢失、成功文件**不再打完成日志**，错误日志把**已成功落盘的文件**也列进「丢失」清单。
- **实测**（真实 Steel，两个文件 `aa.txt`/`bb.txt` 均可用，人为把不存在的 `zzz-missing.bin` 排在最前）：
  ```
  服务端 files: ["/files/bb.txt","/files/aa.txt"]
  [browser] 2 个下载取件失败，已随 release 丢失：aa.txt, /files/zzz-missing.bin — …
  [部分失败] 成功取件条数=0（服务端有 2 个可用文件）
  实际落盘：/tmp/…/3fd878d6-…-aa.txt 存在且内容正确
  ```
  即：`aa.txt` **已成功落盘**，却被报成「取件失败已丢失」；`bb.txt`（排在失败文件之后）因循环中断**根本没尝试**，被静默跳过（既没落盘也没在日志里单列）。
- **影响**：①日志失实（把成功报成丢失），与「失败如实记录」相悖；②一个坏文件会让**排在它后面的所有好文件**全部取不到（顺序中断），而它们本可落盘；③无单测覆盖多文件部分失败（现有 10 例只有单文件成功、单文件全失败两种）。
- **建议**：`pickupFiles` 改为逐文件 try/catch，失败收集到 errors[] 继续下一个；`dispose` 按实际成功/失败分别记录（成功逐条「取件完成」、失败逐条「取件失败」），并对「文件在列表缺失」做重试/跳过而非中断整批。**不阻塞 P0 通过**（主路径与「失败不阻塞 release」均正确），但属取件闭环的健壮性 P1。

#### N2（P2）无截图的浏览器观察会顶掉上一张真实截图
- **位置**：`backend/src/agent/context/project.ts:17` `current = index` 仅凭 `screenObservationOf(message)` 为真，未要求该观察**实际含截图**。
- **事实**：`browser_act` 的 `observation` 只在批内含 `screenshot` 命令时才有截图；navigate/click 等纯动作批、或 observe 里 screenshot 命令失败时，`summary.observation`/`summary` 存在但无 image。此时该消息被设为 `current`，而上一条含图的观察既非 current → 其 image 被丢弃；新 current 又无 image → **投影后 image 数 = 0**。
- **实测**（生产形状，非 mock）：
  ```
  observe parts=text,image
  navigate-only act parts=text
  [纯浏览器 observe→navigate-act] images=0  ← 期望 1
  ```
  对照：手机观察后接**有截图**的 act → images=1（正常）。等价地，`browser_observe` 若 screenshot 命令失败（`summary.screenshot=undefined`）也会清空上一张图（探针 B 例 images=0）。
- **影响**：模型刚 observe 看到画面，随后一次纯导航/点击动作（不自动带截图）就把**上一张可用的画面清空**，模型失去视觉参照，坐标动作无法基于最后画面。这与「每次请求只保留最新观察的一张截图」的预算初衷不符——应保留**最新一张有图的**观察，而不是「最新一条观察（可能无图）」。
- **建议**：`project.ts` 的 `current` 判定改为「`screenObservationOf` 为真**且**该消息 content 含 image」才置 current；或 `keptImage` 为空时回退到上一条含图观察。**P2 记录**（有 ref 句柄兜底，且非本轮修复引入的回归——上轮浏览器根本无图，故这是新路径下的边角；但既然 P0-1 已让浏览器图可达，这个清空行为会在真实使用中暴露，建议随 P1 修）。

#### 已确认无问题的回归项（任务点名）

| 检查点 | 结论 |
|---|---|
| `screenObservationOf` 兜底分支误判非观察对象 | **低风险但非零**：`summary.afterObservation` 为**任意对象**即被判为屏幕观察（探针：`{note:'x'}` 被判定为观察）。当前 `afterObservation` 的唯一生产者是 `withObservation`（`result.ts:55`），且只由手机 `withObservationPolicy` 调用、值恒为真实 `UnifiedObservation`；`task_snapshot` 等不含 `afterObservation`，实测 `undefined`（不误判）。故现状安全，但兜底缺 `observationId`/`kind` 校验，建议收紧为「`afterObservation.observationId` 为字符串」以防未来新生产点。**P2 级记录**，并入 N2 的注释即可，不单列。 |
| `observationOf` 收窄后手机侧调用方行为 | **不变**：`UnifiedObservation` 恒带 `kind:'phone_observation'`（`runtime.ts:33`）；`observationOf` 对 phone 返回对象、对 browser 返回 undefined（探针验证）。调用方 `evidence.ts:49`（仅取 observationId 作 metadata）、`model-input.ts:15`（诊断统计）、`withObservation`（只吃手机后观察）均只处理手机观察，收窄不改变其输入。`npm test` 171/171 含 `unified-runtime`/`observations`/`tool-results` 等手机侧断言全绿。 |
| pendingDownloads 边界（同名覆盖/多轮去重） | **基本正确**：`Set<string>` 天然去重，多轮 act 同 `file` 只记一次；同名文件在 Steel 是覆盖语义，取件拿到的是 release 前最后一份——与「同 key 取最新」一致，可接受。**风险并入 N1**：`pendingDownloads` 只在 dispose 清空，若会话中途 410 换绑，旧会话记录的文件名会带到新会话清单（新会话列表里多半没有 → 触发 N1 的整批失败）。建议换绑时（`withSession` 换新）清空或分会话记账。 |
| dispose 失败日志是否醒目 | **是**：`console.error('[browser] …')`，实测 `ERR [browser] 1 个下载取件失败…`。release 仍最后（探针 + 单测双证）。**唯一瑕疵**是 N1 的「整批报失」语义。 |
| locator 宽松后 `additionalProperties:true` 语义 | **与 P2-1 评估一致**：未知字段保留、不报错，交由 Steel 422 透传（`classifySteelError`→`SteelRequestRejected`→`isError` 结果回模型）。探针确认 `{label,unknownLocatorKey}` 原样保留、外壳额外参数仍被拒。 |
| 新单测质量 | **形式覆盖为主，守卫语义部分覆盖**：`browser-driver.test.ts` 的懒绑定、410 换绑、并发迟到守卫、dispose 取件顺序（`fileGetIndex<releaseIndex`）、strip/sha256、路径注入、错误分类是真断言（mock Steel 记录请求序，能挡住回退）；但**取件部分失败（N1）与无截图观察顶图（N2）均无用例**，属盲区。`context-policy` 的浏览器投影 4 例是有效语义断言（含交错双向）。`browser-tools-schema` 2 例只断言「字段通过 + 外壳锁」，未断言 `exact`/`nth` 的类型边界。 |

### R2.4 全套执行结果

| 动作 | 结果 |
|---|---|
| `cd backend && npm test` | **171/171 pass**，exit 0 |
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误 |
| `node scripts/browser-e2e.mjs` 第 1 轮 | 14 PASS / 0 FAIL，`browser-e2e PASS` |
| `node scripts/browser-e2e.mjs` 第 2 轮 | 14 PASS / 0 FAIL（tab t52→t53，可重复） |
| 真实 Driver 探针（P0-1/P0-2） | 全 PASS（R2.2） |
| 真实 Driver 回归探针（N1/N2） | 复现 2 缺陷（R2.3） |
| Steel 终态 | `total=54, released=53, idle=1`；对 idle 行发 commands → **410 session_ended**（权威判定无活跃会话）✓ |

### R2.5 P0 复判判定

**PASS**。

- 两条 P0 均**真实修复**并有**真实 Driver 端到端证据**：P0-1 浏览器截图确实到模型、旧观察占位、手机↔浏览器交错最新者胜；P0-2 act→取件→sha256 落盘→release 最后，失败不阻塞且日志醒目。
- 上轮 P1×2（locator、Driver 级 e2e/单测）、P2×2（base64 剥离、README 表格）全部落地。
- 回归全绿（171 测试 / tsc / e2e×2 / Steel 410 干净终态）。

**不阻塞但建议随 P1 修**：N1（取件部分失败整批吞掉、成功文件被误报丢失、坏文件阻断后续——**P1**）；N2（无截图观察顶掉上一张真实截图——**P2**，但有 ref 兜底且会在真实使用中暴露，建议与 N1 同批修）。`screenObservationOf` 的 `afterObservation` 兜底建议加 `observationId` 校验（并入 N2 注释，P2）。

**建议下一轮**：修 N1 的逐文件容错 + 分条日志，补「多文件部分失败」「换绑后 pendingDownloads」两个单测；N2 改为「最新含图观察」；随后进入 P1。
