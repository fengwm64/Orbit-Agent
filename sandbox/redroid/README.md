# Redroid on PVE · Android Sandbox（L6）

2026-11-29 对 pve1 上正在服务的 redroid 做只读摸底后导出的 as-code 配置。当前实例 **CT121 仍被 Orbit 开发闭环使用**；本目录的重建脚本只在**新机器/新 VMID** 上执行，绝不覆盖或重启 CT121。

> **不要**在 CT121 的 `/opt/redroid` 里跑 `docker compose up`：同名容器 `android` 会被 Compose 接管/重建，直接打断开发闭环。compose 文件只用于新机器或新 VMID。

```
pve1 192.168.211.211（PVE 9.2.21 / kernel 7.0.14-20-pve / 16C 31G）
└── CT121 "android"（privileged LXC / Ubuntu 26.04 / 8C 8G 32G / 192.168.211.230）
    └── docker 29.1.3 → container "android"（privileged）
        └── redroid 14（1080×1920@420，gpu_mode=host，/dev/dri/renderD128）
```

## 1. 摸底结论

### 1.1 运行形态

| 项 | 实测值 |
|---|---|
| 宿主 | pve1，PVE 9.2.21，kernel 7.0.14-20-pve；13 个既有 guest（3 VM + 10 CT） |
| 宿主内核 | `binder_linux` 已加载，`/proc/filesystems` 有 `binder`，`/dev/binderfs` 已挂载（max=1048576，major 509） |
| binder 持久化 | `/etc/modules-load.d/redroid-binder.conf` + `dev-binderfs.mount`（enabled） |
| GPU | Intel CometLake-S UHD 630；`/dev/dri/card1`、`renderD128` bind 进 CT121 |
| CT121 | **privileged LXC**（`--unprivileged 0`），`features: nesting=1,keyctl=1`，AppArmor `unconfined` |
| CT121 资源 | 8 cores / 8192 MB / 2048 MB swap / 32G（storage `ssd`，lvmthin）；onboot=1 |
| 网络 | 静态 `192.168.211.230/24`，gw `.1`，DNS `223.5.5.5`，bridge `vmbr0` |
| 容器运行时 | Ubuntu 26.04 的 `docker.io 29.1.3`（overlayfs，cgroup systemd），`docker-compose-v2 2.40.3` |
| 容器 | `android`，`--privileged`，`restart: unless-stopped`，bridge 网络，无 CPU/内存限制，无 healthcheck |
| 端口 | `0.0.0.0:5555 -> 5555/tcp`（同时监听 IPv6），**LAN 可直连** |
| 挂载 | `/opt/redroid/data:/data`、`/dev/binderfs:/dev/binderfs`（均 rw） |
| 启动参数 | `gpu_mode=host`、`gpu_node=/dev/dri/renderD128`、`use_memfd=true`、`1080×1920`、`dpi=420` |
| 数据持久化 | `/opt/redroid/data`（CT 根盘内，当前 581 MB；根盘已用 7.9G/32G） |
| 运行状态 | 已连续运行 9 天，`RestartCount=0`、`OOMKilled=false` |

### 1.2 镜像

| 层 | 值 |
|---|---|
| base | `redroid/redroid:14.0.0-latest`，OCI index digest `sha256:a3e654caad74faed03cd5ead057a989e06f507778cda678e5d3b9772e0092f1c`（amd64 image `sha256:11d58a64…`，2024-05-28 push，873,334,931 B） |
| overlay | `COPY adb_tcp.rc /vendor/etc/init/adb_tcp.rc`，内容为 `service.adb.tcp.port=5555` + `persist.adb.tcp.port=5555` |
| 本地产物 | tag `redroid-adb:14.0.0`，image id `sha256:53c9648892c34bc917bf1f13748c6805d1ea1dc05cf536776cf371a4c81e622a`（无 registry，换机需重建） |

选 `14.0.0-latest`（多 ABI）而不是 `_64only`：实测 ABI 列表含 `arm64-v8a/x86/armeabi-v7a/armeabi`，`ro.dalvik.vm.native.bridge=libnb.so` 已启用。

### 1.3 Android 内部

