# L5 M1 Gondolin Gateway 独立审查与验收报告

- 日期：2026-11-30（CST）
- 审查对象：`sandbox/gondolin/gateway/` @ commit `5157b32`（仅该目录）
- 部署对象：CT123 `orbit-gondolin`（192.168.211.232），systemd `orbit-gateway.service`，端口 8871
- 审查方式：独立只读审查 + 从 Mac 实测（真实网关、真实 VM、真实 CT123）
- 边界：只操作 CT123；未修改仓库代码；所有测试会话已 purge；服务已回到 0 会话 / 0 runner / 内存基线
- 结论口径：**P0 = 进 M2 前必修；P1 = M2 内修；P2 = 仅记录**。安全类发现按用户决定一律 P2，不作为阻塞项。

---

## 0. 结论摘要

| 级别 | 数量 | 条目 |
| --- | --- | --- |
| P0 | 2 | ① exec 超时/断连**不杀 guest 进程**（硬约束⑧名存实亡）；② 损坏 checkpoint **永久卡死会话**（疑点 A） |
| P1 | 3 | ③ exec 文本帧 utf8 截断 + 二进制损坏（疑点 B）；④ purge 与迟到 exec 竞态，30s 槽位占用（疑点 C）；⑤ checkpoint/close 无超时，冻结 runner 时 `/close` 永久挂起并泄漏槽位 |
| P2 | 若干 | 见 §5、§6；含 forceClose 提前释放信号量（疑点 D，实测风险有限）、shutdown checkpoint 丢最近写入、fs 符号链接逃逸（安全）、无认证、deploy 漂移等 |

Smoke 重跑 **12/12 PASS**（2026-11-30，从 Mac）；部署代码与 `5157b32` 一致（唯一漂移：CT 上的 `smoke.mjs` 为提交前一行的旧版本，不影响服务代码）。

---

## 1. 验收动作与结果

### 1.1 Smoke 重跑（从 Mac，`sandbox/gondolin/gateway/smoke.sh`）

```
smoke: gateway=http://192.168.211.232:8871 ct=123 baselineMem=57MiB
PASS  1 health check
PASS  2 ensure + exec uname
PASS  3 fs roundtrip host<->guest
PASS  4 idle TTL eviction + checkpoint resume
PASS  5 two sessions run in parallel (2 live VMs)
PASS  6 third session gets sandbox_capacity
PASS  7 close keeps workspace, purge removes all
PASS  8 restart: resume from checkpoint, no orphan runners
PASS  9 same-session execs serialize (no interleaving)
PASS  10 exec timeout kills process, VM survives
PASS  11 kill -9 gateway: systemd restarts, no orphans, workspace intact
PASS  12 final state: no orphans, /tmp clean, memory back to baseline

smoke summary: 12/12 passed
```

注意：smoke #10 的标题“kills process”只验证了 VM 仍可用，未验证 guest 进程是否真的死了；本报告的 §3-P0① 实测证明它没死。

### 1.2 疑点 A 实测（损坏 checkpoint）

步骤：`ensure → exec 写 rootfs/workspace 标记 → /close（checkpoint） → truncate checkpoint.qcow2 到 1234 字节 → 连续两次 /exec → purge`。

| 观测 | 结果 |
| --- | --- |
| close | 200，`checkpointed: true`，state `evicted` |
| 截断后 exec #1 | **500** `internal_error`：`checkpoint file has no trailer: .../checkpoint.qcow2` |
| 截断后 exec #2 | **500**，完全相同的错误，无自愈 |
| 期间 status | state 一直 `evicted`，`hasCheckpoint: true`，`vmAlive: false` |
| 恢复手段 | 只有 `purge` 可用；purge 会**连同 workspace 一起删除**（实测目录消失） |

**结论：确认。** 一旦 checkpoint 文件损坏/不完整，会话被永久钉死；重试无意义，唯一 API 级恢复是 purge，而 purge 会丢 workspace。

### 1.3 并发探针（只观察，不修代码）

| 探针 | 结果 |
| --- | --- |
| exec 期间 `/close`（exec `sleep 3; echo`，500ms 后 close） | exec 200/exit 0，3011ms；close 等待后 200/`checkpointed:true`，3056ms。**行为正确**（close 等在跑 exec 完成） |
| exec 期间 `/purge`（同上） | exec 200/exit 0，2011ms；purge 200，2034ms；之后 0 会话。**行为正确** |
| 同时发 purge + exec 12 轮（exec 先发） | 12/12 exec 正常完成、purge 随后完成，无孤儿。**未触发竞态**（exec 先进入队列） |
| **双 purge + 迟到 exec 10 轮**（purge, +3ms purge, +3ms exec） | **10/10 迟到 exec 约 30.05s 后 500**：`vm startup timed out after 30000ms while waiting for guest readiness`；期间可观测到 **`activeVms: 1` 且 `sessions: []`**（容量槽位被一个已删除会话占用） |
| 冻结 runner（SIGSTOP）后 `/close` | `/close` **>6s 仍 pending**（客户端超时）；status：`activeVms: 1`、`vmAlive: false`、state `new`；SIGCONT 后 close 于 6.8s 完成。**说明 checkpoint 无超时，可永久挂起** |
| 冻结 runner（SIGSTOP）后 `/purge` | purge 约 3.0s 返回；runner 已被 SDK 的 SIGTERM→SIGKILL 升级杀掉，`activeVms: 0`。**疑点 D 的持续泄漏在本次模拟中未发生**（见 §4-D） |
| 32MiB 二进制 fs 往返 | 写 200、读 200，长度 33554432、SHA-256 一致，`x-orbit-file-size` 正确。**fs/read 大文件单次读 32MiB 无损** |

> 冻结 runner 用 SIGSTOP 模拟上游 #182 的“串口/guest 卡死”形态；SIGCONT 后恢复，CT 无残留。

### 1.4 部署一致性

- CT `/srv/orbit-gondolin/gateway/` 文件集合与 commit `5157b32` 完全一致（13 个文件，无多余文件）。
- 12 个文件 SHA-256 与本地一致；**`smoke.mjs` 不一致**：
  ```diff
  -  return api("/purge", { sessionId });      // 本地/提交版本
  +  await api("/purge", { sessionId });       // CT 上的旧版本
  ```
  该文件只是测试脚本，不参与服务运行（`smoke.sh` 运行 Mac 本地副本）；但说明最近一次 deploy 之后 `smoke.mjs` 又改过而未重新部署。服务代码（`gateway.mjs`/`sessions.mjs`/`exec-ops.mjs`/`fs-ops.mjs`/`glob.mjs`/`http-util.mjs`）与 `5157b32` 逐字节一致。
