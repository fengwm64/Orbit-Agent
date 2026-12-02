# L5 Browser Driver P1 独立审查与验收报告

> 审查对象：commit `e507a32`（L5 Browser P1：韧性强化与登录态），11 文件 / 632 行。
> 审查日期：2026-11-30。审查者与实现者无关，按代码现状审查，不追溯出处。
> 依据：`docs/research/l5-browser-p0-review.md`（含 Round 2 的 N1/N2 定义）、`docs/research/l5-browser-driver-poc.md`（after/422/epoch 实测语义）、`backend/src/browser/` 现码、`backend/test/browser-driver.test.ts`。
> 边界：只碰 VM130 服务面；除本报告外未改任何仓库文件；探针脚本在 `/tmp`（`orbit-p1-probe*.mts` 等），已清理含 cookie 的临时目录。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| 验收判定 | **PASS（有条件）** —— 六项声称中 4 项完全达成、1 项达成但带 P1 竞态、1 项部分达成（localStorage 往返不成立且声称失实） |
| 六项 | N1 已修复 / N2 已修复 / after 链已修复（epoch 子项仅代码存在）/ 空闲护栏已修复（有 P1 竞态）/ **/context 部分修复**（cookie 成立、localStorage 不成立）/ AGENTS.md 基本准确（2 处小失实） |
| 双轨对手机侧语义 | **有变化，但仅在边角**；「动作后必须重新观察」的保障在设备侧（observationId），不由投影承担，故可接受 |
| 新发现 | **7 项**：P1×2、P2×5 |
| 执行结果 | `npm test` 184/184、`npm run check` exit 0、e2e 两轮各 14 PASS、Steel 终态 410 权威无活跃会话 |

**两条 P1 条件（进 P2 前必修）**：
1. 空闲释放与在飞操作/dispose 的竞态：在飞命令被 410 打断、双 release、dispose 后留下孤儿会话（`driver.ts:186-205`、`412-455`）。
2. `persistContext` 的 localStorage 不往返：Steel 导出的 host-form 键（如 `www.iana.org`）在注入时被忽略，只有 origin-form（`https://www.iana.org`）生效；commit 与 `steel-client.ts:207` 的「cookie 与 localStorage 往返存活」与本实现产物不符（`driver.ts:412-426`）。

---

## 1. 六项 P1 声称逐项验证

### 1.1 N1 取件逐文件独立成败 —— **已修复**

| 检查点 | 结论 | 证据 |
|---|---|---|
| `pickupFiles` 逐文件 try/catch，坏文件不中断整批 | PASS | `driver.ts:356-384`；真实 Steel 四文件（`ghost-missing.bin` 不存在 + `aa.txt`/`bb.txt` 可用）→ 两个好文件都落盘 |
| 失败汇总进 `failed`，不吞批 | PASS | 同上，`failed=[ghost-missing.bin]`，`downloads=[aa.txt,bb.txt]` |
| dispose 部分失败日志：成功逐条、失败逐条、丢失清单只列真失败 | PASS | 真实 Steel：`下载取件完成：aa.txt` / `下载取件完成：bb.txt` / `1/3 个下载取件失败，已随 release 丢失：ghost-missing.bin`（不含 aa/bb） |
| caller abort 仍抛出（不降级成 failed） | PASS | 传入已 abort 的 signal → `collectDownloads` reject |
| deadline 超时按单文件失败处理 | PASS | `pickupTimeoutMs:1` → `failed:[{file:'nope.txt',error:'…aborted due to timeout'}]`，不抛整批 |
| release 仍排最后、失败不阻塞 | PASS | 单测 `browser-driver.test.ts:382-415` + 真实探针请求序 |

### 1.2 N2 双轨投影 —— **已修复（按定义）**

真实 `BrowserDriver` + 真实 `createBrowserTools` + 真实 `projectContext`，三份真实工具结果：

```
PASS 三次真实观察后仅 1 张截图 — images=1
PASS 最新 observe 文本保留 — 页面：https://www.iana.org/help/example-domains
PASS 旧 observe/act 文本占位 — 该观察已被替换…
PASS 无图 act 后仍保留 1 张（上一张）截图 — images=1
PASS 该截图来自 act 之前的 observe（画面已过时） — keptLen=113004 oldLen=113004
PASS 含图 act 顶掉旧截图 — images=1（来自 act）
```

- 动作只清文本轨：`project.ts:19`（`changesScreen` → `current=-1`，不动 `currentWithImage`）✓
- 无图动作/观察不顶掉上一张真实截图：`project.ts:20-23`（仅含 image 才置 `currentWithImage`）✓
- 新用户回合双清：`project.ts:17` ✓（探针：observe→user 后 images=0）
- 含图观察胜出：✓（上表最后一行）

