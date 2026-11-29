# Redroid 在 PVE 上的生产化方案调研（Android Sandbox / L6）

> 调研范围：redroid 官方文档仓库 [remote-android/redroid-doc](https://github.com/remote-android/redroid-doc)、其指向的镜像与 issue/PR、PVE 官方文档。
> 约束：本文只做桌面调研，未访问 PVE、未部署、未改项目代码。凡是文档未写明、只能从社区 issue 推断的内容，均标注「待确认」。
> 现状：Orbit 已有一个 Android 14 x86_64 redroid，跑在 PVE 虚拟机内（`192.168.211.230:5555`），宿主侧用 adb + 自研 AccessibilityService RPC 采集与操作。

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 部署形态 | **推荐沿用「PVE VM + Docker」**，把 VM 当 Android 沙盒节点；不建议现在把 redroid 直接搬进 PVE 特权 LXC；PVE 原生 LXC 方案（redroid-pve）只作后续密度优化备选 |
| 内核依赖 | redroid 硬性要求 **binderfs**；ashmem 在 5.18+ 已被 memfd 取代；PVE 无 `linux-modules-extra` 包，需依赖自带 `binder_linux` 或自编译 —— 这点也是推荐 VM 的主因 |
| 多实例 | 单宿主可跑多容器，但**必须 binderfs + 每实例独立 `/data` + 独立宿主端口**；并发冷启动会让 ADB 不稳定（社区未解决），建议**串行拉起** |
| 启动耗时 | 社区数据：容器 boot 约 6–10s（Debian 13 打补丁后）/ 30–50s（Docker-in-LXC 含 dockerd，第三方自述）；我们自己的基线**待实测** |
| 镜像 | 生产固定 `redroid/redroid:14.0.0_64only-latest` 的 **digest**；官方无 GApps 变体；14 镜像最后构建于 2024-05-28，安全补丁停滞是长期风险 |
| 截图/观察 | 无 GPU 时 SwiftShader 软渲染，720P + 单帧截图是正确取舍；scrcpy 路径在 720p30 约耗 **274% 单核**，hwcodec 仅 Intel iGPU 有半成品实现，不建议现在投入 |
| 安全 | 5555 是**明文、无 TLS** 的 adb；redroid 官方明确警告暴露会「容器甚至宿主被入侵」；特权容器放大了风险。必须做网络隔离，禁止 LAN 直接暴露 |
| 最大风险 | ① 特权容器 = 无强隔离，Android 逃逸即宿主失守；② 多实例并发 boot 的 ADB 不稳定（#904 未解决）；③ 14 镜像两年未更新；④ PVE 内核 binder 能力需现场验证 |

---

## 1. 宿主内核要求与部署形态

### 1.1 redroid 的硬性内核要求

官方 `deploy/README.md` 列出的 **mandatory kernel features**：

- **binderfs**（Android IPC，必须）
- **ashmem / memfd**（共享内存；ashmem 已废弃，5.18+ 内核用 memfd 替代）
- **IPv6**
- **ION / DMA-BUF Heaps**（图形/媒体缓冲区；scrcpy 路径还额外依赖 `/dev/dma_heap`）
- **4KB page size**

来源：[deploy/README.md](https://github.com/remote-android/redroid-doc/tree/master/deploy)（原文：[deploy README](https://github.com/remote-android/redroid-doc/blob/master/deploy/README.md)）

对应的内核配置项（社区核对清单）：

```
CONFIG_ANDROID=y
CONFIG_ANDROID_BINDER_IPC=y
CONFIG_ANDROID_BINDERFS=y
CONFIG_ANDROID_BINDER_DEVICES="binder,hwbinder,vndbinder"
CONFIG_ASHMEM=y            # 可选，5.18+ 可不用
CONFIG_DMABUF_HEAPS=y
CONFIG_IPV6_MULTIPLE_TABLES=y
```

来源：[Debian 部署页](https://github.com/remote-android/redroid-doc/blob/master/deploy/debian.md)、[Kali 上的实际内核配置片段（#407）](https://github.com/remote-android/redroid-doc/issues/407)

### 1.2 各发行版的内核供给情况

| 发行版/内核 | binder | ashmem | 备注 |
|---|---|---|---|
| Ubuntu 20.04/22.04/24.04 | `linux-modules-extra-$(uname -r)` 提供 `binder_linux`，`modprobe` 即可 | 5.18+ 无 ashmem，用 `androidboot.use_memfd=1` | 官方 Quick Start 以 Ubuntu 20.04 为例 |
| Debian 11/12 | 内核自带 binder 模块（`modprobe binder_linux`） | **没有 ashmem** | 官方 Debian 页给的是「挂载独立 binder 设备」写法；社区确认 Debian 12 有 binder 无 ashmem |
| PVE 8/9（Debian 用户态 + 自研内核） | 社区指南在 PVE 上 `modprobe binder_linux` 成功；但 **PVE 没有 `linux-modules-extra` 包** | 需 `use_memfd=1` 绕过 | PVE 内核升级后模块可能消失，升级前要 `modinfo binder_linux` 复验 |
| 无 binder 的内核 | 用 redroid 官方 `redroid-modules` 仓库按发行版编译 / DKMS / 重编内核 | 同上 | 成本高，不建议作为生产路径 |

来源：[官方 Debian 部署页](https://github.com/remote-android/redroid-doc/blob/master/deploy/debian.md)、[Proxmox 论坛：PVE 没有 linux-modules-extra](https://forum.proxmox.com/threads/how-to-install-linux-modules-extra-under-pve.143364/)、[PVE 内 Docker 跑 redroid 指南 #935](https://github.com/remote-android/redroid-doc/issues/935)

> **PVE 现场核对（部署前必做，三条命令定生死）**
> ```bash
> modinfo binder_linux                  # 模块是否存在
> grep binder /proc/filesystems         # 是否已有 binderfs
> ls /dev/binderfs 2>/dev/null          # 是否已挂载
> ```
> 三条都过 → 可评估 LXC 直跑；任一不过且不想动宿主内核 → 走 VM。**当前这台 PVE 的实际结果待确认。**

### 1.3 PVE 上三种形态对比

| 维度 | A. PVE 特权 LXC + Docker | B. PVE VM + Docker（现状） | C. PVE 原生 LXC（redroid-pve） |
|---|---|---|---|
| 拓扑 | PVE → 特权 LXC → Docker → redroid | PVE → Ubuntu VM → Docker → redroid | PVE → Android CT（无 Docker） |
| binder 来源 | PVE 宿主内核 | **VM 自己的内核**（Ubuntu 自带） | PVE 宿主内核 |
| 对宿主内核的依赖 | 强（PVE 升级可能失效） | **无** | 强 |
| 隔离强度 | 低：`--privileged` + `c *:* rwm`，容器≈宿主 root | 中：爆炸半径限制在 VM 内 | 中：可 `unprivileged:1`（需 AOSP 补丁） |
| 单实例开销 | 低 | 高（VM 常驻 1–2GB） | 最低（项目自述比 Docker-in-LXC 省 1.5GB+） |
| 生命周期 | Docker API（PVE 面板看不到 Android 实例） | Docker API（同上） | **PVE 原生 API**：启停、配额、快照 |
| 快照/备份 | VM 级 | VM 级（整机） | **单实例级**（需 ZFS/LVM-thin） |
| 冷启动 | 30–50s（第三方自述） | 与 A 同量级 + VM 启动 | ~5s（第三方自述） |
| 成熟度 | 一份社区指南（#935），非官方 | 官方 Quick Start 路径 | 单人维护、12 star、仅 Android 13、需打 AOSP 补丁 |
| 结论 | **备选**，等 PVE 内核验证 + 接受特权风险后再评估 | **推荐，当前生产基线** | **不推荐生产**，只作后续密度优化参考 |

来源：#935 指南（LXC 配置、binderfs systemd unit、`use_memfd=1`）、[redroid-pve README](https://github.com/hqw700/redroid-pve)（5s 冷启、1.5GB 开销、非特权补丁、秒级快照，均为项目自述）

**推荐 B 的四个理由：**

1. **不碰 PVE 宿主内核**：binder 需求随内核版本变化（5.18 砍 ashmem、6.x 要 memfd），在 VM 里换内核/装 `linux-modules-extra` 的成本远低于在 PVE 上 DKMS 或重编内核。
2. **失败半径可控**：redroid 默认必须 `--privileged`（社区多次尝试非特权均失败，见 [#591](https://github.com/remote-android/redroid-doc/issues/591)；除非像 redroid-pve 那样打 AOSP 补丁），特权容器一旦被 Android 侧应用利用，逃逸成本极低。放进专用 VM 后，最坏情况只丢一台沙盒 VM。
3. **PVE 生态原生**：VM 可用 `qm snapshot` / `vzdump` / HA / 迁移；GPU 直通是标准 PCIe passthrough，不需要在 LXC 里折腾 `/dev/dri` 的 cgroup 规则。
4. **可复现**：官方 Quick Start 就是「Linux 主机 + Docker」，VM 内与裸机 Ubuntu 完全一致，不依赖某份社区 LXC 指南。

**B 的代价（要接受）：** 每台 VM 多 1–2GB 常驻；单 VM 是故障域，实例密度受 VM 规格限制；单实例快照只能退化为「VM 快照」或「停容器后备份 `/data`」。

**C 的定位：** redroid-pve 用 AOSP 补丁解决了非特权 binderfs、`RLIMIT_NICE`、`/dev` tmpfs 128MB、属性区 SIGBUS 四个问题，思路上很有价值；但单人维护、仅 Android 13 x86_64、模板 639MiB、需要跟着 AOSP 打补丁，**不适合作为「装完就不管」的生产底座**。等我们把 PVE 内核 binder 验证清楚、且实例数上到十几台时再评估。

---

## 2. 多实例

### 2.1 关键前提：binderfs

官方 Debian 页明确写：

> "try enable binderfs in kernel to run unlimited redroid containers; no need to mount binder devices if binderfs enabled"

反过来，如果内核只有 binder 设备节点、没有 binderfs，多实例会出现「只有第一个容器能用，其余 offline」——[#559](https://github.com/remote-android/redroid-doc/issues/559) 就是 Debian 11 上挂不同 `/dev/binder*` 仍然失败。**多实例的第一前提是 `CONFIG_ANDROID_BINDERFS=y`。**

### 2.2 端口与命名

- 容器内 adbd 恒为 **5555**；宿主侧每个实例映射不同端口。
- **不要占用宿主 5555**（常与其它服务/本机 adb 冲突）；建议从 `15555` 起递增。
- 建议绑定到管理地址而非 `0.0.0.0`：`-p 127.0.0.1:15555:5555`（见第 6 节）。
- 命名：`orbit-android-<id>`，数据目录 `/srv/orbit/android/<id>/data`，端口 `15555 + id`。

### 2.3 资源规划

官方文档没有给内存基线，只有第三方项目自述「Docker-in-LXC 额外 1.5GB+ 常驻」。实践中按下面规划并实测校准：

| 项 | 建议值 | 说明 |
|---|---|---|
| 每实例 vCPU | 2 | 软渲染 + 截图是 CPU 型负载；密集操作时给 2–4 |
| 每实例内存 | 3GB（起步） | 社区经验：2GB 以下在大 App 场景容易 OOM，需实测校准 |
| 每实例磁盘 | 8–16GB | 镜像 ~700MB + `/data` 增长 |
| 单 VM 实例数 | 8C/16G → 3 个（6C/9G，留 2C/7G）；扩到 10C/24G 可跑 4 个 | 留余量给 VM 自身与 dockerd |
| 并发冷启动 | **1** | 见 #904，第二实例 boot 会拖垮 ADB |

**注意：Android 看不到 cgroup 限制。** [#943](https://github.com/remote-android/redroid-doc/issues/943) 报告 `--memory 2g` 时 Android 仍看到宿主 63.6GB，导致系统不主动回收、最终被 cgroup OOM kill。规划时要按「Android 以为自己有全部内存」来留余量；LXC 形态可用 lxcfs 修正，Docker 形态暂无官方方案（待确认）。

### 2.4 启动/销毁耗时

| 场景 | 数据 | 来源/性质 |
|---|---|---|
| redroid 12/14 在 Debian 13 上 boot | **6–10s** | PR #940（未合并）的 `nokernel/run.sh` 方案 |
| 不加补丁的 stock 镜像 | 12/13 在 1s 内退出，14 直接不启动 | 同上（说明内核特性缺失会「秒退」，不是慢） |
| Docker-in-LXC 冷启（含 LXC + dockerd） | **30–50s** | redroid-pve README，第三方自述 |
| PVE 原生 LXC 冷启 | **~5s** | 同上，第三方自述 |
| 我们当前实例 | **待实测**（建议按「容器 boot ≤ 90s、首次空 `/data` ≤ 180s」做验收线） | — |

销毁是 `docker rm -f`，毫秒级；真正的成本在「下次冷启动」和「首次初始化 `/data`」。按需拉起临时实例**可行**，但必须：

- 镜像预拉取到本地（不要 `--pull always`，否则每次实例化都在等网络）；
- 串行创建，前一个 `sys.boot_completed=1` 后再起下一个；
- 端口/数据目录/实例名由编排层分配，adbd 的 `adb disconnect` 在销毁后清理。

### 2.5 隔离性

- **有**：独立 mount/pid/net/uts 命名空间，独立 `/data`，独立端口。
- **没有**：独立内核；所有实例共享宿主 binder 驱动；特权容器共享宿主设备与 capability；GPU 直通时共享同一块 GPU。
- 实际影响：一个实例里的 root 进程可以读写宿主设备节点；Android 侧的内核/binder 漏洞可升级为宿主逃逸。**redroid 是容器不是虚拟机，不能当多租户安全边界。**
- 已知多实例故障：[#677](https://github.com/remote-android/redroid-doc/issues/677)（只有第一个能 ADB，重启宿主后恢复，原因未知）、[#904](https://github.com/remote-android/redroid-doc/issues/904)（251GB 内存的宿主上，第二个实例 boot 就让 ADB 超时，未解决）。

---

## 3. 镜像与版本

### 3.1 官方镜像矩阵（Android 14 相关）

Docker Hub 上 `redroid/redroid` 的 14.0.0 只有两种变体（外加日期 tag）：

| Tag | amd64 大小 | 最后 push | 说明 |
|---|---|---|---|
| `14.0.0-latest` | 873,334,931 B (~833 MiB) | **2024-05-28** | 含 32 位支持（多 ABI），镜像更大 |
| `14.0.0_64only-latest` | 709,080,321 B (~676 MiB) | **2024-05-28** | 纯 64 位，体积小、启动略快 |
| `14.0.0-240527` / `14.0.0_64only-240527` | 同上 | 2024-05-28 | 固定日期 tag，适合 pin |

来源：[Docker Hub tags API](https://hub.docker.com/r/redroid/redroid/tags)

对比其他版本：`15.0.0_64only-latest` 与 `16.0.0_64only-latest` 最后 push 都是 **2025-06-29**，比 14 新一年。

### 3.2 选型建议

- **生产基线：`redroid/redroid:14.0.0_64only-latest`，按 digest pin**（当前 digest `sha256:0a611199ba2e0b5d60af39b3327a517f6407231f4352114ed3bd3cbfe2be69aa`）。理由：与现有实例一致；15/16 有明确回归（[#862](https://github.com/remote-android/redroid-doc/issues/862) scrcpy `InputManagerGlobal` NPE + `settings` 服务缺失；[#869](https://github.com/remote-android/redroid-doc/issues/869) 16 在 Ubuntu 22.04/24.04 ARM 上失败；[#865](https://github.com/remote-android/redroid-doc/issues/865) 15/16 binder 打不开）。
- **如果现有实例跑 32 位 App**：用 `14.0.0-latest`（多 ABI）。先用 `adb shell getprop ro.product.cpu.abilist` 确认现有实例的 ABI，再决定 —— **待确认**。
- **GApps**：官方镜像**不含 GMS**。README 只说明可用 Open GApps / MicroG / MindTheGapps 自行构建（`android-builder-docker`）；官方镜像矩阵里没有 GApps 变体。我们的场景以国内 App 为主，建议**不预装 GMS**；确有 Play Services 依赖时再自建镜像（会增加体积、启动时间和维护成本）。
- **GPU 变体**：没有单独的「GPU 镜像」。所有官方镜像都支持 `androidboot.redroid_gpu_mode=host` + 挂 `/dev/dri`，是否需要 GPU 是**运行时参数**，不是镜像 tag。
- **Native bridge**：README 称发布镜像已内置 `libndk_translation`；但 [#933](https://github.com/remote-android/redroid-doc/issues/933) 指出 15 之后的 x86_64 镜像虽然声明 `arm64-v8a`，却没带 `libnb.so`，ARM-only App 会崩。14 镜像是否完整内置**待确认**（`getprop ro.dalvik.vm.native.bridge` + 装一个 ARM-only APK 验证）。

### 3.3 版本升级流程

redroid 官方没有提供原地升级机制或文档，Android 大版本之间 `/data` 也不保证兼容。推荐「蓝绿替换」：

1. 新镜像按 digest 写成新的 compose service（新数据目录、新端口）；
2. 冷启动 → 等 `sys.boot_completed=1`；
3. 装同一套 APK、跑 smoke test（第 7 节）；
4. 控制面切换 adb endpoint；
5. 旧容器保留 1–2 天做回滚，再删数据目录。

**不要**把 14 的 `/data` 直接挂给 15/16 用；也不要用 `-latest` 滚更（14 的 latest 已经两年没动，但 15/16 的 latest 曾出现回归）。

### 3.4 镜像陈旧风险

14.0.0 最后构建 2024-05-28，意味着镜像构建时间停留在两年半前，安全补丁级别不会晚于 2024-05（具体 SPL 待确认）。对一个会登录真实 App 的 Agent 沙盒，这是**长期风险**，不是当下阻塞项。缓解：

- 沙盒内不存长期凭证，登录用一次性/可撤销会话；
- 每个实例独立 `/data`，任务结束即销毁；
- 把「升级到 15.0.0_64only-240905（回归前的最后一个 15 版本）」列为 2027-Q2 评估项（[#862](https://github.com/remote-android/redroid-doc/issues/862) 提到 240905 正常）。

---

## 4. 显示与观察性能

### 4.1 无 GPU 时到底慢在哪

- 默认 `androidboot.redroid_gpu_mode=guest` → **SwiftShader 纯 CPU 合成**，官方默认 FPS 只有 **15**（有 GPU 时 30）。
- `screencap` / AccessibilityService 截图都要走 SurfaceFlinger 合成 + 一次 GPU→CPU 回读，再 PNG 编码；分辨率越高越贵。这也是我们选 720P（`screenshot_max_edge=1280`、`screenshot_max_pixels=921600`）的原因。
- 官方也承认媒体编码路径「拷贝 GPU 帧导致 CPU 高」，计划改成「GPU 渲染、CPU 编码」（[#94](https://github.com/remote-android/redroid-doc/issues/94)，2022 年提出，仍未完成）。

### 4.2 scrcpy 与 hwcodec

| 事实 | 数据/说明 | 来源 |
|---|---|---|
| stock 镜像只有软件 H.264 编码器 | `OMX.google.h264.encoder` | [#535](https://github.com/remote-android/redroid-doc/issues/535) |
| 720p30 动画内容，scrcpy 路径总 CPU | **~274% 单核**（streamer + device） | PR #939 实测 |
| 720p30，hwc 直读路径总 CPU | **~136% 单核**（约为 scrcpy 一半） | 同上 |
| scrcpy 路径的内核前提 | 需要 `CONFIG_DMABUF_HEAPS`（`/dev/dma_heap`） | PR #939、[#407](https://github.com/remote-android/redroid-doc/issues/407) |
| 开启硬件编码的条件 | `gpu_mode=host` + `/dev/dri` 直通 + 厂商 OMX 编码器 | [#847](https://github.com/remote-android/redroid-doc/issues/847) |
| 实际可用的 hwcodec | 仅见 Intel iGPU 的 `RedroidAVCEnc` **预编译半成品**（`setBitRate()` 未实现） | [#847](https://github.com/remote-android/redroid-doc/issues/847) |
| AMD/NVIDIA VA-API | 官方未提供通用路径；AMD VA-API 请求已关闭（#172），仅 Intel VA-API 仍开着（#131） | [#94](https://github.com/remote-android/redroid-doc/issues/94)、[#131](https://github.com/remote-android/redroid-doc/issues/131)、[#172](https://github.com/remote-android/redroid-doc/issues/172) |

**结论：**

- 我们的 Agent 是「动作后取一帧」，**scrcpy 不在关键路径上**，不需要为了截图去开 hwcodec。当前 720P + AccessibilityService 截图的方案是合理的。
- 只有在需要「连续视频流/实时投屏」时，hwcodec 才有意义；而它的门槛是 **Intel iGPU + GPU 直通 + 半成品编码器**，收益是降 CPU，不是降单帧延迟。
- 升级路径按优先级：
  1. **保持现状**：720P、`fps=30`（不要让默认 15 拖慢动画类 App 的等待判定）；
  2. 需要连续流时，评估 **WebRTC hwc 路径**（PR #939，未合并）：视频路径 CPU 减半、不依赖 `/dev/dma_heap`，但要接受「未合并、hwc 仅测过 redroid 14」的风险；
  3. 有 Intel iGPU 且实例密度受 CPU 限制时，再评估 `gpu_mode=host` + 直通；
  4. 不建议为省 CPU 降分辨率到 540P 以下——会直接影响视觉定位精度。

### 4.3 量化基线怎么测

```bash
# 单帧截图延迟（PNG 编码 + adb 传输都算在内）
for i in $(seq 1 20); do
  s=$(python3 -c 'import time;print(int(time.time()*1000))')
  adb -s "$SERIAL" exec-out screencap -p > /dev/null
  e=$(python3 -c 'import time;print(int(time.time()*1000))')
  echo $((e-s))
done | sort -n | awk '{a[NR]=$1} END {print "p50="a[int(NR*0.5)], "p95="a[int(NR*0.95)]}'
```

- 验收线（初始值，需按实测校准）：**p50 ≤ 1000ms、p95 ≤ 1500ms @720P**。
- 同时记录 `dumpsys gfxinfo <pkg>` 的 jank 比例，区分「截图慢」和「App 本身掉帧」。
- 我们项目内的健康基线是单次采集 0.6–0.8s；若明显高于此，先查隧道/负载，再查实例（项目内既有运维基线）。

---

## 5. 持久化与恢复

### 5.1 数据持久化

- 官方做法：`-v ~/data:/data`，`/data` 就是 Android 的 data 分区。**首次挂空目录会初始化，耗时明显长于后续启动**（待实测）。
- 每实例必须独立目录：`/srv/orbit/android/<id>/data`。同一 `/data` 同时给两个实例用**没有官方保证**，[#846](https://github.com/remote-android/redroid-doc/issues/846) 也只是「保证同一时间只跑一个」的提议，无人回答安全性。
- 省磁盘/快速克隆：`androidboot.use_redroid_overlayfs=1`，配 `/data-base`（共享基础数据）+ `/data-diff`（实例私有增量）。官方只给了参数说明，没有给完整操作流程；**建议先做 PoC 再上生产（待确认）**。
- 跨 Android 大版本不要复用 `/data`（社区经验，非官方文档）。

### 5.2 快照/克隆/备份

| 层级 | 做法 | 限制 |
|---|---|---|
| redroid | 无内置快照 | 只能停容器后拷 `/data`，或 `docker commit` 系统层（不含外部 `/data`） |
| Docker | 停容器 → `tar` 数据目录；或 `docker export`（仅文件系统，不含数据卷） | 运行中拷贝不是崩溃一致 |
| PVE VM | `qm snapshot` / `vzdump`，可含内存 | 整机粒度；含 RAM 的快照对 virtiofs 等设备有限制；回滚后时钟需同步 |
| PVE LXC（若走形态 A/C） | `pct snapshot`，需底层存储支持（ZFS/LVM-thin）；**bind mount 不参与快照** | 容器会被冻结；FUSE 挂载会干扰快照 |

来源：[PVE 容器文档](https://pve.proxmox.com/pve-docs/chapter-pct.html)、[PVE VM 文档](https://pve.proxmox.com/pve-docs/chapter-qm.html)

**推荐组合：**

- 日常：每实例 `data` 目录 + 每日停容器 `tar`（或 VM 内 ZFS 快照）；
- 重大操作前：`qm snapshot <vmid> pre-<task>`（含 RAM 可选），失败即 `qm rollback`；
- 镜像升级：保留旧容器 + 旧数据目录，不覆盖。

### 5.3 崩溃自动恢复

社区没有官方 supervisor，常见做法是「Docker 重启策略 + 外部探针」：

```yaml
restart: unless-stopped
healthcheck:
  test: ["CMD-SHELL", "getprop sys.boot_completed 2>/dev/null | grep -q 1"]
  interval: 30s
  timeout: 10s
  retries: 3
  start_period: 180s
```

- 外层再加一个 watchdog：连续 N 次 healthcheck 失败 → `docker restart`；仍失败 → 重建容器（保留 `/data`）。
- VM 级用 PVE HA（需要共享存储/集群）或 systemd 守护 compose。
- **注意**：崩溃恢复不是万能的。内核特性缺失时 stock 镜像会「秒退」而不是慢启动（PR #940），这类失败靠重启策略救不回来，必须前置 preflight 检查（binderfs、dma_heap、memfd）。
- 已知未解决问题：[#904](https://github.com/remote-android/redroid-doc/issues/904) 的并发 boot ADB 不稳定；[#266](https://github.com/remote-android/redroid-doc/issues/266) 的容器跑一段时间后停止且不自动恢复（AWS ARM，根因未定）。

---

## 6. 网络与安全

### 6.1 风险事实

1. **adb over TCP 是明文**，协议本身不带 TLS（Android 11+ 的无线调试走 pairing/TLS，redroid 用的是更老的 `adb tcpip 5555` 路径）。官方 adb 文档描述的 `adb tcpip 5555` 流程**没有配对步骤**。
2. **redroid 官方 README 明确警告**：
   > "Should NOT expose adb port on public network, otherwise redroid container (even host OS) may get compromised"
3. **容器是 `--privileged`**：能访问宿主设备节点、加载内核模块；adb shell 进入后逃逸成本极低，这是「整机级」风险，不是「应用级」风险。
4. 社区确实支持预置 adb 公钥：`-e ADBKEY="$(cat ~/.android/adbkey)"`（[#792](https://github.com/remote-android/redroid-doc/issues/792) 的实际用法，非官方文档）。但镜像默认 `ro.adb.secure` 是否为 0、是否默认免授权，**官方文档未写明 → 待确认**（进实例 `getprop ro.adb.secure ro.debuggable` 即可验证）。
5. adbd 可能只监听 IPv6：`[::]:5555`，导致 `-p` 映射后 IPv4 连不上（[#917](https://github.com/remote-android/redroid-doc/issues/917)）。部署时要实测 IPv4。

### 6.2 推荐加固

| 措施 | 做法 |
|---|---|
| 不暴露 5555 到 LAN | VM 上 `-p 127.0.0.1:15555:5555`；控制面通过 SSH 隧道或 WireGuard 访问 |
| 网络隔离 | Android 沙盒 VM 放独立 bridge/VLAN，禁止路由到办公网/管理网；只放行必要的出站 |
| 主机防火墙 | PVE firewall 或 nftables 只允许控制面 IP 访问隧道端口；禁止 WAN 入站 |
| adb 认证 | 生成专用 adb key，`-e ADBKEY` 预置（社区用法，需实测）；验证 `ro.adb.secure=1`；不要复用开发者个人 key |
| 生命周期隔离 | 每任务结束销毁实例；敏感任务用一次性实例 + 快照回滚 |
| 凭证 | 沙盒内不落长期 token；登录态视为可弃 |
| 控制面 | 不要把 Docker socket 暴露成 TCP；用 SSH 执行 compose，或 VM 内跑一个只做白名单动作的小 agent |
| 审计 | 记录每次 `adb connect` 来源、实例 ID、任务 ID；异常 shell 命令告警 |

> 现状差距：我们目前从工作站直接 `adb connect 192.168.211.230:5555`，属于「LAN 直连」。如果这台 PVE 与办公网同网段，应尽快改为「VM 本地绑定 + SSH 隧道」，至少加来源 IP 白名单。

---

## 7. 生产化方案草案

### 7.1 部署形态

**PVE VM（Ubuntu 24.04 LTS）+ Docker Compose，一台 VM 作为一个 Android 沙盒节点。**

```
PVE 宿主（不动内核）
└── VM: orbit-android-01  (8 vCPU / 16 GB / 120 GB, ZFS 或 LVM-thin)
    ├── docker: orbit-android-01  → 127.0.0.1:15555
    ├── docker: orbit-android-02  → 127.0.0.1:15556
    └── docker: orbit-android-03  → 127.0.0.1:15557
```

- VM 用途单一：只跑 redroid，不放其它服务/凭证。
- 存储放支持快照的存储（ZFS/LVM-thin），便于 `qm snapshot`。
- 控制面：Environment Manager → SSH（或 VM 内受限 agent）→ `docker compose up/down`；不直接把 Docker socket 暴露到网络。
- 扩容：加 VM，而不是在一台 VM 里无限堆实例（故障域 + 并发 boot 限制）。

### 7.2 多实例规划（单 VM 8C/16G）

| 实例 | 宿主端口 | vCPU | 内存 | 数据目录 |
|---|---|---|---|---|
| orbit-android-01 | 127.0.0.1:15555 | 2 | 3 GB | /srv/orbit/android/01/data |
| orbit-android-02 | 127.0.0.1:15556 | 2 | 3 GB | /srv/orbit/android/02/data |
| orbit-android-03 | 127.0.0.1:15557 | 2 | 3 GB | /srv/orbit/android/03/data |

- 3 个实例共 6C/9G，预留 2C/7G 给 VM 与 dockerd。
- 第 4 个实例之前先把 VM 扩到 10C/24G，不要靠超卖 CPU 硬塞。
- 冷启动串行：编排层用文件锁/队列保证同一时刻只有一个实例在 boot。
- 端口分配由编排层维护，销毁后回收；`adb disconnect` 清理宿主 adb server 缓存。

### 7.3 Compose 草案

```yaml
name: orbit-android

x-android-common: &android-common
  image: redroid/redroid:14.0.0_64only-latest@sha256:0a611199ba2e0b5d60af39b3327a517f6407231f4352114ed3bd3cbfe2be69aa
  privileged: true
  restart: unless-stopped
  command:
    - androidboot.redroid_width=720
    - androidboot.redroid_height=1280
    - androidboot.redroid_dpi=320
    - androidboot.redroid_fps=30
    - androidboot.redroid_gpu_mode=guest
    - androidboot.use_memfd=1
  mem_limit: 3g
  memswap_limit: 3g
  healthcheck:
    test: ["CMD-SHELL", "getprop sys.boot_completed 2>/dev/null | grep -q 1"]
    interval: 30s
    timeout: 10s
    retries: 3
    start_period: 180s

services:
  android-01:
    <<: *android-common
    container_name: orbit-android-01
    cpus: 2.0
    ports: ["127.0.0.1:15555:5555"]
    volumes: ["/srv/orbit/android/01/data:/data"]

  android-02:
    <<: *android-common
    container_name: orbit-android-02
    cpus: 2.0
    ports: ["127.0.0.1:15556:5555"]
    volumes: ["/srv/orbit/android/02/data:/data"]
```

单实例等价命令：

```bash
docker run -d --name orbit-android-01 \
  --privileged --restart unless-stopped \
  --cpus=2 --memory=3g --memory-swap=3g \
  -p 127.0.0.1:15555:5555 \
  -v /srv/orbit/android/01/data:/data \
  redroid/redroid:14.0.0_64only-latest@sha256:0a611199ba2e0b5d60af39b3327a517f6407231f4352114ed3bd3cbfe2be69aa \
  androidboot.redroid_width=720 androidboot.redroid_height=1280 \
  androidboot.redroid_dpi=320 androidboot.redroid_fps=30 \
  androidboot.redroid_gpu_mode=guest androidboot.use_memfd=1
```

> 注：`mem_limit`/`memswap_limit` 对 privileged 容器仍生效（cgroup），但 Android 内部看到的是宿主内存（#943），所以 3g 是硬上限，超了会直接被 OOM kill。压测时以 `docker stats` + `adb shell dumpsys meminfo` 对照。
> healthcheck 依赖容器内 `/bin/sh` 与 `getprop`（Android 自带）；首次落地先 `docker exec` 手动验证，避免探针本身不可用。

### 7.4 Smoke test 清单（5 条）

| # | 检查 | 命令/判据 | 通过线 |
|---|---|---|---|
| 1 | adb 可连 + 系统启动完成 | `adb connect 127.0.0.1:15555`；轮询 `adb -s 127.0.0.1:15555 shell getprop sys.boot_completed` | 冷启动 ≤ 90s（空 `/data` ≤ 180s），返回 `1` |
| 2 | 应用存活 + 无障碍绑定 | 安装 Orbit APK → `am start` → `pidof dev.orbit.phone`；`dumpsys accessibility` 含 `OrbitAccessibilityService` | 进程存在且服务已绑定 |
| 3 | 截图延迟基线 | 第 4.3 节脚本跑 20 次 | p50 ≤ 1000ms、p95 ≤ 1500ms @720P（记录实测值作为后续基线） |
| 4 | 持久化与重启恢复 | `adb shell 'echo ok > /data/local/tmp/marker'`；记录 `settings get secure android_id`；`docker restart` 后再查 | marker 存在、android_id 不变、≤ 90s 恢复 |
| 5 | 双实例隔离 + 端口收敛 | 起 02；比较两者 `android_id`；停 01 后 02 仍可 `adb shell`；宿主 `ss -lntp` 只监听 `127.0.0.1:1555x` | 两实例互不影响，无 `0.0.0.0:5555` 监听 |

补充（不占 5 条名额，但上线前必做）：`getprop ro.adb.secure`、`getprop ro.dalvik.vm.native.bridge`、`ip addr` 确认 IPv4 可连（#917）。

### 7.5 落地阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 现有实例迁到 compose；镜像 pin digest；加 healthcheck；改端口绑定 | smoke 1/3/4 通过 |
| P1 | 第二实例 + 串行 boot 队列 + 独立数据目录 | smoke 5 通过；并发 boot 不触发 ADB 超时 |
| P2 | 网络隔离（VLAN + 127.0.0.1 + SSH 隧道）+ adb key 预置 | 外网/办公网无法直连 5555 |
| P3 | 生命周期 API（创建/销毁/健康）+ 每日备份 + 快照策略 | 创建 ≤ 90s、销毁 ≤ 10s、恢复演练通过 |
| P4（可选） | 评估 PVE 特权 LXC（密度）或 WebRTC hwc（连续流） | PoC 报告，不阻塞主线 |

---

## 8. 待确认清单

1. **这台 PVE 的内核是否带 `binder_linux` / binderfs**（`modinfo`、`/proc/filesystems`、`/dev/binderfs`）——决定形态 A 是否可行。
2. 现有 Android 14 实例的镜像 tag（`14.0.0` 还是 `14.0.0_64only`）、ABI 列表、`ro.adb.secure`、`ro.dalvik.vm.native.bridge`。
3. 现有实例的冷启动耗时、空 `/data` 首次启动耗时、720P 截图 p50/p95（作为 P0 基线）。
4. `use_redroid_overlayfs` 的实际行为与稳定性（官方只有参数表，无操作文档）。
5. 14 镜像是否完整内置 `libndk_translation`（ARM-only App 能否安装运行）。
6. PVE 宿主是否有可直通的 Intel iGPU（决定未来是否能评估 `gpu_mode=host` 与 `RedroidAVCEnc`）。
7. 多实例并发 boot 的 ADB 不稳定（#904）在我们环境是否复现；若复现，串行队列是否足够。
8. 14 镜像安全补丁停滞的接受度（是否切换到官方 15.0.0_64only-240905）。

---

## 9. 来源

**redroid 官方**
- 主仓库 README（镜像列表、参数表、GMS/NativeBridge、5555 警告）：https://github.com/remote-android/redroid-doc
- Deploy README（mandatory kernel features）：https://github.com/remote-android/redroid-doc/blob/master/deploy/README.md
- Debian 部署（binderfs / 多 binder 设备）：https://github.com/remote-android/redroid-doc/blob/master/deploy/debian.md
- LXC 部署（`lxc-create -t oci`、autodev 大小）：https://github.com/remote-android/redroid-doc/blob/master/deploy/lxc.md
- Kubernetes 部署（仅指向 overlays）：https://github.com/remote-android/redroid-doc/blob/master/deploy/kubernetes.md
- Docker Hub tags（大小、push 日期、digest）：https://hub.docker.com/r/redroid/redroid/tags

**issue / PR（社区，非官方承诺）**
- #935 PVE LXC + Docker 指南：https://github.com/remote-android/redroid-doc/issues/935
- #546 PVE LXC 容器秒退：https://github.com/remote-android/redroid-doc/issues/546
- #559 Debian 多实例只有第一个可用：https://github.com/remote-android/redroid-doc/issues/559
- #677 多容器只有第一个能 ADB：https://github.com/remote-android/redroid-doc/issues/677
- #904 多实例并发 boot 导致 ADB 超时（未解决）：https://github.com/remote-android/redroid-doc/issues/904
- #943 Android 看到宿主内存（lxcfs）：https://github.com/remote-android/redroid-doc/issues/943
- #94 媒体编码 CPU 高、GPU 渲染计划：https://github.com/remote-android/redroid-doc/issues/94
- #131 Intel VA-API 请求：https://github.com/remote-android/redroid-doc/issues/131
- #168 / #172 Intel/AMD VA-API（已关闭）：https://github.com/remote-android/redroid-doc/issues/168 https://github.com/remote-android/redroid-doc/issues/172
- #407 scrcpy 无编码器 / dma_heap 线索：https://github.com/remote-android/redroid-doc/issues/407
- #535 只有 OMX.google.h264.encoder：https://github.com/remote-android/redroid-doc/issues/535
- #847 Intel iGPU RedroidAVCEnc 半成品：https://github.com/remote-android/redroid-doc/issues/847
- #862 15/16 scrcpy NPE 回归：https://github.com/remote-android/redroid-doc/issues/862
- #865 15/16 binder 打不开：https://github.com/remote-android/redroid-doc/issues/865
- #869 16 在新内核/新 Ubuntu 上失败：https://github.com/remote-android/redroid-doc/issues/869
- #917 adbd 只监听 IPv6：https://github.com/remote-android/redroid-doc/issues/917
- #591 非特权运行失败：https://github.com/remote-android/redroid-doc/issues/591
- #933 x86_64 镜像缺 libnb：https://github.com/remote-android/redroid-doc/issues/933
- #792 `-e ADBKEY` 用法：https://github.com/remote-android/redroid-doc/issues/792
- #939 WebRTC hwc/scrcpy CPU 对比（PR，未合并）：https://github.com/remote-android/redroid-doc/pull/939
- #940 6–10s boot / 内核特性缺失秒退（PR，未合并）：https://github.com/remote-android/redroid-doc/pull/940

**第三方 / 平台**
- redroid-pve（原生 LXC，5s 冷启、非特权补丁、快照）：https://github.com/hqw700/redroid-pve
- Proxmox 论坛：PVE 无 linux-modules-extra：https://forum.proxmox.com/threads/how-to-install-linux-modules-extra-under-pve.143364/
- PVE 容器文档（快照依赖存储、bind mount 不参与）：https://pve.proxmox.com/pve-docs/chapter-pct.html
- PVE VM 文档（快照含 RAM、virtiofs 限制）：https://pve.proxmox.com/pve-docs/chapter-qm.html
- Android adb 文档（RSA 授权、`adb tcpip 5555` 无配对、无线调试 pairing）：https://developer.android.com/tools/adb
