# Gondolin 调研与 PVE 部署方案（Computer/Coding Sandbox）

- 调研时间：2026-11-29
- 调研对象：<https://github.com/earendil-works/gondolin>（`@earendil-works/gondolin` v0.14.0，daemon 与 SDK 同版本）
- 方式：只读。GitHub API + 官方文档站 + 浅量源码（tarball 解压到 `/tmp/gondolin-probe`，已删除）。未访问任何内网服务器，未修改本项目代码。
- 关联文档：[实验室 PVE 现状与 redroid 可用性巡检](l6-pve-status.md)

---

## 0. 结论速览

**一句话：Gondolin 不是 agent 产品，也不是带 HTTP 控制面的沙箱服务，而是一个「Node SDK + 静态 Rust daemon（`gondolind`）+ Linux micro-VM」的库级沙箱运行时——它把 VM 当进程一样创建、执行、销毁，控制面是 SDK 的进程内 API，不是 REST。**

| 维度 | 结论 |
| --- | --- |
| 形态 | 库/SDK（TypeScript，ESM，Node ≥ 22.19），附带 CLI；无服务端、无 REST/gRPC |
| 隔离 | 每沙盒一台 Linux micro-VM（libkrun 优先 / QEMU 回退 / Firecracker 实验），VMM 是 daemon 的子进程 |
| 控制面 | 控制器 ↔ daemon：**stdin/stdout 上的 length-prefixed CBOR**；远端 daemon 把同一协议跑在任意字节管道（SSH）上 |
| 官方部署 | `npm install`（含静态 musl daemon + krun runner），无 Docker 镜像、无 systemd unit、无多租户服务模式 |
| PVE 推荐形态 | **LXC（CT，Debian 13，非特权 + `/dev/kvm` 直通，4C/3 GiB/32 GiB）**；备选 VM（需嵌套虚拟化，+1 GiB 开销） |
| 单实例资源 | 默认 guest 1 GiB / 2 vCPU；实测裸开销约 50–150 MB/沙盒（待实测） |
| 多实例 | 天然支持：每沙盒一个 `gondolind` + 一个 VMM，进程级并行，控制器单进程可管 N 个 |
| 冷启动 | 官方口径 <1 s；CHANGELOG 记录 QEMU microvm 到首条命令 0.45 s |
| 按需拉起 | 设计目标就是「跑完即弃」，无需预热池 |
| 文件进出 | `vm.fs.*`（单文件/流）+ 挂载（`nativeMounts.host` / `RealFSProvider` / `ObjectProvider`）；**无目录树整体上传下载 API** |
| 最大风险 | ①默认 HTTP 出口是 **allow-all 公网**（#213，必须显式 allowlist）②无资源治理/cgroup（#216）③无认证、非多租户边界 ④`vm.fs` 在 exec 运行期间会挂起（#179） |
| 工程健康度 | Apache-2.0，2.4k star，23 贡献者，0.x 且自我定位 experimental；与 Pi 同源团队 |

---

## 1. 项目定位与形态

### 1.1 它是什么

> "Local Linux micro-VMs with programmable network and filesystem control." — README

> "Gondolin runs that code inside a fast local Linux micro-VM (`libkrun` where available, QEMU otherwise) while keeping network and filesystem access under host-side policy control." — README

仓库 description 直接写明：`Experimental Linux microvm setup with a TypeScript Control Plane as Agent Sandbox`。

**关键判断：它是「沙箱运行时 + 控制库」，不是完整 agent 产品。** 它不提供对话、任务调度、工具注册、模型调用；它只负责「给一段不可信代码一台一次性 Linux 机器，并且网络与文件系统由宿主策略把关」。与我们的 L6 定位完全吻合，与我们 L1–L4 无重叠。

它唯一"产品化"的集成示例是 Pi 扩展（`host/examples/pi-gondolin.ts`）：把 pi 的 `read/write/edit/bash` 四个工具重定向进 micro-VM，工作目录挂到 `/workspace`。这几乎就是我们 L5 Driver 需要做的事的最小参考实现。

### 1.2 隔离机制

