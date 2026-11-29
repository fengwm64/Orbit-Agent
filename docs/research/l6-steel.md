# Steel Browser 调研与 PVE 部署方案（Browser Sandbox / L6）

> 调研对象：[steel-dev/steel-browser](https://github.com/steel-dev/steel-browser)，以 `main` 分支 commit [`e7e4a47`](https://github.com/steel-dev/steel-browser/commit/e7e4a47)（2026-11-27）为准，`package.json` 版本 0.5.4；官方最新 release 为 v0.5.5-beta。
> 约束：只做桌面调研，浅 clone 到 `/tmp` 读源码，未访问 PVE、未部署、未改本项目代码。文档或代码未写明、只能靠推断的内容一律标注「待确认」。
> 本文回答的是 L6 Browser Sandbox 的选型与落地问题；L5 Browser Driver 的具体实现不在本文范围内。

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 是什么 | 把**一个真实 Chromium** 包成 HTTP + CDP 服务的自托管浏览器沙箱；不是浏览器集群，而是一台「带会话壳的浏览器」 |
| 开源版 vs 云 | 同一套 REST 形状，但**并发=1、无鉴权、无代理池、无 CAPTCHA、无 Profiles/Credentials API、无托管 MCP**；差距是产品级而非配置级 |
| License | **Apache-2.0**，可读可改可商用；但项目仍标 public beta，0.x 版本 API 会变 |
| 部署 | 单镜像 Docker 最省事（`ghcr.io/steel-dev/steel-browser-api:latest`，内置 Chromium + nginx + Xvfb，无外部 DB/Redis 依赖）；暴露 3000（API）与 9223（raw CDP） |
| 并发 | **一个实例同一时刻只能跑 1 个 session，新建会直接杀掉旧浏览器**；官方无集群能力（issue #144 明确回复云版是自研实现）。我们要 2-3 并发 → **2-3 个容器 + Driver 侧实例池** |
| 资源 | 官方 Docker 页写明最低 **4 GB 内存 / 10 GB 磁盘**（单实例）；稳态实测值官方未公布，按估算 1–1.5 GB/活跃页、重 SPA 2–3 GB，**必须实测** |
| 文件 | 下载默认落到容器内 `/files`，可用 `GET /v1/sessions/{id}/files` / `files.zip` 取出；**但每次启动新浏览器前和 release 时都会清空该目录** → Artifact 必须「先取出再释放」 |
| 安全 | **完全无鉴权**（代码里没有任何 auth 中间件），能连上 3000/9223 就等于完全控制浏览器 → 可当 SSRF 打内网；官方镜像以 root 运行，因此 Chromium 实际是 `--no-sandbox` |
| 推荐形态 | PVE 上 **1 台 VM + Docker**（不用 LXC），3 个 `steel-browser-api` 容器 + Caddy bearer 鉴权反代，`/files` 只作中转、真值进 Artifact Store |
| 最大风险 | ① 无鉴权 + CDP 全权 + 无 Chromium sandbox，等于把内网可达性交给模型；② 单会话语义要求 Driver 自己做池化、TTL 和清理，否则会串会话；③ 文件在 release 时被删，取件时机错了就丢产物 |

---

## 1. 项目定位

### 1.1 是什么

官方自我描述是「**open-source browser API for AI agents & apps**」「batteries-included browser sandbox」：一个 Node.js（Fastify）服务，用 Puppeteer 拉起真实 Chromium，对外暴露 REST API，并把 CDP 透传出去，让 Playwright / Puppeteer / Selenium 直接连。

来源：[README](https://github.com/steel-dev/steel-browser/blob/main/README.md)

四个核心对象：

| 概念 | 含义 | 源码 |
|---|---|---|
| Session | 一次浏览器租约，**全局只有一个**（`activeSession`） | [`session.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/session.service.ts) |
| Tab / Page | 一个 session 内可以有多个标签页 | [`commands/tabs.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/commands/tabs.ts) |
| File | 容器内 `/files` 目录，session 内上传下载 + 浏览器下载落盘 | [`file.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/file.service.ts) |
| Recording | rrweb 录制，UI 里回放，单 session 上限 64 MB | [`index.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/index.ts) |

三层结构：`Fastify API (:3000)` → `CDPService`（Puppeteer + 插件系统）→ `Chromium (:9222)`，`nginx` 把 9223 映射到 9222 供 raw CDP 使用。详见仓库内 [docs/ARCHITECTURE.md](https://github.com/steel-dev/steel-browser/blob/main/docs/ARCHITECTURE.md)。

### 1.2 与 steel.dev 云服务的功能差距

官方自己维护了一张对照表（[Self-hosting / Steel Browser](https://steel.dev/docs/self-hosting/steel-browser)），核心差异：

| 能力 | Steel Cloud | Steel Browser（开源自托管） |
|---|---|---|
| 并发 session | 按套餐 10 / 100 / 1000+ | **1** |
| 鉴权 | 每个请求带 API key | **无** |
| 截图 / PDF 响应 | 返回 JSON（带文件 `url`） | **直接返回文件二进制**（SDK 的 `screenshot`/`pdf` 方法不兼容） |
| 代理 | Steel 托管住宅代理 + 自带 | 只支持自带 `proxyUrl` |
| 独享 IP | 有 | 无（走宿主网络出口） |
| CAPTCHA 解题 | 自动解 Turnstile / PerimeterX / 图片码 | **无** |
| Stealth | 指纹库 + Enterprise 专用 Chromium 分支 | 基础：stealth 插件 + 指纹注入 |
| Commands API | 默认可用 | **默认关闭**，需 `ENABLE_COMMANDS_API=true`，且标 Experimental |
| 扩展 | Extensions API 运行时上传 | 只能把扩展放进 `api/extensions/` **重新构建镜像** |
| Profiles（跨会话登录态） | Profiles API | 只有 `persist: true` 复用同一个 user-data-dir |
| Credentials API | 有（服务端加密注入） | 无 |
| Files | 全局 Files API + session files | 只有 session files |
| Live view | 有（token 签发） | UI 在 `/ui` |
| Signals / agent traces / session cost | 有 | 无 |
| MCP server | `https://mcp.steel.dev/mcp` | 无 |
| 更新与容量 | Steel 负责 | 自己负责 |

补充口径：官方博客同样写明「Steel Local 同时只跑一个 session」「CAPTCHA / Credentials / Files API / MCP 本地不可用」「stealth 有限」。

来源：[steel.dev/blog/how-to-choose-browser-automation-api](https://steel.dev/blog/how-to-choose-browser-automation-api)

**对我们的含义**：云端那些「企业能力」我们本来也不该依赖；真正要自己补的是 **并发池化、鉴权、产物外运、TTL 与清理** 这四件事，全都落在 L5 Driver / L6 设施层，不需要改 Steel 源码。

### 1.3 License 与成熟度

- **Apache-2.0**：[LICENSE](https://github.com/steel-dev/steel-browser/blob/main/LICENSE)，可自由修改、商用、闭源分发（保留声明）。
- 项目 2024-11 起，约 8.0k stars / 1.0k forks / 316 commits；README 明确写着「**Steel is in public beta and evolving every day**」。
- 版本号仍是 0.5.x，最近 release tag 为 `v0.5.5-beta`（[tags](https://github.com/steel-dev/steel-browser/tags)）。
- 结论：**可以用，但要按「会变」的方式接**——Driver 里把 Steel 的 REST 形状收敛在一个 adapter 内，不要把它的字段泄漏到上层。

---

## 2. 官方部署方式

### 2.1 四种官方路径

| 方式 | 命令 | 说明 |
|---|---|---|
| 单镜像 Docker（**推荐**） | `docker run --rm --name steel-browser -p 127.0.0.1:3000:3000 -p 127.0.0.1:9223:9223 ghcr.io/steel-dev/steel-browser:latest` | API + UI + Chromium 在一个容器里；UI 在 `/ui`，OpenAPI 文档在 `/documentation` |
| Docker Compose（API/UI 分离） | `docker compose up` | `steel-browser-api`（3000、9223）+ `steel-browser-ui`（5173:80）；UI 只是可选前端 |
| 1-click | Railway / Render | 仓库带 `render.yaml`；不适合内网 |
| 源码 / 裸机 | `npm install && npm run dev` | 需要宿主已有 Chrome，或用 `CHROME_EXECUTABLE_PATH` 指定 |

来源：[README - Running Locally](https://github.com/steel-dev/steel-browser/blob/main/README.md#-running-locally)、[Run with Docker](https://steel.dev/docs/self-hosting/docker)

镜像相关信息：

- 三个镜像：`ghcr.io/steel-dev/steel-browser`（组合）、`steel-browser-api`（**无 UI，含 Chromium**）、`steel-browser-ui`。
- 多架构：`linux/amd64` + `linux/arm64`（[build-docker.yml](https://github.com/steel-dev/steel-browser/blob/main/.github/workflows/build-docker.yml)）；我实时查了 GHCR manifest，两个架构都在。
- 只发 `latest` 一个 tag，每次 `main` 变更重建 → **没有版本钉住能力**，生产要自己按 digest 钉。amd64 镜像压缩层合计约 **988 MB**，解压后约 2.5–3 GB。
- 基础：Node 22.23.4；`tini` 做 PID 1；容器内跑 `nginx`（9223→9222）、`dbus`、`Xvfb`（headful 时用 `DISPLAY=:10`）。

来源：[Dockerfile](https://github.com/steel-dev/steel-browser/blob/main/Dockerfile)、[api/Dockerfile](https://github.com/steel-dev/steel-browser/blob/main/api/Dockerfile)、[entrypoint.sh](https://github.com/steel-dev/steel-browser/blob/main/api/entrypoint.sh)

### 2.2 外部依赖

**没有**。不需要 Postgres / Redis / 消息队列；DuckDB 只在开启 `LOG_STORAGE_ENABLED` 时用作本地日志文件。所有状态在进程内存里（`activeSession` + `pastSessions`），容器重启即丢。

> 注：网上有第三方文章说 compose 会带 Redis/Postgres，**与仓库实际不符**，以 `docker-compose.yml` 为准（只有 api + ui 两个 service）。

### 2.3 端口与 API

| 端口 | 内容 | 鉴权 |
|---|---|---|
| 3000 | REST API `/v1/*`、UI `/ui`、OpenAPI `/documentation`、**根路径 WebSocket 直通 CDP** | 无 |
| 9223 | nginx → `127.0.0.1:9222`，Chrome 原生调试口（`/json/version`、`/devtools/browser/<id>`） | 无 |
| 5173 | 仅 compose 的 UI 容器 | 无 |

来源：[SECURITY.md](https://github.com/steel-dev/steel-browser/blob/main/SECURITY.md)、[nginx.conf](https://github.com/steel-dev/steel-browser/blob/main/api/nginx.conf)

### 2.4 配置项（只列会影响的）

完整表见 [Configuration](https://steel.dev/docs/self-hosting/configuration)，源码在 [`env.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/env.ts)：

| 变量 | 默认 | 我们的取舍 |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `3000` | 容器内保持默认，宿主侧只绑 127.0.0.1 |
| `DOMAIN` | 无（回落 `HOST:PORT`） | **必须设**，否则返回的 `websocketUrl` 是 `ws://localhost:3000/`，跨机不可用 |
| `CDP_DOMAIN` | 同 `DOMAIN` | 设成同一外部域名 |
| `USE_SSL` | `false` | 反代上 TLS 时设 `true`，让返回 `wss://` |
| `ENABLE_COMMANDS_API` | `false` | **建议开**，snapshot/click/fill 对 agent 比裸 CDP 省事 |
| `CHROME_HEADLESS` | `true` | 保持 true；headful 要 Xvfb，多花内存 |
| `DISABLE_CHROME_SANDBOX` | `false` | 但容器是 root，代码里 `getuid()===0` 会自动关 sandbox（见 §6） |
| `CHROME_ARGS` / `FILTER_CHROME_ARGS` | 空 | 可用来加白名单/禁特性，慎用 |
| `LOG_STORAGE_ENABLED` | `false` | 保持关，DuckDB 落盘对 ephemeral 容器没意义 |
| `CHROME_USER_DATA_DIR` | `/tmp/steel-chrome` | 只在 `persist` 关闭时生效 |

`KILL_TIMEOUT`、`PROXY_URL`、`ENABLE_CDP_LOGGING`、`LOG_CUSTOM_EMIT_EVENTS` 在代码里读了但**未使用**（文档也这么说）。

---

## 3. 能力面（L5 Browser Driver 视角）

### 3.1 CDP endpoint 怎么拿

`POST /v1/sessions` 的响应里有 `websocketUrl`，自托管下固定是 `ws://<DOMAIN>/`（`getBaseUrl("ws")`）。

连接方式（官方 Docker 页给了可运行示例）：

```ts
const session = await client.sessions.create();
const browser = await chromium.connectOverCDP(session.websocketUrl);
```

来源：[Run with Docker - Create a session](https://steel.dev/docs/self-hosting/docker#create-a-session)

实现细节：Fastify 的 `upgrade` 钩子先匹配自定义 handler（`/v1/sessions/cast`、recording、logs 等），**匹配不到就整体转发给 CDP**（[`browser-socket.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/plugins/browser-socket/browser-socket.ts) → `cdpService.proxyWebSocket`）。所以 Playwright `connectOverCDP("ws://host:3000/")` 可用。

另一条路：`ws://host:9223/devtools/browser/<id>`（先 `GET :9223/json/version` 拿 `webSocketDebuggerUrl`）。9223 是 nginx 到 Chrome 原生端口的裸转发，**不经过 Steel 的会话逻辑**，多标签/多 context 都能自己开——但也就绕过了它的 session 记录与文件清理。

> 待确认：`connectOverCDP` 通过根路径直连时，Steel 是否会因为「非它创建的 page」而影响 `live-details` / 录制。源码看是同一浏览器实例，理论上一致，但需要 smoke test 验证。

### 3.2 Session 生命周期 API

| 方法 | 路径 | 作用 |
|---|---|---|
| `POST` | `/v1/sessions` | 创建（会**先杀掉当前浏览器**） |
| `GET` | `/v1/sessions` | 当前 + 历史 session（内存态） |
| `GET` | `/v1/sessions/{id}` | 详情；**id 不是当前 active 时直接伪造一个 `status: "released"` 的响应** |
| `POST` | `/v1/sessions/{id}/release` | 释放 |
| `POST` | `/v1/sessions/release` | 释放（忽略 id） |
| `GET` | `/v1/sessions/{id}/context` | 导出 cookies / localStorage |
| `GET` | `/v1/sessions/{id}/live-details` | 标签页列表、URL、标题、favicon |
| `GET` | `/v1/sessions/debug` | 返回一个 HTML 直播页（iframe + WebSocket） |
| `POST` | `/v1/sessions/scrape` \| `/screenshot` \| `/pdf` | 对**当前会话**做快速动作 |

来源：[`sessions.routes.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/modules/sessions/sessions.routes.ts)

创建参数（[`sessions.schema.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/modules/sessions/sessions.schema.ts)）：

```jsonc
{
  "sessionId": "uuid",            // 可选，自定义 id
  "proxyUrl": "http://...",       // 单会话代理
  "userAgent": "...",
  "dimensions": { "width": 1280, "height": 720 },
  "blockAds": true,
  "optimizeBandwidth": { "blockImages": true, "blockMedia": true },  // 或 true
  "persist": true,                // 复用 api/user-data-dir
  "userDataDir": "...",           // 只要非空，效果等同 persist，实际路径仍是 api/user-data-dir
  "extensions": ["my-ext"],       // 必须是镜像构建时放进 api/extensions 的目录名
  "timezone": "Asia/Shanghai",
  "sessionContext": { "cookies": [...], "localStorage": {...} },
  "blockAds": true,
  "headless": true,
  "deviceConfig": { "device": "mobile" },
  "userPreferences": { ... },
  "skipFingerprintInjection": false,
  "isSelenium": false
}
```

**三个必须记住的语义**：

1. **单例**。`POST /sessions` → `sessionService.startSession` → `cdpService.startNewSession` → `shutdown` 旧浏览器 → `launch` 新浏览器。也就是说给同一个实例建第二个 session 会**无声地杀掉第一个**（第一个的后续请求会开始返回 410 / released）。
2. **没有超时**。CreateSession 的 schema 里**没有** `timeout` / `inactivityTimeout` 字段（云版有），`SessionDetails.timeout` 恒为 `0`。浏览器会一直活着，直到显式 release 或进程死。
3. **历史不持久**。`pastSessions` 是内存数组，重启即空。

来源：[`session.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/session.service.ts#L278-L312)、[`cdp.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/cdp/cdp.service.ts#L1619-L1640)、[Self-hosting 文档](https://steel.dev/docs/self-hosting/steel-browser)（"Steel Browser runs one browser, so it has one session at a time. Creating a session ends the session that is running."）

### 3.3 截图

| 入口 | 行为 |
|---|---|
| `POST /v1/screenshot` `{url?, fullPage?, delay?}` | 直接返回图片二进制（自托管），不是 JSON |
| `POST /v1/sessions/screenshot` | 对当前会话截图 |
| `POST /v1/scrape` `{url, screenshot: true}` | 截图以 **base64 字符串** 放在 `content` 里 |
| Commands `{"command":"screenshot", "target"?, "fullPage"?, "format":"png\|jpeg\|webp", "quality"?}` | 可只截某个元素，返回 base64 |

**踩坑**：官方 SDK 的 `client.screenshot()` 期待云版那种 `{url}` JSON，指向自托管会解析失败——文档明确要求「用普通 HTTP 客户端调这两个端点并保存响应体」。

来源：[Run with Docker](https://steel.dev/docs/self-hosting/docker)（"Screenshots and PDFs work differently"）、[`actions.schema.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/modules/actions/actions.schema.ts)

### 3.4 DOM 读取

三条路，按「agent 友好度」排序：

1. **Commands `snapshot`**（推荐给模型）：返回可访问性树风格的带 ref 文本，例如 `- link "Learn more" [ref=e1]`，后续用 `ref` 点击；支持 `interactive` 只挑可交互元素、`observe: {mode:"diff"}` 只回增量。
2. **`POST /v1/scrape`**：`format` 可选 `html` / `cleaned_html` / `readability` / `markdown`，附 `metadata`（title、description、og:*、jsonLd、wordCount、statusCode）和 `links`。
3. **Playwright 原生**：`page.content()` / `page.evaluate()`，最灵活，但要自己写压缩逻辑。

Commands 的读能力还包括 `get`（text/html/attr/value/...）、`is`（visible/enabled/checked/...）、`find`、`eval`、`wait`（target/text/url/load/ms/download）。

来源：[docs/COMMANDS.md](https://github.com/steel-dev/steel-browser/blob/main/docs/COMMANDS.md)、[`commands/commands.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/commands/commands.ts)

### 3.5 输入注入

Commands 覆盖得比想象中全（[`commands.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/commands/commands.ts#L67-L208)）：

`navigate` / `back` / `forward` / `reload` / `snapshot` / `click` / `hover` / `focus` / `type` / `fill` / `press` / `keyboard{down,up}` / `keydown` / `keyup` / `release` / `mouse{move,down,up,click,wheel}` / `select` / `check` / `uncheck` / `drag` / `scroll` / `upload` / `dialog` / `wait` / `get` / `is` / `find` / `eval` / `screenshot` / `pdf` / `tab`

元素定位支持：`ref`（snapshot 给的）、`role+name`、`text`、`label`、`placeholder`、`alt`、`title`、`testid`、`css`、`nth`。一次请求最多 50 条，顺序执行、遇错即停；带 `Idempotency-Key` 可安全重试。

前提：**`ENABLE_COMMANDS_API=true`**，否则这些路由根本不存在。

另外也可以完全绕开 Commands，用 Playwright 的 `page.click()` / `page.fill()` 直接打——Steel 不会拦。

### 3.6 adblock / 代理 / 扩展 / cookie

| 能力 | 支持度 | 细节 |
|---|---|---|
| adblock | **很弱** | `blockAds: true` 走的是 [`requests.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/utils/requests.ts) 里约 40 条**硬编码域名表**（doubleclick、adnxs、criteo…），不是 EasyList/uBlock 规则。拦截在请求层，能省流量但不保证去广告 |
| 代理 | 支持，单会话 | `proxyUrl` 会起一个本地 passthrough 代理进程；支持代理链；`PROXY_INTERNAL_BYPASS` 指定直连主机 |
| 扩展 | **只能构建期内置** | 扩展目录放 `api/extensions/<name>`，重新 build 镜像；session 里按名字加载。没有运行时上传 API |
| cookie | 好 | 创建时 `sessionContext.cookies` 注入；`GET /sessions/{id}/context` 导出；`persist: true` 复用整个 user-data-dir |
| localStorage | 好 | 同上，按 origin 注入 |
| 指纹 | 有限 | `fingerprint-generator` 注入，可 `skipFingerprintInjection` 关；强度不如云的 Chromium 分支 |

来源：[`cdp.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/cdp/cdp.service.ts)（`blockAds` 分支与 `isAdRequest`）、[`utils/requests.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/utils/requests.ts)、[Configuration - Extensions and profiles](https://steel.dev/docs/self-hosting/configuration#extensions-and-profiles)

### 3.7 诊断面

- UI `/ui`：实时看屏、标签页切换、历史回放（rrweb）。
- `GET /v1/sessions/debug`：单页 HTML 直播（可 iframe 嵌入）。
- 日志：`LOG_STORAGE_ENABLED=true` 落 DuckDB；`ENABLE_CDP_LOGGING` 未实现。
- 录制：`recording.maxBytes = 64 MB`。

对 Agent 来说这些是「出事时人肉排查」用的，不建议暴露给模型。

---

## 4. PVE 落地形态

### 4.1 LXC / VM / Docker 怎么选

| 形态 | 可行性 | 判断 |
|---|---|---|
| **PVE VM + Docker** | 直接可行 | **推荐**。Chrome 需要 user namespace / setuid sandbox，VM 里没有额外约束；内核、Docker、Chrome 版本都能自己控；快照/回滚干净 |
| PVE LXC（unprivileged）+ Docker | 需要 `features: nesting=1,keyctl=1`，且 AppArmor/seccomp 常挡住 Chrome sandbox；实践上多半只能 `--no-sandbox` | 只作为密度优化备选，不建议作为一期 |
| PVE LXC（privileged）+ Docker | 能跑，但容器逃逸 = 宿主失守 | 安全上不接受（Browser sandbox 是要给模型随便点网页的） |

结论：**一台 VM**。理由不是性能，而是「模型能指挥这个浏览器访问任意 URL」这件事本身要求边界清楚——VM 的边界比 LXC 清楚。

> 待确认：如果后面要在同一台机器上跑多个 Steel 实例做密度优化，LXC + privileged 能省多少内存需要实测；按现在 3 并发的量级，VM 的开销（~200 MB）可以忽略。

### 4.2 单 session 资源需求

官方文档给的唯一硬数字（[Run with Docker - Before you begin](https://steel.dev/docs/self-hosting/docker#before-you-begin)）：

> Docker 20.10.0+，**至少 4 GB 内存和 10 GB 空闲磁盘**。

官方**没有**公布 CPU 基线，也没有单 session 的 RSS 曲线；GitHub 上有人专门问「标准 session 的 CPU/内存规格是多少」（[issue #247](https://github.com/steel-dev/steel-browser/issues/247)），至今没有官方回答。仓库 `docs/TROUBLESHOOTING.md` 的「Memory Issues」只给了「降并发 / `docker stats` 观察」这种通用建议。

所以下面是我们自己的**估算（必须实测替换）**：

| 场景 | 估算 RSS | 估算 CPU |
|---|---|---|
| 容器 idle（Node + nginx + Xvfb + 空 Chromium） | 0.4–0.6 GB | < 0.1 vCPU |
| 一个普通资讯/表单页（含截图） | 1.0–1.5 GB | 0.5–1 vCPU 峰值 |
| 重 SPA（地图、在线文档、视频站） | 2–3 GB | 1–2 vCPU 峰值 |
| `POST /v1/pdf` | 同上 + 短时 CPU 尖峰 | 可能打满 1 核数秒 |

判定依据：跑的是**真实 Chromium**（不是 lightpanda 那种换引擎省内存的方案），内存账单就是 Chrome 的账单；官方把「4 GB / 10 GB」当作单实例下限，正好对应「一个中等页面 + 峰值」的量级。

**怎么实测**：起一个容器，`docker stats --no-stream` 记录 baseline → 创建 session 加载 3 类站点 → 再记录 → 循环 20 次创建/释放，看是否有单调上涨（内存泄漏）。这一步是部署验收的一部分（见 §7.4 第 5 条）。

### 4.3 多 session 并行能力与上限

**结论：单个 Steel 实例不能并行，只能堆实例。**

- 代码层面：`activeSession` 是单例，`startNewSession` 会先 `shutdown()` 旧浏览器。
- 官方文档：「Steel Browser runs one browser, so it has one session at a time. Creating a session ends the session that is running.」
- 官方 issue [#144](https://github.com/steel-dev/steel-browser/issues/144)（Cluster support / session affinity）里维护者回复：**云版有自研实现，开源版没有**，欢迎社区贡献。也就是说**官方不提供任何多节点路由或会话亲和**。

所以我们的水平扩展单位是「**容器 = 1 并发**」：

```
Driver 实例池
 ├─ steel-01:3101  (1 并发)
 ├─ steel-02:3102  (1 并发)
 └─ steel-03:3103  (1 并发)
```

Driver 维护 `instance → session` 的占用表，分配时挑空闲实例，并把 `websocketUrl` 固定到这个实例。因为 API 返回的 `websocketUrl` 是**该实例自己**的 `DOMAIN`，只要每个实例的 `DOMAIN` 不同（或 Driver 直接用实例地址覆盖），就不会串。

经验上限（按 §4.2 估算）：

| 机器规格 | 普通网页 | 重 SPA |
|---|---|---|
| 4 vCPU / 8 GB | 3 实例（留 2 GB 给系统） | 2 实例 |
| 8 vCPU / 16 GB | 6 实例 | 4–5 实例 |
| 16 vCPU / 32 GB | 12+ 实例 | 8–10 |

不要按「4 GB × N」算——4 GB 是下限不是稳态。真按 4 GB/实例排，8 GB 机器只能放 1 个，太保守；按 2 GB/实例排 3 个，再用 `docker stats` 和 OOM 记录去校准。

**另一个方向**（待评估，暂不推荐）：直接用 9223 的 raw CDP，在一个 Chrome 里开多个 `BrowserContext`。技术上可行，但绕过了 Steel 的 session / 文件 / 录像逻辑，等于自己写一层 driver，失去选 Steel 的意义。列为 Phase 2 的备选。

### 4.4 session 起停速度

代码事实：

- `POST /v1/sessions` → `shutdown()` 旧浏览器（`browser.close()` + `process().kill()`）→ `launch()` 新浏览器，`LAUNCH_TIMEOUT_MS = 60_000`。
- `POST /release` → `endSession()` → `shutdown()` → 清空 `/files` → 重置为 idle。
- `startSession` 里还有一次 `timezoneFetcher.getTimezone()`（默认请求 `https://ipinfo.io/json`）——**如果机器不能出网，这里会等到超时**，是一个隐藏的启动延迟源。

估算：

| 操作 | 估算 | 依据 |
|---|---|---|
| create（冷启 Chrome，headless） | 1–3 s | Chromium headless 冷启典型值；官方云端全链路基准 894 ms（含 create→connect→navigate→release），本地无网络跳但仍是真进程 |
| release | 0.3–1 s | close + kill + 清目录 |
| 首次 create 后首次 `goto` | 额外 0.5–2 s | 冷缓存 |

结论：**按需拉起临时会话完全可行**（秒级），但不适合「每个动作建一个会话」那种毫秒级用法。建议 Driver 的粒度是「一个任务 = 一个 session」，任务内复用。

> 待确认：上面是估算，必须在 PVE 上用 smoke test 实测 create→ready 的 P50/P95，并把 `DEFAULT_TIMEZONE` 设死以避免 ipinfo 超时。

---

## 5. 文件进出

### 5.1 机制

浏览器下载走 CDP 的 `Browser.setDownloadBehavior`，落盘目录就是 FileService 的 base path：

```ts
// cdp.service.ts:1330
const downloadPath = FileService.getInstance().getBaseFilesPath();
await cdpSession.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath });
```

`baseFilesPath` 在 `NODE_ENV=production` 下是 **`/files`**（开发模式是 `tmpdir()/files`）。Dockerfile 里 `RUN mkdir -p /files`。

来源：[`cdp.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/cdp/cdp.service.ts#L1326-L1342)、[`file.service.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/file.service.ts#L40-L46)

对外 API（[`files.routes.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/modules/files/files.routes.ts)）：

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/v1/sessions/{id}/files` | multipart 上传，`file` 字段可以是二进制或 URL；可选 `path` |
| `GET` | `/v1/sessions/{id}/files` | 列目录 |
| `GET` | `/v1/sessions/{id}/files/{path}` | 下载单文件 |
| `HEAD` | 同上 | 探测存在与大小 |
| `GET` | `/v1/sessions/{id}/files.zip` | **打包下载全部** |
| `DELETE` | `/v1/sessions/{id}/files[/{path}]` | 删除 |

单 session 文件上限 `maxSizePerSession = 100 MB`（[`index.ts`](https://github.com/steel-dev/steel-browser/blob/main/api/src/index.ts#L30-L36)）。

### 5.2 致命细节：文件会被清空

`FileService.cleanupFiles()` 会 `rm -rf` 整个 `/files` 内容，调用点有三处：

1. **每次启动新浏览器之前**（`cdp.service.ts` 的 `launchInternal`，「Cleaning up files before browser launch」）；
2. `shutdown()` 里（包括 release / 崩溃恢复）；
3. 手动 `DELETE /v1/sessions/{id}/files`。

来源：[`file.service.ts#L291-L341`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/file.service.ts#L291-L341)、[`cdp.service.ts#L946-L952`](https://github.com/steel-dev/steel-browser/blob/main/api/src/services/cdp/cdp.service.ts#L946-L952)

推论：

- **挂载宿主卷不能保住产物**——卷还在，内容被删了。
- **必须在 session 存活期内取件**，且必须在「下一次 `POST /sessions`」之前取完。
- 取件动作要放在 Driver 的 `finally` 里，且顺序是 **先取件 → 再 release**，不能反过来。

### 5.3 对接 Artifact Store 的做法

推荐流程（L5 Driver 内置）：

```
任务开始 → POST /sessions（实例 N）
   ↓
agent 操作，可能触发下载
   ↓
（可选）commands {"command":"wait","download":true} 确认下载完成
   ↓
GET /v1/sessions/{N}/files           → 拿到清单（name/size/mtime）
   ↓
GET /v1/sessions/{N}/files.zip       → 一次性拉走（比逐个 GET 少往返）
   ↓
写入 Artifact Store（带 sessionId / taskId / 来源 URL 元数据）
   ↓
POST /v1/sessions/{N}/release
```

注意点：

- `files.zip` 是**预构建缓存**（chokidar 监听 + 500 ms debounce），刚下载完立刻拉可能拿到旧的；`getPrebuiltArchivePath()` 会等 `archiveDirty` 清掉，但要实测这个等待是否覆盖「下载完成瞬间」。**更稳的做法是逐个 `GET /files/{path}`。**
- 上传方向也可以用同一套：Driver 把用户附件 `POST` 进 session，再让页面选择文件（commands 的 `upload` 命令直接接受文件路径）。
- 文件直接落在 `/files` 根下（`downloadPath` 就是它），Steel 不做去重或改名；同名文件是覆盖还是 Chrome 自动加 `(1)` 后缀**待确认**。Artifact 侧要自己生成唯一 key，不要依赖浏览器给的文件名。

---

## 6. 安全边界

### 6.1 没有任何鉴权

- 代码里搜不到任何 auth middleware / API key 校验（只有 passthrough proxy 的 header 白名单）。
- `SECURITY.md` 原文：「It does not implement its own authentication. Anyone who can reach the API can make the browser send network requests and read the responses.」
- 官方 issue [#235](https://github.com/steel-dev/steel-browser/issues/235)（Selfhosted API Key Auth）从 2025-12 讨论到现在，**尚未合并**；讨论里倾向的方案是 `STEEL_API_KEY` + `Authorization: Bearer`，WS 走握手校验。

### 6.2 暴露面

| 端口 | 能力 | 危险等级 |
|---|---|---|
| 3000 | 建/杀 session、任意导航、读 DOM、截图、上传下载文件、**根路径 WS = 完整 CDP** | 极高 |
| 9223 | raw CDP → 可直接 `Page.navigate`、`Runtime.evaluate`、读所有请求响应 | 极高 |
| 5173 | UI，会代理 `/api/` 与 `/ws/` | 高 |

**没有人会只攻击 REST 而不碰 CDP**：CDP 能做的事包括读所有 cookie（`Network.getCookies`）、注入脚本、伪造下载。SECURITY.md 自己也写了「能连上 CDP 的人几乎等同控制整个浏览器」。

更实际的风险是 **SSRF**：浏览器在容器里，容器在 LAN 里。模型（或被注入的页面）让浏览器访问 `http://192.168.x.x:8006/`（PVE 管理口）、`http://169.254.169.254/`（云元数据）、内网其它服务，然后把响应读回来。Steel 没有任何 URL 白名单。

### 6.3 Chromium sandbox 实际上是关的

这是最容易被忽略的一条：

```ts
// cdp.service.ts:1123
const shouldDisableSandbox =
  env.DISABLE_CHROME_SANDBOX ||
  (typeof process.getuid === "function" && process.getuid() === 0);
```

官方 Dockerfile **没有 `USER` 指令**（我确认过），容器以 root 运行 → `getuid() === 0` → 自动追加：

```
--no-sandbox --disable-setuid-sandbox --no-zygote
```

也就是说：**官方镜像开箱即用时，Chromium 的渲染进程沙箱是关闭的**。官方文档也承认这一点（`DISABLE_CHROME_SANDBOX` 的说明：「The server also does this when it runs as root」）。

雪上加霜的两条启动参数：

- `--disable-features=...site-per-process...`：**关掉了站点隔离**，所有站点共享渲染进程。省内存，但意味着一个恶意页面的渲染进程可以碰到另一个站点的数据（Spectre 类侧信道）。
- `--remote-allow-origins=*`：任何 Origin 都能连 CDP。

所以：**不要指望 Chromium 的进程沙箱，要把容器当沙箱边界**。补偿措施是容器隔离 + 网络策略 + 只读根文件系统（可行但需实测）+ 不挂 docker.sock + 不给 `CAP_SYS_ADMIN`。

> 待确认：能否在官方镜像里用 `user: "1000:1000"` 跑起来并保住 sandbox。理论上需要 `/app`、`/files`、`/tmp`、`/app/api/user-data-dir` 可写，且 chrome-sandbox 需要 setuid root（Debian 的 `chromium` 包用 userns 方案，需要 `kernel.unprivileged_userns_clone=1`）。**不建议一期做**，成本高、收益不确定，先用网络隔离兜。

### 6.4 session 数据隔离

- 同一时刻只有一个 session，所以**不存在「并发 session 互相看见」的问题**——但存在「**上一个任务的 cookie 被下一个任务继承**」的问题。
- `persist: true` 会复用 `api/user-data-dir`，登录态跨 session 保留。这对「保持登录」是特性，对多租户/多任务是**串号**。
- 默认（不 persist）用 `CHROME_USER_DATA_DIR`，默认 `/tmp/steel-chrome`。注意这个目录**不会**在 release 时清空（只有 `/files` 会被清），所以临时 profile 也会跨 session 残留。要干净就得每次换目录或清 `/tmp`。
- 扩展只能构建期内置 → 模型无法运行时加载扩展，这是好事。

### 6.5 局域网暴露给 Agent 使用的风险评估

**不能裸奔。** 最低要求四条：

1. **不直接暴露 3000/9223 到 LAN**：容器端口绑 `127.0.0.1`，只让同机的反向代理对外。
2. **前置鉴权**：Caddy/nginx 做 bearer token（REST 与 WS 都要）。Playwright/Puppeteer 的 `connectOverCDP` 支持传 header，可以覆盖 WS 方向。
3. **出站管控**：容器放独立 bridge 网络 + iptables/nftables 只允许出公网 80/443，**显式拒绝** RFC1918（除必要目标）、`169.254.169.254`、PVE 管理网段、SSH 端口。
4. **不共享宿主机命名空间**：不要 `--network host`、不要挂 `docker.sock`、不要挂宿主 `/`。

风险 residual：即使做了以上，模型仍可访问公网任意站点，可能被诱导下载恶意文件或提交表单。缓解是「Artifact 出去前扫描 + 敏感动作人工确认」，这属于 L2/L3 的策略层，不是 Steel 能解决的。

---

## 7. 给我们的 PVE 部署方案草案

### 7.1 形态

```
PVE (x86_64)
└── VM: orbit-browser        Debian 13, 4 vCPU / 8 GB / 40 GB
    ├── docker.service
    ├── caddy (:8443, TLS + bearer)      ← 唯一对外入口
    │     ├── steel-01.orbit.lan → 127.0.0.1:3101
    │     ├── steel-02.orbit.lan → 127.0.0.1:3102
    │     └── steel-03.orbit.lan → 127.0.0.1:3103
    ├── steel-01/02/03  (ghcr.io/steel-dev/steel-browser-api:<digest>)
    └── 出站策略：只放行 80/443，拒绝 RFC1918 / 169.254.169.254 / PVE 网段
```

为什么是「每实例一个子域名」而不是「一个域名 + 路径路由」：`websocketUrl` 只有 host，没有路径前缀；三个实例必须靠 Host 区分，否则 Driver 拿到的是别人的地址。也可以让 Driver 无视 `websocketUrl` 直接用 `ws://10.x.x.x:310x/`，但那样就要自己保证链路鉴权，不如统一走 Caddy。

一期可以先上 **1 个实例**（`steel-01`）跑通全链路，再加到 3 个——Steel 的池化逻辑在 Driver 侧，加实例只是加 compose service。

### 7.2 资源预算（按 3 并发）

| 项 | 单实例 | 3 实例合计 | 说明 |
|---|---|---|---|
| vCPU | 1–2 | **4** | 截图/PDF 会短时打满 1 核 |
| RAM（普通网页） | 1.0–1.5 GB | **4.5 GB** | 加系统 1.5 GB → 6 GB，取 8 GB 有余量 |
| RAM（重 SPA） | 2–3 GB | 9 GB | **8 GB 不够**，这类任务要限流或换 16 GB 机型 |
| 磁盘 | 镜像 ~3 GB（共享层）+ 2 GB 工作区 | **40 GB** | 给日志、临时下载、镜像版本回滚留空间 |
| 网络 | 出站 80/443 | — | 视频类站点带宽可能成为瓶颈 |

**建议起步：4 vCPU / 8 GB / 40 GB**，用 `docker stats` 跑一周再决定是否升 16 GB。给每个容器设 `mem_limit: 2g`（普通场景）或 `3g`（重站），防止单个实例 OOM 拖垮整机。

### 7.3 compose 草案

```yaml
# /opt/orbit-steel/compose.yaml
name: orbit-steel

x-steel: &steel
  image: ghcr.io/steel-dev/steel-browser-api:latest   # 生产请钉 digest
  restart: unless-stopped
  init: true
  # 官方镜像以 root 运行，Chrome 会自动 --no-sandbox；安全靠容器与网络边界
  environment:
    NODE_ENV: production
    ENABLE_COMMANDS_API: "true"
    CHROME_HEADLESS: "true"
    DEFAULT_TIMEZONE: Asia/Shanghai      # 避免 ipinfo 出网超时拖慢启动
    LOG_STORAGE_ENABLED: "false"
    # 每个实例的对外域名不同，websocketUrl 才指向自己
    DOMAIN: steel-01.orbit.lan:8443
    CDP_DOMAIN: steel-01.orbit.lan:8443
    USE_SSL: "true"
  ports:
    - "127.0.0.1:3101:3000"              # 只给本机 Caddy；9223 不发布
  mem_limit: 2g
  memswap_limit: 2g
  shm_size: 256m                          # 已带 --disable-dev-shm-usage，仅兜底
  security_opt:
    - no-new-privileges:true
  logging:
    driver: json-file
    options: { max-size: "20m", max-file: "3" }
  healthcheck:
    test: ["CMD", "curl", "-fsS", "http://localhost:3000/v1/health"]
    interval: 15s
    timeout: 5s
    retries: 4
    start_period: 40s
  volumes:
    - ./data/steel-01/files:/files        # 仅作排障；内容会在 release 时被清空

services:
  steel-01:
    <<: *steel
  steel-02:
    <<: *steel
    environment:
      NODE_ENV: production
      ENABLE_COMMANDS_API: "true"
      CHROME_HEADLESS: "true"
      DEFAULT_TIMEZONE: Asia/Shanghai
      LOG_STORAGE_ENABLED: "false"
      DOMAIN: steel-02.orbit.lan:8443
      CDP_DOMAIN: steel-02.orbit.lan:8443
      USE_SSL: "true"
    ports: ["127.0.0.1:3102:3000"]
    volumes: ["./data/steel-02/files:/files"]
  steel-03:
    <<: *steel
    environment:
      NODE_ENV: production
      ENABLE_COMMANDS_API: "true"
      CHROME_HEADLESS: "true"
      DEFAULT_TIMEZONE: Asia/Shanghai
      LOG_STORAGE_ENABLED: "false"
      DOMAIN: steel-03.orbit.lan:8443
      CDP_DOMAIN: steel-03.orbit.lan:8443
      USE_SSL: "true"
    ports: ["127.0.0.1:3103:3000"]
    volumes: ["./data/steel-03/files:/files"]
```

> `x-steel` 里用 YAML merge 后子 service 的 `environment`/`ports`/`volumes` 会整体覆盖而不是合并，所以每段都写全——这是 compose 的行为，不是笔误。实际落地建议用脚本渲染，避免手抄三份。

Caddy 片段（鉴权 + WS 直通）：

```caddyfile
(steel_auth) {
    @noauth {
        not header Authorization "Bearer {$STEEL_TOKEN}"
    }
    respond @noauth "unauthorized" 401
    reverse_proxy {args.0} {
        # WebSocket 由 reverse_proxy 默认透传
        flush_interval -1
    }
}

steel-01.orbit.lan:8443 {
    import steel_auth 127.0.0.1:3101
}
# steel-02 / steel-03 同理
```

注意：`connectOverCDP` 传 header 的写法各客户端不同，Playwright 用 `headers` 选项（`chromium.connectOverCDP(url, { headers })`），需要在 smoke test 里确认 Caddy 的 401 不会破坏 WS upgrade。

> 待确认：Caddy 对「根路径 WS」+ bearer 的组合是否需要额外 `@ws` matcher；以及 Playwright 的 `connectOverCDP` 是否真的把自定义 header 带到 upgrade 请求上（文档写得比较模糊）。备选方案是 Driver 直连 `ws://10.x.x.x:310x/`，把 WS 放在受信内网、REST 走 Caddy。

### 7.4 Smoke test 清单（5 条，可脚本化）

| # | 验证点 | 命令/断言 |
|---|---|---|
| 1 | 三实例健康 | `for p in 3101 3102 3103; do curl -fsS http://127.0.0.1:$p/v1/health \| jq -e '.status=="ok"'; done` |
| 2 | 会话生命周期 + 串行语义 + 起停耗时 | 对 steel-01：`POST /v1/sessions` 记 t0 → `GET /v1/sessions/{id}` 断言 `status=="live"` → 再 `POST /v1/sessions` 断言第一个 `GET` 变成 `released` → `POST /release`。输出 create P50/P95（跑 10 次） |
| 3 | CDP 可驱动 + 截图可用 | `chromium.connectOverCDP(session.websocketUrl)` → `goto https://example.com` → `title === "Example Domain"` → `screenshot()` 断言 PNG magic `89 50 4E 47` 且宽高 = 请求的 dimensions |
| 4 | 文件进出 + 清理语义 | 上传 1 个 1 MB 文件 → `GET /files` 能看到 → `GET /files.zip` 解压后 sha256 一致 → `POST /release` → 再 `GET /files` 为空（证明 §5.2 的清理行为） |
| 5 | 鉴权与网络边界 | 不带 token 打 `https://steel-01.orbit.lan:8443/v1/sessions` 断言 401；从 Agent 子网 `nc -z <vm-ip> 3101` 断言不通；容器内 `curl -m 3 http://169.254.169.254/` 断言超时；`docker stats` 记录三实例稳态 RSS |

第 5 条同时产出 §4.2 需要的实测数据，建议固化成 `scripts/smoke-steel.sh` + 一个 Node 脚本，纳入 L6 验收。

### 7.5 待确认清单

按影响排序：

1. **单 session 实测 RSS 与起停延迟**（决定 3 并发要不要 16 GB，以及「按需拉起」的粒度）。
2. **多标签并发性能**：issue #247 报告「2-3 个标签同时加载就频繁超时」，维护者没回。我们的任务如果要多标签并行，需要先复现。
3. **Caddy + WS + bearer 的兼容性**（见 §7.3 末尾）。
4. **`files.zip` 的时效性**：下载完成后立刻拉取是否可能拿到旧包（预构建缓存 + 500 ms debounce）。
5. **`connectOverCDP` 走根路径时，Steel 的 live-details / 录制是否一致**（Recording 插件挂在它自己创建的 page 上）。
6. **能否以非 root 运行并保住 Chromium sandbox**（长期项，一期不做）。
7. **官方是否会补鉴权与多会话**：issue #235 在讨论、#144 明确不做。若上游补齐，我们的 Caddy + 池化可以简化，但不是必须。

---

## 附录 A：关键源码位置

| 关注点 | 文件 | 行 |
|---|---|---|
| 单例 session / start / end | `api/src/services/session.service.ts` | `startSession` L120-276、`endSession` L278-312 |
| 浏览器启动参数 / sandbox 判定 | `api/src/services/cdp/cdp.service.ts` | L1123-1160、L1177-1213 |
| 下载目录 | 同上 | L1326-1342 |
| 文件清理 | `api/src/services/file.service.ts` | L291-341；调用点 `cdp.service.ts` L946-952、L703、L726 |
| REST 路由 | `api/src/routes.ts`、`api/src/modules/*/*.routes.ts` | — |
| Commands 白名单 | `api/src/services/commands/commands.ts` | L67-208 |
| 环境变量 | `api/src/env.ts` | 全文 |
| CDP WS 代理 | `api/src/plugins/browser-socket/browser-socket.ts` | L48-105 |
| 广告域名表 | `api/src/utils/requests.ts` | L1-87 |

## 附录 B：参考来源

- 仓库：<https://github.com/steel-dev/steel-browser>
- README：<https://github.com/steel-dev/steel-browser/blob/main/README.md>
- SECURITY：<https://github.com/steel-dev/steel-browser/blob/main/SECURITY.md>
- 自托管总览：<https://steel.dev/docs/self-hosting/steel-browser>
- Docker 部署：<https://steel.dev/docs/self-hosting/docker>
- 配置项：<https://steel.dev/docs/self-hosting/configuration>
- API 约定：<https://steel.dev/docs/reference/api>
- 自托管博客：<https://steel.dev/blog/self-hosting-steel-browser>
- 选型对比博客：<https://steel.dev/blog/how-to-choose-browser-automation-api>
- issue #144（集群/亲和）：<https://github.com/steel-dev/steel-browser/issues/144>
- issue #235（自托管鉴权）：<https://github.com/steel-dev/steel-browser/issues/235>
- issue #247（多标签性能）：<https://github.com/steel-dev/steel-browser/issues/247>
