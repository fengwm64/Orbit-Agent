# L5 Browser Driver 调研（连接通道选型与职责边界）

> 调研日期：2026-11-29。对象：如何在自托管 Steel Browser（L6，pve1 VM130，Caddy bearer 反代，单实例单 session）之上构建 L5 Browser Driver。
> 上游事实核对：[steel-dev/steel-browser](https://github.com/steel-dev/steel-browser) `main`（2026-11-28 仍有提交，#455）、[steel-sdk 0.24.0](https://www.npmjs.com/package/steel-sdk)（2026-11-27 发布）、[Playwright 官方文档](https://playwright.dev/)、[browser-use 1.0](https://github.com/browser-use/browser-use)、[Stagehand v4](https://docs.stagehand.dev/)、[Skyvern](https://github.com/Skyvern-AI/skyvern)、[BrowserGym](https://github.com/ServiceNow/BrowserGym)。
> 本文只做调研与选型，不含实施代码；标注「官方事实」的均有来源，「实践」指成熟项目的公开做法，「建议」是我们的判断。L6 侧结论见 [l6-steel.md](l6-steel.md)，不在本文重复论证。

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 通道选型 | **不是四选一**：session 生命周期 / 文件 / 元数据走 REST（steel-sdk 或薄封装），**页面动作与观察走 Commands API**（`POST /v1/sessions/{id}/commands`），Playwright `connectOverCDP` 只作兜底逃生通道，Puppeteer 不用 |
| 核心理由 | Commands API 是 Steel 唯一**为 agent 设计**的通道：snapshot 带可点击 ref、per-session 服务端串行锁、Idempotency-Key/`after` 幂等、execution 取消端点、`/commands/schema` 版本协商——我们本来要在 Driver 里手写的锁、重试、取消，它服务端都做了 |
| 主要风险 | Commands API 标 Experimental（默认关，我们已开）；60s 执行上限、50 条/批；上游 0.x 迭代快 |
| 模型工具面 | **2–3 个粗粒度工具**（观察 + 动作 [+ 标签页/文件]),不做细粒度工具；观察 = 截图 + a11y snapshot 文本，复用 Orbit 现有 `afterObservation`/上下文投影机制 |
| 并发 | session 内**服务端已串行**（executions one at a time），Driver 不必再造锁；并行单位是「实例 = 任务」，当前 1 实例 → 池容量 1，接口按 N 设计 |
| 文件 | 下载取件必须在 release 前，逐个 `GET /files/{path}`（不用 zip），Artifact Store 自己生成 key |
| 连接韧性 | REST 无状态天然可重试；CDP 兜底通道断线不杀浏览器（Playwright 对 connected browser 的 `close()` 只是 disconnect），可重连 |

---

## 1. 问题定义：L5 Driver 的职责边界

L6 已就绪并验收（[sandbox/steel/README.md](../../sandbox/steel/README.md)：22 项 smoke 全过，Caddy bearer 覆盖 REST + WS，单实例单 session，`/files` release 清空）。L5 Driver 介于模型工具层（L4/L3）和 L6 之间，职责是：

1. **会话管理**：实例池（当前容量 1）、session 创建/释放、健康探测（`GET /v1/sessions` 200 即可用）、任务粒度 = 一个 session。
2. **动作通道**：把「点击/输入/导航/滚动」映射到 Steel 的某个通道，并处理超时、取消、重试、失败语义。
3. **观察通道**：给模型产出「截图 + 结构化页面状态」，token 预算可控，支持增量。
4. **产物通道**：下载/上传文件，release 前同步进 Artifact Store。
5. **隔离**：不让 Steel 的 REST 字段形状泄漏到上层（Steel 是 public beta，0.x 会变）。

Driver **不负责**：任务规划（Agent 层）、敏感动作确认（L2/L3 策略层）、内网出站管控（L6 网络层，[l6-steel.md §6](l6-steel.md) 已记录）。

---

## 2. 候选通道盘点（官方事实）

### 2.1 四条通道各自是什么