- systemd 实际加载：`KillMode=control-group`、`TimeoutStopUSec=40s`、`MainPID` 正常；日志确认 kill -9 后 systemd 2s 重启、启动清扫移除 7 个 `/tmp` 残留、0 runner 孤儿。

### 1.5 清理与终态

- 所有测试会话（`rev-*`）已 purge；`/srv/orbit-gondolin/sessions/`、`/srv/orbit-gondolin/cache/gondolin/sessions/` 均为空。
- 0 会话、`activeVms: 0`、0 个 `gondolin-krun-runner`、`/tmp` 无 `gondolin-*` 残留。
- 最终 `systemctl restart` 后：`active: active`，`Mem used 63 MiB`（审查开始基线 56–57 MiB；差值为 Node 常驻 RSS/系统页缓存级别），gateway RSS 83 MiB。

---

## 2. PoC 硬约束逐条核对

| # | 约束 | 结论 | 证据 |
| --- | --- | --- | --- |
| ① | resume 显式传 `vfs.mounts` | **成立** | `sessions.mjs:224-229` 每次 resume 都重建 `{ "/workspace": RealFSProvider(workspaceDir) }`；smoke #4/#8 实测 rootfs + workspace 均恢复 |
| ② | egress 白名单非空 | **成立** | `gateway.mjs:59-74` 默认非空；`sessions.mjs:64-68` 构造器空列表直接 throw；unit 显式注入 13 个 host |
| ③ | guest `/root` tmpfs → 状态全走 `/workspace` | **成立（设计层）** | exec 默认 cwd `/workspace`（`exec-ops.mjs:84`）；fs 端点只读写宿主 workspace；checkpoint 仅含 rootfs，`/root` 本就不进快照。网关不强制命令不写 `/root`，README 已说明 |
| ④ | 启动清扫只碰 `/tmp` 与 stale socket | **成立** | `gateway.mjs:82-110`：只删 `/tmp/gondolin-*` 和 `$XDG_CACHE_HOME/gondolin/sessions/*`，从不碰 `sessionsRoot`；smoke #8/#11 验证 checkpoint/workspace 存活 |
| ⑤ | systemd `KillMode=control-group` | **成立** | unit 文件第 19-21 行 + `systemctl show` 实载；smoke #11 kill -9 后 0 runner，journal `Failed with result 'signal'` + 2s 重启 + `startup cleanup: removed 7 stale /tmp gondolin artifacts` |
| ⑥ | 并发活 VM ≤2，信号量所有失败路径释放 | **基本成立，有两个边界** | `gateway.mjs:46` 硬编码 `maxVms: 2`；`ensureVm` 同步占位、catch/`finally` 释放（`sessions.mjs:221-248`）；checkpoint/forceClose 的 `finally` 均减 1。smoke #5/#6 验证 2 并行 + 第 3 个 409。边界见 §3-P0①（abort 后 VM 仍活但未计入“活 VM 语义”）与 §4-D（close 超时前提前释放） |
| ⑦ | exec 输出必 drain | **成立（执行期）** | `exec-ops.mjs:92-96` 同时 drain stdout/stderr；`drain` 对 `res.write=false` 等 `drain` 事件（148-160）。abort 后 SDK `rejectExecSession` 结束两条 pipe，pump 退出；但 guest 进程仍可能继续写并最终撞 256KiB 窗口（见 P0①） |
| ⑧ | 超时→SIGKILL 进程组→5s grace→vm.close 兜底 | **不成立（实测）** | 见 §3-P0①：AbortSignal 只让 SDK 本地 reject，不向 guest 发任何 kill；5s grace 分支是死代码（pump 立即 settle），forceClose 永远不会在超时路径触发 |
| ⑨ | 不用 `vm.fs` 读写 rootfs/tmpfs | **成立** | gateway 目录内无任何 `vm.fs` 调用；fs-ops 全部走宿主 workspace（`fs-ops.mjs:1-7` 注释也明确 #179） |

---

## 3. 主线程疑点 A–D

### A. 损坏 checkpoint 永久卡死会话 —— **确认，P0**

证据链：

1. `sessions.mjs:258` 在写新 checkpoint 前先 `rm` 旧文件；随后 `vm.checkpoint(path)` 失败时，`sessions.mjs:263` 用 `fs.existsSync()` 判定 `hasCheckpoint`——半成品（乃至 SDK 的“已 move、未写 trailer”状态）会被当成可用。
2. `ensureVm` 在 `hasCheckpoint=true` 时只走 `VmCheckpoint.load(...).resume()`（`sessions.mjs:225-229`）；load 抛错后没有任何降级到 `VM.create` 的分支，且 `hasCheckpoint` 不会被重置。
3. 实测：truncate 到 1234 字节后，连续 exec 均 500 `checkpoint file has no trailer`；state 永远 `evicted`。
4. 唯一恢复是 purge，而 purge 删除 workspace（`sessions.mjs:300`），等于用数据丢失换可用性。

触发面并不小：checkpoint 期间进程崩溃、`kill -9`、shutdown 20s 预算到期 `process.exit(0)`、磁盘满、SDK 在 move 与 trailer 之间失败，都会留下“存在但无 trailer”的文件；`recover()` 的 `existsSync`（`sessions.mjs:102`）会把这种文件在重启后继续当成 checkpoint。

建议修复（进入 M2 前）：

- checkpoint 先写 `checkpoint.qcow2.tmp-<随机>`，`vm.checkpoint(tmp)` 返回后再 `rename` 到最终路径；**不要预先 rm 旧 checkpoint**（SDK 内部也会 rm 目标，但目标是 tmp）。失败时删 tmp，旧 checkpoint 原样保留。
- `recover()`/`ensureVm` 在 load 失败（缺 trailer、qcow2 损坏、ENOENT）时：把坏文件改名 `checkpoint.corrupt`（或删除），`hasCheckpoint=false`，回退 `VM.create`，workspace 保留；只对“加载期”错误降级，`startTimeout` 等启动期错误不降级以免误丢环境。
- `shutdownAll` 的 `process.exit(0)` 不要在 checkpoint 未完成时执行（当前 20s race 到点即退出，正是 A 的一条制造路径）；由 systemd `TimeoutStopSec=40` 兜底或等待 checkpoint settle。

### B. exec 二进制输出经 utf8 文本帧损坏 —— **确认，且不止二进制，P1**

`exec-ops.mjs:151` 对每个 chunk 直接 `chunk.toString("utf8")`，没有 `StringDecoder`，因此：