| 层 | 实现 |
| --- | --- |
| 隔离边界 | **VMM 进程边界**（libkrun runner 或 QEMU），guest 是真实 Linux 内核 |
| 默认后端 | `krun`（libkrun 1.19.8，需 `/dev/kvm` 读写）；不满足则 `qemu`（KVM，无 KVM 则 TCG 极慢） |
| 实验后端 | `firecracker`（永不自动选中；需 daemon 以 root 跑 + tap 设备 + jailer） |
| 根盘 | qcow2 COW overlay，原镜像只读；`/root /tmp /var/log` 等默认 tmpfs |
| 设备面 | virtio-net（无 NAT）、virtio-serial（exec/fs/ssh/ingress RPC）、virtio-fs 或 FUSE（sandboxfs）、virtio-blk |
| 网络 | 宿主用户态网络栈（smoltcp），**没有通用 NAT**；只放行可解析的 HTTP/1.1、TLS（MITM）、可选 SSH、可选显式 TCP 映射 |

来源：<https://earendil-works.github.io/gondolin/architecture/>、<https://earendil-works.github.io/gondolin/backends/>、<https://earendil-works.github.io/gondolin/security/>

### 1.3 控制面（对 L5 最关键）

这是本次调研最需要纠正的预期：**Gondolin 没有 HTTP API，也没有常驻 server 模式。**

架构文档原文：

> "The SDK spawns `gondolind` and talks to it over its stdin/stdout with a length-prefixed CBOR protocol. Starting a VM costs one extra process spawn and handshake (a few milliseconds)."

进程拓扑：

```
你的 Node 进程（控制器） ──stdin/stdout CBOR──> gondolind ──spawn──> VMM（krun runner / qemu）
                                                                  └─virtio──> guest
```

- 生命周期绑定：**daemon 的 stdin 关闭时 daemon 退出并杀掉它的 VM**。控制器崩溃不会留下野 VM（Linux 上还有 `PR_SET_PDEATHSIG` 兜底）。这对我们是优点：网关进程即沙盒生命周期的唯一真相。
- **一个 `gondolind` 进程 = 一台 VM = 一个 session**（源码 `native/crates/gondolind/src/session.rs`：`Session` 持有单个 `Runtime`；架构文档亦只用单数 "its VMM"）。N 个沙盒 = N 个 daemon 进程 + N 个 VMM 进程。
- 另有每条 session 一个 unix socket（`~/.cache/gondolin/sessions/<uuid>.sock`），供 `gondolin exec --sock` / `attach` 从外部插入命令。可作为网关重启后接管存量 VM 的逃生通道。
- **远端 daemon**：同一协议跑在任意字节管道上，官方示例是 `ssh build-box gondolind`；SDK 侧 `native: { command: [...], remote: true }` 或 `native.connect()` 自定义 `NativeConnection`（write/onStdout/close/exited/kill/waitDrain/pid）。

SDK 表面（节选，`docs/sdk.md`）：

```ts
const vm = await VM.create({ memory: "1G", cpus: 2, httpHooks, vfs, rootfs });
await vm.exec("...");            // 或 vm.exec(["argv"]) / 流式 / PTY
await vm.fs.writeFile("/workspace/a.txt", data);
await vm.checkpoint("x.qcow2");
await vm.enableIngress();         // guest HTTP → 宿主端口
await vm.close();
```

**对 L5 的含义：我们必须自己写一个薄网关（进程内 import SDK），对外暴露我们自己的 HTTP/JSON 契约。** 这不是 Gondolin 的缺陷，而是它的定位——它卖了"VM 生命周期 + 策略"，没卖"服务"。

---

## 2. 官方部署方式

### 2.1 推荐（也是唯一）的 self-host 路径

```bash
# Node 22.19+
npm install -g @earendil-works/gondolin     # 同时装 daemon + krun runner + CLI
gondolin --version                          # 打印 SDK 版本与 daemon 路径
gondolin exec -- uname -a                   # 首次会下载 ~200MB 镜像
```

- 包结构：SDK（`@earendil-works/gondolin`）+ 平台包 `@earendil-works/gondolin-native-linux-x64`（静态 musl 的 `gondolin` 多调用二进制，`gondolin daemon` 即 `gondolind`）+ `@earendil-works/gondolin-krun-runner-linux-x64`。
- 依赖：`/dev/kvm` 读写（krun）；无 KVM 时需 `qemu-system-x86`（TCG，慢到不可用）。
- 镜像：默认 `alpine-base:latest`（Alpine 3.23.7 + bash/curl/nodejs/npm/uv/python3/openssh/e2fsprogs），约 200 MB，从内置 registry 下载（默认 `raw.githubusercontent.com` 的 registry JSON + GitHub Release 资产）。
- 自建镜像：`gondolin build --config x.json --tag my:latest`；只需 `cpio`/`lz4`/`e2fsprogs`（可选 Docker/Podman 用于 OCI rootfs），**不需要 root**。仅支持 Alpine 为基底（OCI 导出的 Debian/Ubuntu 有已知坑：#161/#164）。