| 通道 | 形态 | 角色 |
|---|---|---|
| **REST（steel-sdk / 薄 fetch 封装）** | `POST /v1/sessions`、`/release`、`/files`、`/scrape`、`/context` 等 | 会话生命周期、文件进出、无头批量抓取 |
| **Commands API** | `POST /v1/sessions/{id}/commands`，一批 ≤50 条命令，服务端执行并返回新观察 | **为 agent 设计**的页面动作+观察通道（Experimental，需 `ENABLE_COMMANDS_API=true`，已开启） |
| **Playwright `connectOverCDP`** | WebSocket 连 `session.websocketUrl`（= `ws://…:8443/`，Caddy 校验 Bearer），拿到完整 Playwright `Browser` | 全功能浏览器自动化逃生通道 |
| **Puppeteer** | 同上形态的替代客户端 | 与 Playwright 等价，无明显增益 |

官方 SDK（steel-sdk 0.24.0，2026-11-27 发布）已把 Commands 纳入类型面：`client.sessions.commands(...)`、`client.sessions.commandExecutions.retrieve/cancel`，以及 `sessions.files.*`、`sessions.release` 等；顶层 `client.scrape/screenshot/pdf` 也在。注意两点：① 自托管下 `/v1/screenshot`、`/v1/pdf` **直接返回二进制**而非云版 `{url}` JSON，官方文档明确 SDK 的这两个方法不兼容，要用普通 HTTP 客户端收响应体；② SDK 是否支持自托管 `baseUrl` 待 PoC 确认（npm README 未写明）。
来源：[steel-sdk (npm)](https://www.npmjs.com/package/steel-sdk)、[sdk/api.md](https://github.com/steel-dev/sdk/blob/main/typescript/api.md)，均访问于 2026-11-29。

### 2.2 Commands API 的关键语义（选型依据，官方事实）

来源：[docs/COMMANDS.md](https://github.com/steel-dev/steel-browser/blob/main/docs/COMMANDS.md)，访问于 2026-11-29。

| 语义 | 内容 | 对 Driver 的意义 |
|---|---|---|
| 服务端串行 | 「Executions run one at a time per session」，队列上限 16，满则 `429 queue_full` | **同 session 操作锁由服务端解决**，Driver 不用做客户端互斥 |
| 批量 | ≤50 条/请求，顺序执行，遇错即停，已执行不回滚 | 一轮模型动作可以打批，减少往返 |
| 执行上限 | 单 execution 60s 硬顶；单条输入动作页面须 10s 内响应；导航等 15s load | 超时语义现成，Driver 只需再包一层 AbortController |
| 幂等 | `Idempotency-Key` 头：同 key 重放返回存储结果（≥1h）；`after`（上次响应的 `next`）：同 `after` 的重试只跑一次，session 换代则 `epochChanged: true` | 网络重试安全，且能发现「session 已被换掉」 |
| 观察 | `snapshot` 返回**带 ref 的可访问性树**（`- button "Save" [ref=e4]`），支持 `interactive`/`compact`/`depth`，响应可带 `observe.snapshot` 或 `diff` | 模型观察抽象现成，ref 即动作句柄；diff 支持增量 |
| 动作 | click/hover/focus/type/fill/press/keyboard/mouse(坐标)/select/check/drag/scroll/upload/navigate/back/forward/reload/tab/list+new+close | 覆盖面与 Playwright 常用集相当，含坐标 mouse（canvas/地图场景） |
| ref 语义 | 失效分 `stale_ref(detached)` 与 `content_changed`；可加 `expect:{role,name}` 前置校验；点击点自动选可见部分中心、被遮挡时 `not_actionable(covered)` | 失败原因结构化，模型可自行恢复 |
| 对话框 | 引擎**从不自动应答** dialog；未关闭时该 tab 命令报 `dialog_pending`，`dialog` 命令按 id accept/dismiss | 防止模型无意识吞掉 `confirm()`，语义干净 |
| 取消 | `POST /commands/executions/{id}/cancel`；execution 有 id、state（running/completed/failed/cancelled/timeout） | 取消是二等公民，不用自己发明 |
| 会话终结 | 浏览器崩溃或安全原因（如 `file://`）→ 后续请求 `410 session_ended` | 明确的可恢复错误，Driver 换 session 即可 |
| 版本协商 | `GET /commands/schema` 返回请求 JSON Schema（`version: 1`） | 上游 0.x 变动时 Driver 可做能力探测 |
| 快捷动作互斥 | `/v1/scrape`、`/v1/screenshot` 等 quick actions 与 commands 共用 tab，commands 运行中返回 `409` | 整个 session 实际上是单一执行者，没有只读并行 |

命令目录还包括 `get`（text/html/markdown/value/attr/box…）、`is`（visible/enabled/checked）、`find`（≤50 匹配）、`wait`（target/text/url/load/ms/download，默认 10s 上限 50s）、`eval`（支持 async，结果 ≤100k JSON）、`screenshot`（可按元素截，base64 返回）、`pdf`、`upload`（**文件须先经 `POST /files` 传进 session**，再按文件名引用）。
近期演进（2026-11）：#434 加入 dialog/keyboard/release 命令、响应扁平化；#450 eval 支持异步函数体——通道仍在活跃补齐，印证「Experimental 但主推」的判断。
来源：[steel-browser commits #434/#450/#455](https://github.com/steel-dev/steel-browser/commits/main)，访问于 2026-11-29。

### 2.3 Playwright `connectOverCDP` 的关键语义（官方事实）

来源：[playwright.dev BrowserType](https://playwright.dev/docs/api/class-browsertype)、[playwright.dev Browser](https://playwright.dev/docs/api/class-browser)，访问于 2026-11-29。

- `connectOverCDP(endpointURL, { headers, timeout=30000, slowMo, artifactsDir(v1.61+), isLocal(v1.58+), noDefaults(v1.60+) })`；endpoint 可为 http URL 或 ws URL；`headers` 可带 `Authorization: Bearer`（我们 smoke 已验证带 token 的 WS upgrade 返回 101）。
- 连上的是**已存在的默认 context**（`browser.contexts()[0]`），默认会对该 context 施加 Playwright 的 overrides（`noDefaults: true` 可跳过）。
- 官方警告：「This connection is significantly lower fidelity than the Playwright protocol connection via `browserType.connect()`」；且仅支持 Chromium。
- **`browser.close()` 对 connected browser 只做 disconnect**（清掉本客户端创建的 context 后断开），不杀远端浏览器进程 → CDP 断线 ≠ session 死亡，可重连。但要确认 Steel 侧把「客户端断开」理解为「浏览器还活着」（§8 PoC-3）。

### 2.4 Puppeteer（官方事实，简述）

`puppeteer.connect({ browserWSEndpoint, headers, protocolTimeout })` 能力与 Playwright CDP 模式同量级。我们后端是 TypeScript，Playwright 的 CDP 支持（headers、artifactsDir、context 语义文档化程度）都更完整，Puppeteer 无增益。来源：[pptr.dev connect](https://pptr.dev/api/puppeteer.puppeteer.connect)，访问于 2026-11-29。

---

## 3. 成熟项目怎么做（实践）

调研了四个代表性的 browser/personal agent，重点看两点：连浏览器用什么、给模型什么观察抽象。

### 3.1 browser-use 1.0（2026 重写版）：扔掉 Playwright，模型直接写 CDP

- 官方原话：「**The model, a REPL and CDP. That's the whole agent.**」——1.0 彻底放弃 Playwright 驱动（只保留用它的缓存找 Chromium 二进制），改为「一个持久 REPL + browser-harness helper + 原生 CDP」，模型写 Python 代码片段执行（`new_tab(url); bu.click(41); js(...)`）。
- 连接形态：`Browser(cdp_url='…')` 直接连远端 CDP；README 明确警告本地调试端口无鉴权风险（与我们 Caddy bearer 的做法互为印证：**裸 CDP 必须有边界**）。
- 观察抽象：`mode='ultrafast'` 下模型操作的是**可访问性树元素 id**；Judge 机制用「trace + 最近几张截图」复核。即：**a11y 树 id 做动作句柄 + 截图做视觉复核**，与 Steel Commands 的 `ref` + `screenshot` 组合几乎同构。
- 文件：下载落 `workspace/downloads`，上传用 `upload_file(selector, path)`。
来源：[browser-use README](https://github.com/browser-use/browser-use)，访问于 2026-11-29。

### 3.2 Stagehand v4：协议优先，运行时进浏览器，agent harness 只要「手」

- v4 是「**protocol-first monorepo**」，TS/Python/Go 三个 SDK 共享一个内核；官方明确：「**Stagehand drives the browser over the Chrome DevTools Protocol, so there is no Playwright or Puppeteer dependency.**」（v3 及以前是 Playwright 底座，2026-08 重写）。
- 两层 API：AI 原语 `act / extract / observe`（自然语言、自愈、schema 化提取）+ Playwright 风格的确定性 `page` API，可逐步混用——「You decide exactly how much AI each step uses」。
- 定位原话：「**Stagehand is the hands. Bring your own agent as the brain**」；「Stagehand runs next to the page, so remote browsers feel as fast as local ones」——把动作运行时放进浏览器侧、控制面保持瘦客户端，是对「远端浏览器 + 弱网」的成熟答案。
来源：[docs.stagehand.dev](https://docs.stagehand.dev/v4/first-steps/introduction)、[stagehand repo](https://github.com/browserbase/stagehand)，访问于 2026-11-29。

### 3.3 Skyvern：Playwright 扩展 + 视觉 LLM，CDP 可接管已有浏览器

- 自述「**Skyvern is a Playwright extension that adds AI-powered browser automation**」，三档用法：纯 Playwright 选择器 / 纯自然语言 `page.click(prompt=…)` / 选择器失败回退 AI。
- 观察以**视觉 LLM 为主**（「relies on Vision LLMs」，不依赖预定义 XPath，天然抗布局变化），下载文件**自动上传 block storage**——「下载产物在 session 结束前外运」这一点与我们 `/files`→Artifact Store 的要求一致。
- 远端连接：`BROWSER_TYPE=cdp-connect` + `BROWSER_REMOTE_DEBUGGING_URL` 走 CDP 接管浏览器。
来源：[Skyvern README](https://github.com/Skyvern-AI/skyvern)，访问于 2026-11-29。

### 3.4 OpenHands / BrowserGym：基准环境以 a11y 树 + bid 为标准观察

- BrowserGym（ServiceNow）是 web agent 研究的事实标准 Gym 环境（WebArena/WorkArena/VisualWebArena 等都基于它，论文 [arXiv:2412.05467](https://arxiv.org/abs/2412.05467)）；动作空间以 **bid（browser element id）为核心**，部分基准在其上「添加了文件上传和直接鼠标控制」；底层为 Playwright 驱动的 Chromium。
- OpenHands 的浏览能力长期建立在 BrowserGym 之上（论文与仓库均把 BrowsingAgent 挂在 BrowserGym 观察上，典型观察 = 可访问性树 axtree + DOM + 截图）。
- 含义：学术界与工程界在「给模型什么观察」上已收敛到**可访问性树 + 元素 id + 截图**；Steel Commands 的 snapshot/ref 与它同构，等于 L6 直接给了我们业界标准抽象。
来源：[BrowserGym](https://github.com/ServiceNow/BrowserGym)、[OpenHands](https://github.com/OpenHands)，访问于 2026-11-29（观察空间细节以论文为准，PyPI 文档页抓取受阻，标「待确认」）。

### 3.5 跨项目小结（实践→我们的映射）

| 实践共识 | 我们的位置 |
|---|---|
| 没有主流项目用 Puppeteer 做 agent 底座；browser-use/Stagehand 直接说 CDP | Puppeteer 出局 |
| 动作句柄 = a11y 树元素 id（bid/ref），截图做视觉通道 | Steel Commands snapshot 的 `ref` 直接复用 |
| 远端浏览器场景把运行时放浏览器侧、控制面瘦客户端化 | Commands API 就是「运行时在浏览器侧」的 REST 化 |
| 视觉复核（VLM/截图 judge）与结构化树并行，不是二选一 | 截图 + snapshot 文本双通道 |
| 产物必须在会话收尾前外运到持久存储 | `/files` → Artifact Store，release 前取件 |

---

## 4. 推荐组合与职责边界（建议）

### 4.1 推荐架构

```
模型工具层（2–3 个粗粒度工具）
  browser_observe / browser_act (, browser_tabs)
        │  统一 DTO：observation = {screenshot, snapshotText, page, tabs…}
        ▼
L5 Browser Driver（backend 进程内 TS 模块）
  ├─ InstancePool        实例→session 占用表（容量现为 1，接口按 N）
  ├─ SessionManager      create/release/健康探测/epoch 跟踪（after/next）
  ├─ ActionChannel       Commands API 批量执行 + Idempotency-Key + 取消 + 超时
  ├─ ObservationChannel  snapshot(interactive/compact) + commands screenshot
  ├─ FileChannel         /files 上传下载 → Artifact Store（release 前同步）
  └─ SteelAdapter        唯一允许出现 Steel REST/Commands 字段形状的地方
        │  REST (bearer)                    │  WebSocket (bearer)，仅兜底
        ▼                                   ▼
   Caddy :8443 ──► Steel :3101      Playwright connectOverCDP（escape hatch，
                                    依赖懒加载，热路径不 import）
```

### 4.2 各通道职责切分

| 职责 | 走哪条通道 | 理由 |
|---|---|---|
| session 创建/释放/详情/健康 | REST | Commands 没有生命周期端点；REST 无状态、重试简单 |
| 页面动作（点击/输入/导航/滚动/标签页） | **Commands API** | 服务端串行锁、ref 句柄、幂等、取消、结构化错误全是现成 |
| 页面观察（给模型） | **Commands `snapshot`** + **Commands `screenshot`**（base64） | 快捷动作 `/v1/screenshot` 与 commands 互斥（409），统一走 commands 避免排队冲突；SDK `screenshot()` 在自托管不兼容（返回二进制 vs 云版 JSON），绕开 |
| 整页读内容（markdown/readability） | REST `POST /v1/scrape` | 与「对当前会话做整页提取」的场景匹配；注意与 commands 的 409 互斥，安排在动作间隙 |
| 文件上传/下载 | REST `/files` + Commands `upload`/`wait download` | 官方设计即如此：文件先 `/files` 进 session，命令按名引用 |
| cookie/localStorage 导出导入 | REST `GET /context` + create 时 `sessionContext` | 长期状态的显式载体（§6.6） |
| 复杂/长脚本、CDP 独有能力 | Playwright connectOverCDP（兜底） | 60s 执行上限装不下的长 eval、未来可能的网络拦截等 |

### 4.3 为什么不是「纯 Commands」或「纯 Playwright」

- **纯 Commands 的缺口**：Experimental 标签 + 上游 0.x 快速演进（用 `/commands/schema` 版本探测 + Adapter 收敛 + digest 钉住对冲）；单 execution 60s 上限（长脚本拆分或走兜底通道）。
- **纯 Playwright 的缺口**：串行锁、幂等重试、取消、ref 失效语义、观察压缩全都要在客户端手写；`connectOverCDP` 官方自认「significantly lower fidelity」，还会对已有 context 施加默认 overrides（`noDefaults` 是 v1.60 新参数，行为需实测）；热路径挂着一条长连 WS，断线重连、Caddy bearer header 都是要维护的状态。**成熟项目正在离开这条路线**（browser-use 弃用 Playwright 驱动、Stagehand v4 弃用 Playwright 依赖），方向上与「REST 化的浏览器命令面」一致。
- **纯 steel-sdk**：它只是 REST 的类型化封装，不解决「页面动作怎么给模型」的问题；且 `screenshot()` 自托管不兼容。采纳与否降级为实现细节（§8 建议 1）。

### 4.4 模型工具面：2–3 个粗粒度工具，不是细粒度集

对齐 Orbit 现有手机工具哲学（`phone_observe` 一次返回截图+统一观察、动作结果带 `afterObservation`、上下文投影把旧观察换占位符；AGENTS.md「新增能力时先确认是否应暴露给模型」）：

| 工具 | 入参 | 出参 |
|---|---|---|
| `browser_observe` | `tab?`、`mode?: "full"\|"diff"` | 截图（base64）+ snapshot 文本（interactive/compact）+ `{url,title,tabs,dialog?}`；挂 `afterObservation` |
| `browser_act` | `actions: string[]`（Commands JSON，≤ Driver 上限如 10 条）、`expect_snapshot?` | 每条 `ok/effect/error` + 新观察（同上）+ `sessionEpoch` |
| `browser_file`（可选，后置） | `op: upload\|download` | Artifact key / session 文件名 |

不做 `browser_click(ref)` / `browser_type(ref, text)` 这类细粒度工具：批量、幂等、部分失败的语义在 Commands 层已经设计好，细粒度工具只会把「50 条/批、遇错即停」的语义撕碎，并膨胀工具描述 token。

---

## 5. 逐项设计要点

### 5.1 连接与 session 生命周期

- 任务开始 → 池取空闲实例 → `POST /v1/sessions`（`dimensions: 1280×720`、`CHROME_HEADLESS` 已 true）→ 拿 `id` + `websocketUrl`（兜底通道用）→ 任务结束（成功/失败/取消）→ `finally` 里 **取件 → release**。
- 单实例语义：再 create 会无声杀掉旧 session（旧请求 410）。Driver 必须**独占分配**：实例被任务占用期间禁止任何人 create。`after/next` 的 `epochChanged` 是「session 被换」的权威信号，收到即判本任务会话失效。
- 无空闲超时：Driver 自己加 TTL（如任务结束即 release；异常残留由池的 GC 巡检 `GET /v1/sessions` 兜底）。

### 5.2 CDP reconnect（兜底通道专用）

- 主通道（REST Commands）**无连接状态**，天然免疫断线——这是选它的最大工程红利。
- 兜底通道断线：Playwright 对 connected browser 的 `close()` 只是 disconnect，浏览器不死（官方语义）；Steel 侧 WS 代理断开是否会结束 session 待 PoC（§8 PoC-3）。重连 = 重新 `connectOverCDP(websocketUrl, { headers })` + 重新抓 `contexts()[0]`；`websocketUrl` 在 session 生命周期内稳定（由 `DOMAIN` 决定）。
- 会话死亡（410 session_ended）与连接断开是两类故障：前者换 session 重来，后者只重连。

### 5.3 DOM / accessibility snapshot 与截图

- 观察产物 = `screenshot`（base64，VLM 视觉通道）+ `snapshot`（带 ref 的 a11y 文本，语言通道）。与 browser-use（a11y id + 截图 judge）、BrowserGym（axtree + bid + screenshot）一致，是业界收敛的抽象。
- token 控制：动作用 `interactive`（只回可交互行）、读用 `compact`，长页加 `depth`；增量场景用响应 `observe.diff`。旧观察按 Orbit 现有投影机制替换占位符，截图只留最新一张（与手机侧同规）。
- 截图格式：Commands `screenshot` 支持 `format: png|jpeg|webp` + `quality`；给模型默认 png、大页可 jpeg 压预算。模型按它看到的图给坐标时走 `mouse` 命令（同手机侧「模型不换算」哲学，但浏览器优先 ref，坐标是 canvas/地图兜底）。

### 5.4 点击 / 输入 / 导航

- 全走 Commands：`navigate/back/forward/reload` + `click/type/fill/press/select/check/drag/scroll`，目标优先 snapshot `ref`，其次 locator（role+name/text/testid/css）。
- 失败语义结构化（`stale_ref/not_actionable(covered)/element_not_found/dialog_pending/tab_crashed/…`），原样透传给模型，让它自愈；`expect` 用于高危操作前校验元素身份。
- dialog 处理：命令会报 `dialog_pending`，观察里带 `dialog`，模型显式决定 accept/dismiss——不在 Driver 自动兜。

### 5.5 文件：下载 / 上传 → Artifact Store

- **下载**：页面触发下载 → 落容器 `/files`（可用 `wait download` 确认完成）→ 逐个 `GET /files/{path}`（`files.zip` 有 500ms 预构建缓存，弃用）→ 写 Artifact Store（Driver 生成唯一 key，不信任浏览器文件名；带 `taskId/sessionId/sourceUrl` 元数据）→ 才能 release（**release 清空 `/files`**；未 release 直接重建 session 也不可靠清空，见 [sandbox README](../../sandbox/steel/README.md)）。单 session 100MB 上限，超限明确报错。
- **上传**：Artifact/用户附件 → `POST /files`（multipart，`path` 字段给文件名）→ Commands `upload { target, files }`。
- 同步点在 Driver 的任务收尾（`finally`），不依赖模型记得。

### 5.6 取消与超时

| 层 | 机制 |
|---|---|
| 单条命令 | Commands 内建：输入 10s、导航 15s、`wait` ≤50s |
| 一批（execution） | 60s 硬顶 + `timeout` 状态；Driver 另设预算（如 30s）用 `AbortController` 主动断 REST + `commandExecutions.cancel` |
| 工具调用 | harness 层超时（与手机工具同规） |
| 任务级 | cancel → 停止执行 → 取件 → release |

### 5.7 同 session 锁 / 只读并行

- **服务端已串行**：executions one at a time per session，quick actions 也排队（并发时 409）。Driver 不再造锁，只把模型工具调用约束在任务循环内（Orbit Workspace 本就串行执行任务）。
- 「只读并行」不成立：snapshot 也是 execution。要并行只有两条路——**实例池并行**（任务级）或把观察合并进动作批的 `observe` 字段（省往返而非并行）。
- 设计含义：Driver 面向「单任务串行流」编程，复杂度大降；并发需求（如同时开三个比价页）用多实例承载，当前 1 实例即容量 1，排队或拒绝并明说。

### 5.8 多实例并发

- 水平扩展单位 = 容器（[l6-steel.md §4.3](l6-steel.md)：一容器一并发，官方无集群）。InstancePool 的 key 是实例地址（`http://…:8443`），每实例独占一个 session；未来加 `steel-02/03` 只是加池条目。
- 池策略：任务粒度独占 + FIFO 排队 + 拒绝时给模型可恢复错误（与 `phone_unavailable` 同风格）。

### 5.9 长期上下文与页面状态

- **页面状态活在浏览器里，不进模型上下文**：模型每轮拿「最新观察 + ref 句柄」，旧观察被投影替换——与手机侧同构，无需新机制。
- 跨任务登录态两档：① 显式导出/导入（`GET /context` 存 Artifact，下次 create 时 `sessionContext` 注入）——确定性最好，默认档；② `persist: true` 复用 user-data-dir——省事但跨任务串号（cookie 残留），仅用户明确要求「保持登录」的任务用。默认**任务间不共享状态**。
- 长任务内：session 常驻（一任务一 session），`epochChanged` 监控会话被外部换掉的情况。

### 5.10 供 VLM 使用，而非细粒度工具

- 模型看到的是：截图（PNG/JPEG base64，`detail: original` 按 AGENTS.md 默认）+ a11y snapshot 文本 + 结构化 `page/dialog/tabs`。动作返回新观察（`observe`），模型无需额外观察轮。
- Driver 对模型只暴露 §4.4 的 2–3 个工具；所有 Steel 字段（`ref`、`effect`、错误码）以字符串/枚举进 DTO，Adapter 外无 Steel 概念。
- 与手机链路复用同一套「观察投影 + afterObservation + 只留最新截图」的上下文管理，模型侧心智一致。

---

## 6. 待 PoC 验证项（按影响排序）

1. **steel-sdk 自托管兼容**：`baseUrl` 是否可指向 `http://192.168.211.240:8443`；`sessions.commands`/`commandExecutions` 在 0.24.0 的真实类型与自托管响应形状是否一致（响应扁平化 #434 之后）。不行就薄 fetch 封装，成本也低。
2. **Commands 响应实际形状**：`observe.snapshot/diff`、`effect`、`held`、`next` 字段的实测值；snapshot 在中文页面的表现；`interactive/compact` 的 token 量级（决定观察预算参数）。
3. **CDP 兜底通道断线语义**：客户端 WS 断开（不调 release）后 Steel session 是否存活、能否重连后继续操作；Playwright `connectOverCDP` 带 `headers` 走 Caddy 的稳定性（smoke 已过 101，需长连验证）；`noDefaults` 是否必须。
4. **`wait download` 时序**：下载完成事件 vs `/files` 列表可见的延迟；同名文件覆盖/改名行为（决定 Artifact key 策略）。
5. **执行排队行为**：`429 queue_full`（队列 16）在观察+动作交替流下是否触发；409（quick actions vs commands）复现。
6. **60s 执行上限的边界**：长 eval 拆分的可行模式；`eval` 100k JSON 结果上限对提取任务的影响。
7. **多标签页**：`tab` 命令增删切 + `snapshot {tab}` 的观察正确性（issue #247 曾报多标签超时，需在 2g mem_limit 下实测）。
8. **上下文导出/导入往返**：`GET /context` → 新 session `sessionContext` 注入后登录态是否存活（决定「跨任务登录」默认档可行性）。

## 7. 最小实施建议（阶段化）

1. **P0：薄封装 + 双工具跑通**——`backend/src/integrations/steel/`（Adapter + SessionManager + FileChannel，HTTP 用现有 fetch，steel-sdk 待 PoC-1 定夺）；注册 `browser_observe` / `browser_act` 两个工具（TypeBox schema 拒绝额外参数，与现有工具同规）；文件取件挂任务收尾。验收：模型完成「导航→snapshot→点击→取回下载文件」闭环，观察投影正常。
2. **P1：韧性与池**——Idempotency-Key/`after` 全量接入、`epochChanged` 处理、任务 TTL 与池 GC；`/commands/schema` 版本探测记日志。
3. **P2：兜底通道**——Playwright connectOverCDP 懒加载依赖，仅长脚本/特殊场景用；PoC-3 通过后才启用。
4. **P3：多实例**——compose 加 `steel-02`，池扩容；按需 `browser_file`/`browser_tabs` 工具。

---

## 附录：来源（均访问于 2026-11-29）

**官方事实**
- Steel README：<https://github.com/steel-dev/steel-browser>
- Commands API 文档：<https://github.com/steel-dev/steel-browser/blob/main/docs/COMMANDS.md>
- steel-sdk（npm，0.24.0）：<https://www.npmjs.com/package/steel-sdk> ；API 列表：<https://github.com/steel-dev/sdk/blob/main/typescript/api.md>
- Playwright `connectOverCDP` / `Browser.close()`：<https://playwright.dev/docs/api/class-browsertype> 、<https://playwright.dev/docs/api/class-browser>
- Puppeteer `connect`：<https://pptr.dev/api/puppeteer.puppeteer.connect>
- Steel 近期提交（#434/#450/#455）：<https://github.com/steel-dev/steel-browser/commits/main>

**成熟项目实践**
- browser-use 1.0 README（REPL+CDP、a11y id、文件）：<https://github.com/browser-use/browser-use>
- Stagehand v4 介绍页（CDP 原生、act/extract/observe、agent harness 定位）：<https://docs.stagehand.dev/v4/first-steps/introduction> ；仓库：<https://github.com/browserbase/stagehand>
- Skyvern README（Playwright 扩展、视觉 LLM、下载自动外运、cdp-connect）：<https://github.com/Skyvern-AI/skyvern>
- BrowserGym（bid 动作空间、基准生态）：<https://github.com/ServiceNow/BrowserGym> ；论文：<https://arxiv.org/abs/2412.05467>
- OpenHands：<https://github.com/OpenHands>

**本项目内部**
- L6 部署与验收：[docs/research/l6-steel.md](l6-steel.md)、[sandbox/steel/README.md](../../sandbox/steel/README.md)、[sandbox/steel/smoke.sh](../../sandbox/steel/smoke.sh)

> 未验证项已在文中标「待 PoC」；BrowserGym 观察空间细节未取得一手引文，引用请以论文 arXiv:2412.05467 为准。