1. **二进制必然损坏**：guest `printf '\377\376\000\001'`，客户端收到 `"��\u0000\u0001"`；按 utf8 重建字节为 `efbfbdefbfbd0001`，原始应为 `fffe0001`。
2. **普通 UTF-8 文本也会损坏**：600KB 的 `中`（200000 字符）经 25 个帧返回后为 **200024 字符、41 个 U+FFFD**，`exactMatch=false`。原因是 chunk 边界落在 3 字节字符中间；这与二进制无关，中文日志/文件名/`cat` 输出都会偶发花字。

M2 契约影响：`l5-pi-toolshell-poc.md` §6 的 `BashOperations.exec` 签名是 `onData: (data: Buffer) => void`——M2 期望原始字节，而 M1 只提供 utf8 字符串帧；`Buffer.from(text)` 无法恢复已丢失的字节。

建议：

- 最小修复：每个流一个 `StringDecoder('utf8')`，跨 chunk 保留半字符；这解决纯文本损坏。
- 二进制：给 `/exec` 增加 `encoding: "base64"`（帧 `{"type":"stdout","data":"..."}`）或单独的二进制通道；否则在 README/M2 契约中明确“exec 仅保证文本，二进制必须走 `/fs/read`”。
- 在 M2 bash 工具落地前定契约（现在改成本最低）。

### C. purge 与迟到 exec 的竞态 —— **确认，P1；后果不止单次 500**

静态路径：`purgeSession` 先 `waitExecIdle`，再 `lifecycle.run(删除)`（`sessions.mjs:295-303`）。`sessionForExec`/`submitExec` 不持有 lifecycle，也不检查会话是否已删除；`ensureVm` 也不校验 registry 身份（`sessions.mjs:212-249`）。因此存在“exec 拿到旧 session 对象 → purge 删目录/注册项 → exec 的 ensureVm 再建 VM”的窗口。

实测（双 purge + 迟到 exec，10 轮）：迟到 exec **每轮约 30.05s 后 500**（`vm startup timed out ... guest readiness`）；期间 `/status` 出现 **`activeVms: 1` 且 `sessions: []`**（一个已删除会话占着 1/2 容量槽，最长 30s，且无法通过 API 看到/清理）。本轮最终没有留下持久孤儿（`ensureVm` catch 会减 1），但如果 VM.create 对缺失 workspace 的挂载行为不同（例如 provider 自动重建目录），就会留下**不可见 VM 直到 TTL（默认 30min）**，同时占一个槽位。

注意：普通“同时发 purge+exec”12 轮未复现，因为 exec 通常先进入队列、purge 的 `waitExecIdle` 会等它；触发需要 lifecycle 被另一个操作占用（双 purge、close/evict 并发）且 exec 恰好在这段 I/O 窗口内到达。概率低但真实，M2 的“结束任务 purge + 工具重试”组合有可能命中。

建议：

- `purgeSession` 一开始就同步设置 `session.purged = true`（在 `waitExecIdle` 之前），`submitExec`/`ensureVm` 见到即拒绝（409/410 `session_purged`），不要进入 VM 创建。
- `ensureVm` 增加身份校验：`this.sessions.get(session.id) === session`，否则抛“会话已删除”；这样即便对象被旧请求持有，也不会为幽灵会话建 VM。
- purge 如果要支持“purge 后同名会话重建”，让 `sessionForExec` 在 `purged` 后走 `ensureSession` 新建对象，而不是复用旧对象。

### D. forceClose 在 close() 超时后仍释放信号量 —— **部分确认；实测风险低于预期，P2**

代码事实：`sessions.mjs:272-282` 先 `activeVms -= 1`，再 `await closeQuietly(vm, 5000)`；`closeQuietly` 超时只打日志（`sessions.mjs:341-350`），不确认 runner 是否已死。理论上若 runner 未死，容量计数会低估，允许创建超过 2 台 VM。

实测：SIGSTOP 冻结 runner 后 `/purge`，`close()` 在约 **3.0s** 内仍成功——SDK 的 `terminateChild` 是 SIGTERM → 3s 后 SIGKILL，5s 超时通常足够；冻结的 runner 被 SIGKILL 杀掉，`activeVms` 归 0，未留下持久孤儿。因此**当前版本的实际泄漏风险有限**；残留风险是 runner 处于不可中断的 D 状态或 SIGKILL 都杀不掉（极端内核态）时，计数会永久低 1，且没有对账。

建议（P2，可后置）：`forceClose` 在 `closeQuietly` 返回后（或超时后）用 `vm.getHostPid()` 检查进程；仍存活则显式 `process.kill(pid, 'SIGKILL')` 并等待，再释放槽位；或在 `status()` 暴露实际 runner pid 数量供 M2/运维对账。至少把“释放槽位”放到确认 runner 死亡之后。

---

## 4. 自由扫描发现

### 4.1 并发/生命周期

1. **`checkpointAndClose` 无超时（P1，与 A 相关）**：`vm.checkpoint()` 内部先 `vm.exec(["sync","sync"])`，exec 无内建超时；SIGSTOP runner 后 `/close` 在 6s 客户端超时后仍 pending，status 出现 `activeVms:1`、`vmAlive:false`、state `new` 的自相矛盾状态；lifecycle mutex 被永久占用，后续 `/exec` 会无限排队，`/purge` 也无法执行。若 guest 真卡死（#182），只能重启网关。建议：checkpoint 外包 10–20s 超时，超时走硬关闭（保留旧 checkpoint，tmp 写入），返回可恢复错误。
2. **`probeShell` 无超时（P2）**：`sessions.mjs:353-360` 在 `ensureVm` 内对每台新 VM 执行一次 `/bin/sh -lc` 探测；若 guest 卡死，`startTimeoutMs` 已过、VM 已就绪但探测挂起，`ensureVm` 永久不返回，持有 lifecycle + 已占用的信号量。建议给 probe 加超时或并入 boot 阶段。
3. **abort 在建 VM 前发生（P2）**：`runExecJob` 在 `ensureVm` 之后才检查 abort（`exec-ops.mjs:61-63`）；客户端在 30s 冷启动期间断连，VM 仍会建好并空转至 TTL（默认 30min），占用一个槽位。建议 abort 后若尚未执行任何命令，直接 `forceClose`（无状态可保留）。
4. **waitExecIdle 可被持续提交饿死（P2）**：`waitExecIdle` 循环直到 chain 不再变化（`sessions.mjs:166-172`）；若客户端持续提交同会话 exec，purge/close 可能长期不返回。M2 若严格串行则不会触发。
5. **Mutex 异常安全（确认无问题）**：`Mutex.run` 用 `then(fn, fn)` + `catch(()=>{})`（`sessions.mjs:24-32`）；双 purge 竞态测试中连续 10 次 500 后服务仍可用，未出现卡死或泄漏。
6. **exec FIFO 与 execSeq（确认无问题）**：smoke #9 + 本报告 close/purge 探针均通过；TTL 驱逐的 seq 快照（`sessions.mjs:199-206`）在迟到 exec 时能正确放弃驱逐。
7. **shutdown 与 systemd 的配合（P2，值得记录）**：`shutdownAll` 20s 预算（`sessions.mjs:305-315`）小于 `TimeoutStopSec=40`，但 `server.close()` 后立即 checkpoint，**不等待在跑 exec**；且 `KillMode=control-group` 的 SIGTERM 会同时发给 krun runner。实测“exec 中 restart”：exec 在 SIGTERM 后 8ms 收到 `ECONNRESET`，服务 38ms 内 `Deactivated successfully`；重启后 session `evicted`、workspace 标记保留，但 guest rootfs 中 800ms 前写入的 `/usr/local/share/root.txt` **丢失**（checkpoint 的 `sync` 未来得及执行，最可能是 runner 已被 cgroup SIGTERM 杀死）。结论：**shutdown 时的 checkpoint 是 best-effort，不能承诺保留最近 guest 写入**；workspace 状态始终安全。若 20s 预算到点时 checkpoint 仍未完成，`process.exit(0)` 还会制造 A 的半成品文件。

