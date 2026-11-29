# 实验室 PVE 现状与 redroid 可用性巡检

- 巡检时间：2026-11-29
- 巡检范围：PVE 主机 `192.168.211.211`、redroid 所在来宾 `192.168.211.230`
- 方式：只读。未重启/新增任何 VM 或 CT，未改任何配置，未写 PVE，未安装软件；未触碰 15555 端口上的既有隧道；未创建 SSH 隧道（Mac 在局域网内，直连即可）。

## 一、结论速览

| 项目 | 结论 |
| --- | --- |
| 现有 redroid | **可用**。CT 121 `android` 运行中，容器 `android` Up 9 天、重启 0 次，adb 可从 Mac 直连，Orbit App 已装且 RPC 前台服务与无障碍服务均在运行 |
| PVE 剩余资源 | CPU 16 线程（i7-10700）/ 内存可用约 8.4 GiB / SSD 可用约 235 GiB / 本地目录可用约 126 GiB |
| 三沙盒部署 | **可行但内存是唯一硬约束**：现有配置已超额认购内存约 3.2 倍，实际仅余 8.4 GiB，且已用 3.6 GiB swap；三沙盒新增内存建议控制在 6–7 GiB 内 |
| 主要风险 | ①AGENTS.md 记录的 `ssh pve` 别名已不存在；②redroid 实际是 LXC 容器而非“PVE 虚拟机”，文档描述与现状不一致；③无独显，仅有 Intel UHD 630，图形负载依赖核显；④13 个来宾全部开机自启，宿主机重启后争抢内存 |

## 二、入口与路由现状（与项目文档不一致，需修正认知）

按任务书执行 `ssh pve` 失败：

```
$ ssh pve 'pveversion'
ssh: Could not resolve hostname pve: nodename nor servname provided, or not known
```

当前 `~/.ssh/config` 中该主机名为 `lab_pve`：

```
Host lab_pve
  HostName 192.168.211.211
  User root
```

`ssh -G pve` 输出 `hostname pve`，确认没有名为 `pve` 的 Host 段。本次巡检全程改用 `ssh lab_pve`。本机同时在局域网内（三个探针全部直连成功）：

```
$ nc -zv -G 3 192.168.211.211 22
Connection to 192.168.211.211 port 22 [tcp/ssh] succeeded!
$ nc -zv -G 3 10.154.24.54 22
Connection to 10.154.24.54 port 22 [tcp/ssh] succeeded!
$ nc -zv -G 3 192.168.211.230 5555
Connection to 192.168.211.230 port 5555 [tcp/personal-agent] succeeded!
```

> 待办（非本次范围）：AGENTS.md「可用 Android 设备」与记忆中的 `ssh pve`、`ssh -f -N ... pve` 命令均已失效，后续文档应改为 `lab_pve`。

## 三、PVE 主机概况

```
$ ssh lab_pve 'pveversion; uptime; free -h; lscpu | head -15; df -h'
pve-manager/9.2.21/4f6e0ac86f9e8c7f (running kernel: 7.0.14-20-pve)
 17:02:41 up 11 days,  3:12,  1 user,  load average: 2.68, 1.90, 1.56
               total        used        free      shared  buff/cache   available
Mem:            31Gi        22Gi       3.4Gi       181Mi       6.3Gi       8.5Gi
Swap:           27Gi       3.6Gi        24Gi
Architecture:  x86_64
CPU(s):        16
Model name:    Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz
Thread(s) per core: 2 / Core(s) per socket: 8 / Socket(s): 1
Filesystem            Size  Used Avail Use% Mounted on
/dev/mapper/pve-root  226G   90G  127G  42% /
```

- 节点名 `pve1`（`hostname -f` → `pve1.example.com`），版本 PVE 9.2.21，内核 7.0.14-20-pve。
- 内存精确值：`MemTotal 32565604 kB`（31.05 GiB），`MemAvailable 8799392 kB`（8.39 GiB），`SwapTotal 29360120 kB`（28 GiB，已用 3.6 GiB）。
- 无独显：`00:02.0 VGA compatible controller: Intel Corporation CometLake-S GT2 [UHD Graphics 630]`。
- 网络：`vmbr0 UP 192.168.211.211/24`，redroid 与 Mac 同网段。

## 四、存储池

```
$ ssh lab_pve 'pvesm status'
Name         Type     Status     Total (KiB)      Used (KiB) Available (KiB)        %
local         dir     active       236258376        93603016       132287328   39.62%
ssd       lvmthin     active       445181952       198239523       246942428   44.53%
```