来源：<https://earendil-works.github.io/gondolin/install/>、<https://earendil-works.github.io/gondolin/custom-images/>、<https://earendil-works.github.io/gondolin/images/>

### 2.2 没有的东西（明确记录，避免误判）

| 期望 | 实际 |
| --- | --- |
| Docker 镜像 / compose | **无**。仓库只有测试用 Dockerfile（`native/scripts/docker/linux-test.Dockerfile`），install 文档零提 Docker 部署 |
| systemd unit | **无**，需自写 |
| 数据库/队列/K8s 依赖 | **无**。天然无状态，状态全在本地磁盘（镜像缓存、session 目录、checkpoint） |
| REST/gRPC 控制面 | **无**。源码中唯一的 `http.createServer` 是 ingress 网关（guest→host 暴露 HTTP 服务），不是控制 API |
| 多租户/认证 | **无**。信任模型假设宿主机与 daemon 可信（见 §5） |

社区有第三方封装（`codethief/tuor`、`pasky/pi-gondolin`、`khimaros/pi-sandbox`），但都不是官方服务端，不建议作为依赖。

---

## 3. PVE 落地形态

### 3.1 三种形态对比

| 形态 | /dev/kvm 来源 | 内存开销 | 隔离层级 | 结论 |
| --- | --- | --- | --- | --- |
| **LXC CT + `/dev/kvm` 直通** | 宿主内核（同内核，**无嵌套损耗**） | 无额外内核开销 | micro-VM → CT → 宿主 | **推荐**：内存最省、KVM 原生速度、与现网 13 个来宾的运维习惯一致 |
| VM（QEMU/KVM）+ 嵌套虚拟化 | 宿主 KVM 的 nested | +0.5–1 GiB（guest 内核/页缓存） | micro-VM → VM → 宿主 | 备选：隔离更强，但 i7-10700 上需 L2 嵌套，启动与 I/O 有折损，且内存吃紧 |
| CT 内再跑 Docker | 同 LXC | +docker 开销 | 多一层、且 `docker --device /dev/kvm` 路径有已知失败报告（#91） | 不推荐 |

> **关键优势**：LXC 与宿主共享内核，CT 内拿到的 `/dev/kvm` 就是宿主 KVM，**micro-VM 是 L1 而不是 L2**——这是 CT 方案相对 VM 方案在性能上的决定性理由（本项目 redroid 也是同一思路：CT 121 + `/dev/dri` 直通）。
> **关键风险**：micro-VM 逃逸后落点是 CT 而非宿主，前提是 CT 本身非特权、不挂宿主目录。若坚持"宿主机绝对不可触达"，选 VM 方案并把内存腾出来。

### 3.2 资源需求

| 项 | 数值 | 来源 |
| --- | --- | --- |
| guest 默认 | 1 GiB RAM / 2 vCPU（`memory` 默认 `"1G"`，`cpus` 默认 `2`） | `docs/sdk.md` |
| guest 最小可用 | 512 MB / 1 vCPU（社区实测可跑内存压力测试） | issue #216 |
| 每沙盒宿主额外开销 | daemon（Rust，静态）+ VMM runner 进程，估 50–150 MB RSS | **待实测**，文档未给 |
| 网关（Node） | 100–200 MB | 估算 |
| 镜像缓存 | ~200 MB（共享，只存一份） | `docs/images.md` |
| 每沙盒磁盘 | COW overlay，虚拟大小≈镜像 rootfs（约 1 GB 量级），按实际写入增长；checkpoint = 导出整块 overlay | `docs/snapshots.md`、`host/src/alpine/utils.ts`（sizeMb = 内容 +20% +64 MB） |