**双轨语义是否自洽**：自洽。两条轨各自回答不同问题——文本轨回答「当前页面/设备状态是什么」（最新观察，哪怕无图），截图轨回答「模型最近一次看到的真实画面是什么」（最近含图观察）。二者可以指向不同时刻，这正是「文本新、图旧」的组合。

### 1.3 after 幂等链路 —— **已修复**

| 检查点 | 结论 | 证据 |
|---|---|---|
| 请求携带上次响应 `next` | PASS | 真实 Steel：首发 `after=undefined`，第二次 `after=op_…` |
| 422 `invalid_operation_token` 降级重发一次不带 after | PASS | 注入乱 token → 首请求带 `garbage-after-token-xyz`，重发无 `after`，日志「after token 失效…降级重发一次」 |
| 410 换绑后 after/epoch 作废 | PASS | `driver.ts:243-247`；真实探针：换绑后重试请求 `after=undefined`，随后 tab 批带新 next |
| epoch 回跳记日志 | **仅代码存在，真实不可达** | `driver.ts:329-333` 分支要求 `epoch < lastEpoch`；实测同一会话 epoch 严格单调（1→2→3→4→5→6），换绑又清 `lastEpoch`。见 P2-1 |

补充实测（决定 after 链是否安全）：
- 同 after + **不同** commands → 正常执行（不重放），`replayed=false`；
- 同 after + **相同** commands → `replayed=true`，返回同一 execution id 的旧结果；
- 换绑后拿旧会话 token 打新会话 → 422（驱动已先清 after，不会发生）。

即 after 只对「完全相同的命令批」去重，不会把新动作吞掉——并发共享同一 after 时最坏结果是两条相同 observe 拿到同一帧，语义安全。

### 1.4 空闲护栏 —— **已修复，但有 P1 竞态**

| 检查点 | 结论 | 证据 |
|---|---|---|
| `idleTtlMs` 默认 60min、0 关闭 | PASS | `driver.ts:113,172,182`；配置 `harness.config.toml:47-50`，校验 `harness-config.ts:120-122`（0 合法、上限 24h） |
| 超时后先 finalizeSession 再懒重建 | PASS | 真实 Steel（TTL=2s）：`POST /release` → `POST /v1/sessions` → commands，顺序正确 |
| finalize 内部顺序（导出→取件→release） | PASS | TTL=1.5s + persistContext + 一个下载：`GET /context` → `GET /files` → `GET /files/idle.txt` → `POST /release` → `POST /v1/sessions`，且 context.json 与 idle.txt 均落盘 |
| **活动时钟在操作成功后刷新** | PASS（修复正确） | 2s 间隔（<3s TTL）连续两次复用同一会话；间隔 3.4s 后重建。若在入口刷新，则任何调用都会把时钟推到当下、TTL 永不触发——修复方向正确 |
| 失败操作不刷新时钟是否合理 | 合理 | 驱动层参数拒绝（未触达服务）实测 `lastActivityAt` 不变；命令级失败（HTTP 200 + ok:false）仍刷新。语义为「成功往返才算活跃」，失败不能证明会话可用，保守侧正确 |
| 并发调用下的时钟语义 | **有缺陷** | 见 P1-1 |

### 1.5 /context 登录态 —— **部分修复（声称失实）**

真实 Steel（VM130）独立实测，不经 mock：

```
S1 写 cookie+localStorage → GET /context 200
   export localStorage: {"https://example.com":{…}, "example.net":{"rt…":"LSV"}}
   export cookies: ["rt…=CV@example.net"]
S2 无注入新会话读 → "null|"                 （无跨会话泄漏 ✓）
S3 注入 S1 的 context → 读 "null|rt…=CV"    （cookie ✓ / localStorage ✗）
S4 注入后再开无注入会话 → "null|"            （注入不污染全局 profile ✓）
```

- `GET /v1/sessions/{id}/context` 200、字段 `{cookies,localStorage,sessionStorage,indexedDB}` ✓
- create 带 `sessionContext` 被接受、**cookie 往返存活** ✓
- **localStorage 往返不成立**：Steel 导出时键可能是 host-form（`example.net`、`www.iana.org`），而注入只认 origin-form。实测矩阵：origin-only → 生效；host-only → 不生效；双键 → 取 origin。
- 修复验证（仅探针内，未改仓库）：把导出键规范化为 `https://` 前缀后注入 → `localStorage` 读到 `LSV`，往返成立。