| 存储 | 类型 | 总量 | 已用 | 可用 |
| --- | --- | --- | --- | --- |
| `local` | dir | 225.3 GiB | 89.3 GiB | **126.2 GiB** |
| `ssd` | lvmthin | 424.6 GiB | 189.1 GiB | **235.5 GiB** |

无 ZFS（`no pools available`）。磁盘余量充裕，三沙盒不构成瓶颈；所有新建来宾应优先落在 `ssd`，避免与 `local` 上的 ISO/备份争空间。

## 五、VM 与容器清单（全部运行中）

```
$ ssh lab_pve 'qm list && pct list'
      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB)
       100 fnos                 running    8192              32.00
       111 win                  running    8192              64.00
       112 Claude-Ubuntu        running   16384            128.00
VMID       Status     Lock         Name
113        running                 FlareSolverr
114        running                 dev-infra
115        running                 proxy-gw
116        running                 dozzle
117        running                 roxy
118        running                 rust-build
119        running                 go-build
120        running                 tailscale
121        running                 android
122        running                 magpie
```

资源配置（`qm config` / `/etc/pve/lxc/*.conf`）与实际占用（`pvesh get .../status/current`）：

| ID | 名称 | 类型 | cores | 内存配额 | 实际内存 | 磁盘 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | fnos | VM | 8 | 8 GiB | 5.8 GiB | 32G + 1T 直通盘 | onboot |
| 111 | win | VM | 4 | 8 GiB | 4.6 GiB | 64G | onboot，balloon 6G |
| 112 | Claude-Ubuntu | VM | 8 | 16 GiB | 2.4 GiB | 128G(ssd) | onboot |
| 113 | FlareSolverr | CT | 4 | 6 GiB | 1.1 GiB | 64G | |
| 114 | dev-infra | CT | 6 | 8 GiB | 54 MiB | 80G | |
| 115 | proxy-gw | CT | 2 | 1 GiB | 67 MiB | 8G | |
| 116 | dozzle | CT | 1 | 1 GiB | 68 MiB | 8G | |
| 117 | roxy | CT | 4 | 6 GiB | 795 MiB | 64G | |
| 118 | rust-build | CT | 16 | 16 GiB | 113 MiB | 120G | |
| 119 | go-build | CT | 16 | 12 GiB | 98 MiB | 100G | |
| 120 | tailscale | CT | 2 | 0.5 GiB | 42 MiB | 4G | |
| **121** | **android** | **CT** | **8** | **8 GiB** | **576 MiB** | **32G(ssd)** | **redroid，192.168.211.230** |
| 122 | magpie | CT | 12 | 10 GiB | 447 MiB | 48G(ssd) | 192.168.211.231 |

- 配额合计：vCPU 20（VM）+ 71（CT）= 91 vCPU / 16 线程（约 5.7 倍超额，靠 cgroup 限流）；内存 32 GiB（VM）+ 68.5 GiB（CT）= 100.5 GiB / 31 GiB（约 3.2 倍超额）。
- 实际内存合计约 16 GiB，`free` 显示 22 GiB used，差额为宿主与页缓存。

## 六、redroid 定位：192.168.211.230 = CT 121

```
$ grep -rn "192.168.211.230" /etc/pve/
/etc/pve/nodes/pve1/lxc/121.conf:8:net0: name=eth0,bridge=vmbr0,gw=192.168.211.1,...,ip=192.168.211.230/24,type=veth
```

CT 121 配置要点：

```
arch: amd64
cores: 8
description: Android (redroid) for ADB automation
features: nesting=1,keyctl=1
hostname: android
memory: 8192
net0: name=eth0,bridge=vmbr0,gw=192.168.211.1,...,ip=192.168.211.230/24,type=veth
onboot: 1
rootfs: ssd:vm-121-disk-0,size=32G
lxc.mount.entry: /dev/binderfs dev/binderfs none bind,create=dir 0 0
lxc.mount.entry: /dev/dri dev/dri none bind,create=dir 0 0
lxc.apparmor.profile: unconfined
lxc.cgroup2.devices.allow: a
```

> **与 AGENTS.md 的差异**：文档写“跑在 PVE 虚拟机上的 redroid”，实际是 **LXC 特权容器 + binderfs + /dev/dri 直通**，宿主机侧不是 QEMU 虚拟机。容器根盘 31.2G，已用 7.8G（25.1%）。

