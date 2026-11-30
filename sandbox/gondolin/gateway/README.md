# Orbit Gondolin Gateway（L5 Computer Driver · M1）

CT123（orbit-gondolin）内常驻的 HTTP/JSON 网关，把 Gondolin micro-VM 封装成
「会话」：每个会话一个 workspace 目录 + 一台按需懒建的 VM，空闲后 checkpoint
驱逐，全程受并发红线约束。M1 交付网关本体；M2 已交付 backend 集成与
`computer_*` 模型工具（见 `backend/src/computer/`）。

- 运行形态：systemd 服务 `orbit-gateway.service`，专用非 root 用户
  `orbit-gw`（kvm 组），监听 `0.0.0.0:8871`（LAN 内直连）
- 代码：纯 ESM Node，零构建步，唯一依赖是 CT 内全局安装的
  `@earendil-works/gondolin@0.14.0`（经 `node_modules` 符号链接解析）
- 状态：2026-11-30 部署并通过 smoke（见 §7）

## 1. 架构与硬约束（来自 PoC 实测，全部成立）

```
Mac backend (M2) ──HTTP/JSON──▶ 本网关(CT123, systemd) ──进程内 SDK──▶ gondolin-krun-runner ──▶ micro-VM
                                     │
                                     └─ 直接读写 /srv/orbit-gondolin/sessions/<id>/workspace
                                        （fs 端点不经过 VM，VM 不在线也能用）
```

0.14.0 krun 拓扑是 controller → runner 直连（无 gondolind）；1 runner = 1 VM。
由此推出来的硬约束（违反即出事）：

| # | 约束 | 网关对策 |
| --- | --- | --- |
| 1 | SIGKILL 控制器会孤儿化 runner（PoC A7） | systemd `KillMode=control-group`，runner 与网关同 cgroup 连坐回收 |
| 2 | `resume()` 不自动重挂 vfs.mounts（PoC B） | 每次 resume 显式传 `{ vfs: { mounts: { "/workspace": … } } }` |
| 3 | guest `/root` 是 tmpfs，不进 checkpoint | 会话工作目录一律挂 guest `/workspace` |
| 4 | `checkpoint()` 自动 close VM；resume 仅 ~18ms | TTL 驱逐走 checkpoint，环境近零成本恢复 |
| 5 | exec 无内建超时；流必须 drain（256KiB 背压窗） | deadline → AbortSignal；abort 后用**独立 kill exec**（不复用已 abort 的会话队列）向 guest 发送 SIGKILL，杀掉记录的进程及其全部子孙（/proc 树遍历）；确认杀掉则保留 VM，确认不了则整 VM close |
| 6 | 白名单永不为空（#213 默认 allow-all） | `createHttpHooks({ allowedHosts })` 启动期强制非空，默认白名单见 unit 文件 |
| 7 | CT 3GiB 红线 | 并发活 VM 信号量硬上限 2，超限返回 409 `sandbox_capacity`（不做 LRU，不调 CT 配额） |
| 8 | vm.fs 读写 rootfs/tmpfs 会挂起（#179） | 文件操作全部走 host 侧挂载目录，不经 VM |

## 2. HTTP 契约