结论：**「GET 200」成立，「注入往返存活」对 cookie 成立、对 localStorage 不成立**，而驱动自己产出的 context 恰是混合形状，因此该能力在真实使用中大概率丢 localStorage（默认关，故不阻塞主链路）。

### 1.6 AGENTS.md browser 段逐句核对

| 句子 | 结论 |
|---|---|
| 「REST 管会话生命周期与文件，页面动作与观察全部走 Commands API（薄 fetch，不引入 steel-sdk）」 | ✓（`package.json` 无 steel-sdk） |
| 「会话懒绑定」 | ✓（`ensure` 懒建） |
| 「命令级失败以 HTTP 200 + 结构化 error 透传」 | ✓ |
| 「dialog 从不自动应答」 | ✓ |
| 「410 时驱动换新会话重试一次」 | ✓ |
| 「下载取件（strip、sha256、逐文件独立成败）在 release 之前完成」 | ✓（真实探针 + 单测双证） |
| 「Commands 全链路带 after 与 Idempotency-Key（422 降级重发一次）」 | ✓ 字面成立；但 Idempotency-Key 每次随机且无同 key 重发，实际不起作用（P2-2） |
| 「空闲超过 idleTtlMs（默认 60min，0 关闭）时下一次调用先取件并 release 旧会话再懒重建」 | ✓（顺序实测） |
| 「persistContext 开启时 dispose 前导出 /context 并在下次建会话注入」 | ✓ 代码路径成立；**但未声明 localStorage 实际不往返**（见 1.5） |
| 「上下文投影双轨：文本占位以最新屏幕观察为准，截图保留最近一次含图观察」 | ✓（真实 Driver 投影实测） |

另：`driver.ts:20-22` 头注释称「下一次调用**或 status** 前主动收尾」，`BrowserDriver` 并无 `status` 方法（P2-3）。

---

## 2. 并发 / 正确性审计

### P1-1 空闲释放 × 在飞操作 / dispose 竞态（新发现）

- **位置**：`driver.ts:186-205`（`ensure` 判 `idleExpired` → `releaseIdle`）、`412-439`（`finalizeSession`）、`446-455`（`dispose`）。
- **事实**：`idleExpired` 只看「上次成功时刻」，不看是否有在飞操作；`releaseIdle` 与 `dispose` 各自调 `finalizeSession`，没有共享互斥，也没有「已 closed 就不再建会话」的后置检查。
- **实测 A（在飞被释放）**：TTL=900ms，先发一个页面内忙等 3s 的 `act`，1.1s 后再发 `observe`：
  ```
  slow: slow-err:SessionEndedError: Session … is not running in this browser.
  quick: quick-ok
  calls: … /commands /commands /release /v1/sessions /commands /v1/sessions /commands
  ```
  正在执行的浏览器动作被空闲释放打断（模型收到可恢复错误，动作结果丢失）。
- **实测 B（dispose 竞态 + 孤儿）**：TTL=500ms，`Promise.all([observe(), dispose()])` 重复 3 次，用 410 权威判定存活：
  ```
  trial1: observe=err(驱动已关闭) dispose=ok alive-after=0
  trial2: observe=ok           dispose=ok alive-after=1 [b5c55fc7]
  trial3: observe=ok           dispose=ok alive-after=1 [e042d3b2]
  ```
  同时请求序中出现**同一会话两次 `POST /release`**。dispose 之后仍新建了一个会话 → 孤儿。
- **缓解事实（已实测）**：Steel 单实例单会话——新建会话会把旧会话打成 410，因此孤儿会在下一次 create 时自愈；`browser_*` 工具都标了 `executionMode:'sequential'`，同一回合内的调用被 SDK 串行化，所以该竞态需要「跨回合并发」或「dispose 与工具调用重叠」才触发。
- **影响**：在飞动作被中断（模型看到可恢复错误，需重试）；dispose 后短暂多一个 live 会话。数据层面无静默错误（不会把失败当成功）。
- **判定**：**P1**。建议：`ensure` 判空闲时同时要求「无在飞操作」（维护 in-flight 计数）；`finalizeSession` 与 `dispose` 共享同一单飞 Promise；`createSession` 成功后再检查 `closed`，若已关闭立即 release 并抛错。

### P1-2 persistContext 的 localStorage 键形状不匹配（新发现）

