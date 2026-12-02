# L5 Browser Driver 动工前 PoC 报告（真实 Steel 沙盒实测）

> 测试日期：2026-11-30。对象：VM130 orbit-steel，`http://192.168.211.240:8443`（Caddy bearer 反代，镜像按 digest 钉住）。
> 方法：临时工程 `/tmp/l5-browser-poc/`（steel-sdk 仅装在 /tmp），REST + Commands 全部真实调用；原始响应样本存 `/tmp/l5-browser-poc/samples/`（58 个 JSON），token 已脱敏不入库。
> 配套文档：[L5 方案](l5-browser-driver.md)、[L6 实测](l6-steel.md)、[sandbox/steel/README.md](../../sandbox/steel/README.md)。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| PoC-1 SDK 兼容性 | **SDK 0.23.0（注意：调研稿写的 0.24.0 不存在，npm latest 就是 0.23.0）默认 401**——它发 `steel-api-key` 头而非 `Authorization: Bearer`；`defaultHeaders` 注入后可用，但 `files.deleteAll` 有空 204 解析 bug、顶层 `screenshot()/pdf()` 静默返回错型二进制。**建议 P0 用薄 fetch，不引入 SDK** |
| PoC-2 Commands 形状 | 与最新文档有实质漂移：响应为扁平 `{id,state,effect,ran,results,page,next,replayed,epoch,execution}`，无 `held`、无 `epochChanged`（只有 `epoch` 数值）；`observe` 参数存在且返回 `{snapshotId,snapshot}`；`eval` 是**表达式求值**（函数体形态静默返回 `{}`）；tab id 全局递增（t11→t19），不是每会话 t1 起 |
| PoC-3 文件时序 | `wait download` 命令 41ms 返回且自带 `{file,bytes}`；**下载完成 → /files 列表可见 ≈45ms**；同名文件**覆盖**不改名；`GET /files/{name}` 路径**不带 `/files` 前缀**（列表里的 `path` 字段带了，直接拼会 500）；missing file 返回 **500 不是 404**；上传往返（含中文）PASS；release 后 /files 清空（容器内确认） |

对 P0 的三条直接决策见 §4。

---

## 1. PoC-1：steel-sdk 0.23.0 自托管兼容性

临时工程 `/tmp/l5-browser-poc/`，`npm install steel-sdk@0.23.0`（npm 上 0.24.0 不存在；调研稿的 0.24.0 有误）。脚本 `poc1.mjs`。

### 1.1 鉴权：默认 401，需 defaultHeaders 绕过

- SDK 默认发 `steel-api-key: <key>` 头（`node_modules/steel-sdk/index.js` 的 `authHeaders()`），自托管 Caddy 只认 `Authorization: Bearer` → **默认 401 unauthorized**。
- 绕过有效：`new SteelSDK({ baseURL, apiKey, defaultHeaders: { Authorization: 'Bearer <token>' } })` → 后续全部请求 200。SDK 的 `steel-api-key` 头同时存在但 Caddy 不理会多余头。

### 1.2 逐方法实测（SDK vs 裸 fetch）

| 方法 | 结果 |
|---|---|
| `sessions.list()` | ✅ 200；响应外层是云版旧形状 `{"sessions":[...]}`（不是 OpenAPI 的 `{"data":[]}`） |
| `sessions.create({dimensions})` | ✅ 200，返回完整 session 对象 |
| `sessions.commands(id, {commands, observe})` | ✅ 200；SDK 类型面与自托管响应兼容 |
| `commandExecutions.retrieve / cancel` | ✅ retrieve 返回完整执行记录；对已完成 execution cancel 不报错、原样返回记录 |
| `files.upload(id, {file, path})` | ✅ 200 `{path:"/files/hello.txt",size,lastModified}` |
| `files.list(id)` | ✅ 200 `{"data":[...]}` |
| `files.download(id, name)` | ✅ 返回原始字节（15B，sha256 校验一致） |
| `files.deleteAll(id)` | ❌ **SDK bug**：服务端返回 204 空体，SDK 解析空 JSON 抛 `400 Unexpected end of JSON input`（实为客户端解析错，且文件因此未删）。裸 `DELETE /v1/sessions/{id}/files` → 204，列表变空 ✅ |
| `sessions.release(id)` | ✅ 200，返回 released session 对象 |
| 顶层 `client.screenshot({sessionId})` | ⚠️ **不抛错但返回错型**：自托管返回二进制，SDK 把响应体当文本返回（JS string、数字下标键），不是云版 `{url}` JSON。**静默错型比抛错更危险** |
| 顶层 `client.pdf({sessionId})` | ⚠️ 同上 |