容器内部（只读检查；`ssh root@192.168.211.230` 因 Mac 无该主机 known_hosts 记录、BatchMode 下报 `Host key verification failed`，改用 `pct exec 121`）：

```
$ ssh lab_pve 'pct exec 121 -- sh -c "uptime; docker ps -a; docker images"'
 09:03:27 up 11 days, 30 min,  0 users,  load average: 3.87, 2.33, 1.72
CONTAINER: android | Up 9 days | redroid-adb:14.0.0
IMAGES:
  redroid-adb:16.0.0            3.24GB
  redroid-adb:14.0.0            2.98GB
  redroid/redroid:16.0.0-latest 3.19GB
  redroid/redroid:14.0.0-latest 2.98GB

$ docker inspect android
RestartCount=0  RestartPolicy=unless-stopped  Mem=0  CpuQuota=0  Privileged=true
StartedAt=2026-11-20T06:18:35Z
```

- 只有 1 个容器在跑，`unless-stopped` 策略，9 天零重启；无 CPU/内存硬限制（随 CT 的 8C/8G 走）。
- CT 内 `free -h`：8.0 GiB 总内存，容器实际仅用 585 MiB。
- 镜像里同时存在 14.0.0 与 16.0.0 两套（`redroid/` 官方与 `redroid-adb` 定制），**待确认**定制镜像 `redroid-adb` 与官方镜像的差异（是否内置 adbd 配置/应用预装）。

## 七、端口与 adb 探活证据链

1. 从 PVE 探测 TCP：

```
$ timeout 3 bash -c 'echo > /dev/tcp/192.168.211.230/5555' && echo OPEN
OPEN
```

2. 从 PVE 发 `host:version` 原始探测**无回包**（2 秒超时）：

```
===ADB_BANNER===
TimeoutError: timed out
```

3. 从 Mac 原始 socket 连接同样“连上但无首包”：

```
recv error: TimeoutError timed out
```

4. 但标准 adb 握手成功：

```
$ adb connect 192.168.211.230:5555
connected to 192.168.211.230:5555
$ adb devices -l
192.168.211.230:5555   device product:redroid_x86_64 model:redroid14_x86_64 device:redroid_x86_64 transport_id:2
```

**解释**：5555 端口直接暴露的是**设备侧 adbd**（`adb connect` 语义），不是 adb server。`0012host:version` 是 adb server 的 host 服务命令，adbd 不应答、也不发首包，因此原始探测超时属正常现象，不能据此判定端口假活。判活以 `adb connect` + `adb devices` 的 `device` 状态为准。

## 八、redroid 系统与 Orbit App 状态

```
$ adb -s 192.168.211.230:5555 shell 'getprop ...'
ro.build.version.release = 14        (SDK 34)
ro.product.cpu.abi       = x86_64
ro.product.model         = redroid14_x86_64

$ pm list packages | grep -i orbit
package:dev.orbit.phone

$ settings get secure accessibility_enabled
1
$ settings get secure enabled_accessibility_services
dev.orbit.phone/.accessibility.OrbitAccessibilityService

$ dumpsys deviceidle whitelist | grep -i orbit
user,dev.orbit.phone,10088

$ dumpsys power | grep mWakefulness
mWakefulness=Awake

$ wm size / wm density
Physical size: 1080x1920
Physical density: 420

$ pidof dev.orbit.phone
28637
$ dumpsys activity services dev.orbit.phone
* ServiceRecord{... dev.orbit.phone/.runtime.RuntimeService}
  isForeground=true foregroundId=1 ...
* ServiceRecord{... dev.orbit.phone/.accessibility.OrbitAccessibilityService}
```

- Android 14 / SDK 34 / x86_64，屏幕 1080×1920 @420dpi，处于唤醒状态。
- Orbit App 已安装，`RuntimeService` 以前台服务运行中，无障碍服务已绑定且系统开关为 1，Doze 白名单已包含该包。
- `adb forward --list` 为空：当前没有 8765 转发（工作台未连接该设备属正常，`PhoneRuntimeHandle` 会按需建立）。
- 探活后已执行 `adb disconnect 192.168.211.230:5555`，`adb devices` 仅剩 USB 真机 `10AFCX0JSF0081X`。本次未创建任何隧道，15555 端口当前也无监听进程。

## 九、资源余量与三沙盒部署判断

**可用余量（宿主机视角）**