- **位置**：`driver.ts:412-426`（导出原样落盘）、`steel-client.ts:142-146`（create 原样注入）、`steel-client.ts:204-211`（注释声称往返存活）。
- **事实**：Steel 导出 `localStorage` 时键可能是 host-form 或 origin-form，且同一份导出里两种都有；注入只对 origin-form 生效。驱动两端都原样搬运，于是 host-form 条目静默丢失。
- **实测**：见 §1.5；三站点（example.com / example.net / www.iana.org）全部复现；规范化后立即恢复。
- **影响**：`persistContext` 开启时，「登录态」只剩 cookie 有效；依赖 localStorage 的站点（token 存 localStorage 是常见做法）仍会掉登录。commit 与代码注释的「cookie 与 localStorage 往返存活」属失实声称。
- **判定**：**P1**（功能部分失效 + 声称失实；默认关，不阻塞主链路）。建议：导出后规范化键（host → `https://host`），或导出时同时写两种键；并修正注释与 commit 口径。

### P2 级发现

| 编号 | 内容 | 位置 |
|---|---|---|
| P2-1 | epoch 回跳日志在真实 Steel 不可达：epoch 同会话严格单调，换绑又清 `lastEpoch`；「epoch 回跳记日志」只有代码存在，无触发路径（单测靠 mock 人为造回跳） | `driver.ts:329-333` |
| P2-2 | Idempotency-Key 每次 `crypto.randomUUID()`、驱动无同 key 重发 → 不提供任何去重；注释「key 仅兜底网络重发」与实际不符（实测同 key 同命令确实会 replayed，但驱动永远不会复用 key） | `steel-client.ts:161-169` |
| P2-3 | `driver.ts:20-22` 称「下一次调用或 status 前主动收尾」，`BrowserDriver` 无 `status` 方法 | `driver.ts:20-22` |
| P2-4 | 双轨下「无图但状态不明」的观察保留旧截图且文本无「截图可能过时」提示：手机 `status=unknown`（已派发、结果未知）与浏览器纯导航 `act` 都属此类。模型可能把旧画面当当前页。手机侧有 observationId 门控兜底（`runtime.ts:60,74,82` 派发前 `reset()`），浏览器侧有 ref 句柄兜底，故风险有限 | `project.ts:15-30` |
| P2-5 | 换绑后 `pendingDownloads` 不清空：旧会话的下载名带到新会话，dispose 时按「列表缺失」报失败。日志如实（文件确实随旧会话 /files 丢失），但丢失发生在换绑时而非 dispose 时，提示时机偏晚 | `driver.ts:153-154,243-247,427-433` |

### 双轨投影对手机侧语义的影响（任务点名）

**结论：行为确有变化，但只落在边角，可接受。**

推演与实测（真实投影函数，生产形状 fixture）：

| 场景 | 修复前 | 修复后 | 评价 |
|---|---|---|---|
| 手机 observe(有图) → 正常动作（带 afterObservation 截图） | images=1（新图） | images=1（新图） | 无变化。手机动作恒带后观察，`ScreenCapture.screenshot` 非可选，故正常路径永远有新图 |
| 手机 observe(有图) → 动作 **rejected**（未执行，无后观察） | images=0 | images=1（旧图） | 更合理：动作被拒=画面未变，旧图仍是当前画面 |
| 手机 observe(有图) → 动作 **status=unknown**（已派发、结果未知） | images=0 | images=1（旧图） | 唯一真实风险：画面可能已变而模型仍看到旧图。文本有「结果未知，可能已执行；先核验」，且后续坐标动作会被 observationId 门控拒绝，故影响有限（P2-4） |
| 手机 observe(有图) → 后观察失败（stopTask） | images=0 | images=1（旧图） | 任务随即终止，投影意义有限 |
| 浏览器 observe(有图) → 纯 navigate act（无图） | images=0 | images=1（旧页图） | 与手机同理；act 文本给出新 URL，但无「截图对应旧页」字样（P2-4） |
| 浏览器 observe(有图) → act 带 screenshot | images=1（新图） | images=1（新图） | 无变化 |

关键点：旧实现「动作后必须重新观察」的保障**并不在投影层**，而在设备侧——`ObservationRuntime.tap/drag/input` 在派发前 `reset()`，模型拿旧 observationId 会被 `observation_required` 拒绝。因此双轨没有削弱这条保障，只是把「投影层顺手清图」的副作用去掉了。**判定：可接受，建议补一句文本提示（P2-4）。**

### 其它并发/正确性检查（均通过）