### 1.3 判定

**SDK 可用但不值得用**：唯一硬伤是鉴权头需要 hack + `deleteAll` bug + screenshot/pdf 静默错型；它的价值只有类型定义，而自托管响应与文档类型本就有漂移（见 §2），类型并不可信。P0 用**薄 fetch 封装**（现有 `fetch` + Bearer 头，≤200 行），不新增 backend 依赖，同时天然规避 SDK 的三个坑。

---

## 2. PoC-2：Commands 响应真实形状

部署版（digest 钉住）≠ 最新 GitHub 文档，以下全部为实测。schema 权威来源：`GET /v1/sessions/{id}/commands/schema`（**需要真实 session id**，`/v1/commands/schema` 404）→ `{"version": 1, "schema": {...}}`；OpenAPI 在 `GET /documentation/openapi.json`（注意不是 `/documentation/json`）。

### 2.1 请求面（部署 schema 实摘）

- 请求体：`{after?, commands: Command|Command[](≤50), observe?}`；`observe: {mode:'snapshot'|'diff', base?, tab?, interactive?, compact?, depth?}` **存在且生效**。
- 29 种命令：navigate/back/forward/reload/snapshot/click/hover/focus/type/fill/press/keyboard/release/mouse/select/check/uncheck/upload/drag/get/is/wait/screenshot/eval/pdf/tab/dialog（`release` 也是命令）。
- 关键参数名（与调研稿的差异加粗）：
  - `snapshot`：**`interactive:boolean` / `compact:boolean` / `depth:integer`**（不是 `mode`，传 mode → 422 `Unrecognized key`）
  - `get`：`what: text|html|markdown|value|attr|title|url|count|box|locator`；**`text` 必须带 target**（`get text` 无 target → 400 `commands.N: get text needs a target.`）；title/url 不需要
  - `eval`：`script` + `timeout`；**表达式求值**（见 2.6）
  - `dialog`：`dialog`（必须匹配 `/^d-\d+$/`）+ `action: accept|dismiss` + `text?`
  - `tab`：`action: list|new|close` + `tab?` + `url?`
  - `mouse`：`action: move|down|up|click|wheel` + x/y/button/clicks/deltaX/deltaY
  - `click` 的 target：字符串（ref 或 locator 字符串）或对象 `{role?,name?,text?,label?,placeholder?,alt?,title?,testid?,css?,exact?,nth?}`

### 2.2 响应形状（原始样本：`samples/C1_batch_with_observe.json`）

```json
{
  "id": "x-21", "state": "completed", "effect": "applied", "ran": 4,
  "results": [
    {"command": "navigate", "ok": true, "effect": "applied", "url": "https://example.com/"},
    {"command": "snapshot", "ok": true, "effect": "none", "snapshotId": "s-4", "snapshot": "- link \"Learn more\" [ref=e2]"},
    {"command": "screenshot", "ok": true, "effect": "none", "format": "png", "data": "iVBORw0KGgo…（base64）"},
    {"command": "get", "ok": true, "effect": "none", "what": "text", "value": "This domain is for use in…"}
  ],
  "observe": {"snapshotId": "s-5", "snapshot": "- paragraph\n  - StaticText \"…\"\n- heading…（完整树，1103 字符）"},
  "page": {"tab": "t12", "url": "https://example.com/", "title": "Example Domain"},
  "next": "op_og88t7g472", "replayed": false, "epoch": 1,
  "execution": {"id": "x-21", "state": "completed", "effect": "applied", "replayed": false, "ran": 4}
}
```

要点：

- **执行 id 是 `x-N`**（会话内计数器），`next` 是 `op_xxxxx` 不透明 token。
- **`held` 字段不存在**（所有 58 个样本均无）。
- **`epochChanged` 字段不存在**；只有 `epoch: number`（数值随页面变化递增）。
- 命令内嵌快照：`results[].snapshot`（snapshot 命令，受 interactive/compact/depth 控制）；`observe.mode:'snapshot'` 在顶层另给一棵**默认全量树**（与内嵌的互不影响，`observe.mode:'diff'` 未单独验证）。
- 截图 base64 在 `results[].data`（`format: png`，实测 1280×632 PNG ≈ 94KB 级）。
- 顶层 `dialog: {id, tab, type, message}` 在对话框打开时出现。