### 4.2 HTTP 层

1. **请求体上限与内存（P2）**：`maxRawBytes=512MiB`（`gateway.mjs:57`）、`maxJsonBytes=32MiB`，`readBody` 全量 `Buffer.concat`（`http-util.mjs:63-79`）。两个并发 `/fs/write` 可让 CT 常驻 1GB 级内存，叠加 2×1G VM 接近 3GiB 红线。建议 `/fs/write` 流入临时文件（边收边写）、JSON 上限降到命令实际需要的量级。
2. **`/fs/read` 默认无长度时按整文件分配（P2）**：`fs-ops.mjs:44` 的 `want = stat.size - from`；未传 `length` 时一次 `Buffer.allocUnsafe` 整个文件，大文件可 OOM。32MiB 实测正确，但 1GB 文件会直接压垮 CT。建议默认单次上限（如 64MiB）+ 客户端 range 循环，或流式响应。
3. **`sessionId` 校验（确认安全）**：`VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`（`http-util.mjs:4`）不允许 `/`、不允许首字符为 `.`；实测 `../`、`/workspace/../` 均为 400 `invalid_path`。无路径穿越。
4. **`requestTimeout=0` + 无认证 + 监听 0.0.0.0（P2，安全事实）**：`gateway.mjs:305-306`；慢速请求可长期占连接（headers 30s 只保护头）。按用户决定 LAN 可信、暂缓认证，仅记录。
5. **`res.write` 背压（确认无问题）**：`drain` 在 `false` 时 `await once(res, "drain", {signal})`，客户端断连会 abort；实测客户端超时/断连后网关不崩溃。
6. **错误映射（基本正确）**：fs errno → 404/409/403/400/507；bug 类错误 → 500。C 的迟到 exec 返回 500 `internal_error` 而非 404/410，语义上可再改进。

### 4.3 fs-ops / glob

1. **符号链接逃逸（P2，安全；实测成功）**：`resolveWorkspacePath`（`fs-ops.mjs:20-37`）只做字符串级 `..` 拦截，不做 `realpath` 校验，fs/read/stat/access 都跟随符号链接。实测：
   - guest `ln -s /etc/passwd /workspace/hostpasswd` → `/fs/read` 返回宿主 `/etc/passwd`（1304 字节，`root:x:0:0...`）；
   - guest `ln -s /srv/orbit-gondolin/sessions/<other>/workspace /workspace/otherws` → 通过 A 会话读到 B 会话的 `secret.txt`，并通过 `fs/write` 写入 B 会话的 `pwned.txt`（跨会话读写）。
   这是安全/隔离问题（LAN 可信、暂缓，P2），但对多会话 Artifact 完整性也有含义。建议将来用 `realpath` 校验前缀 + `O_NOFOLLOW`/`openat2(RESOLVE_BENEATH)` 收敛；在 M2 读工具上线前至少记录该事实。
2. **`fsStat` 使用 `stat` 而非 `lstat`（P2）**：`fs-ops.mjs:97` 跟随符号链接，`kind` 永远不会是 `symlink`；与 README 的 `kind ∈ file/directory/symlink/other` 不一致（readdir 的 Dirent 能正确报 symlink）。
3. **`fsWrite` 临时名碰撞（P2）**：`fs-ops.mjs:66` 用 `pid + Date.now()`；同一毫秒对同一路径的并发写会共用 tmp 名。建议随机后缀。当前 32MiB 写读测试通过。
4. **glob 缺 `ignore` 语义（P2，M2 契约缺口）**：`l5-pi-toolshell-poc.md` 的 `FindOperations.glob(pattern, cwd, { ignore, limit })` 需要 ignore，但 `/fs/glob` 只接受 `patterns/cwd/dot/limit`（`fs-ops.mjs:117-137`）；M2 只能客户端过滤（结果可能已被截断）。建议 M2 前补 `ignore` 参数。
5. **glob 其它边界（P2）**：`cwd` 指向普通文件时 `walkMatches` 的 `readdir` 抛 ENOTDIR，未捕获 → 500（应为 400）；`maxDepth=32` 静默截断（不置 `truncated`）；`**` 会匹配目录本身（Find 语义可能需要文件）；`dot=false` 时隐藏目录整棵跳过（符合常见语义）。
6. **`fs/read` 单次 `handle.read`（P2）**：`fs-ops.mjs:52` 未循环读满 `want`；本地文件通常一次读满（32MiB 实测正确），但 POSIX 允许短读，严格实现应循环到 EOF/`want`。
7. **`fsReaddir` 无条目上限（P2）**：超大目录会一次性分配；`walkMatches` 有 20 万条扫描上限，单目录 readdir 没有。
8. **`fs/glob` 的 result 排序/截断（可接受）**：到达 limit 后停止扫描并置 `truncated`；结果按路径排序。无明显正确性问题。

### 4.4 recover / 启动 / 状态

1. **`recover()` 把任意目录当会话（P2）**：`sessions.mjs:95-104` 对 `sessionsRoot` 下所有目录 `mkdir workspace` 并注册；若混入 `lost+found` 等目录会出现在 status 中（无害但噪音）。
2. **`recover()` 不校验 checkpoint（A 的一部分）**：`existsSync` 即认为可 resume；建议启动时校验 trailer/大小，或至少延后到首次 resume 并支持降级。
3. **`status()` 复杂度（P2）**：O(会话数) 全量返回，`/ensure` 无会话数上限；大量会话会放大 status 和内存。M2 正常规模无碍。
4. **`writeMeta` 同步写（可接受）**：仅在 ensure/recover 路径，文件极小；不在 exec 热路径。
5. **`probeShell` 每 boot 一次额外 exec（可接受）**：实测冷启动 ~650–800ms（含 probe）；相对 VM boot 占比小，不构成性能问题。

