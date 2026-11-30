# Steel Browser sandbox（Browser / L6）

运行在 pve1 上的浏览器沙箱：一台 Ubuntu 24.04 VM（`orbit-steel`，VMID 130）+ Docker，
里面只有 **一个** `steel-browser-api` 容器和一个 Caddy 反代。Steel 本身没有鉴权，
所有对外流量必须经过 Caddy 的 bearer token 检查。

```
Mac/backend ──http/ws :8443──> Caddy（校验 Bearer）──> steel:3000（仅 compose 网络 + 127.0.0.1:3101）
```

- 对外地址：`http://192.168.211.240:8443`
- VM 规格：2 vCPU / 3584 MiB / 20 GiB（pve1 资源红线，不要再加）
- 当前只跑 1 个 Steel 实例；**一个实例同时只能有 1 个 session**

## 文件

| 文件 | 作用 |
|---|---|
| `provision.sh` | 从零重建 VM：下载 Ubuntu cloud image、`qm create/importdisk`、cloud-init 装 Docker 并起栈。在 Mac 上执行。 |
| `docker-compose.yml` | `steel` + `caddy`，镜像均按 digest 钉住，Steel 只绑 `127.0.0.1:3101` |
| `Caddyfile` | `:8443` 上校验 `Authorization: Bearer $STEEL_TOKEN`，未通过一律 401（REST、`/documentation`、根路径 CDP WebSocket 都是） |
| `smoke.sh` | 端到端验收：401、建会话、导航、eval、点击、截图、/files、release、端口隔离、内存 |

重建：

```sh
cd sandbox/steel
./provision.sh                 # 创建；若 VMID 已存在会拒绝
./provision.sh destroy         # 只删 orbit-steel（会核对 VM 名）
STEEL_TOKEN=<旧 token> ./provision.sh   # 重建时沿用旧 token
```

`provision.sh` 依赖本机 `lab_pve` SSH 别名和 `~/.ssh/id_rsa.pub`（或 `SSH_PUBKEY`），
VM 内用户为 `orbit`（NOPASSWD sudo），可直接 `ssh orbit@192.168.211.240`
（`orbit-steel` 这个名字没有 DNS 记录，按 IP 连）。

## 鉴权与密钥

- Token 在 VM 的 `/opt/orbit-steel/.env`（root 0600，git 不跟踪）。读取：
  `ssh orbit@192.168.211.240 'sudo sed -n s/^STEEL_TOKEN=//p /opt/orbit-steel/.env'`
- 后端接入时写入 `backend/.env`（git-ignored）：
  ```
  STEEL_API_BASE=http://192.168.211.240:8443
  STEEL_API_TOKEN=<token>
  ```
- **不要把 token 写进任何被 git 跟踪的文件**（包括本 README、`ui.config.toml`、compose）。
- `provision.sh` 重建时默认生成新 token；需要保持旧 token 时显式传 `STEEL_TOKEN=...`。
- 当前是 HTTP（内网），没有 TLS。若以后跨网访问，在 Caddy 上加 TLS 并把 `USE_SSL` 改为 `true`，
  否则 Steel 返回的 `websocketUrl` 仍是 `ws://`。

## 接入要点

### REST base

```
http://192.168.211.240:8443/v1
Authorization: Bearer <token>
```

健康检查 `GET /v1/sessions`（200 即可用；`/v1/health` 在还没有浏览器时返回 503）。
OpenAPI 文档在 `/documentation`，同样需要 token。

### CDP endpoint

`POST /v1/sessions` 返回的 `websocketUrl` 就是 `ws://192.168.211.240:8443/`（由 `DOMAIN` 决定）。
Playwright/Puppeteer 连接时把 Authorization header 带上：

```ts
const browser = await chromium.connectOverCDP(session.websocketUrl, {
  headers: { Authorization: `Bearer ${token}` },
});
```

Caddy 对 WebSocket upgrade 同样做 header 校验，未带 token 的 upgrade 返回 401。

### session 生命周期

- `POST /v1/sessions` 创建；**同一实例再创建会杀掉上一个 session**，旧请求开始返回 410。
- 没有空闲超时；必须显式 `POST /v1/sessions/{id}/release`。
- 一个实例 = 一个并发。要 2–3 并发就再加 `steel-02/03` 容器（每个容器独立 `DOMAIN` 端口），
  由 Driver 做实例池；不要指望单容器并行。
- 建议 Driver 粒度：一个任务一个 session，任务内复用。

### Commands API

已通过 `ENABLE_COMMANDS_API=true` 开启：

```
POST /v1/sessions/{id}/commands
{"commands":[{"command":"navigate","url":"https://example.com"}]}
```

`click` 用 `target: {"css": "a"}` 或 `{"text": "..."}`；`eval` 用 `script` 字段；
`snapshot` 返回带 ref 的可访问性树，适合给模型。一次最多 50 条，顺序执行、遇错即停。

### /files（重要）