| 场景 | 结果 |
|---|---|
| 并发两个 observe（共享同一 after） | 两条都成功；Steel 对相同命令批 `replayed=true` 返回同一 execution，两张截图相同（无重复执行副作用） |
| 并发两个调用触发同一空闲释放 | 只 release 一次、只建一个新会话（`idleRelease` 单飞有效） |
| 取件 abort 语义 | caller abort → 抛出；deadline 超时 → 单文件 failed，不中断整批 |
| dispose 后迟到调用 | 抛「浏览器驱动已关闭」（closed 守卫） |
| 换绑守卫 | 真实 410 换绑只建 1 个新会话，无双开 |
| 路径注入 | `../../../tmp/pwned.txt` 被文件列表门控拒绝，未写出沙盒外 |
| token 泄漏 | 以 `.env` 实际值 `git grep` 无命中；`backend/.data/` 已 gitignore（`git check-ignore` 确认） |

---

## 3. 执行结果（全部真实执行）

| 动作 | 结果 |
|---|---|
| `cd backend && npm test` | **184/184 pass**，exit 0 |
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误 |
| `node scripts/browser-e2e.mjs` 第 1 轮 | 14 PASS / 0 FAIL（tab t59，screenshot 1280×632） |
| `node scripts/browser-e2e.mjs` 第 2 轮 | 14 PASS / 0 FAIL（可重复） |
| 真实 Steel 探针：persistContext 往返 | cookie PASS / **localStorage FAIL**（§1.5） |
| 真实 Steel 探针：410 + after 组合 | PASS（换绑只建 1 会话、重试不带旧 after） |
| 真实 Steel 探针：空闲 TTL（2s / 1.5s） | PASS（release→create 顺序正确；导出/取件均在 release 前） |
| 真实 Steel 探针：N1 多文件部分失败 | PASS（好文件全落盘、坏文件单列） |
| 真实 Steel 探针：422 降级 | PASS（带乱 token → 重发无 after → 成功） |
| 真实 Steel 探针：竞态（在飞 / dispose） | **复现缺陷**（P1-1） |
| 新增单测计数 | 13 例（browser-driver +9、context-policy +4），与 commit 声称一致 |
| Steel 终态 | 208 条会话中非 released 10 条，逐条 commands 探针**全部 410**（权威判定无活跃会话） |

---

## 4. P1 验收判定

**PASS（有条件）**。

**已达成且经真实 Steel / 真实 Driver 确认**：
- N1 逐文件容错与分条日志（含真实多文件部分失败、abort、deadline 三种路径）；
- N2 双轨投影（文本轨/截图轨各自语义成立，交错与含图胜出均实测）；
- after 幂等链（携带 next、422 降级一次、410 作废、并发共享 after 语义安全）；
- 空闲护栏（默认值/0 关闭/配置校验/finalize 顺序/活动时钟在成功后刷新——入口刷新会让 TTL 失效的 bug 确已修对）；
- 回归全绿（184 测试 / tsc / e2e×2 / Steel 410 干净终态）。

**未完全达成**：
1. **P1-1** 空闲释放与在飞操作/dispose 的竞态——在飞动作被 410 打断、双 release、dispose 后孤儿会话（自愈）。
2. **P1-2** `persistContext` 的 localStorage 不往返，且 commit/注释「cookie 与 localStorage 往返存活」与实现产物不符。

**建议**：进 P2 前修 P1-1（in-flight 计数 + finalize 单飞 + create 后 closed 检查）与 P1-2（导出键规范化 + 修正声称）；P2-1…P2-5 记录，随下轮一并处理（其中 P2-2、P2-3 属文档/注释失实，改文案即可）。

---

## Round 2 复判（2026-11-30）

> 复判对象：commit `b61b314`（fix(browser): 修复 L5 Browser P1 审查发现）。5 文件 / +245 −78。
> 复判者独立工作，未修改任何仓库代码（本报告除外）。探针在 `/tmp/orbit-r2-probe*.mts`，全部用**真实 BrowserDriver + 真实 VM130 Steel**，未用 mock。
> 边界：只碰 VM130 服务面；未触 CT121/CT123。

### R2.0 结论速览

| 项 | 结论 |
|---|---|
| P1-1 空闲释放/在飞/dispose 竞态 | **已修复（PASS）**——三机制逐个落地，真实 Steel 三方交错实测无 410 打断、release 恰一次、无孤儿 |
| P1-2 persistContext localStorage 往返 | **已修复（PASS）**——映射方向正确，真实 Driver 往返实测成立；但暴露 3 处 Steel 语义边界（P2/P3） |
| 修复 diff 回归扫描 | 2 处顺序/覆盖依赖（P2）、1 处计数路径遗漏（P3）、1 处日志回退（P3） |
| 文档修正核验 | 3 处旧失实已修；**修复轮新引入 2 处失实**（Idempotency-Key 服务端语义、动作后文本提示） |
| 新发现 | **7 项**：P2×4、P3×3，无 P0/P1 |
| 执行结果 | `npm test` 187/187、`npm run check` exit 0、`browser-e2e` 两轮各 14 PASS、Steel 终态 410 权威无活跃会话 |
| **终判** | **P1 复判 PASS**（两项 P1 均真实修复并经真实 Steel 验证） |