| 项 | 实测值 |
|---|---|
| 版本 | Android 14 / SDK 34，fingerprint `redroid/redroid_x86_64/redroid_x86_64:14/UD2A.240505.001.W1/eng.frank.20240527.141332:userdebug/test-keys` |
| 安全补丁 | `ro.build.version.security_patch=2024-05-05`，build date 2024-05-27 |
| adb 安全 | **`ro.adb.secure=0`、`ro.debuggable=1`**；`/data/misc/adb` 无授权 key → 任何能连 5555 的主机都可直接 shell |
| 显示 | 1080×1920，density 420 |
| Orbit | `dev.orbit.phone 0.1.0`（versionCode 1）已安装，无障碍 `dev.orbit.phone/.accessibility.OrbitAccessibilityService` 已启用并绑定 |

## 2. 健康基线（health.sh 实测）

2026-11-29，工作站 macOS，adb 36.0.0，**LAN 直连** `192.168.211.230:5555`，`SAMPLES=10`：

| 指标 | 结果 |
|---|---|
| 设备 / 启动 | adb online，`sys.boot_completed=1` |
| adb shell 往返 | 两轮 p50 **27–29** / p95 31–32 / max 32 ms（预期 ~30ms，吻合） |
| screencap（`exec-out screencap -p`） | 两轮 p50 **591–635** / p95 633–838 / max 838 ms；PNG ~1.20 MB，1080×1920 |
| Orbit / 无障碍 | 已安装；`accessibility_enabled=1` 且服务已绑定；进程 pid 存在 |
| health 汇总 | pass=6 warn=2 fail=0（warn 为 `ro.adb.secure=0` 与 LAN 明文直连） |

冷缓存首帧 screencap 曾到 1058 ms，预热后稳定在 ~590 ms；项目既有采集基线 0.6–0.8 s，当前在区间内。走 SSH 隧道时隧道开销未计入本基线。

复跑：

```bash
./health.sh 192.168.211.230:5555
# 远端/隧道：./health.sh 127.0.0.1:15555
```

## 3. 如何重建

前置：PVE 宿主与 CT 可访问外网（apt 源 + Docker Hub）；本地有 `ubuntu-26.04-standard` 模板；存储/网桥名称按现场改环境变量。

```bash
sudo ./provision.sh --check     # 只预检：binderfs、GPU、模板、存储、网桥、VMID 冲突
sudo ./provision.sh             # 创建 CT + 装 docker + 构建镜像 + compose up + 等 boot_completed
```

默认值就是 CT121 的等价配置（VMID 121、`192.168.211.230/24`、8C/8G、32G、`0.0.0.0:5555`）。脚本会：

1. 缺 binderfs 时写 `/etc/modules-load.d/redroid-binder.conf` 和 `dev-binderfs.mount`（不改内核、不编译模块；`modinfo binder_linux` 失败直接报错）；
2. `pct create --unprivileged 0`，追加 binderfs / `/dev/dri` / 设备 cgroup / AppArmor 配置；
3. CT 内 `apt install docker.io docker-compose-v2`；
4. 用锁了 digest 的 base 构建 `redroid-adb:14.0.0`，把新 image id 写进 `/opt/redroid/.env` 的 `REDROID_IMAGE`；
5. `docker compose up -d`，等待 `sys.boot_completed=1` 并打印冷启动耗时。

生产加固端口（只绑本机，从 15555 起）：

```bash
BIND=127.0.0.1 HOST_PORT=15555 sudo -E ./provision.sh
```

并行重建时用不同 `VMID`、`CT_IP`、`HOST_PORT`、`DATA_DIR`；脚本拒绝覆盖已存在的 VMID。数据迁移只能「停容器 → 拷 `/opt/redroid/data` → 新实例起」；不要跨 Android 大版本复用 `/data`。

装 Orbit APK 用仓库的一键脚本（`npm --prefix phone-runtime/host run update -- --serial <设备>`），不在本目录脚本范围内。

## 4. 如何加实例

同一 CT 内多容器，每实例独立端口 + 独立 `/data`：

1. 宿主 binderfs 已具备（`provision.sh` 已保证）；无需每实例再挂 binder。
2. 建数据目录：`/srv/orbit/android/02/data`。
3. 在 `docker-compose.yml` 打开 `android-02` 注释块，端口 `127.0.0.1:15556:5555`。
4. **串行冷启动**（redroid-doc #904）：`docker compose up -d android`，轮询 `getprop sys.boot_completed=1` 后再 `up -d android-02`；并发 boot 会让 ADB 超时。
5. `adb connect 127.0.0.1:15556`；销毁后 `adb disconnect` 清缓存。