### 4.5 部署/运维

1. **deploy.sh 不做目标端删除（P2）**：`tar -xf` 覆盖但不会删除仓库中已移除的文件；升级/重命名文件后 CT 会残留旧文件。本次 `smoke.mjs` 的一行漂移即是提醒。建议 `rsync --delete` 或先清空目标目录（保留 node_modules/缓存）。
2. **CT 上 `smoke.mjs` 旧版本（P2）**：见 §1.4；不影响运行，但说明“部署后再改文件未重部署”。
3. **README 与实现的两处偏差（P2）**：
   - README 声称超时链路是“deadline → AbortSignal → SIGKILL 进程组”；实测 AbortSignal 不杀 guest 进程（P0①）。
   - README 的“网关重启后 checkpoint 恢复”成立，但 shutdown 时 checkpoint 是 best-effort，最近 guest 写入可能丢失（§4.1-7）。
4. **安全总体（P2，按决定暂缓）**：无 token/TLS、监听 0.0.0.0、512MiB 请求体、慢速连接、符号链接逃逸；LAN 可信前提下记录事实，不阻塞 M2。

---

## 5. 问题清单（按优先级）

### P0（进 M2 前必修）

| # | 问题 | 证据 | 建议 |
| --- | --- | --- | --- |
| P0-1 | exec 超时/客户端断连后 guest 进程继续运行；硬约束⑧的 SIGKILL/5s grace 未实现 | `sleep 300` timeout 2s → exit frame `aborted:"timeout"`（2002ms）；1s 后 guest `ps` 仍见 `506 sleep 300`；`exec-ops.mjs:105-119` 的 hardClose 分支因 pump 立即 settle 而永不执行 | 二选一：① abort 后始终硬关闭 VM（可先 checkpoint 保 rootfs，workspace 天然保留）；② 增加 guest 侧 PID/PGID 记录与 kill 通道（用独立 exec 发 `kill -9 -PGID`，不要复用已 abort 的会话队列）。若短期不修，README 与 M2 契约必须明确“timeout 只停止等待，不杀进程” |
| P0-2 | 损坏 checkpoint 永久卡死会话，只能 purge（并丢 workspace） | truncate checkpoint → exec 两次均 500 `checkpoint file has no trailer`；state 永远 evicted；purge 后目录消失 | checkpoint 写 tmp + 原子 rename；不预先删除旧 checkpoint；resume load 失败 → 隔离坏文件 + `VM.create` 降级（workspace 保留）；recover 校验 checkpoint；shutdown 不要截断 checkpoint |

### P1（M2 内修）

| # | 问题 | 证据 | 建议 |
| --- | --- | --- | --- |
| P1-1 | exec 文本帧 utf8 截断 + 二进制不可逆损坏（B） | `fffe0001` → `efbfbdefbfbd0001`；200000 个“中” → 200024 字符、41 个 U+FFFD | 每流 `StringDecoder`；增加 base64 帧或明确“二进制走 fs”；M2 BashOperations 用 Buffer 时按新契约适配 |
| P1-2 | purge 与迟到 exec 竞态：30s 槽位占用 + 500，潜在不可见 VM（C） | 双 purge + 迟到 exec 10/10 在 ~30.05s 后 500；`activeVms:1` 且 `sessions:[]` | `session.purged` 墓碑 + `ensureVm` 校验 registry 身份；submitExec 拒绝已删除会话；迟到 exec 返回 404/410 |
| P1-3 | checkpoint/close 无超时；冻结 runner 时 `/close` 永久挂起、槽位泄漏、会话死锁 | SIGSTOP runner → `/close` >6s pending；status `activeVms:1/vmAlive:false/state:new`；SIGCONT 后 6.8s 完成 | checkpoint 超时（10–20s）→ 硬关闭（保留旧 checkpoint）；`probeShell` 同样加超时；不要把 `process.exit` 置于 checkpoint 未完成时 |

### P2（仅记录）

- P2-1 forceClose 提前释放信号量 / 无 runner 对账（D；实测 close 3s 内杀 runner，风险有限）。
- P2-2 shutdown checkpoint 与 cgroup SIGTERM 竞态：最近 guest 写入可能丢失（实测 rootfs marker 丢失、workspace 保留）；20s 预算到点可能留下半成品 checkpoint（与 P0-2 同修）。
- P2-3 `probeShell` 无超时。
- P2-4 abort 在 VM 建好前发生 → VM 空转至 TTL（30min）。
- P2-5 `readBody` 512MiB / `fs/read` 默认整文件分配 / 32MiB JSON：CT 3GiB 内存红线风险。
- P2-6 符号链接逃逸：宿主 `/etc/passwd` 可读、跨会话 workspace 可读可写（安全，LAN 可信，暂缓）。
- P2-7 无认证/TLS、0.0.0.0、requestTimeout=0、慢速连接（安全，暂缓）。
- P2-8 `fs/stat` 跟随 symlink（kind 不会为 symlink）；glob 缺 ignore；glob cwd 为文件时 500；maxDepth 静默；fsWrite tmp 名碰撞；readdir 无上限。
- P2-9 recover 把任意目录当会话；status/ensure 无会话数上限。
- P2-10 deploy 无 `--delete`；CT `smoke.mjs` 一行漂移；README 的 SIGKILL 描述与实现不符。
- P2-11 `close`/`purge` 与后续新 exec 的语义：close 返回后仍可能有新 exec 重新建 VM（非错误，但 M2 不应把 close 当“永不再用”的屏障）。

---

## 6. 关键代码位置索引

- resume 挂载：`sandbox/gondolin/gateway/sessions.mjs:224-229`
- 白名单：`gateway.mjs:59-74`、`sessions.mjs:64-68`
- 启动清扫：`gateway.mjs:82-110`
- 会话恢复：`sessions.mjs:88-105`
- exec FIFO / 等待队列：`sessions.mjs:156-172`
- TTL 驱逐：`sessions.mjs:176-207`
- ensureVm：`sessions.mjs:212-249`
- checkpointAndClose：`sessions.mjs:252-269`
- forceClose：`sessions.mjs:272-282`
- purge：`sessions.mjs:294-303`
- shutdownAll：`sessions.mjs:305-315`
- closeQuietly：`sessions.mjs:341-350`
- probeShell：`sessions.mjs:353-360`
- exec 超时/grace：`exec-ops.mjs:53-70`、`105-119`
- utf8 帧：`exec-ops.mjs:148-160`
- HTTP 上限：`gateway.mjs:56-57`、`http-util.mjs:63-79`
- session id 校验：`http-util.mjs:4`、`95-100`
- workspace 路径解析：`fs-ops.mjs:20-37`
- fsRead/fsWrite：`fs-ops.mjs:39-75`
- glob：`fs-ops.mjs:117-137`、`glob.mjs:116-146`
- systemd：`orbit-gateway.service`（KillMode=control-group, TimeoutStopSec=40）