**结合现网余量的结论**（PVE 仅剩 8.4 GiB 可用 + 已用 3.6 GiB swap，见 `l6-pve-status.md`）：Gondolin 侧给 **3 GiB / 4 cores / 32 GiB 磁盘**，可稳定承载 **2 个并发沙盒**（每个 1 GiB），峰值 3 个（把它压到 768 MB）。不建议给 4 GiB 以上除非先关停/降配空转 CT（114/118/119 各占 8–16 GiB 配额但实际 50–113 MiB）。

### 3.3 多实例、冷启动、按需销毁

- **并行**：SDK 单进程内 `Promise.all` 创建 N 个 `VM`，各自 fork 一个 `gondolind`。瓶颈是 RAM 与 vCPU 配额，不是 Gondolin。
- **冷启动**：`VM.create()` 不启动 VM，首次 `exec/fs/start` 才启动。官方："later starts boot in under a second"；CHANGELOG 记录 QEMU microvm 到首条命令从 2.0 s 优化到 **0.45 s**（`qemuIdlePauseMs` 默认在 Linux 关闭）。
- **销毁**：`vm.close()` 停 VM、杀 daemon、清 session 目录与 overlay。控制器进程死 → daemon stdin 关闭 → VM 一起死。**没有僵尸 VM 需要 GC**，这对 Environment Manager 是极好的性质。
- **按需拉起**：官方生命周期建议是"按 task/conversation turn 建，跑完即弃；不要跨长时间空闲保活"。**不需要预热池**（预热反而白占内存，而内存正是我们的瓶颈）。
- **快照**：只有磁盘 checkpoint（qcow2），**没有内存快照**（#8 open）；挂载数据与 tmpfs 不进 checkpoint。适合"任务间交接工作区"，不适合"暂停进程"。

---

## 4. 文件进出与 Artifact Store 对接

### 4.1 三条通道

| 通道 | API | 方向 | 适用 |
| --- | --- | --- | --- |
| `vm.fs.*` | `readFile/readFileStream/writeFile(Readable)/listDir/stat/mkdir/rename/deleteFile` | 双向，单文件/流 | 一次性小文件；rootfs 上的读写 |
| 挂载 | `nativeMounts.host(dir, {readonly, hide})`、`RealFSProvider`、`nativeMounts.memory()`、`ReadonlyProvider`、`ShadowProvider` | 双向，整目录，实时 | **工作区**；daemon 侧服务，零往返 |
| 对象挂载 | `createObjectMount(provider, {commit:"close", cacheTtlMs})`，实现 `stat/readDir/readFile(range)/writeFile` | 双向，整文件 | **对象存储 / S3 / MinIO 直挂** |

### 4.2 两个必须知道的坑

1. **`vm.fs` 在非挂载路径（rootfs、tmpfs）上会和 exec 抢锁**：只要有 exec 在跑，`readFile/writeFile/deleteFile` 会一直等到所有 exec 退出，且不报错（#179，open，0.14.0 复现）。**不要用 `vm.fs` 操作 rootfs 来传文件**，尤其当沙盒里跑着 dev server。
2. **没有 `uploadDir`/`copyTree`**。整目录要么挂载（推荐），要么自己 `listDir` 递归。

### 4.3 对接我们的 Artifact Store 的建议

优先级从高到低：

1. **`ObjectProvider` + `createObjectMount` 挂到 `/artifacts`**——这是最干净的契约：我们只需实现 4 个方法（`stat`/`readDir`/`readFile(path, range)`/`writeFile`），后端可以是 MinIO/S3/自研 Artifact API。语义已对齐对象存储：整文件替换、1 MiB 分片、`commit: "close"` 写回、`cacheTtlMs` 缓存、`maxFileBytes` 上限。注意 `commit:"close"` 的写回失败会表现为 guest 的 `close()/fsync()` 报错。
2. **`nativeMounts.host("/srv/gondolin/sessions/<id>/workspace")` 挂到 `/workspace`**——daemon 侧服务、virtio-fs 快路径（大 I/O 比 sandboxfs 快 10–15×）。宿主机目录由网关负责与 Artifact Store 同步（rsync/S3 sync）。简单、可调试、可 `ls` 排障。
3. 收尾用 `vm.fs.readFileStream` 抽个别产物；**不要**在 exec 并发期间用它扫 rootfs。

**注意**：挂载内容**不进 checkpoint**，也不在 `vm.close()` 后保留（除宿主机目录本身）。所以 Artifact Store 必须是真相源，VM 只是工作副本——这正好符合我们"跨沙盒共享 Artifact Store"的设计。