| 资源 | 总量 | 已用/已分配 | 可用 |
| --- | --- | --- | --- |
| CPU | 16 线程（8C/16T，i7-10700） | 配额 91 vCPU（超额 5.7×），实际负载 2.7 | 配额空间充足，实际算力争抢需观察 |
| 内存 | 31.05 GiB | 22 GiB 已用，配额 100.5 GiB | **8.39 GiB**，另有 3.6 GiB swap 已用 |
| SSD（lvmthin） | 424.6 GiB | 189.1 GiB | **235.5 GiB** |
| 本地目录 | 225.3 GiB | 89.3 GiB | 126.2 GiB |
| GPU | Intel UHD 630 | — | 仅核显，redroid 已直通 /dev/dri |

**判断**

1. **redroid 可直接复用**：无需重建；三沙盒里的 Redroid 一档已有可用实例（CT 121），只需在部署方案里把它纳入统一编目（地址、镜像、adb 端口、Orbit 版本）。
2. **内存是唯一硬约束**：现网 13 个来宾全部 `onboot`，实际占用 22 GiB，只剩 8.4 GiB 且已动用 swap。若 Gondolin 与 Steel 各需一台 4 GiB / 2–4 vCPU 的来宾，合计 8 GiB 刚好压线，宿主机将长期处于高 swap 状态。建议二选一：
   - 新增内存控制在 6 GiB 以内（例如各 3 GiB，或让 Steel 复用现有 `dev-infra` 容器）；
   - 或先评估关闭/降配低负载来宾（114 dev-infra 54 MiB、118 rust-build 113 MiB、119 go-build 98 MiB 均为空转但各占 8–16 GiB 配额，可下调配额释放气球余量）。
3. **磁盘完全够用**：三沙盒即使各给 32–64 GiB，`ssd` 剩余 235 GiB 仍充裕；注意 lvmthin 是精简置备，实际写放大需观察。
4. **CPU 不是瓶颈但需限核**：i7-10700 8 核 16 线程，现有配额已严重超卖；新增来宾应显式设 `cores` 与 `cpuunits`，不要放任默认值。

## 十、风险与待确认

| 项 | 说明 |
| --- | --- |
| `ssh pve` 别名失效 | AGENTS.md 与历史脚本中的 `ssh pve`/`ssh -f -N ... pve` 已不可用，实际为 `lab_pve`；本次未改配置，**待确认**是否补别名还是统一改文档 |
| 文档称 redroid 为 VM | 实为 LXC CT 121（privileged + binderfs + /dev/dri），涉及“VM 级隔离”的表述需要修正 |
| redroid 定制镜像来源 | `redroid-adb:14.0.0` 非官方 tag，**待确认**构建来源与内置改动 |
| 内存压力 | 8.4 GiB 可用 + 3.6 GiB swap 已用，三沙盒同时跑重任务（Android + 浏览器 + 代码环境）有 OOM 风险 |
| 单点故障 | 全部来宾在同一台 PVE、同一块 SSD 上；redroid 强依赖宿主与 CT 121，宿主重启后需确认容器自启与无障碍重绑 |
| 无独显 | 仅 UHD 630；redroid 图形与 Steel 浏览器渲染并发时可能互相拖慢，**待确认**三沙盒是否有 GPU 硬需求 |
| 时间基线 | PVE 本地时间 17:02（CST），CT 121 内为 09:03（UTC），差 8 小时；跨机日志对齐时需注意 |

## 附：本次执行的只读命令清单

```
ssh lab_pve 'pveversion; uptime; free -h; lscpu | head -15; df -h'
ssh lab_pve 'pvesm status; zpool list; zfs list'
ssh lab_pve 'qm list; pct list'
ssh lab_pve 'grep -rn 192.168.211.230 /etc/pve/; ls /etc/pve/lxc /etc/pve/qemu-server'
ssh lab_pve 'pct config 121; pct config 122'
ssh lab_pve 'qm config 100/111/112'
ssh lab_pve 'pvesh get /nodes/pve1/{qemu,lxc}/<id>/status/current'
ssh lab_pve 'pct exec 121 -- sh -c "uptime; docker ps -a; docker images; docker inspect android"'
ssh lab_pve 'hostname -f; cat /etc/pve/.members; lspci | grep -i vga; ip -4 -br addr'
adb connect 192.168.211.230:5555 / adb -s ... shell <getprop|pm|settings|dumpsys|wm> / adb disconnect
```

未执行：任何 `qm start/stop`、`pct start/stop`、`pct set`、写 `/etc/pve`、安装包、`ssh -L` 隧道、修改 ssh config、操作 15555 端口。