---

### R2.1 P1-1 三机制逐个确认

| 机制 | 位置 | 结论 | 证据 |
|---|---|---|---|
| finalize 单飞互斥 | `driver.ts:461-492`（`this.finalize ??= (async…)()`，`.finally` 清空） | PASS | 并发触发共享同一 Promise；真实探针 release 恰一次 |
| in-flight 计数门控 | `driver.ts:186-195`（enter/exit）、`223-229`（`ensure` 要求 `inFlight === 0`） | PASS | 在飞 act 期间空闲到期不释放；`finally` 释放（`272-299`） |
| create 后 closed 检查 | `driver.ts:240-244` | PASS | create×dispose 交错 → observe 报「驱动已关闭」，终态 0 活跃 |

**真实 Steel 三方交错探针输出**（TTL=900ms，`eval` 页内忙等 3s 作为在飞 act，1.1s 后并发 observe + dispose）：

```
PASS  在飞 act 未被 410 打断（eval 忙等 3s 返回 slow-ok） — value="slow-ok" err=
PASS  并发 observe 成功（未被空闲释放打断）
PASS  会话创建次数 = 1（无换绑、无孤儿） — created=55cbf678-…
PASS  release 恰一次 — released=55cbf678-…
PASS  终态无活跃会话（410 权威） — alive=
请求序： POST /v1/sessions → 200 | commands ×5 → 200 | POST /v1/sessions/{id}/release → 200
```

对比上轮同一场景的 `SessionEndedError` + 双 `/release` + 孤儿会话——三个窗口均已关闭。

**并发双 observe + dispose 变体**（TTL=500ms，`Promise.allSettled([observe, observe, dispose])`）：

```
PASS  无同一会话重复 release — released=d4233b36…,da05ce6a…
PASS  release 次数 ≤ 2（每会话至多一次） — count=2
PASS  会话创建 ≤ 2 — created=d4233b36…,da05ce6a…
PASS  终态无活跃会话（410 权威）
observe 结果：两条都是「浏览器驱动已关闭（dispose 后不能再绑定会话）」——dispose 先赢，调用方拿到可恢复错误
```

请求序为 `release(旧) → create(新) → release(新)`：dispose 后仍有一次 create，随即被 closed 检查 release 掉。**这是一次无谓的建/释，但不是缺陷**——没有它反而会出现「dispose 已返回、会话还活着」的窗口；closed 检查正是把这次浪费转成安全。

---

### R2.2 P1-2 键规范化：方向正确，但导出语义比文档复杂

**映射方向**：`normalizeContextStorageKeys`（`driver.ts:61-66`）把缺 `://` 的键补 `https://`，已有 scheme 原样保留；调用点在注入前（`driver.ts:256-266`），导出落盘保持 Steel 原样（`driver.ts:469-472`）。方向与上轮实测的「注入只认 origin-form」一致。

**真实 Driver 往返（不经 mock，`persistContext:true`）**：

```
PASS  会话 1 写入 localStorage
落盘导出键：["https://example.com","https://example.net","https://www.iana.org","example.com"]
PASS  导出落盘保持 Steel 原样（含 host-form 键）
PASS  P1-2 真实往返：注入后 localStorage 读到会话 1 的值 — read="RT-1"
PASS  多站点往返 https://example.net — read="NET"
FAIL  多站点往返 https://www.iana.org — read=null     ← 见 R2.3 N-R2-5
```

上轮判定的核心缺陷（host-form 条目静默丢失）已消失：host-only 注入被忽略、规范化后立即恢复（探针 B/F 双证）。

**但真实导出形状比 commit/注释描述的更复杂**——这是本轮最重要的新事实：

```
会话停在 example.com 时导出：["https://example.com","https://example.net","https://example.org","https://www.iana.org","example.com"]
  https://example.com  → {onlyOrigin, orbit_ls, orbit_probe, originKey, probeKey, …}   全为历史键
  example.com          → {…, h_xxx:"LIVE-example.com", i_xxx:"PAGE-B"}                 含本会话新写的键
```

即：**host-form 键是当前页的实时值，origin-form 键是此前会话残留的陈旧 profile 快照**。二者同源并存且值不同。文档「导出键为 host-form」是过度简化——实际是混合，且 origin-form 那半边是陈旧数据。