---

## 5. 安全边界

### 5.1 边界与信任模型（官方原文归纳）

> "absent a VMM (libkrun or QEMU) escape, guest processes cannot directly access the host kernel, host memory, or host filesystem." — `docs/security`

- **可信**：宿主机进程（Node 控制器、`gondolind`）、远端 daemon 所在机器、VMM 边界本身、guest 镜像供应链（到你信任的程度）。
- **不可信**：guest 内一切代码、guest 连接的一切远端服务。
- **明确不防**：宿主机被攻陷、**同账号本地攻击者**（能读 unix socket 与 MITM CA 私钥）、VMM 逃逸（libkrun/QEMU 漏洞）、侧信道、**DoS**（guest 可烧 CPU/内存）。

> **对我们的直接结论：它不是多租户边界。** 一个网关实例 = 一个信任域；不要用它隔离"不同用户"，只能隔离"同一用户的不可信代码"。

### 5.2 网络策略（默认值与陷阱）

| 项 | 默认 | 备注 |
| --- | --- | --- |
| HTTP/HTTPS 出口 | **任意公网主机放行** | ⚠️ 未传 `allowedHosts` 时 `undefined → ["*"]`（#213 open，0.14.0 复现）。**必须显式配置 allowlist** |
| 内网段 | 阻断 127/8、10/8、172.16/12、192.168/16、169.254/16（含云元数据）、100.64/10、IPv6 对应段 | 即使域名解析到内网也阻断；**这是实验室环境的关键防线** |
| 其他 TCP（数据库、原始协议、HTTP CONNECT） | 丢弃 | 需要时用 `tcp.hosts` 显式映射（会绕过 hooks 与密钥替换，慎用） |
| UDP | 仅 DNS:53；QUIC/HTTP3 不可用 | HTTP/2、HTTP/3 均不支持 |
| DNS | `synthetic`（宿主伪造 A/AAAA，不放包） | 防 DNS 隧道；`trusted`/`open` 会放开隧道面 |
| TLS | 宿主 MITM（自签 CA 注入 guest），上游按 Node CA store 校验 | 密钥只以占位符进 guest，按 host 白名单替换 |
| 重定向 | 每一跳重新校验 | keep-alive 复用的连接不再做 connect 时校验（文档注明） |

### 5.3 认证

**Gondolin 本身没有任何认证机制**（它是库，不是服务）。风险全部转移到我们自建的网关上：

- 网关必须做 Bearer token / mTLS，且**只监听内网**；否则实验室内任何机器都能 `POST /exec` 拿到一个可跑代码的 VM。
- 网关进程以专用非 root 用户运行；`/dev/kvm` 只授该用户/组。
- 每 session 的 secrets 用 `createHttpHooks({secrets})` 注入，**真实值不落 guest**；网关日志要脱敏。

### 5.4 实验室局域网风险评估

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 网关无认证被内网滥用 | **高** | token + 仅 `vmbr0` 内网 + 防火墙限定来源 |
| 默认 allow-all 出口导致数据外泄 | **高** | 显式 `allowedHosts`（如 `registry.npmjs.org`、`pypi.org`、`github.com`），其余拒绝 |
| 无资源治理 → 挖矿/编译打爆宿主 | **中高** | 每 VM `memory`/`cpus` 上限 + CT 级 cgroup 限额 + 并发数上限 + 超时强杀（`vm.close()`） |
| micro-VM 逃逸 → 落入 CT | 中 | CT 非特权、不挂宿主敏感目录、AppArmor 尽量收窄；可接受 |
| 同 CT 内跨 session 窥探（同 uid） | 中 | 每 session 独立目录 + 独立 MITM CA（`mitmCertDir`）；真隔离需一 CT 一租户 |
| 镜像供应链 | 低中 | 固定镜像 tag（`alpine-base:0.5.0`）、自建镜像加 `--verify` |

---

## 6. 工程健康度

### 6.1 客观指标（2026-11-29 抓取）