---

## 7. 复现实验（供修复后回归）

```sh
# 1) smoke（Mac）
sandbox/gondolin/gateway/smoke.sh

# 2) 超时是否杀 guest 进程
#    发 POST /exec {"sessionId":"x","command":"sleep 300","timeoutMs":2000}
#    收到 aborted exit 后 1s，再发 POST /exec {"command":"ps -eo pid,args | grep '[s]leep 300'"}
#    预期（当前实现）：仍能看到 sleep 300；修复后应为空

# 3) 损坏 checkpoint
#    ensure → exec 写 marker → /close → 在 CT truncate checkpoint.qcow2 → /exec 两次
#    预期（当前）：两次 500 "checkpoint file has no trailer"；修复后：第一次降级新建 VM，workspace 保留

# 4) purge/迟到 exec
#    ensure → exec warm → /purge 与 /purge 并发，+3ms 再 /exec
#    当前：迟到 exec 30s 后 500，期间 status activeVms=1、sessions=[]
#    修复后：迟到 exec 立即 404/410，activeVms 不出现幽灵占位

# 5) 冻结 runner（模拟 guest 卡死）
#    kill -STOP <runner pid> → POST /close（客户端 10s 超时）→ 观察 pending 与 activeVms
#    kill -CONT <runner pid> 恢复；当前 close 会一直等 checkpoint 内部的 sync exec

# 6) 清理
curl -s http://127.0.0.1:8871/status   # 0 sessions / activeVms 0
ssh lab_pve 'pct exec 123 -- bash -c "pgrep -c -f gondolin-krun-runne[r]; ls /tmp | grep gondolin"'
```

> 本次审查使用的临时探针脚本在 Mac `/tmp/l5-review/probe.mjs`（未进入仓库）；所有 `rev-*` 测试会话已 purge。

---

## 8. 终态确认

- CT123：`orbit-gateway.service` active；`/status`：`activeVms:0`、`sessions:[]`；`gondolin-krun-runner` 0 个；`/tmp` 无 `gondolin-*`；sessions/cache sessions 目录为空；`Mem used 63 MiB`（审查开始 56–57 MiB）。
- 仓库：`sandbox/gondolin/gateway/` 无修改；仅新增本报告。
- 未触碰 CT121、VM130 或其他 guest；未修改任何仓库代码。

---

## Round 2 复核（2026-11-30）

- 复核对象：`sandbox/gondolin/gateway/` @ commit `df156e7`（fix: P0×2 + P1×3），CT123 实际部署
- 复核方式：读 diff + 当前代码 + SDK 源码（CT 上 `@earendil-works/gondolin@0.14.0`）+ 从 Mac 实测真实网关/VM/CT
- 边界：只操作 CT123；除本节外未修改仓库；不派子代理；测试会话与临时文件已清理
- 结论口径不变：P0 = 进 M2 前必修；P1 = M2 内修；P2 = 仅记录

### R2.0 结论摘要

| 项 | 结论 | 一句话证据 |
| --- | --- | --- |
| P0-1 超时/断连杀 guest 进程 | **已修复** | 2.6s 返回 `aborted:"timeout"`、guest 无 `sleep 300`、超时前写入的 rootfs marker 与 `boot_id` 均保留（同一 VM） |
| P0-2 坏 checkpoint 自愈 | **已修复** | truncate 后首次 exec 200 降级新 VM、workspace 保留、`checkpoint.corrupt` 隔离；重启 recover 同样自愈；失败 close 保留旧 checkpoint 且可 resume |
| P1-1 utf8 跨 chunk | **已修复** | 600000B 中文 → 200000 字符、0 个 U+FFFD；README 明确 exec 仅保证文本、二进制走 fs |
| P1-2 purge 与迟到 exec | **已修复** | 10/10 轮迟到 exec 2–5ms 内 410 `session_purged`，`activeVms:0`、无幽灵会话；purge 后同名重建可用 |
| P1-3 checkpoint/close 无界 | **已修复** | SIGSTOP runner → `/close` 18.0s 返回 503 `checkpoint_failed`，会话随后可用；probeShell 10s；shutdown 等 checkpoint settle |
| 新发现 P0 | **0** | — |
| 新发现 P1 | **0** | — |
| 新发现 P2 | **9** | 见 R2.5（kill 解析/空 pidfile/后台 checkpoint 残留/smoke 顺序/shutdown 边界等，均不阻塞） |

**M1 验收判定：PASS（P0 修复验证通过、无新 P0；P2 记录不阻塞，M2 内处理）。**

### R2.1 部署一致性

CT123 `/srv/orbit-gondolin/gateway/` 的 `exec-ops.mjs`、`sessions.mjs`、`gateway.mjs`、`fs-ops.mjs`、`glob.mjs`、`http-util.mjs`、`smoke.mjs`、`smoke.sh`、`deploy.sh`、`orbit-gateway.service`、`README.md` 与本地 `df156e7` 逐字节一致（SHA-256 全同）；`package.json` 未变。服务 `active`，`/status` 正常。修复轮“部署与仓库一致”的说法成立。

### R2.2 五项修复逐项验证

1. **P0-1（超时/断连杀 guest 进程 + P2-4 abort-before-boot）— 已修复**
   - `exec` 包装写入 `/tmp/.orbit-exec.pid`；abort 后用独立 `vm.exec` 做 `/proc` 子孙遍历 + SIGKILL + 存活确认；确认死亡保留 VM，否则 `forceClose`；abort 发生在建 VM 阶段 → `forceClose`（`exec-ops.mjs:66-84`、`169-224`）。
   - 实测 §7-2：`sleep 300` + `timeoutMs:2000` → 2.64s 返回 `{"aborted":"timeout","exitCode":null}`（无 `hardClosed`）；随后 `pgrep 'sleep 300'` 为空；**超时前**写入的 `/usr/local/share/rev2-to-marker` 仍在，`/proc/sys/kernel/random/boot_id` 与超时前一致（`bd71c981…`）；`/status` 为 `state:"idle"`、`vmAlive:true`。这比 smoke #13 更强（#13 的 marker 是超时后才写的，无法单独证明 VM 未重建）。
   - 客户端断连走同一 abort 路径（`res.on("close")`），本轮 probe4 的真实断连（120s 客户端超时）同样触发了清场，之后 `activeVms:0`、0 runner。
   - 额外修复（原 P2-1）：`forceClose` 的信号量释放已移到 `closeQuietly` 之后（`sessions.mjs:363-373`）；T11/T15 失败 close 后 `activeVms` 均回 0。