容量：pve1 当前 31G 内存已用 22G、仅剩 8G，且已跑 13 个 guest，**不要在本机加实例**；按调研报告，8C/16G 节点放 3 个实例（每实例 2C/3G）起步，第 4 个先扩到 10C/24G。Android 看不到 Docker 的 cgroup 限额（#943），按「它以为自己有整机内存」留余量。

## 5. 生产化 gap 清单

| # | 现状 | 风险 | 动作 | 优先级 |
|---|---|---|---|---|
| 1 | `0.0.0.0:5555` + `ro.adb.secure=0` + 无授权 key | LAN 内任意主机可拿 root shell；adb 明文无 TLS | compose 改 `127.0.0.1:15555`；控制面走 SSH 隧道/WireGuard；主机防火墙只放行控制面；验证并启用 `ro.adb.secure=1` + 专用 ADBKEY（#792，需实测） | P0 |
| 2 | 特权 LXC 内再跑 `--privileged` 容器，与 13 个 guest 同宿主 | Android 侧逃逸 ≈ pve1 root，故障域是整台宿主 | 按调研报告改用专用 VM（`orbit-android-01`）承载；或至少独立 VLAN + 不与生产 guest 混布 | P0 |
| 3 | 镜像停在 2024-05（SPL 2024-05-05，userdebug/test-keys） | 两年安全补丁缺失；调试构建 | 沙盒内不落长期凭证、任务即弃；把 `15.0.0_64only-240905` 列为 2027-Q2 评估项；升级只做蓝绿，不复用旧 `/data` | P0 |
| 4 | 容器无 CPU/内存限制、无 healthcheck | Android 按整机内存分配，cgroup OOM 直接杀；僵死无自愈 | 加 `cpus/mem_limit`（2C/3G 起步）与 `getprop sys.boot_completed` 探针 + 外部 watchdog | P1 |
| 5 | 只有 `restart: unless-stopped` | 冷启动失败/ADB 卡死不会自动恢复 | healthcheck 连续失败 → restart → 重建（保留 `/data`）；内核特性缺失属「秒退」，只能靠预检 | P1 |
| 6 | 单实例；并发 boot 未验证 | #904 并发 boot 会让 ADB 超时 | 编排层文件锁/队列保证串行；加实例后实测 | P1 |
| 7 | 无备份/快照 | `/data` 丢失即会话与环境丢失 | 停容器后 `tar`/`pct snapshot`（bind mount 不参与快照）；升级前保留旧容器与旧数据 | P1 |
| 8 | 无 adb 访问审计 | 无法追溯谁连过、执行了什么 | 记录来源 IP/实例 ID/任务 ID；异常 shell 告警 | P2 |
| 9 | `gpu_mode=host` + UHD 630（调研默认假设 guest） | 驱动路径未压测，长期稳定性未知 | 记录截图 CPU；异常时回退 `GPU_MODE=guest`；需要连续流再评估 hwcodec | P2 |
| 10 | 宿主升级可能移除 `binder_linux` | 升级后 CT 起不来 | 每次 PVE 内核升级前 `modinfo binder_linux` + `mountpoint /dev/binderfs` 复验 | P2 |

## 6. 待确认项更新（相对调研报告）

- `ro.adb.secure`：**已确认 = 0**（报告 §8.2 的待确认项）。
- ABI：多 ABI，`libnb.so` 存在；ARM-only App 实际安装未验证（#933 的 14 镜像部分待实测）。
- GPU：实际是 `gpu_mode=host` + Intel UHD 630，不是报告假设的 guest。
- 冷启动：CT121 当前实例已运行 9 天，未取得历史冷启动数据；`provision.sh` 会在新实例上输出实测值。
- #904：单实例未复现；加第二实例前按串行策略执行。

## 7. 文件

| 文件 | 用途 |
|---|---|
| `docker-compose.yml` | 1:1 复刻当前容器；env 可覆盖端口/数据目录/GPU；加固项写在注释 |
| `provision.sh` | 从零创建等价 LXC + docker + 镜像 + compose；`--check` 只预检 |
| `health.sh` | adb 往返、screencap、Orbit 包、无障碍、`ro.adb.secure` 与 LAN 暴露检查 |
| `README.md` | 本文 |