### 2.3 幂等（原始样本：`samples/B2_*.json`、`B3_*.json`）

| 场景 | 实测 |
|---|---|
| 同 Idempotency-Key + 同 body 重放 | 200，`replayed: true`，同一 execution id |
| 同 key + **不同** commands | **422** `{"error":{"code":"key_conflict","message":"This Idempotency-Key was already used with different commands."}}` |
| `after: <合法 next>` 首发 | 200 正常执行，`epochChanged: false`，响应给新 `next` |
| 同 `after` 重试 | 200，`replayed: true`，**同一 execution id**（幂等命中，不重跑） |
| **更旧的** `next` 作为 after | 200，`replayed: true`（按 token 存储去重，不重跑、不报错） |
| 乱写 after | **422** `{"next":"op_68c7x3usdp","error":{"code":"invalid_operation_token","message":"Operation garbage-after-token-xyz is unknown or expired. If you sent these commands before, check the page first, because they may have run. Then send again with the next value from this response."}}`（注意：错误响应里也带一个新鲜 `next`） |

### 2.4 错误形状（全部 HTTP 200 + execution state:"failed"，原始样本 `samples/B4a_*.json`、`G1_*.json`、`H2_*.json`）

| 场景 | error JSON |
|---|---|
| click 不存在的 ref `e9999` | `{"code":"stale_ref","message":"Ref e9999 is not known. Take a new snapshot.","reason":"unknown"}` |
| click 不可交互目标（example.com 的 h1 / 长段落文本，css 与 text 均试） | `{"code":"element_not_found","message":"No element matches css=\"h1\"."}` —— 引擎候选集似乎只含可交互元素，**非交互元素不报 not_actionable 而是 element_not_found** |
| click 被遮挡的可交互元素（overlay 盖住 link，css 与 ref 均试） | `{"code":"not_actionable","message":"css=\"#target\" is covered by <div> at its click point. Dismiss or interact with the covering element first.","reason":"covered"}`（ref 形态：`Ref e19 is covered by <div>…`） |
| navigate data: URL | `{"code":"forbidden_url","message":"Navigation to data: URLs is not allowed. Use an http or h…`，**会话存活** |
| 对话框未应答时 snapshot | `{"code":"dialog_pending","message":"Tab t18 shows confirm dialog d-1: \"Proceed?\". Answer it with the dialog command, dialog d-1, and action accept or dismiss. Or press Enter on tab t18 without a target to accept it, or Escape to dismiss it. Then send the command again."}` |

批语义确认：顺序执行、**遇错即停**（失败后 `ran` 只计到失败条），已执行不回滚。

### 2.5 中文页面（原始样本：`samples/E1_snapshot_*_zh.json`）

页面为受控本地页（UTF-8 显式声明，Mac 192.168.211.100 上 python http.server 提供）：

| 模式 | 输出 |
|---|---|
| `snapshot interactive` | 116 字符：`- heading "中文标题测试" [level=1, ref=e12]\n- button "中文按钮" [ref=e13]\n- link "下一页" [ref=e14]\n- textbox "请输入中文内容" [ref=e15]` |
| `snapshot compact` | 与 interactive 完全相同（116 字符；小页面上两模式无差异） |
| `snapshot depth:2` | 334 字符（含段落与列表静态文本） |
| `get text`（body） | 72 字符纯中文文本，完整无损 |

- 中文渲染**正常无乱码**（前提：页面 charset 正确。首轮测试页缺 `<meta charset>` 时出现 latin-1 乱码，属页面问题非 Steel 问题）。
- `interactive` 模式**隐藏静态文本**（段落/列表不出现），全量树用默认 snapshot 或 `depth`；纯可交互页面上 interactive == compact。
- ref 编号在会话内**跨导航持续递增**（e3→e12→e16…），不能假设每页从 e1 起。

### 2.6 eval 是表达式求值（重要坑）

- `script: "1+1"` → `{"value": 2}`；`script: "document.title"` → `{"value":"Example Domain"}`。
- **箭头函数体形态**（`() => document.title`）→ `{"value": {}}`：函数对象被序列化成空对象，**静默无操作**。最新上游文档的 async 函数支持在部署版不存在。
- P0 约定：eval 一律用表达式/IIFE（`(() => {…})()`），Driver 侧应做形态校验或包装。

