# L5 Computer Driver 关键 PoC 实测报告（CT123）

- 日期：2026-11-30
- 执行方式：delegate 子代理在 CT123 上实测（glm-5.3-flash）；子代理在两项 PoC 数据完整取得后被 provider 错误中断，本报告由主线程依据转录中的实测输出整理
- 环境：CT123 orbit-gondolin（Debian 13，2C/3GiB）；Node v22.23.5；`@earendil-works/gondolin` 0.14.0；镜像 `orbit-coding:0.1.0`（buildId `1137b767-a37c-5297-8082-71d452f69cab`）；后端 krun；guest 内核 6.12.68
- 关联：[l5-computer-driver.md](l5-computer-driver.md) §10 PoC #1 / #7；[l6-gondolin.md](l6-gondolin.md)
- 边界：只操作 CT123；测试脚本与产物在 `/root/orbit-poc/`，现场已全部清理

---

## 0. 结论速览

| PoC | 问题 | 结果 |
|---|---|---|
| A | 1 daemon = 1 VM 严格成立？ | **成立**（0.14.0 krun 实为 **1 gondolin-krun-runner = 1 VM**；全程无 gondolind 中间进程）；正常 close 路径零残留 |
| A | 控制器崩溃 → VM 自动死？ | **不成立（关键发现）**：SIGKILL 控制器后 runner 成孤儿（ppid=1），VM 存活 |
| B | checkpoint → close → resume 保环境？ | **成立**：rootfs 内已装包/marker 全保留；resume 仅 **18 ms** |
| B | resume 后挂载自动恢复？ | **不恢复（关键发现）**：继承 VMOptions 不会重挂 `/workspace`；**显式传 `vfs.mounts` 可恢复** |

---

## 1. PoC A：1 VM = 1 VMM 进程 + 生命周期零残留

### 1.1 拓扑事实（修正既有认知）

0.14.0 + krun 的真实进程拓扑是 **controller(Node) → gondolin-krun-runner 直连**，没有 gondolind 中间进程（全程 `gondolind count=0`）：

```
node daemon-count.mjs
└── gondolin-krun-runner --config /tmp/gondolin-krun-runner-*.json
```

官方架构文档的 controller → gondolind → VMM 描述，在该形态下对应 runner 直接由 controller spawn。因此「1 daemon = 1 VM」在 0.14.0 的实际断言是 **1 runner 进程 = 1 VM**——成立。

### 1.2 断言与数据（14 PASS / 1 FAIL）

| # | 断言 | 结果 | 数据 |
|---|---|---|---|
| A1 | 基线 0 进程 | PASS | runner 0、gondolind 0、sessions 空、Mem used 60 MiB |
| A2 | 1 VM → 恰好 1 runner | PASS | VM1 create+首 exec 746 ms；`getHostPid()`=15719 与 ps 进程树一致 |
| A3 | 2 VM 并发 → 恰好 2 runner | PASS | 并行 exec 1851 ms；PID 15719/15751 各自独立；两台同时 exec 正常 |
| A4 | close 精确递减 | PASS | `vm1.close()` 45 ms → 1 runner，vm2 仍可 exec；再 close → 0 |
| A5 | 正常路径零残留 | PASS | close 后 sessions 空、/tmp 无 gondolin 文件 |
| A6 | 2 VM 宿主内存 | PASS | host used 60 → 208 MiB（+148 MiB，guest RAM 按需分配） |
| A7 | **SIGKILL 控制器 → VM 自动死** | **FAIL** | kill -9 后 3 s runner 仍在（ppid=1），VM 内 `sleep 300` 存活 |

### 1.3 崩溃残留清单（SIGKILL 路径，已清理并复验）

孤儿 runner + `/tmp/gondolin-disk-*.qcow2`（640 KiB overlay，deleteOnClose 未执行）+ `gondolin-krun-runner-*.json` + 4 个 virtio socket + net socket + stale session 文件。

原因：0.14.0 无 daemon 拓扑时 runner 的 stdin 是 ignore（/dev/null），文档宣称的「daemon stdin 关闭 → VM 被杀」语义无从发生；PDEATHSIG 未生效。对照组：**正常 close() 路径 /tmp 零残留**。

### 1.4 设计输入