| 指标 | 值 |
| --- | --- |
| License | Apache-2.0 |
| Stars / Forks | 2,483 / 166 |
| 创建时间 | 2026-02-03（约 10 个月） |
| 最近提交 | 2026-11-27（`feat: Firecracker backend` #203） |
| 最新 release | v0.14.0（2026-10-22）；镜像 `alpine-base:0.5.0`（2026-11-12） |
| 贡献者 | 23（主作者 403 commits，第二 32） |
| 开放 issue+PR | 47（issue ≈ 29） |
| npm 下载 | 约 264k/月（`@earendil-works/gondolin`） |
| 自我定位 | "Experimental"（README / 文档均如此） |

来源：`https://api.github.com/repos/earendil-works/gondolin`、`https://registry.npmjs.org/@earendil-works/gondolin`、`https://api.npmjs.org/downloads/point/last-month/@earendil-works/gondolin`

### 6.2 维护者背景

earendil-works 同时维护 **pi**（124k star 的 agent toolkit），Gondolin 是 Pi 团队的沙箱配套件，官方提供 `pi-gondolin.ts` 扩展，issue 里也直接讨论 pi 集成（#205）。**这对我方是加分项**：我们的 Agent 跑在 Pi Agent SDK 上，工具覆盖层的语义天然对齐。

### 6.3 部署相关已知坑（按影响排序）

| # | 问题 | 状态 | 影响 |
| --- | --- | --- | --- |
| 213 | 未设 `allowedHosts` 时出口 **allow-all** | open | 安全，必须显式配置 |
| 216 | 无资源上限校验、无 VMM cgroup；`memory:"64G"` 在 16 GB 机器上能启动 | open | 需网关侧自行钳制 |
| 179 | `vm.fs` 在 exec 运行期间对非挂载路径永久挂起 | open | 文件传输设计必须避开 |
| 91 | krun 在 Docker/Fedora 43 上 `virtio bridge ECONNRESET` | open（QEMU 正常） | 容器内跑 krun 需实测，保留 `GONDOLIN_VMM=qemu` 回退 |
| 161/164 | OCI Debian/Ubuntu rootfs 的 kmod 与权限问题 | open | 自建镜像优先 Alpine |
| 8 | 无内存快照（只有磁盘 checkpoint） | open | 不能"暂停进程" |
| 182 | 串口丢中断时 sandboxd 卡死 | open | 长任务需超时兜底 |
| 131 | `attach` pty 一段时间后不再送 stdin | open | 别把 attach 当生产控制面 |
| — | 仅 Alpine、无 Windows 宿主、无 HTTP/2、无 QUIC | 设计现状 | 依赖 HTTP/2 的工具会失败 |

---

## 7. 给我们的 PVE 部署方案草案

### 7.1 形态选择

**推荐：LXC CT「gondolin」，Debian 13，非特权，4 cores / 3 GiB / 32 GiB（`ssd`），`/dev/kvm` 直通。**

理由：① 同内核 → micro-VM 是 L1，无嵌套损耗，冷启动才能做到 <1 s；② 无 VM 内核开销，3 GiB 能塞下 2 个 1 GiB 沙盒；③ 与现网 13 个来宾一致的运维方式（`pct exec` 排障、`onboot` 自启）；④ 多一层 CT 边界，micro-VM 逃逸不直接落宿主。

**备选**：VM 124（4C/4 GiB/32 GiB，`cpu: host` + 嵌套虚拟化）——隔离更强、内存多花 ~1 GiB、启动与 I/O 有 L2 折损。仅当后续要跑不可信度更高的代码、或把 CT 内存配额腾出来时切换。

### 7.2 资源预算（相对现网）

| 项 | 值 | 说明 |
| --- | --- | --- |
| CT 配额 | 4 cores / 3 GiB / 32 GiB | 占现网余量 8.4 GiB 的 36% |
| 并发沙盒 | 2（1 GiB each），峰值 3（768 MB each） | 网关侧硬限流，用信号量 |
| 每沙盒 vCPU | 2（默认），高负载任务可 4 | 注意 i7-10700 只有 16 线程且已超卖 |
| 镜像缓存 | ~200 MB × 2 个 tag | 预拉，避免首启下载 |
| 磁盘增长 | overlay 每沙盒 ≤1 GB 常态 | 32 GiB 足够；checkpoint 会占满整块 overlay |

### 7.3 具体命令草案（无 Docker，故无 compose）