---

### R2.3 新发现（分级）

| 编号 | 级别 | 内容 | 位置/证据 |
|---|---|---|---|
| N-R2-1 | **P2** | 新文案「部署版对 commands 不做同 key 缓存重放」**与服务端行为相反**：真实 Steel 同 key + 同命令 → `replayed=true`、同一 execution id；同 key + 不同命令 → 422 `key_conflict`。服务端确实按 key 缓存重放，只是驱动每 execution 随机生成、从不复用，所以**实践中**不构成去重。准确表述应为「服务端支持同 key 重放，但驱动从不复用 key，故实际去重由 after 链承担」 | `AGENTS.md:43`、`driver.ts:12-14`、`steel-client.ts:159-163`；探针 N |
| N-R2-2 | **P2** | `AGENTS.md` 新增「动作结果文本会提示重新观察获取最新状态」**未实现**：`browser_act` 纯导航后模型可见文本只有「命令结果 / 页面 / 当前标签页 / epoch」，无任何过时或重观察提示；`src/browser/tools.ts` 全文件无相关文案 | `AGENTS.md:43`、`tools.ts:22-23,91-97`；探针 M |
| N-R2-3 | **P2** | 键规范化对「同源 host+origin 双键」是**顺序依赖**的：`Object.fromEntries` 后写覆盖先写。真实导出 host-form 恰在最后（3/3 采样），实时值覆盖陈旧快照 → 当前正确；若 Steel 改变顺序，陈旧 origin 快照会静默覆盖实时数据。代码与注释均未声明该依赖 | `driver.ts:61-66`；探针 J/H |
| N-R2-4 | **P2** | 只规范化 `localStorage`，**`sessionStorage` 同样是 host-form 导出但从不规范化** → 经真实驱动永不往返（`read=null`）。origin-form 手工注入则生效，证明是驱动遗漏而非 Steel 限制 | `driver.ts:263`；探针 J/K |
| N-R2-5 | **P3** | 导出只捕获**收尾时当前页**的实时 localStorage；先前访问过的 origin 仅保留陈旧快照。真实 Driver 两站点往返中，非当前页（iana）`read=null`。文档「导出 /context 登录态」未限定作用域 | `driver.ts:469-472`；探针 I/K |
| N-R2-6 | **P3** | 公开方法 `collectDownloads` 不参与 in-flight 计数（`ensure()` 后直接 `pickupFiles`），dispose/空闲释放可在取件期间 release。当前无生产调用方（`src/` 内无调用，仅测试用），故未造成实际故障 | `driver.ts:391-395` |
| N-R2-7 | **P3** | 空闲释放日志随 `releaseIdle` 一并删除，现在空闲释放与 dispose 收尾在日志上不可区分，排障时无法从日志判断会话是「闲置被收」还是「任务结束被收」 | `driver.ts:461-492`（旧 `console.log('会话空闲超过…')` 已消失） |

---

### R2.4 回归扫描：修复 diff 本身

| 检查项 | 结论 | 说明 |
|---|---|---|
| in-flight 增减路径完备性 | **基本完备** | `enterInFlight` 在 `ensure()` 返回后、`try` 之前；`exitInFlight` 在 `finally`（`driver.ts:296-298`）——成功、命令失败、换绑重试、异常抛出均走 finally。计数含换绑重试段（注释已说明） |
| `withSession` 嵌套 `ensure` 是否重复计数 | **不重复** | `ensure()` 自身不调用 `enterInFlight`；410 重试里的 `ensure()` 在已计数状态下执行，不再加一 |
| 计数遗漏路径 | **1 处** | `collectDownloads` 绕过 `withSession`（N-R2-6） |
| finalize 期间新 `ensure` 会不会重建再被二次收尾 | **不会** | dispose 先置 `closed=true`，finalize 期间的 `ensure()` 直接抛错；空闲路径下并发 `ensure` 全部阻塞在同一 finalize Promise 上，之后由 `creating` 单飞只建一个 |
| finalize 自锁死 | **无** | `finalizeSession` 等 `inFlightDrained`；而在飞操作若要再进 `ensure`，`inFlight !== 0` 会挡住 finalize 分支，不会等待自己 |
| `finalize` 清空时机 | 正确 | 每个调用方拿独立的 `.finally` 包装，共享同一底层 Promise；先到者清空，后到者读到的仍是同一 Promise 或（已清空后）新建一次对 `sessionId === undefined` 的空收尾 |
| `createSession` closed 检查后状态 | 正确 | 抛出前已 release 新会话；`creating` 由 `.finally` 清空；`sessionId` 从未赋值 |
| 键规范化边界：非 host-form | **可接受** | `example.com/path` → `https://example.com/path`（非法 origin，Steel 侧忽略，不报错）；空键 → `https://`（同样被忽略） |
| 键规范化边界：已 origin-form | 正确 | 含 `://` 原样保留；`HTTP://example.com` 视为已有 scheme 不动（大小写不统一，Steel 忽略，无副作用） |
| 键规范化边界：子域/端口 | 正确 | `www.iana.org` → `https://www.iana.org`；`example.com:8443` → `https://example.com:8443`，与浏览器 origin 语义一致 |