- 浏览器的下载落盘在容器内 `/files`，API 是 `GET/POST/DELETE /v1/sessions/{id}/files`。
- **release 会清空 `/files`**（实测 release 后容器内目录为空，列表返回 `{"data":[]}`）。
- **新建 session 不会可靠清空 `/files`**：实测在未 release 的情况下直接 `POST /v1/sessions`，
  上一个 session 的文件仍留在列表里。不要依赖「换 session」做文件隔离。
- 取件顺序必须是：**先 `GET /v1/sessions/{id}/files` + 下载 → 再 release**。
- 上传时用 multipart 的 `path` 字段指定文件名（只给 `file` 会得到 UUID 文件名）。
- `GET /v1/sessions/{id}/files.zip` 有 500 ms 预构建缓存，刚下载完可能拿到旧包；稳妥起见逐个下载。
- 文件上限 100 MB/session；下载文件名不可信，进 Artifact Store 时自己生成 key。

## Smoke test 结果

`./smoke.sh` 全部 22 项通过；关键数据：

| 项 | 结果 |
|---|---|
| 无 token REST / `/documentation` / CDP WS upgrade | 全部 `401` |
| 带 token WS upgrade | `101 Switching Protocols` |
| 有 token 建会话 | 成功，返回 `websocketUrl = ws://192.168.211.240:8443/` |
| 导航 + eval 标题 | `Example Domain` |
| 点击首个链接 | 跳到 `https://www.iana.org/help/example-domains` |
| 截图 | JPEG 1280×632（视口高 632，窗口 720），150 KB |

> **2026-11-30 PoC 实测补正**（详见 `docs/research/l5-browser-driver-poc.md`）：create
> 不传 dimensions 时默认视口为 **1920×1080**（本表 1280×720 是 smoke 显式传参的结果）；
> UA 不稳定（Chrome/142~145 混跳）。Commands 文件端点 nuance：`GET /files/{name}` 的
> 路径**不带 `/files` 前缀**（列表项 `path` 字段带，直接拼接会 500）；missing 文件返回
> **500 而非 404**；同名文件二次上传/下载为**覆盖**。`/v1/sessions` 列表是全局记账
> （含大量 `released` 历史行与至多一个 `idle` 幽灵行——幽灵行对 commands 回 410
> `session_ended`，**410 才是会话活跃的权威判定**）。smoke 时未复现 scrape 与
> commands 的 409 互斥，实际以 commands 运行期实测为准。
| `/files` 上传→列表→下载 | sha256 一致 |
| release 后 `/files` | `{"data":[]}`，容器内目录已清空 |
| 直连 `192.168.211.240:3101` | 不可达，只有 8443 对外 |
| 重启 VM | 30 秒内 Caddy + Steel 自动恢复（容器 `restart: unless-stopped`） |

`docker stats`（`mem_limit 2g`，容器重启后单独测量）：

| 状态 | Steel 容器内存 |
|---|---|
| idle（无 session） | 330 MiB |
| 单页加载（example.com + 截图，静置 10s） | 342 MiB |
| 连续 5 次 create→导航→release | 峰值 427 MiB，release 10s 后回到 372 MiB |

轻页面非常省；重 SPA（地图、在线文档）官方建议按 2–3 GB 预留，当前 2g 上限会 OOM。
多轮 session 后常驻内存会略高（曾见 idle ~700 MiB），需要干净基线时重启 steel 容器即可。

## 已知风险与限制

- **Chromium sandbox 实际关闭**：官方镜像以 root 运行，Steel 检测到 uid 0 会自动加
  `--no-sandbox --no-zygote`，并且关闭 site isolation。安全边界只能靠 VM + 容器 + 网络。
- **SSRF**：模型能让浏览器访问任意内网地址（PVE 管理口、`169.254.169.254`、其它 guest）。
  Steel 没有 URL 白名单。开发期暂时接受，接入前应在 VM 出口做网段封禁。
- **单实例单 session**：并发必须靠多容器；当前 3.5 GiB VM 只适合跑 1 个。
- **资源上限**：容器 `mem_limit: 2g`，重 SPA 可能 OOM；单页实测见上表。
- **镜像源**：Steel 只发 `latest`，compose 已按 digest 钉住；Caddy 从 daocloud 镜像拉取（Docker Hub 在 pve1 不可达），也已按 digest 钉住。
- **无 TLS**：仅限内网；`backend/.env` 里的 token 以明文 HTTP 传输。
- **Caddy 的 token 放在进程环境变量**：同 host 的 root 可读，和 Steel 无鉴权相比不构成额外风险。

## 官方能力边界（与云版差异）

开源版没有：API key 鉴权、多 session、CAPTCHA、代理池、Profiles/Credentials API、托管 MCP。
截图/PDF 直接返回二进制（不是云版的 `{url}` JSON），官方 SDK 的 `screenshot()` 不兼容，
用普通 HTTP 客户端接收响应体。详细调研见 [`docs/research/l6-steel.md`](../../docs/research/l6-steel.md)。