```bash
# ── 0) 在 PVE 上创建 CT（IP 需先确认空闲，现网 .230=android / .231=magpie）
#     模板名以 `pveam available --section system` 实际输出为准
pct create 123 local:vztmpl/debian-13-standard_13.1-1_amd64.tar.zst \
  --hostname gondolin --cores 4 --memory 3072 --swap 1024 \
  --rootfs ssd:32 --unprivileged 1 --features nesting=1 \
  --net0 name=eth0,bridge=vmbr0,ip=192.168.211.232/24,gw=192.168.211.1 \
  --onboot 1 --start 1

# ── 0.1) 追加 KVM 直通（/dev/kvm = 10:232），AppArmor 视情况放开
cat >> /etc/pve/lxc/123.conf <<'EOF'
lxc.cgroup2.devices.allow: c 10:232 rwm
lxc.mount.entry: /dev/kvm dev/kvm none bind,optional,create=file
lxc.apparmor.profile: unconfined
EOF
pct restart 123

# ── 1) CT 内基础环境
pct exec 123 -- bash -lc '
  apt update && apt install -y curl ca-certificates lz4 cpio e2fsprogs
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt install -y nodejs
  npm i -g @earendil-works/gondolin@0.14.0
'
# 若 krun 不可用才装 qemu：apt install -y qemu-system-x86

# ── 2) 自检
pct exec 123 -- bash -lc '
  node -v && gondolin --version
  test -r /dev/kvm -a -w /dev/kvm && echo "kvm ok"
  gondolin daemon assets pull alpine-base:0.5.0    # 预拉镜像（需外网）
  gondolin exec -- sh -lc "uname -m; nproc; grep MemTotal /proc/meminfo"
'
```

> **离线注意**：镜像 registry 默认走 `raw.githubusercontent.com` + GitHub Release 资产。本次调研中 `git clone github.com:443` 在本机超时（`codeload` 可用），实验室到 GitHub 的可达性**必须实测**。不通时：在有网的机器 `gondolin daemon assets pull`，再把 `~/.cache/gondolin/images` 整个拷进 CT，或设 `GONDOLIN_IMAGE_REGISTRY_URL` 指向内网镜像。

### 7.4 网关骨架（L5 的落点，约 60 行）

```ts
// /opt/gondolin-gateway/server.mjs  —— 仅为契约示意，未在本项目落地
import http from "node:http";
import { VM, createHttpHooks, nativeMounts } from "@earendil-works/gondolin";

const sessions = new Map();          // id -> { vm, busy }
const MAX_CONCURRENT = 2;
let running = 0;

async function createSession(id, { memory = "1G", cpus = 2 } = {}) {
  if (running >= MAX_CONCURRENT) throw new Error("sandbox_capacity");
  const { httpHooks } = createHttpHooks({
    allowedHosts: ["registry.npmjs.org", "pypi.org", "github.com", "*.githubusercontent.com"],
  });
  const vm = await VM.create({
    memory, cpus, httpHooks,
    vfs: { mounts: { "/workspace": nativeMounts.host(`/srv/gondolin/${id}`, {}) } },
  });
  await vm.start();
  running++;
  sessions.set(id, vm);
  return vm;
}

// POST /v1/sandboxes/:id/exec  { argv: string[], timeoutMs }
// GET  /v1/sandboxes/:id/files/*path
// PUT  /v1/sandboxes/:id/files/*path
// DELETE /v1/sandboxes/:id
```

要点：① 进程内持有 `VM`，进程即生命周期；② 并发信号量 + 每请求超时 → `vm.close()`；③ `allowedHosts` 白名单，绝不留空；④ 文件走 `/workspace` 挂载，不走 `vm.fs` rootfs。

systemd（CT 内）：

```ini
[Unit]
Description=Gondolin sandbox gateway
After=network-online.target

[Service]
User=gondolin
WorkingDirectory=/opt/gondolin-gateway
ExecStart=/usr/bin/node server.mjs
Environment=PORT=8088 GONDOLIN_VMM=krun
Restart=always
RestartSec=2
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

### 7.5 部署后 smoke test（5 条，可脚本化）

```bash
# 1) 后端与 KVM：应输出 krun/capabilities 且 /dev/kvm 可读写
gondolin --version && test -r /dev/kvm -a -w /dev/kvm && echo KVM_OK