2. **P0-2（坏 checkpoint 自愈）— 已修复**
   - 代码：`checkpoint()` 写 `<path>.tmp` 后原子 `rename`，不再预删旧文件；`VmCheckpoint.load` 失败 → `checkpoint.corrupt` 隔离 + `VM.create` 降级；resume（启动期）失败不降级；`recover()` 用 `hasValidCheckpoint` 校验；`shutdownAll` 等全部 checkpoint settle 后才退出（`sessions.mjs:110-147`、`279-326`、`337-360`、`410-419`）。
   - 实测 §7-3（exec 路径）：checkpoint truncate 到 1234B → 首次 exec **200**、`/workspace` 内容保留、`hasCheckpoint:false`、目录内 `checkpoint.qcow2.corrupt`（1234B）；新 VM 的 rootfs marker 消失（符合“降级新建”语义）；第二次 exec 正常。
   - 实测（重启路径）：同样截断后 `systemctl restart` → 启动日志出现 `[checkpoint:rev2-ck2] quarantined to …checkpoint.qcow2.corrupt: checkpoint file has no trailer`，会话仍登记、`hasCheckpoint:false`、workspace 保留、exec 可用。
   - 实测（失败 close 保旧 checkpoint）：先 close 生成 2031928B checkpoint → resume → SIGSTOP runner → `/close` **18.06s 返回 503 `checkpoint_failed`** → 目录内旧 `checkpoint.qcow2` 仍为 2031928B、`hasCheckpoint:true`、`state:evicted`；随后 exec 从旧 checkpoint 恢复成功（rootfs marker + workspace 均在）。代码注释“旧 checkpoint 保留、会话可恢复”成立。

3. **P1-1（utf8 跨 chunk）— 已修复**
   - 每流 `StringDecoder` + 结束时 flush（`exec-ops.mjs:231-250`）。
   - 实测：`yes 中 | tr -d '\n' | head -c 600000` → 客户端收到 **200000 字符、0 个 U+FFFD**（修复前为 200024 字符、41 个 U+FFFD）。
   - 二进制仍是已知限制（本轮未改）；README 已明确“exec 仅保证 utf-8 文本，二进制走 fs”，M2 的 `BashOperations` 契约需按此适配。

4. **P1-2（purge 墓碑）— 已修复**
   - `purgeSession` 在 `waitExecIdle` 前同步置 `session.purged`；`sessionForExec`/`submitExec` 见墓碑抛 410；purge 删除注册项前校验身份（`sessions.mjs:191-222`、`392-403`）。
   - 实测 §7-4（10 轮双 purge + +3ms 迟到 exec）：**10/10 返回 410 `session_purged`，延迟 2–5ms**；每轮 `/status` 均 `activeVms:0` 且会话不在列表中（修复前为 ~30.05s 的 500 + `activeVms:1` 幽灵）。
   - purge 后同名重建：`ensure → exec gen1 → purge → exec gen2` 返回 200、新会话 `idle`，无旧对象复用。
   - 并发 close+purge：两者均 200、终态 `activeVms:0`、会话移除。

5. **P1-3（有界 checkpoint / 冻结 runner）— 已修复**
   - `checkpointTimeoutMs=15000`、`probeTimeoutMs=10000` 硬超时；`closeSession` 超时返回 503 `checkpoint_failed`；`shutdownAll` 去掉 20s 预算、改为等全部 settle（`gateway.mjs:52-55`、`sessions.mjs:376-389`、`410-419`）。
   - 实测 §7-5：SIGSTOP runner → `/close` **18.05s 返回 503**（15s deadline + ~3s 关闭），`state:new`、`vmAlive:false`、`hasCheckpoint:false`、无 runner 残留；随后 exec 764ms 成功（冷建），无死锁、槽位已释放。
   - 同一场景留下 `checkpoint.qcow2.tmp`（721208B，503 返回后由后台 checkpoint 写入）——见 R2.5-P2-3，属记录项。

### R2.3 §7 复现实验重跑（本轮实测）

| 原 §7 项 | 本轮结果 | 观察 |
| --- | --- | --- |
| §7-1 smoke | **14/14 PASS**（39s，baseline 66MiB） | 见 R2.4 |
| §7-2 超时杀进程 | **PASS** | 2.64s abort；无 `sleep 300`；同 `boot_id`；超时前 rootfs marker 保留 → 同一 VM 保留，非 forceClose 伪装 |
| §7-3 坏 checkpoint | **PASS** | exec 路径 + 重启 recover 路径均自愈；workspace 保留、`.corrupt` 隔离；失败 close 保旧 checkpoint 且可 resume |
| §7-4 双 purge + 迟到 exec | **PASS** | 10/10 立即 410（2–5ms）、`activeVms:0`、无幽灵；同名重建正常 |
| §7-5 冻结 runner + /close | **PASS** | 503 in 18.0s、会话可复用、0 runner；遗留 `.tmp` 记录为 P2-3 |
| §7-6 终态清理 | **PASS** | 0 会话 / 0 runner / sessions+cache 空 / 内存 62MiB；额外清掉一个 655KB `/tmp/gondolin-disk-*.qcow2`（P2-3） |

补充观察（非 §7 必需）：`/tmp` **不跨 checkpoint 持久**（写 `/tmp/rev2-tmp-persist` → close → resume 后为 `TMP_MISSING`），rootfs 其它路径正常持久；因此“旧 pidfile 跨 resume + pid 复用误杀”的前提在本镜像上不成立。

### R2.4 Smoke 重跑

```
smoke: gateway=http://192.168.211.232:8871 ct=123 baselineMem=66MiB
PASS  1 health check
...
PASS  14 corrupt checkpoint self-heal, workspace preserved (review §7-3)
smoke summary: 14/14 passed
```
（39s 完成；含 2 次 systemctl restart、kill -9 自愈、TTL 驱逐恢复。）

### R2.5 新发现（全部 P2，无新增 P0/P1）