### 2.7 tab 命令（原始样本：`samples/D2_*.json`、`C3_*.json`）

- `tab list` → `{"tab":"t14","url":"https://example.com/","title":"Example Domain"}` 数组。
- **tab id 全局递增**：同一 Steel 进程内跨会话连续（实测跨 4 个会话从 t11 涨到 t19）。**绝不能假设当前 tab 是 t1**，Driver 必须从 `page.tab` 或 `tab list` 读真实 id。
- `tab new {url}` → 返回 `{"tab":"t15"}`；`snapshot {tab:'t15'}` 观察正确（中文页 475 字符）；`tab close {tab}` 后 list 少一条。
- 已知怪癖：`tab list` 的 `title` 可能滞后（显示上一个页面标题）。

### 2.8 dialog 完整闭环（原始样本：`samples/F2_*.json`）

1. 页面按钮 onclick=confirm → click 命令返回 `ok:true` 且附 `dialog: {"id":"d-1","tab":"t18","type":"confirm","message":"Proceed?"}`（点击本身成功，对话框挂在 tab 上）。
2. 打开期间：`get`（title）**仍可执行**（顶层带 dialog 字段）；`snapshot` → `dialog_pending`（错误信息里直接给出应答指令文案）。
3. `dialog {dialog:'d-1', action:'accept'}` → ok；`action:'dismiss'` → ok；之后命令恢复正常。
4. 引擎确实**从不自动应答**（对话框跨多次命令保持打开）。
5. dialog id 必须匹配 `/^d-\d+$/`（`dialog-1` → 422 invalid_request）。

---

## 3. PoC-3：文件时序（原始样本：`samples/G2_*~H1_*`）

| 项 | 实测 |
|---|---|
| 下载触发 | 页内 blob + `<a download>` click（eval IIFE），36ms 返回 `{"value":"clicked"}` |
| `wait download` 命令 | **41ms 返回**：`{"command":"wait","ok":true,"effect":"none","waited":"download","file":"poc-dl.txt","bytes":32}`（自带文件名与字节数，可直接用于取件） |
| 列表可见延迟 | **click 后 ≈45ms** `GET /files` 即见条目（40 次 100ms 轮询预算只用了第 1 次）。结论：`wait download` 返回即可取件，无需额外等待 |
| 同名二次下载 | **覆盖**：列表仍 1 条、path 不变，size 17→25，二次取回内容为第二次内容（sha256 随之变化）。Artifact key 必须后端生成，不能信文件名 |
| 逐个取回 | `GET /v1/sessions/{id}/files/{name}`（**路径不含 `/files` 前缀**；列表 `path` 字段是 `/files/x`，直接拼会得到 `/files/files/x` → 500）。内容原样二进制，sha256 与本地一致 ✅ |
| missing file | **500**（非 404）：`{"success":false,"message":"File not found: /files/nonexistent.txt"}` |
| 上传 | multipart `path` 字段指定文件名 → `{path:"/files/uploaded.txt",size:28}`（中文内容 28 字节无损）；`upload {target:{css:'#f'}, files:['uploaded.txt']}` → ok；eval 读 `input.files[0]` → `{"name":"uploaded.txt","size":28}` 往返 PASS |
| release 后 | `GET /files` → `{"data":[]}`；ssh 确认容器内 `/files` 目录为空 ✅ |
| `DELETE /files` | 裸 fetch 204 空体、列表清空 ✅（SDK deleteAll 有 bug，见 §1.2） |

---

## 4. 顺手观察（不阻塞）

