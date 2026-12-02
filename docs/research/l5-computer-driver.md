# L5 Computer/Coding Driver 调研（Gondolin SDK 接口与成熟项目对照）

- 调研时间：2026-11-29（全部来源当日访问）；2026-11-30 追加 §2.1（方案 B 拍板）
- 性质：纯调研，未实施、未部署、未改业务代码、未登录 PVE
- 主对象：Gondolin（GitHub 仓库 [earendil-works/gondolin](https://github.com/earendil-works/gondolin) v0.14.0，npm 包 `@earendil-works/gondolin`）
- 对照对象：[OpenHands](https://github.com/OpenHands/OpenHands)（Agent Server 架构）、[E2B](https://e2b.dev/docs)（托管 Firecracker）、[Daytona](https://www.daytona.io/docs)（托管容器/VM）
- 关联文档：[L6 Gondolin 调研与部署](l6-gondolin.md)、[sandbox/gondolin/README.md](../../sandbox/gondolin/README.md)（2026-11-29 smoke 15/15 通过）
- 事实分级：【官方】= 官方文档/源码/包元数据原文；【对照】= 成熟项目公开做法；【建议】= 本文作者推断

---

## 0. 结论速览（逐条回答调研问题）

| 问题 | 结论 | 依据 |
| --- | --- | --- |
| 官方推荐 SDK 还是 CLI | **SDK（进程内 TypeScript import）**。CLI 是给人用的会话工具（`bash/exec/attach/list`），静态 CLI 明确不支持远端 flags，不适合做程序控制面 | 【官方】[README](https://github.com/earendil-works/gondolin)、[CLI](https://earendil-works.github.io/gondolin/cli/)、[Remote](https://earendil-works.github.io/gondolin/remote/) |
| 能否远端常驻 Node 网关复用 | **能，两条路**：① backend 直接 `native: { command: ["ssh", host, "gondolind"], remote: true }`（官方支持任意字节管道）；② **推荐**：CT 内常驻薄 Node 网关（systemd）进程内 import SDK，backend ↔ 网关走自己的 HTTP/JSON。远端 daemon 默认 backend 是 **qemu**，必须显式 `sandbox.vmm: "krun"` | 【官方】[Remote](https://earendil-works.github.io/gondolin/remote/)、[Architecture](https://earendil-works.github.io/gondolin/architecture/) |
| 每任务/会话一个 VM 的生命周期 | 官方定位就是 "Local **disposable** micro-VMs for agent turns/tasks"：`VM.create()` 不启动 → 首次 `exec/fs/start` 自动启动（`autoStart` 默认 true）→ 用完 `vm.close()`（**不可重启**）；controller 崩溃 → daemon stdin 关闭 → daemon 退出并杀 VM（Linux 另有 `PR_SET_PDEATHSIG`）。无预热池需求 | 【官方】[README](https://github.com/earendil-works/gondolin)、[SDK](https://earendil-works.github.io/gondolin/sdk/)、[Architecture](https://earendil-works.github.io/gondolin/architecture/) |
| exec 是否流式、可中断 | **是**。`stdout/stderr: "pipe"` → `ExecProcess` 是 AsyncIterable + Node stream + `proc.output()`（带流标签）；取消：`signal: AbortSignal`（发 `killSignal` 默认 SIGKILL 给命令**及其全部子进程**）与 `proc.kill(signal)`（默认 SIGTERM）；PTY：`pty: true` + `proc.attach()`；超时无内建参数，用 `AbortSignal.timeout(ms)`；boot 超时 `startTimeoutMs`（默认 120 s） | 【官方】[Exec](https://earendil-works.github.io/gondolin/exec/)、[SDK](https://earendil-works.github.io/gondolin/sdk/) |
| 并发限制在哪 | **Gondolin 无资源治理**（limitations 页明说 "No Resource Governance"，#216）：guest 可烧 CPU/内存；单 VM 内并发 exec 上限 `sandbox.maxQueuedExecs` 默认 64；**并发沙盒数 = daemon 进程数，只能由控制器限流**（我们 CT 3 GiB → 信号量 2） | 【官方】[Limitations](https://earendil-works.github.io/gondolin/limitations/)、[SDK](https://earendil-works.github.io/gondolin/sdk/) |
| 挂载与 Artifact Store 衔接 | 最干净契约是 `createObjectMount(provider)`：实现 `ObjectProvider` 4 方法（`stat`/`readDir`/`readFile(path, range?)`/`writeFile`），1 MiB 分片、`commit: "close"` 写回、`cacheTtlMs`、`maxFileBytes`——直接把 Artifact Store 后端包成 provider 挂 `/artifacts`。工作区用 `nativeMounts.host(dir)`（daemon 侧目录，virtio-fs 快路径）。**挂载数据不进 checkpoint、不随 `vm.close()` 保留** → Artifact Store 是真相源 | 【官方】[VFS](https://earendil-works.github.io/gondolin/vfs/) |
| 多环境并行 / 同环境互斥 | 并行 = 多个 daemon 进程（`Promise.all` 创建 N 个 `VM` 即可，官方无全局单例限制）；同环境互斥 Gondolin 不管，**Driver 层自己实现**（每 session 一个 VM + session 内串行队列，或 `maxQueuedExecs` 内并发） | 【官方】[SDK](https://earendil-works.github.io/gondolin/sdk/) + 【建议】 |

---

## 1. 名称映射与版本（官方事实）

| 项 | 值 | 来源 |
| --- | --- | --- |
| GitHub 仓库 | [`earendil-works/gondolin`](https://github.com/earendil-works/gondolin)，品牌名 "Gondolin Agent Sandbox"，description "Experimental Linux microvm setup with a TypeScript Control Plane as Agent Sandbox" | 当日 README 抓取 |
| npm 包 | `@earendil-works/gondolin`，latest **0.14.0**（2026-10-22 发布），engines `node >=22.19.0` | [registry.npmjs.org/@earendil-works/gondolin](https://registry.npmjs.org/@earendil-works/gondolin) |
| 名称映射 | npm 元数据 `repository` 字段仍指向 **`github.com/earendil-works/gondolin.git`**（旧名）；仓库现名 `gondolin`。`gondolind` 不是独立仓库：它是同一 multi-call 二进制（npm 平台包 `@earendil-works/gondolin-native-linux-x64` 内的静态 musl `gondolin`），以 `gondolin daemon` 子命令或 `gondolind` 符号链接名启动 | npm registry JSON + [Remote 文档 "Getting the Binary onto Another Machine"](https://earendil-works.github.io/gondolin/remote/) |
| 依赖 | `ssh2`、`cbor2`、`undici`；optionalDependencies 为 krun runner 平台包 | 同上 |
| License / 状态 | Apache-2.0；0.x，文档自称 experimental | [LICENSE](https://github.com/earendil-works/gondolin/blob/main/LICENSE) |

> 与本机 CT123 现状一致：`sandbox/gondolin/README.md` 记录 CT123 装 `@earendil-works/gondolin@0.14.0`、CLI 名 `gondolin`、镜像 `orbit-coding:0.1.0`（buildId `1137b767-…`）。

## 2. 官方推荐接口：SDK vs CLI

【官方】SDK 是一等接口，CLI 是其上的会话包装：

- SDK 导出（[SDK 文档](https://earendil-works.github.io/gondolin/sdk/) + README quick example）：
  ```ts
  import { VM, createHttpHooks, nativeMounts, RealFSProvider, MemoryProvider,
           ShadowProvider, ReadonlyProvider, createObjectMount,
           spawnNativeConnection, ensureNativeBinary } from "@earendil-works/gondolin";

  const vm = await VM.create({ memory: "1G", cpus: 2, env, httpHooks, vfs, tmpfs, rootfs,
                               sandbox: { vmm: "krun", maxQueuedExecs: 64 },
                               native: { command, connect, remote, image },
                               startTimeoutMs: 120000, autoStart: true, sessionLabel });
  const proc = vm.exec("cmd | pipeline" | ["argv"], { cwd, env, stdin, stdout, stderr, pty, signal, argv });
  const r = await proc;            // ExecResult: exitCode / signal / ok / stdout / stderr / json() / lines()
  await vm.shell({ command, env, cwd, signal, attach });   // 交互 PTY shell
  await vm.fs.readFile/writeFile/readFileStream/listDir/stat/mkdir/rename/deleteFile/access(path, { cwd, signal });
  await vm.checkpoint(path);       // → VmCheckpoint: resume()/delete()/clone()(deprecated)
  await vm.enableIngress(); await vm.enableSsh();          // guest→host 暴露端口
  await vm.start();                // 幂等；VM.create 不启动
  await vm.close();                // 终态，不可重启
  ```
- CLI 的定位（[CLI 文档](https://earendil-works.github.io/gondolin/cli/)）：`npx @earendil-works/gondolin bash/exec/list/attach/snapshot/image`。**静态 CLI（无 Node）"runs the VM in-process and does not support these flags"（远端 flags）**——官方自己就排除了它做程序化控制面。
- 官方唯一产品化集成示例是 [host/examples/pi-gondolin.ts](https://github.com/earendil-works/gondolin/blob/main/host/examples/pi-gondolin.ts)：进程内 import SDK，把 pi 的 `bash/read/write/edit` 工具重定向进 VM，`/workspace` 挂 `RealFSProvider(localCwd)`。**这就是 L5 Driver 该做的事的最小官方参考实现**（见 §8）。

【建议】backend 是长期 TS 进程，**直接 import SDK 是官方路径**；CLI 只留给人排障（`attach`/`exec --sock`）。

## 2.1 追加发现（2026-11-30）：Pi 工具壳 + operations 注入 = 官方路径（方案 B，已拍板）

追加起因：用户追问「Computer 环境是否等于绕开 pi 自带 coding 工具」，核对 pi 仓库后确认以下事实。

- 【官方】Orbit backend **已依赖**的 `@earendil-works/pi-coding-agent@1.4.0`（backend/package.json）导出工具工厂：`createReadTool / createWriteTool / createEditTool / createBashTool / createLsTool / createFindTool / createGrepTool`，每个工厂形如 `createXxxTool(cwd, { operations })`——工具名、schema、行号显示、长行截断、编辑替换逻辑都封装在 SDK，**执行位置由注入的 operations 决定**（readFile / exec / stat / mkdir… 十来个小方法）。
- 【官方】pi 仓库自带更完整的 Gondolin 集成示例 [examples/extensions/gondolin/index.ts](../../reference/pi/packages/coding-agent/examples/extensions/gondolin/index.ts)（比 §2 的 pi-gondolin.ts 多 Ls/Find/Grep）：7 个内置工具原样注册，operations 换成 Gondolin `vm.fs` / `vm.exec`，文件头注释原话 **"Runs pi's built-in tools inside a local Gondolin micro-VM"**。两个实现差异点：**Grep 在该示例中是自定义执行**（走 `vm.fs` 全量读 + 内存匹配），不走工厂 operations；**Bash 走 `BashOperations.exec`**（onData 流式、timeout、AbortSignal）。
- 【决定】用户 2026-11-30 拍板**方案 B**：不自建 `computer_*` 工具，复用 Pi 工具壳 + 注入 Gondolin 版 operations（operations 经 CT 网关实现）。理由：① 符合 AGENTS.md「禁止用自研覆盖式实现替代 SDK 已有功能」——自建 read/edit 反而有自研覆盖之嫌；② 免费获得 7 个久经考验的工具（比原「自建 5 个」建议还多 Grep/Find）。**L5 剩余工作不变**：官方示例是本地 QEMU + pi 进程内全局单 VM；会话级 VM 生命周期、空闲 TTL、网关、Artifact 同步仍由我们实现。
- 【已定】工具命名采用 **`computer_` 前缀 + Pi SDK 命名**：`computer_read / computer_write / computer_edit / computer_bash / computer_ls / computer_find / computer_grep`（用户 2026-11-30 拍板），与现有 `phone_*` 风格统一；实现为工厂工具展开后覆写 `name` 字段。

## 3. 进程与生命周期模型

【官方】进程拓扑（[Architecture](https://earendil-works.github.io/gondolin/architecture/)）：

```
controller（Node，import SDK） ──stdin/stdout length-prefixed CBOR──▶ gondolind ──child──▶ VMM(krun runner/qemu) ──virtio──▶ guest
```

- 协议原文："The SDK spawns `gondolind` and talks to it over its stdin/stdout with a **length-prefixed CBOR protocol**. Starting a VM costs one extra process spawn and handshake (a few milliseconds)."
- 生命周期绑定："The daemon exits, and kills its VM, when its stdin closes, so a crashed or killed controller never leaves VMs running behind." Linux 上 VMM 另有 `PR_SET_PDEATHSIG`。
- **单 daemon = 单 VM**：架构页通篇单数（"its VMM"），但**未以文档形式声明为不变量**（`native/DESIGN.md` 承载协议细节，本文未核对源码）。l6-gondolin.md §1.3 依据源码 `session.rs` 判断 1:1——本轮未重读源码，维持「文档暗示 1:1，PoC 用 `pgrep -c gondolind` 复核」（见 §10）。
- 会话登记：每 session 一个 unix socket（`~/.cache/gondolin/sessions/<uuid>.sock`），`gondolin list/attach/exec --sock` 与 SDK `connectToSession()` 可从外部接管；官方注明 `attach` 的 PTY 有 stdin 缺陷（#131），**不当生产控制面**。
- 官方生命周期口径：disposable per turn/task；`startTimeoutMs` 管 boot 超时（超时报 `vm_start_timeout` 并自动拆除半启动 VM，可重试 `start()`）；`sandbox.autoRestart`（默认 false）管异常退出自愈；磁盘 checkpoint 支持「任务间交接」，但**无内存快照**（[Limitations](https://earendil-works.github.io/gondolin/limitations/)，#8）。

【对照】E2B/Daytona 都采用「常驻 sandbox + 平台级空闲回收」：E2B `Sandbox.create({ timeoutMs })` + `setTimeout()` 续期 + `pause()`（保存文件系统**和内存**，≈4 s/GiB，resume ≈1 s，paused 无限期保留）+ `Sandbox.connect(id)` 重连（[lifecycle](https://docs.e2b.dev/sandbox/lifecycle)、[persistence](https://docs.e2b.dev/sandbox/persistence)）；Daytona 状态机（Started/Stopped/Paused/Archived…）+ `auto_stop_interval` 默认 15 min（[sandboxes](https://www.daytona.io/docs/en/sandboxes.md)）。Gondolin 把这套全部留给 controller 实现——即我们的 Driver。

## 4. exec：流式、取消、超时、PTY

【官方】（[Running Commands](https://earendil-works.github.io/gondolin/exec/)）：

- **流式**：`{ stdout: "pipe", stderr: "pipe" }` 后 `ExecProcess` 提供：
  - `for await (const chunk of proc)`（stdout 字符串块）
  - `proc.lines()`（按行）
  - `proc.output()` → `{ stream: "stdout"|"stderr", text }` 混合流（需双侧 pipe）
  - `proc.stdout` / `proc.stderr` Node Readable
  - 背压：每流 credit window `windowBytes` 默认 256 KiB（4 KiB–16 MiB）；**不消费流命令可能永不结束**——Driver 必须始终 drain。
- **取消**：`signal: AbortSignal` → 发 `killSignal`（默认 SIGKILL）给命令**及其启动的所有子进程**（guest 内每 exec 独立 session/进程组），promise 以 "exec aborted" 拒绝；`proc.kill(signal)`（默认 SIGTERM）温和终止，`result.signal` 记录。信号是 **Linux 信号编号**（宿主 macOS 也一样）。
- **超时**：exec 无内建 timeout 字段；官方示例即 `signal: AbortSignal.timeout(1000)`。boot 超时是唯一的内建超时（`startTimeoutMs`，默认 120000，`GONDOLIN_START_TIMEOUT_MS`）。
- **stdin**：`stdin: "string"|Buffer|Readable|AsyncIterable` 直传；`stdin: true` 手动 `proc.write()/drain()/end()`（>1 MiB 未确认需等 drain）。
- **PTY**：`pty: true` + `proc.attach(stdin, stdout, stderr)`（每进程一次，需 `stdin: true`）。
- **cwd/env**：per-exec `cwd` 与 `env`（merge 到 VM 级 `env` 之上）。
- 非零退出码**不抛异常**，`ExecResult.exitCode/ok` 承载；仅「无法启动/无法等待」才 reject。
- 同 VM 并发 exec 合法，上限 `sandbox.maxQueuedExecs`（默认 64，超出 reject "too many concurrent exec requests"）。

【对照】E2B `commands.run(cmd, { onStdout, onStderr, background, timeoutMs: 60_000 默认, cwd, envs, user, shell, stdin, signal, retainOutput })`，background → `CommandHandle.wait/sendStdin`，杀进程走 `Commands.kill(pid)`（SIGKILL）（[sandbox-commands v2.65.0](https://docs.e2b.dev/sdk-reference/js-sdk/v2.65.0/sandbox-commands.md)）；OpenHands 老 Runtime 走 RESTful Action Execution Server（[runtime 架构（legacy 文档）](https://docs.openhands.dev/openhands/usage/architecture/runtime)），新架构已迁到 Agent Server（见 §7）。**三家都满足「流式 + 可中断」**；Gondolin 的取消语义（进程组 SIGKILL）比 E2B 的 per-pid kill 更粗但更可靠。

## 5. 并发与资源限制

【官方】（[Limitations](https://earendil-works.github.io/gondolin/limitations/)）：

- "No Resource Governance"：guest 可在 buffer/queue 上限内烧 CPU/内存；无 per-VM cgroup（#216）→ **并发治理完全是 controller 的责任**。
- 单 VM `memory`（默认 "1G"）/`cpus`（默认 2）在 `VMOptions` 设定；`rootfs.size` 管 overlay。
- 并发沙盒数：无内建上限，= daemon 进程数。
- HTTP 面：`maxHttpBodyBytes/maxHttpResponseBodyBytes`（默认 64 MiB）、`maxQueuedStdinBytes`（8 MiB）等 buffer 上限。

【对照】Daytona 平台侧有资源模型（默认 1 vCPU/1 GB/3 GiB，可 `sandbox.resize()`）与 auto-stop/auto-archive/auto-delete 三层空闲回收；E2B 有套餐级 CPU/内存与 24 h（Pro）连续运行上限。Gondolin = 零平台治理，配合我们 CT 级 cgroup（2C/3 GiB）+ Driver 信号量即可。

【建议】并发上限放 **Driver 层信号量**（CT123 当前 2），超限返回自定义 `sandbox_capacity`；`memory/cpus` 显式传 `VMOptions`，不留默认漂移。

## 6. 文件挂载与 Artifact Store 衔接

【官方】（[VFS](https://earendil-works.github.io/gondolin/vfs/)）：

- **工作区首选** `nativeMounts.host(dir, { readonly, hide, hideWriteMode })`：daemon 机上的目录，daemon 侧服务（virtio-fs），零 controller 往返。本 CT smoke 已验证 `/srv/orbit-gondolin/smoke ↔ /workspace` 双向。
- **Artifact Store 最干净契约** `createObjectMount(provider, { writable, enumeration, commit: "close", cacheTtlMs: 1000, revalidateOnOpen, maxCacheBytes: 256MiB, maxFileBytes, inlineMaxBytes })`：
  - `ObjectProvider` 接口：`stat(path)`（`{ kind, size, mode?, mtimeMs?, … }`）、`readDir(path)` → `[{ name, kind }]`、`readFile(path, range?)`（range offset/length）、`writeFile(path, data, options?)`（整文件替换）；可选 `write(path, offset, data)`/`truncate/unlink/rename/mkdir/…`（缺省 ENOSYS/EROFS）。
  - 大文件读 1 MiB range 懒分片、写回按 1 MiB chunk 一次 `writeFile`；`commit:"close"` 在 guest `close()/fsync()` 时写回，失败浮现为 guest 侧 close 错误。
  - 语义天然对齐对象存储（S3/MinIO/自研 Artifact API）——**只需实现 4 个方法**。
- 性能分层：daemon 侧 native mounts 免往返；JS provider（含 ObjectProvider 的宿主视图 `ObjectVirtualProvider`）每未缓存操作一次往返（元数据缓存 1 s）；transport 上 virtio-fs 比sandboxfs（FUSE over virtio-serial）元数据 ~2–4×、大 I/O ~10–15× 快。**krun 的 virtio-fs 经 runner socket 一次处理一个请求，大 I/O 慢于 QEMU vhost-user**——Linux 上要最快挂载 I/O 可 pin `vmm: "qemu"`（代价：冷启动 ~2.5 s vs krun ~0.9 s，见 CT smoke）。
- **持久化边界**：挂载数据与 tmpfs 不进磁盘 checkpoint、`nativeMounts.memory()`/`MemoryProvider` 随 `vm.close()` 丢失；只有 rootfs 进 checkpoint → **Artifact Store 必须是真相源，VM 是工作副本**。
- 坑（#179）：exec 运行期间对 rootfs/tmpfs 路径的 `vm.fs.readFile/writeFile/deleteFile` 会静默等到所有 exec 结束——文件传输一律走挂载路径（挂载路径由宿主处理，不受影响）。
- 远端 daemon 下：`nativeMounts.host()` 指 **daemon 机**目录（无往返）；controller 侧 `RealFSProvider` 会经 object tier 往返——若 backend 在 Mac、daemon 在 CT，工作区目录应放 CT 内并用 `nativeMounts.host`。

## 7. 成熟项目对照

| 维度 | Gondolin 0.14.0 | OpenHands（软件栈现状） | E2B | Daytona |
| --- | --- | --- | --- | --- |
| 形态 | 库（SDK+CLI），无服务端，daemon=静态 musl 二进制 | Agent Server（Python，REST/WebSocket，`openhands-agent-server`）托管 conversation，工作区 local/Docker/K8s | 托管 Firecracker 微 VM 云 + SDK | 托管容器/VM 平台 + SDK（v0/v2 命名空间） |
| Driver 抽象 | **无 REST，controller 进程内 API**；远端 daemon 走 CBOR over 任意字节管道 | 「每个 conversation 一个 Agent Server 实例」；控制面 = REST/WS；旧 Runtime 抽象（docker/local/remote）已由 Agent Server 替代 | `Sandbox` 类：`create/connect/list/kill/pause/setTimeout` | `daytona.v0.create/get/list` + 状态机（Started/Stopped/Paused/Archived…） |
| 命令执行 | `vm.exec`（流式 AsyncIterable + AbortSignal + 进程组 kill） | TerminalTool 经 Agent Server API（[software-agent-sdk](https://github.com/OpenHands/software-agent-sdk)） | `commands.run`（回调流式、`background:true`、默认 timeout 60 s） | `process.codeRun/executeCommand` |
| 持久化 | 磁盘 checkpoint（无内存快照）；挂载不进快照 | conversation 级状态 + Docker 卷/overlay 挂载（`SANDBOX_VOLUME_OVERLAYS` COW） | `pause()` 保 FS+内存，paused 无限期；`Sandbox.connect(id)` 重连 | Stopped 保 FS / Paused 保 FS+内存 / Archived 进对象存储；`auto_stop_interval` 默认 15 min |
| 生命周期建议 | disposable per task/turn，跑完即弃 | conversation 级长会话（VSCode/Jupyter 插件常驻） | 长驻 + 空闲超时自动 pause | 长驻 + 多级空闲回收 |
| 自托管 | **完全自托管**（Apache-2.0） | 开源自托管 | 云为主（自托管路径非重点） | 云为主 |

来源：[OpenHands runtime 架构（legacy）](https://docs.openhands.dev/openhands/usage/architecture/runtime)、[OpenHands/software-agent-sdk](https://github.com/OpenHands/software-agent-sdk)、[E2B docs](https://docs.e2b.dev)、[E2B lifecycle](https://docs.e2b.dev/sandbox/lifecycle)、[E2B persistence](https://docs.e2b.dev/sandbox/persistence)、[E2B commands reference](https://docs.e2b.dev/sdk-reference/js-sdk/v2.65.0/sandbox-commands.md)、[E2B files reference](https://docs.e2b.dev/sdk-reference/js-sdk/v2.65.0/sandbox-filesystem.md)、[Daytona sandboxes](https://www.daytona.io/docs/en/sandboxes.md)、[Daytona docs](https://www.daytona.io/docs/)。

【建议】Gondolin 与 E2B/Daytona 的差异不是缺功能，而是**把「服务层」留给使用者**：官方刻意不卖 REST 控制面（仓库明确无 `http.createServer` 控制API），我们要补的 L5 Driver 就是 E2B `Sandbox` 类 + Daytona 状态机的自托管等价物，规模约一个薄网关（数百行），不需要引入它们的其余平台面（模板市场、GPU、多租户）。

## 8. 对 Orbit L5 Driver 的最小实施建议

【建议】以下仅为接口/生命周期设计，不涉及超出 L5 的架构改动。

1. **接口**：backend 内定义 `ComputerDriver` 接口（与现有 `PhoneRuntimeHandle` 同层的设备能力抽象）：
   ```ts
   interface ComputerDriver {
     createSession(taskId: string, opts?: { memory?: string; cpus?: number }): Promise<ComputerSession>;
     // ComputerSession:
     //   exec(cmd: string | string[], opts: { cwd?, env?, timeoutMs?, onOutput?(chunk: {stream,text}) })
     //     → Promise<ExecResult & { streamed }>，内部映射 AbortSignal.timeout
     //   fs: { readFile, writeFile, listDir } （仅挂载路径）
     //   close(): Promise<void>
   }
   ```
   2026-11-30 更新（方案 B，见 §2.1）：工具面不再自建——复用 `@earendil-works/pi-coding-agent` 工具工厂 + 注入 Gondolin 版 operations；`ComputerDriver`/网关的 exec/fs 面以 operations 接口（ReadOperations / WriteOperations / EditOperations / BashOperations / LsOperations / FindOperations）为契约。Driver 仍是设备能力层：会话级 VM 生命周期、空闲 TTL、信号量与 Artifact 同步归它，不新增自建模型工具面。
2. **进程/生命周期**：第一版选 **CT 内常驻薄网关**（systemd，专用非 root 用户，`/dev/kvm` 可读），backend ↔ 网关 HTTP/JSON（内网 + token）；网关进程内 import SDK，`VM.create` → per-task `exec` → `vm.close()`。备选「backend 直连远端 daemon」(`native: { command: ["ssh", "root@192.168.211.232", "gondolin", "daemon"], remote: true, …, sandbox: { vmm: "krun" } }`)——少一个组件，但所有 exec/fs/流式往返都走 ssh，且远端默认 qemu 必须显式覆盖；建议作为 PoC 对照，不作为第一版。
3. **同环境互斥**：每 session 一个 VM（1:1）；session 内 exec 串行（Agent 工具语义天然串行），session 间由信号量（MAX_CONCURRENT=2）控制；`sandbox_capacity` 作为可恢复错误返回（对齐 phone_unavailable 模式）。
4. **取消/超时**：工具层 `timeoutMs` → `AbortSignal.timeout`；网关层再加硬性兜底 timer（如 10 min）→ `vm.close()` 强杀整 VM（#182 串口卡死兜底）；boot 阶段 `startTimeoutMs` 显式设置（如 30 s，CT 内镜像已预热）。
5. **Artifact Store 衔接**：第一版 `nativeMounts.host('/srv/gondolin/<session>/workspace')` 挂 `/workspace`，网关在 `close()` 后把目录同步进 Artifact Store（简单、可 `ls` 排障）；第二步实现 Artifact API 的 `ObjectProvider`（4 方法）+ `createObjectMount` 挂 `/artifacts`，去掉网关侧同步。不要用 `vm.fs` 传 rootfs 文件（#179）。
6. **网络**：`createHttpHooks({ allowedHosts })` 白名单**永不为空**（#213 默认 allow-all）；secrets 走 `createHttpHooks({ secrets })` 占位符注入，真值不进 guest，网关日志脱敏。
7. **崩溃恢复**：网关持有的 VM 随网关死（daemon stdin 关闭）——这是可接受语义（工作区在 host 目录，Artifact Store 是真相源）；跨网关重启接管用 `gondolin exec --sock <session>`，仅作逃生通道。

## 9. 对 l6-gondolin.md 现有结论的核对结果

| l6-gondolin.md 记录 | 本轮核对 |
| --- | --- |
| "一个 `gondolind` = 一台 VM = 一个 session"（源码 `session.rs`） | 文档仅**暗示** 1:1（架构页通篇单数），无文档化不变量；源码结论本轮未复核 → 保留 PoC 项 |
| SDK 表面（`vm.start/checkpoint/close/enableIngress`、`startTimeoutMs` 120 s、`createObjectMount` commit:"close" 1 MiB、`nativeMounts.host`） | 与官方 SDK/VFS 文档**一致** |
| "冷启动 <1 s（官方口径）" | 一致；补充：**krun 的 virtio-fs 大 I/O 慢于 QEMU vhost-user**（limitations 页），需最快挂载 I/O 时 Linux 可 pin qemu |
| #213 默认 allow-all | 官方 hooks/limitations 页面未直接复述该默认值，但 smoke.sh（2026-11-29）实测白名单外 host 返回 403，行为成立；网关侧「白名单永不为空」结论维持 |
| #216 无资源治理 | limitations 页 "No Resource Governance" 原文确认 |
| #179 exec 期间 vm.fs 挂起 | VFS 文档确认路径路由（挂载路径宿主处理，rootfs/tmpfs 走 guest），#179 行为未在文档正面描述 → 维持规避策略 |

## 10. 待 PoC 验证项

| # | 待验证 | 方法 |
| --- | --- | --- |
| 1 | `gondolind` 严格 1 VM/daemon | 起 2 个 `VM.create` 后 `pgrep -c gondolind`（CT 内） |
| 2 | 远端 daemon（Mac→CT ssh）模式下 krun + 流式 exec 的往返延迟 | `native: { command: ["ssh", …], remote: true, sandbox: { vmm: "krun" } }` 跑 5 次冷启动 + 1 MB 流式输出 |
| 3 | `ObjectProvider`（对接 Artifact Store 后端）写回失败语义（`commit:"close"` 时 guest `close()` 报错路径，0.14.0 sandboxfs 下 close 可能静默成功——文档注明需 >0.14.0 daemon） | 单测 + 大文件往返 |
| 4 | exec 流式背压：不消费流时命令是否真挂住、credit window 实测值 | `sleep`+`yes` 用例 |
| 5 | 同 VM 并发 exec × 挂载 I/O 的争用（npm install 期间读挂载文件） | 并发用例 + 计时 |
| 6 | 网关崩溃后 `exec --sock` 接管存量 VM 的可用性与限制（#131） | 手动 kill 网关进程复现 |
| 7 | checkpoint 文件搬入 Artifact Store 再跨 CT resume 的完整性（buildId 匹配） | 快照→上传→新 session resume |
| 8 | 并发 2 × krun virtio-fs 大 I/O 的实际吞吐（是否需要 pin qemu） | `dd` 往返计时对照 `vmm: "qemu"` |
| 9 | pi-coding-agent 1.4.0 工具工厂（§2.1 方案 B）在 headless `createAgentSession` 路径注册可用、无扩展环境隐藏依赖；operations 契约方法签名清单 | backend 本地 stub operations + tsx 临时脚本（不碰 PVE），报告写 [l5-pi-toolshell-poc.md](l5-pi-toolshell-poc.md) |

> **2026-11-30 实测更新**：#1（1 VM = 1 进程）与 checkpoint/resume 基线已实测，详见 [l5-computer-driver-poc.md](l5-computer-driver-poc.md)。要点：0.14.0 krun 实为 1 gondolin-krun-runner = 1 VM（无 gondolind 中间进程），成立；但 **SIGKILL 控制器后 runner 成孤儿、VM 不死**（网关须 systemd KillMode=control-group 兜底）；checkpoint → resume **保留 rootfs 已装环境且 boot 仅 18 ms**，但 **resume 不会自动重挂 vfs.mounts，必须显式传入**。
> **2026-11-30 实测更新 #2**：#9 已实测通过（15/15），详见 [l5-pi-toolshell-poc.md](l5-pi-toolshell-poc.md)。要点：7 工厂 headless `createAgentSession` 注册全部可用、operations 契约清单已产出；**唯一例外 Grep 不能走 operations 注入**（execute 无条件 ensureTool 宿主 rg），须自定义 execute；L5 会话须以 cwd=guest `/workspace` 创建。

## 11. 来源清单（访问日期均为 2026-11-29）

官方（Gondolin）：
- 仓库与 README：<https://github.com/earendil-works/gondolin>
- npm 元数据：<https://registry.npmjs.org/@earendil-works/gondolin>
- SDK 参考：<https://earendil-works.github.io/gondolin/sdk/>
- Running Commands：<https://earendil-works.github.io/gondolin/exec/>
- Architecture：<https://earendil-works.github.io/gondolin/architecture/>
- Remote Machines：<https://earendil-works.github.io/gondolin/remote/>
- Files & Mounts (VFS)：<https://earendil-works.github.io/gondolin/vfs/>
- Limitations：<https://earendil-works.github.io/gondolin/limitations/>
- CLI Reference：<https://earendil-works.github.io/gondolin/cli/>
- Pi 扩展示例：<https://github.com/earendil-works/gondolin/blob/main/host/examples/pi-gondolin.ts>

对照项目：
- OpenHands Runtime 架构（legacy 文档，含 Docker Runtime/插件/挂载）：<https://docs.openhands.dev/openhands/usage/architecture/runtime>
- OpenHands 软件栈边界（Agent Server / typescript-client / automation）：<https://github.com/OpenHands/OpenHands> 与 <https://github.com/OpenHands/software-agent-sdk>
- E2B 文档首页：<https://docs.e2b.dev>；生命周期：<https://docs.e2b.dev/sandbox/lifecycle>；持久化：<https://docs.e2b.dev/sandbox/persistence>
- E2B TS SDK commands：<https://docs.e2b.dev/sdk-reference/js-sdk/v2.65.0/sandbox-commands.md>；files：<https://docs.e2b.dev/sdk-reference/js-sdk/v2.65.0/sandbox-filesystem.md>；索引：<https://docs.e2b.dev/llms.txt>
- Daytona 文档：<https://www.daytona.io/docs/>；sandbox 生命周期与执行 API：<https://www.daytona.io/docs/en/sandboxes.md>

项目内：
- L6 Gondolin 调研与部署：<l6-gondolin.md>；沙盒 README 与 smoke：`sandbox/gondolin/README.md`、`sandbox/gondolin/smoke.sh`（2026-11-29 实测）