# 2) 单沙盒端到端 + 启动耗时（阈值 3s）
s=$(date +%s%3N); gondolin exec -- sh -lc 'uname -m && node -v && python3 -V'; e=$(date +%s%3N)
echo "boot+exec: $((e-s)) ms"

# 3) 文件进出：写入→读回→删除（包是 ESM，需 --input-type=module）
node --input-type=module -e '
import { VM, nativeMounts } from "@earendil-works/gondolin";
const vm = await VM.create({ vfs: { mounts: { "/workspace": nativeMounts.memory() } } });
await vm.fs.writeFile("/workspace/a.txt", "hi");
const b = await vm.fs.readFile("/workspace/a.txt", { encoding: "utf-8" });
if (b !== "hi") throw new Error("fs mismatch: " + b);
await vm.close(); console.log("FS_OK");'

# 4) 出口策略：白名单通、内网与元数据地址必须被拒
gondolin exec --allow-host example.com -- sh -lc \
  'curl -s -o /dev/null -w "%{http_code}" https://example.com; \
   curl -s -o /dev/null -w "%{http_code}" http://169.254.169.254/ || echo BLOCKED'

# 5) 并发与回收：4 个沙盒并行，结束后无残留进程/目录
for i in 1 2 3 4; do gondolin exec -- sh -lc 'sleep 3; echo ok' & done; wait
pgrep -a gondolind || echo "NO_LEFTOVER_DAEMON"
```

### 7.6 待确认清单

| # | 待确认 | 验证方式 |
| --- | --- | --- |
| 1 | LXC 内 krun 是否稳定（#91 是 Docker+Fedora 场景，非 LXC） | smoke #1/#2 各跑 20 次；失败则 `GONDOLIN_VMM=qemu` |
| 2 | CT 内 `/dev/kvm` + AppArmor 的最小可用配置（能否不用 `unconfined`） | 收窄 profile 后重跑 smoke |
| 3 | 单沙盒 daemon+VMM 实际 RSS（决定 3 GiB 能跑 2 个还是 3 个） | `ps -o rss` 采样 |
| 4 | 实验室到 GitHub Release / raw.githubusercontent 的可达性 | 预拉镜像；不通则内网镜像源 |
| 5 | 是否需要自建镜像（默认镜像**没有 git/gcc/ripgrep/make**） | Coding Sandbox 必需 → `gondolin build` 加 `git build-base` |
| 6 | `ObjectProvider` 对接 MinIO 的写回语义（`commit:"close"`、1 MiB 分片、失败重试） | 单测 + 大文件往返 |
| 7 | 一个 `gondolind` 是否恒为一台 VM（源码判断为是，文档未明说） | 起 2 VM 后 `pgrep -c gondolind` |
| 8 | 现网 `.232` 是否空闲 | PVE 上 `ping`/`arping` |

---

## 8. 附：本研究使用的来源清单

- 仓库与 README：<https://github.com/earendil-works/gondolin>
- 架构：<https://earendil-works.github.io/gondolin/architecture/>
- 安装：<https://earendil-works.github.io/gondolin/install/>
- 远端 daemon：<https://earendil-works.github.io/gondolin/remote/>
- SDK 参考：<https://earendil-works.github.io/gondolin/sdk/>
- 执行与生命周期：<https://earendil-works.github.io/gondolin/exec/>、<https://earendil-works.github.io/gondolin/workloads/>
- 文件与挂载：<https://earendil-works.github.io/gondolin/vfs/>
- 快照：<https://earendil-works.github.io/gondolin/snapshots/>
- 网络访问：<https://earendil-works.github.io/gondolin/network-access/>、<https://earendil-works.github.io/gondolin/network/>
- 安全设计：<https://earendil-works.github.io/gondolin/security/>
- 限制：<https://earendil-works.github.io/gondolin/limitations/>
- 后端矩阵：<https://earendil-works.github.io/gondolin/backends/>
- 自建镜像：<https://earendil-works.github.io/gondolin/custom-images/>
- 环境变量：<https://earendil-works.github.io/gondolin/environment/>
- 关键 issue：#8、#91、#131、#179、#203、#213、#216（`https://github.com/earendil-works/gondolin/issues/<n>`）
- 源码（v0.14.0 / main，`/tmp` 浅量解压后删除）：`host/src/vm/core.ts`、`host/src/native/server.ts`、`native/crates/gondolind/src/session.rs`、`images/alpine-base.json`