- **P2-1 kill 脚本的 /proc 解析脆弱（主线程疑点①定级：P2）。**
  - 僵尸判定 `awk '{print $3}' /proc/$root/stat`：comm 含空格时字段错位。实证：`"1234 (sl eep) Z 1 2"` → `$3="eep)"`，僵尸会被判 `ALIVE` → 保守 `forceClose`。实测 root comm 设为 `"sl eep"` 后超时（2.37s）仍返回 `DEAD` 且 VM 保留（root 被父进程及时 reap，未进入僵尸窗口），**未实际触发**。
  - 子孙遍历 `${line#*) }` + `$2` 取 ppid：comm 含 `") "` 时错位（guest 可写 `/proc/$$/comm`；实证 `tree_ppid=S`，且 comm 带换行会破坏整行 stat）。做了“comm=`a) b` 的后台进程 + 超时”演示，未留下残留进程（root 死亡后 guest agent/管道清理），**未造成实际漏杀**。
  - 建议：改用 `/proc/<pid>/status` 的 `State:`/`PPid:`（字段稳定），不要解析 `stat` 的 comm 位置。
- **P2-2 空/缺失 pidfile 依赖 shell 语义（主线程疑点②定级：P2）。** guest `/bin/sh` 下 `kill -0 ""` 返回 0，于是空 root 会被当成存活 → 1s 轮询后 awk 读空 → `ALIVE` → `forceClose`。实测 `rm -f /tmp/.orbit-exec.pid; exec sleep 300` + 2s 超时：3.08s 返回 `hardClosed:true`，VM 被替换（超时前 marker 丢失、workspace 保留），后台 sleep 随 VM 关闭被杀。方向保守、无漏杀，但“命令删了 /tmp 下 pidfile”会换来一次不必要的整 VM 关闭；若换一个 `kill -0 ""` 返回非 0 的 shell，同一场景会判 `DEAD` → 保留 VM 且进程存活（静默违反 P0-1 承诺）。建议显式规定“root 为空 ⇒ 不可确认 ⇒ forceClose”，并在 README 写明。
- **P2-3 checkpoint 超时后的后台任务残留。** `withDeadline` 只让本地拒绝，原 `vm.checkpoint` 继续执行：T11 在 503 返回后仍出现 `checkpoint.qcow2.tmp`（721208B）；T15 无 `.tmp` 但在 `/tmp` 留下 `gondolin-disk-*.qcow2`（655360B，close 时 `deleteOnClose=false`）。两者都会在下次 checkpoint / 重启清扫时消失，但极端竞态下后台 checkpoint 可在 purge 之后 `mkdir` 重建会话目录（幽灵目录）。建议超时后等后台 promise settle 再返回，或 close 后显式清理 `.tmp` 与 `/tmp` overlay。
- **P2-4 smoke 用例顺序。** `12 final state` 在 13/14 之前，14/14 的“终态 /tmp 干净、内存回基线”不再覆盖 13/14；本轮 13/15 的失败 close 确实产生了 `/tmp` 残留，而 smoke 不会发现。另外 #13 的“VM survives”只靠 pidfile 读取反证，建议加超时前 marker/boot_id 断言，并把 final state 移到末尾。
- **P2-5 shutdown 与 TimeoutStopSec 的边界。** `shutdownAll` 单会话上限为 15s checkpoint + ≤5s close；两会话并行 ≤~20s < 40s，安全。实测冻结 runner 时 `systemctl stop` 仅 42ms（快路径，写出的 checkpoint 结构有效，重启后可恢复；T12 874ms），未观察到超时风险。但 SIGTERM 时若某会话正处于 30s 冷启动（lifecycle 被 boot 持有），checkpoint 会排队，最坏 ~50s > `TimeoutStopSec=40` → systemd SIGKILL 截断；`tmp+rename` 保证旧 checkpoint 与 final 文件不被破坏，仅留 `.tmp`。建议 shutdown 时拒绝新 boot 或给 lifecycle 排队加预算。
- **P2-6 tombstone 与 /ensure、/fs 的窗口。** purge 置墓碑后、注册项删除前，`/ensure` 仍 200 返回即将被删除的会话，`/fs/*` 仍可操作将被 `rm` 的目录（可能 500 或写丢）。`/exec` 已正确 410。建议 ensure/fs 同样拒绝 purged。
- **P2-7 二次 purge 与新会话目录的窄窗口。** purge#2 的 lifecycle 回调在 purge#1 删除注册项后仍会 `rm -rf sessionDir`；若同名新会话恰在两者之间建立（毫秒级），新 workspace 会被删。10 轮未复现。建议 rm 前校验 `sessions.get(id) === session`（当前只校验了注册项删除）。
- **P2-8 recover 只校验 trailer。** trailer 合法但 qcow2 数据/资产引用损坏（如 buildId 不存在、mid-file 损坏）会在 resume 阶段 500，且按“只降级加载期错误”的设计不隔离 → 会话仍可能被钉死。建议 M2 提供“丢弃 checkpoint、保留 workspace”的显式 API，或对 resume 的确定性错误做隔离。
- **P2-9 后台进程 / pidfile 生命周期语义。** `foo &` 会让 exec 因 stdout 管道未关而不结束（实测客户端 120s 超时），超时时 pidfile 可能已随 shell 退出被 trap 删除 → 走 ALIVE/forceClose 路径（整 VM 关、workspace 保留）；命令 `exec` 也会丢失 EXIT trap（pidfile 残留由 kill 脚本清理）。属可接受但应写入契约：**超时 = 杀掉命令树；留下后台进程的命令超时可能以整 VM 关闭收场**。pidfile 固定名本身未发现真实误杀：/tmp 不跨 checkpoint 持久，且 wrapper 总在命令前覆写，唯一残留窗口是同 boot 内 pid 回绕 + abort 早于写入（概率≈0）。

### R2.6 终态

- 所有 `rev2-*` 测试会话已 purge；`/srv/orbit-gondolin/sessions/`、`cache/gondolin/sessions/` 为空。
- 0 runner（`ps`/`pgrep -f '^/usr/lib/node_modules/.*gondolin-krun-runner'` 均为空）；`/tmp` 无 `gondolin-*`（手工清除了 P2-3 的 655KB 残留）；`orbit-gateway.service` active；`/status`：`activeVms:0`、`sessions:[]`；`Mem used 62 MiB`（本轮基线 66MiB）。
- 仓库：仅本节追加，`git status` 仍只有原有未跟踪的 `docs/research/*`，`sandbox/gondolin/gateway/` 无改动。

### R2.7 M1 验收判定

**PASS。** P0-1/P0-2 的修复机制在真实网关、真实 VM、真实 CT 上成立（含原报告建议的 tmp+rename、隔离降级、旧 checkpoint 保留、shutdown settle）；P1-1/P1-2/P1-3 均有可复现证据。新发现 9 项全部为 P2（健壮性/残留/契约/测试顺序），无新 P0 或 P1，按既定口径不阻塞 M2。建议 M2 开工前顺手处理 P2-1/P2-2（改成 `/proc/<pid>/status` 解析，空 pidfile 显式 forceClose）与 P2-4（smoke 末尾补 final state），其余进入 M2 待办。