---

### R2.5 文档修正逐句核验

| 句子 | 结论 |
|---|---|
| 头注释「下一次调用前主动收尾」（删去不存在的 `status`） | ✓ 已改（`driver.ts:21-24`），旧 P2-3 关闭 |
| 「Idempotency-Key 每次 execution 随机生成且从不复用」 | ✓ 事实正确 |
| 「部署版对 commands 不做同 key 缓存重放，key 不构成实际去重」 | ✗ **失实**（N-R2-1）：服务端确实重放同 key |
| 「cookie 往返存活」 | ✓ 真实探针 PASS（`e_xxx=CV` 注入后读到） |
| 「localStorage 键需规范化后才存活」 | ✓ 方向正确；但「导出键为 host-form」过度简化（实际混合且 origin 半边陈旧，N-R2-3） |
| 「动作后保留的截图对应动作前画面、可能过时」 | ✓ 与投影实现一致（`project.ts:15-16`） |
| 「动作结果文本会提示重新观察获取最新状态」 | ✗ **失实**（N-R2-2）：文本无此提示 |
| 「空闲释放与 dispose 共用 finalize 单飞…不双 release、不 410 打断、不留孤儿」 | ✓ 全部真实探针验证 |
| 代码注释「释放失败不阻塞收尾」等其余条款 | ✓ 与实现一致 |

---

### R2.6 执行结果（全部真实执行）

| 动作 | 结果 |
|---|---|
| `cd backend && npm test` | **187/187 pass**，exit 0（与声称一致） |
| `cd backend && npm run check` | exit 0，无错误 |
| `node scripts/browser-e2e.mjs` 第 1 轮 | 14 PASS / 0 FAIL（screenshot 1280×632，tab t234） |
| `node scripts/browser-e2e.mjs` 第 2 轮 | 14 PASS / 0 FAIL（可重复） |
| 真实 Steel：P1-1 三方交错（在飞 act + 空闲到期 + dispose） | **PASS**（无 410、release 恰一次、created=1） |
| 真实 Steel：P1-1 并发双 observe + dispose | **PASS**（无重复 release、终态 0 活跃） |
| 真实 Steel：P1-1 create×dispose 交错 | **PASS**（closed 检查生效，无孤儿） |
| 真实 Steel：P1-2 真实 Driver 往返 | **PASS**（RT-1、多站点 example.net） |
| 真实 Steel：P1-2 键形状矩阵 | host-only 忽略 / origin-form 生效 / 混合取 origin / 规范化后恢复 |
| 真实 Steel：Idempotency-Key 语义 | 同 key 同命令 replayed=true 同 execution；同 key 不同命令 422 key_conflict |
| 新增单测 | 3 例（P1-1 三方交错、P1-1 单飞、P1-2 规范化），均为 mock Steel，真实 Steel 由本轮探针补足 |
| Steel 终态 | 全部探针结束时逐条 commands 探针 **410**，无活跃会话 |

---

### R2.7 终判

**P1 复判 PASS。**

- **P1-1 已真实修复**：单飞互斥 + in-flight 门控 + create 后 closed 检查三机制齐全，真实 Steel 三方交错实测在飞动作不被 410 打断、release 恰一次、无孤儿会话。上轮三个窗口全部关闭。
- **P1-2 已真实修复**：映射方向（host→origin）与 Steel 注入语义一致，真实 Driver 往返成立。上轮「localStorage 静默丢失」不再复现。

**遗留**：无 P0/P1；7 项 P2/P3（N-R2-1…7）。其中 **N-R2-1、N-R2-2 是修复轮新引入的文档失实**，建议在进入 P2 前顺手改文案（两处均为纯文本修正，不动代码）；N-R2-3、N-R2-4 建议随 P2 一并处理（顺序依赖加注释或改为显式合并、sessionStorage 一并规范化）；N-R2-5…7 记录即可。