错误统一为 `{ "error": { "code", "message" } }`。常用错误码：
`invalid_request`/`invalid_json`(400)、`session_not_found`(404)、
`sandbox_capacity`(409，可恢复)、`not_found`(404)、`payload_too_large`(413)、
`internal_error`(500)。sessionId 必须匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`。

| 端点 | 语义 |
| --- | --- |
| `POST /ensure` `{sessionId, ttlMs?}` | 幂等；把会话登记为已知（建 workspace 目录 + meta.json）。**不建 VM**（VM 懒建）。`ttlMs` 可按会话覆盖空闲 TTL（默认 30min） |
| `POST /exec` `{sessionId, command, cwd?, env?, timeoutMs?}` | 在会话 VM 内执行；响应为 NDJSON 流：`{"type":"stdout"|"stderr","text"}` 帧若干 + 终帧 `{"type":"exit", exitCode, signal, aborted, durationMs, error?, hardClosed?}`。客户端断连或超时 → 独立 kill exec 杀掉 guest 进程树，确认死亡则保留 VM，确认不了才整 VM 关闭（`hardClosed:true`）。`timeoutMs`（1000..600000，默认 600000）超时同样处理；跨 chunk 的 utf-8 序列由 StringDecoder 拼接，exec 保证 utf-8 文本正确，二进制请走 fs 端点。首次 exec 会自动建 VM（有 checkpoint 则 resume，否则冷建） |
| `POST /fs/read` `{sessionId, path, offset?, length?}` | host 侧直读 workspace；响应原始字节（`application/octet-stream`，`x-orbit-file-size` 为全文件大小），二进制安全、支持 range。单次响应上限 64MiB：无 `length` 且剩余超过上限时返回 413 `file_too_large`（用 `offset`/`length` 分段读），显式 `length` 超上限同样 413 |
| `POST /fs/write?session=…&path=…` | body 为原始字节，整文件替换（请求体边收边写临时文件后原子 rename，恒定内存），自动建父目录；单次写入上限 512MiB（超出 413） |
| `POST /fs/mkdir` `{sessionId, path, recursive?}` | recursive 默认 true |
| `POST /fs/readdir` `{sessionId, path?}` | `{entries:[{name, kind}]}`，kind ∈ file/directory/symlink/other |
| `POST /fs/stat` `{sessionId, path?}` | `{kind, size, mode, mtimeMs}`，path 缺省为 workspace 根 |
| `POST /fs/access` `{sessionId, path, mode?}` | mode ∈ exists/read/write/execute，默认 exists |
| `POST /fs/glob` `{sessionId, patterns, cwd?, dot?, ignore?, limit?}` | 最小 glob：`*`/`?`/`**`/`[a-z]`/`{a,b}`；`ignore` 为最多 16 个 glob 模式，命中任一模式的路径被跳过，命中 ignore 的目录整棵不再下钻（`**/x/**` 形式也会剪掉 `x` 目录）；返回相对 cwd 的路径列表 + `truncated`；上限 5000（默认）/50000 |
| `POST /fs/search` `{sessionId, pattern, path?, glob?, ignore?, ignoreCase?, literal?, context?, limit?, maxFileBytes?, dot?}` | 服务端文本搜索（宿主侧直读 workspace 文件，替代 pi grep 的宿主 rg 依赖，单次往返）。`literal` 默认 false（`pattern` 按 JS 正则解释，非法 400）；`context` 0–10；`limit` 默认 100、上限 1000；超过 `maxFileBytes`（默认/上限 1MiB/16MiB）或含 NUL 的文件跳过并计入 `skippedFiles`；每行截断到 500 字符（`... [truncated]` 后缀，任一行被截即 `linesTruncated:true`）。返回 `{matches:[{file,line,text,context:[{line,text,match}]}], matchLimitReached, linesTruncated, skippedFiles, truncated}`，`file` 相对搜索根，结果按 (file,line) 排序。达到 `limit` 后提前停止遍历（不再 stat/read 后续文件）。隐藏条目默认跳过（`dot` 开启则包含）；符号链接（文件）会被跟随并读取目标内容（M1 已知安全边界，LAN 可信、按用户决定暂缓加固），单文件 stat/read 失败（如 broken symlink、读取竞态）跳过并计入 `skippedFiles`。**搜索范围说明**：`.gitignore` 不参与过滤（SDK grep 工厂描述里的 "Respects .gitignore" 是继承声明，本网关未实现该语义），过滤只来自 `ignore` 参数与隐藏条目规则 |
| `POST /close` `{sessionId}` | 幂等；checkpoint + close（环境保留、workspace 保留）；等待在跑 exec 完成后再迁移。checkpoint 有 15s 硬超时：超时/失败时硬关闭 VM、保留旧 checkpoint、返回 503 `checkpoint_failed`（可恢复，重试即可） |
| `GET /status` | 网关与会话概览：`activeVms`、每会话 `state`(new/idle/busy/evicted)、`vmAlive`、`hasCheckpoint`、`ttlMsRemaining`、`queuedExecs` |
| `POST /purge` `{sessionId}` | 幂等；全删（workspace + checkpoint + 注册项）。purge 一开始就拒绝后续 exec（410 `session_purged`）；purge 后同名会话重新 ensure/exec 会得到全新会话对象 |

约定：

- **路径**：fs 端点的 path 相对 workspace 根；接受 `x`、`/x`、`/workspace/x`，
  `..` 逃逸一律 400 `invalid_path`。
- **exec cwd** 默认 `/workspace`；shell 为 `/bin/sh -lc`（每 VM boot 时探测，
  有 bash 则用 `/bin/bash -lc`）。
- **exec 流是 utf-8 文本**；二进制内容请走 fs 端点。
- fs 端点不触碰 VM（不建、不需要在线）。
- 会话真相源是文件系统：`sessions/<id>/workspace` 存在即已知，
  `sessions/<id>/checkpoint.qcow2` 存在即可 resume；网关重启后从目录恢复注册表。

## 3. 会话生命周期

1. `ensure` → workspace + meta.json（`ttlMs`、`createdAt`）落盘，state `new`
2. 首次 `exec` → 建或 resume VM（占一个信号量名额），state `idle`/`busy`
3. 仅 exec 重置空闲时钟；TTL（默认 30min）到期 → 等在跑 exec 完成 →
   checkpoint + close → state `evicted`，信号量释放
4. 驱逐后再 `exec` → 从 checkpoint resume（显式重挂 /workspace）
5. `close` → checkpoint + close，workspace 保留；`purge` → 全删
6. 并发活 VM == 2 时，需要新建/resume VM 的请求得 409 `sandbox_capacity`
   （close/purge 别的会话后重试即可恢复）

### 3.1 闲置回收（GC）

网关会自动清理长期不用的会话（purge 语义：连 workspace 一起删）：

- 触发时机：网关启动时扫一次 + 每小时周期扫（`GATEWAY_SESSION_GC_INTERVAL_MS`，默认 3600000ms）
- 回收条件：会话闲置超过 `GATEWAY_SESSION_MAX_AGE_MS`（默认 7 天，`0` 表示关闭）。
  判定看最近活动时间：仅 exec 与 ensure 刷新活动时钟（**fs 端点不刷新**）；重启后
  依据 meta/checkpoint mtime 与 workspace 内容 mtime 判定。**有在跑 exec 或 VM
  在线的会话绝不回收。**
- 后果：被回收会话的后续请求按「未知会话」处理——fs 类请求返回
  `session_not_found`（客户端换绑新会话重试）；但 `/exec` 会**直接以同名新会话
  静默重建**（空 workspace、exit 0，无任何报错），调用方无法从 exec 结果区分
  「环境还在」与「已被回收重建」。需要长期保留的产物不要只存在会话
  workspace 里。
- 契约影响：回收是磁盘与注册项层面的清理，不改变 fs/exec 端点行为。

## 4. 部署

前置：CT123 已由 `sandbox/gondolin/provision.sh` 建好（Node 22、全局 SDK、
orbit-coding:0.1.0 镜像、gondolin-registry 服务）。

```sh
# Mac 上一条命令：同步代码 + 装服务 + 健康检查
sandbox/gondolin/gateway/deploy.sh
```

deploy.sh 做的事：护栏校验（CT123 必须 hostname=orbit-gondolin）→ tar over
ssh 同步代码到 `/srv/orbit-gondolin/gateway/` → 建 `orbit-gw` 用户（kvm 组）→
SDK 符号链接 `gateway/node_modules/@earendil-works/gondolin → 全局包` →
从 `/root/.cache/gondolin` 复制 images/build/sandbox-helpers/ssl 到
`/srv/orbit-gondolin/cache/gondolin/`（网关用户的 XDG_CACHE_HOME）→ 安装并重启
`orbit-gateway.service` → 健康检查。**部署不删除任何会话数据。**

日志：`ssh lab_pve 'pct exec 123 -- journalctl -u orbit-gateway -n 50 --no-pager'`

部署语义：tar 同步前会先按新部署集清理目标目录——仓库里已删除/改名的文件不会
残留（保留 `node_modules` 与会话/资产数据，见 §4 的 prune 步骤）。

## 5. Smoke

```sh
sandbox/gondolin/gateway/smoke.sh          # 默认打 http://192.168.211.232:8871
GW_URL=http://<host>:<port> smoke.sh       # 自定义网关地址
```

14 个场景：健康检查、exec、fs 双向、TTL 驱逐+恢复、双 VM 并行、容量 409、
close/purge 语义、restart 后 checkpoint 恢复、同会话串行、exec 超时自愈、
kill -9 自愈（无 runner 孤儿、workspace 保留）、终态清扫（/tmp 无残留、内存
回基线）、超时后 guest 无残留进程且 VM 保留、坏 checkpoint 自愈（隔离坏文件
+ 新建 VM + workspace 保留）。每项 PASS/FAIL，末尾汇总；不伪造 PASS。
purge 竞态与冻结 runner 两项是时序敏感的手工探针（见审查报告 §7-4/§7-5），
不进 smoke。

## 6. 排障

| 症状 | 处置 |
| --- | --- |
| 409 `sandbox_capacity` | 预期行为：close/purge 一个空闲会话释放名额后重试；`GET /status` 看谁占着 |
| 会话 state `evicted` | 空闲被驱逐，下次 exec 自动 resume（~18ms + boot），无需干预 |
| exec 卡住不动 | `journalctl -u orbit-gateway`；exec 有 10min 硬顶 + abort 后独立 kill exec（杀记录的进程树，确认死亡保留 VM，确认不了整 VM 关），不会永久挂起 |
| 网关重启后会话丢了 VM | 正常：未 checkpoint 的 VM 随网关死（systemd cgroup 连坐），workspace 仍在，下次 exec 冷建 |
| `gondolin image ls` 找不到镜像 | 镜像对象在网关用户的 cache：重新跑 `deploy.sh`（会从 /root/.cache 重新复制）；root 侧新 import 的镜像也要重跑 deploy 才对网关可见 |
| /tmp 出现 gondolin-* 残留 | 网关启动期会清扫；若运行中出现，说明有 VM 异常，重启服务即可（cgroup 连坐） |

已知事实（与 `../README.md`、PoC 报告一致）：

- guest `/root` 是 tmpfs：`exec` 里落 `/root` 的文件 checkpoint 后即失；
  要保留的产物放 `/workspace`。
- **安全暂缓（用户明确决定）**：网关不做 token/认证，监听 LAN；本 CT 是单一
  信任域，LAN 视为可信环境。将来接入不可信网络时再补认证。
- 挂载内容不进 checkpoint：checkpoint 只保 rootfs；workspace 是 host 目录，
  本身就是持久层。
- 上游 0.14.0 x86_64 krun kernel 提取 bug 已在镜像构建期打补丁（见
  `../ct-setup.sh`）；升级 SDK/镜像版本时先重验 smoke。

## 7. 当前状态

- 2026-11-30：部署到 CT123 `/srv/orbit-gondolin/gateway/`，
  `orbit-gateway.service` enabled，smoke 12/12 PASS（记录见 git 提交信息）。
- 2026-11-30：独立审查（`docs/research/l5-m1-gateway-review.md`）后修复
  P0×2 + P1×3：exec abort 改为独立 kill exec 杀 guest 进程树（确认死亡保留
  VM）；checkpoint 改为 tmp+原子 rename、损坏自愈（隔离坏文件 + 降级新建，
  启动期错误不降级）；exec 流每流 StringDecoder（utf-8 跨帧安全）；purge 墓
  碑拒绝迟到 exec（410 `session_purged`）；checkpoint 15s / shell probe 10s
  硬超时，超时硬关闭保留旧 checkpoint；shutdown 等全部 checkpoint settle 后
  才退出。smoke 14/14 PASS。
- 2026-11-30：M2 审查（`docs/research/l5-m2-backend-review.md`）后修复
  P1×4：`/fs/search` literal+ignoreCase 被搜索行同转小写；达到 limit 后提前
  停止遍历；单文件 stat/read 错误跳过计入 skippedFiles；本文件 `/fs/search`
  行的符号链接描述改为与实测一致（跟随读取，安全暂缓按用户决定）。
  smoke 14/14 PASS。
- 2026-11-30：M3 韧性强化：`/fs/write` 改为边收边写临时文件（恒定内存）、
  `/fs/read` 单次响应上限 64MiB；`/fs/search` 支持的搜索范围说明落到本文档；
  会话闲置回收（`GATEWAY_SESSION_MAX_AGE_MS`，默认 7 天）；recover 只登记
  含 workspace/checkpoint/meta.json 的目录；deploy 前先清理部署集中已不存在
  的旧文件。