- **网关必须由 systemd 管理（KillMode=control-group）**：cgroup 包住所有 runner，网关崩溃/重启时连坐回收——孤儿问题在系统层面解决，另加网关启动期清扫 stale session/qcow2 兜底。
- 会话 ↔ VM 绑定成立：runner 生命周期可控、close 语义精确、并发内存远低于理论值。

---

## 2. PoC B：checkpoint → close → resume 保环境

### 2.1 时间线（单次运行实测）

| 步骤 | 结果 |
|---|---|
| VM1 冷启动（create+boot+exec） | 663 ms；`/workspace/marker.txt` 可见（/proc/mounts 4 条 sandboxfs 挂载） |
| rootfs 证据 | `uv pip install --system six` 6 ms（1.17.0 → `/usr/lib/python3.12/site-packages`，ext4）；双 marker：`/usr/local/share`（ext4）+ `/root`（tmpfs） |
| `checkpoint('/root/orbit-poc/ckpt')` | 57 ms（含 vm.close()）；产物 2.9 MB；buildId 与镜像一致；compatible [qemu, krun]；runner 归 0 |
| resume #1（无参数，继承 VMOptions） | load 0 ms + **boot 18 ms**；/usr marker 在、six import 在；/root marker 丢（tmpfs，预期）；VM 规格 2C/1G 继承 |
| **/workspace（继承路径）** | **FAIL：目录空、marker 丢；/proc/mounts 无 /workspace 条目**（只剩 /data、/etc/gondolin、/etc/gondolin/mitm） |
| resume #2（显式传 vfs.mounts） | **boot 18 ms；/workspace/marker.txt 恢复可见；six 仍在** |
| 清理 | ckpt 删除、0 runner、sessions 空、Mem 回落 |

### 2.2 关键结论

1. **Q1 已装环境保留：PASS**——checkpoint 是 rootfs 磁盘快照，pip 包、/usr 内文件全部保留。
2. **Q2 tmpfs 不进 checkpoint（预期确认）**——guest `/root` 是 tmpfs，checkpoint 后即失；模型工作文件必须引导到 `/workspace`。
3. **Q3a 继承 options 不重挂挂载**——resume() 虽继承 VMOptions（含 vfs.mounts 字段），但挂载不会自动重建。
4. **Q3b 显式传 vfs.mounts 可恢复**——网关在 resume 时必须显式传入当前会话的挂载配置。
5. **性能**：resume 18 ms ≈ 冷启动 663 ms 的 1/37；checkpoint 2.9 MB / 57 ms——TTL 驱逐用 checkpoint 几乎免费。

---

## 3. 对 L5 设计的直接结论

1. **会话 ↔ VM 绑定可行**（PoC A）：1 runner = 1 VM 严格成立，close 精确，并发 2 台 host 开销仅 ~148 MiB。
2. **TTL 驱逐走 checkpoint 而非裸 close**（PoC B）：环境保留 + 18 ms 恢复 → 会话空闲驱逐时 checkpoint，追问时近零成本恢复环境。
3. **网关负责显式挂载**：resume 时按 session 重建 `vfs.mounts`——与「workspace 路径按 session 由网关管理」的设计正好咬合。
4. **网关必须 systemd cgroup 管理**（PoC A7 FAIL 的补救）：KillMode=control-group 包住 runner；启动期清扫 stale 残留。
5. **guest /root 是 tmpfs**：模型说明与工具引导文件落 `/workspace`。

## 4. 现场清理确认

- PoC 脚本目录 `/root/orbit-poc` 已删除；/tmp 无 gondolin 残留；0 runner；sessions 空；CT Mem used 回落 30 MiB。
- 未触碰 CT123 之外任何 guest。

## 5. 复现要点

一次性脚本已随清理删除；复现关键 API 序列：

```ts
const vm = await VM.create({ sandbox: { vmm: "krun" }, vfs: { mounts: { "/workspace": nativeMounts.host(dir) } } });
vm.getHostPid();                          // runner PID
await vm.checkpoint(path);                 // 自动 close()，产物含 buildId
const vm2 = await VmCheckpoint.load(path).resume({ vfs: { mounts: { "/workspace": nativeMounts.host(dir) } } });  // 必须显式重挂
```