1. **旧会话 410**：commands 打到被新会话顶掉的 session id → `410 {"error":{"code":"session_ended","message":"Session … is not running in this browser."}}`。但 **`GET /v1/sessions/{killedId}` 返回 200**、`status:"released"`，且该记录的 `createdAt` 在多次 GET 间会漂移；并且每次 release 后列表里会**新生成一个 status:"idle" 的幽灵行**（新 id、createdAt=release 时刻，对其发 commands 即 410 `session_ended`，实为死会话的残留记账）。存活性判定的权威信号是 commands 层的 410 / `status` 字段，不能靠 GET 的 HTTP 状态码，也不能把列表里的 idle 行当活会话。
2. **scrape 与 commands 的 409 未复现**：12s 长 eval 运行中 `POST /v1/scrape` 直接 200 返回当前页 HTML。调研稿引用的「quick actions 与 commands 互斥 409」在部署 digest 上不成立（上游后改的行为）。P0 无需为互斥做排队设计，但也不应依赖 scrape 与 commands 的并发语义。
3. **默认视口**：不带 `dimensions` 创建 → **1920×1080**（不是 L6 README 写的 1280×720——那是 smoke 显式传参的结果）。P0 必须显式传 `dimensions: {width:1280, height:720}` 以符合 720P 预算。
4. **UA 不稳定**：同一 digest 部署上，不同 create 返回的 userAgent 在 `Chrome/142`、`143`、`145` 之间跳动，还出现过被改写的 `Chrome/145.0.0.0`（疑为反指纹/实例标识）。不要依赖 UA；需要一致性时 create 显式传 `userAgent`。
5. schema 端点：`GET /v1/sessions/{id}/commands/schema`（需会话 id）；OpenAPI 在 `GET /documentation/openapi.json`。

## 5. 对 P0 实施的三条决策建议

### ① HTTP 客户端选型：**薄 fetch，不用 steel-sdk**

- SDK 0.23.0 需 `defaultHeaders` 鉴权 hack、`files.deleteAll` 有空 204 解析 bug、顶层 `screenshot()/pdf()` 静默返回错型二进制；类型面与自托管实际响应存在漂移（`held`/`epochChanged` 不存在、旧版 list 外层形状），类型可信度低。
- 所需端点就 8 个左右（create/release/list、commands、executions retrieve/cancel、files list/upload/get/delete），薄 fetch ≤200 行、零依赖，错误形状自己解析反而更可控。

### ② 响应映射层要点（backend SteelAdapter → 统一观察 DTO）

- **错误通道是 HTTP 200 + `results[].ok:false`**，不是 HTTP 状态码；只有 schema 违规/幂等冲突/会话死亡才走 4xx/5xx。`execution.state:'failed'` + `results[].error{code,message,reason}` 原样透传给模型。
- 观察 DTO 取数：截图 = `results[]` 中 screenshot 命令的 `data`（base64 png）；快照文本 = snapshot 命令的 `snapshot` 字段（受 interactive/compact/depth 控制，interactive 隐藏静态文本、全量树用默认/depth）；页面元信息 = 顶层 `page {tab,url,title}`；对话框 = 顶层 `dialog {id,type,message}`。
- 会话活性：以 commands 层 410 `session_ended` 为准；跨重试检测会话被换用 `after=next` 重试的 `replayed` + **`epoch` 数值变化**（部署版无 `epochChanged` 字段）。
- tab 句柄必须动态读取（`page.tab` / `tab list`），id 全局递增不可假设。
- 幂等：每个 execution 带随机 UUID `Idempotency-Key`（冲突 422 `key_conflict` 说明 key 复用错误）；网络重试直接同 key 同 body；`after` 链每个会话维护最新 `next`，乱 token 的 422 `invalid_operation_token` 按「先查页面再重发」处理。
- **eval 形态约束**：Driver 侧把 eval 包装为表达式/IIFE（函数体形态在部署版静默返回 `{}`）。

### ③ 取件流程

- 触发下载后发 `wait download`（timeout 15s）：返回的 `{file, bytes}` 即取件清单，**无需轮询等待**（实测 ≤50ms 可见）；稳妥起见对列表做 1 次 200ms 间隔的复核重试。
- 逐个 `GET /files/{name}`（**strip 掉列表 path 的 `/files` 前缀**），后端 sha256 校验 + 以 Artifact Store 自生成 key 落库（同名文件在 /files 是覆盖语义，不能信浏览器文件名）；500 `File not found` 视为一次可重试错误。
- 批量上限沿用单会话 100MB；release 严格排在取件之后（release 清空 /files 已复核）。

## 6. 清理与残留

- 所有测试会话均已 release；最终 `GET /v1/sessions` 无 live 会话。
- VM130 容器状态：`orbit-steel-caddy-1` 与 `orbit-steel-steel-1` 均 Up（steel healthy），无临时容器；容器内 `/files` 为空。
- `/tmp/l5-browser-poc/` 保留（临时工程 + 样本 + schema 摘录，含 58 个原始响应样本供实施期比对）；不在 git 仓库内，不随提交。本机 18923 端口的临时 http.server 测试后已停。
- 本报告不含任何 token。
