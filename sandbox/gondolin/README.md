# Computer Sandbox: Gondolin on pve1 (orbit-gondolin)

- 状态：2026-11-29 建成并通过 smoke test（15/15）
- 位置：pve1 CT **123**，hostname `orbit-gondolin`，IP `192.168.211.232/24`
- 形态：**非特权 Debian 13 LXC + `/dev/kvm` 直通**，跑 Gondolin micro-VM
- 上游：`@earendil-works/gondolin@0.14.0`（CLI `gondolin`），libkrun 后端

## 1. 它是什么

Gondolin 是「Node SDK + 静态 Rust daemon（`gondolind`）+ Linux micro-VM」的库级沙箱运行时，
不是带 REST 的服务。一个 `gondolind` = 一台 VM = 一个 session；控制器与 daemon 之间是
**stdin/stdout 上的 length-prefixed CBOR**。生命周期绑定：daemon 的 stdin 关闭 → daemon 退出 → VM 被杀。

```
L5 网关（未来，Node，常驻 CT 内）
  │ stdin/stdout CBOR
  ▼
gondolind ──spawn──▶ gondolin-krun-runner ──virtio──▶ Alpine micro-VM（默认 1 GiB / 2 vCPU）
─────────────────────────────────────────────────────
CT 123 orbit-gondolin（Debian 13，2C/3GiB/32GiB，非特权）
pve1（KVM 已加载，本 CT 直接用宿主 KVM，micro-VM 是 L1）
```

选 LXC 而不选 VM：与宿主共享内核，micro-VM 不是嵌套虚拟化（冷启动才能 <1s），
且不额外付 guest 内核内存；micro-VM 逃逸的落点是本 CT 而不是宿主。

## 2. 资源配额（pve1 红线，勿调高）

| 项 | 值 |
| --- | --- |
| CT | 2 cores / 3072 MiB / swap 1024 MiB / 32 GiB（`ssd` lvmthin） |
| 单 micro-VM | 1 GiB RAM / 2 vCPU（SDK 默认；CLI 未暴露 memory/cpu 参数） |
| 实测单沙盒宿主 RSS | **159 MiB**（node CLI + krun runner 两进程合计；guest RAM 按需分配，不预占 1 GiB） |
| 并发上限 | **2**（网关侧信号量硬限；2 × 1 GiB guest + 开销 ≈ 2.3 GiB < 3 GiB） |
| 磁盘占用 | CT 已用 4.2 GiB / 32 GiB；其中镜像缓存 1.3 GiB、构建产物 `assets/` 711 MiB（可删，`image` 已导入） |

pve1 共 13 个既有 guest，provision 时可用内存约 7.7 GiB。本 CT 是唯一允许新建的资源。

## 3. 文件

| 文件 | 作用 |
| --- | --- |
| `provision.sh` | 在 **pve1 宿主**跑：建 CT → KVM 直通 → 推送并执行 `ct-setup.sh` → 跑 `smoke.sh` |
| `ct-setup.sh` | 在 **CT 内**跑：apt 基础包、Node 22、Gondolin、registry 镜像、构建编码镜像 |
| `orbit-coding.json` | 编码镜像构建配置（Alpine 3.23.7 + 工具链/文档运维工具箱，见 §5） |
| `registries/*.json` | 上游 image/helper registry 的 vendored 副本（本 LAN 访问不了 raw.githubusercontent.com） |
| `smoke.sh` | 在 CT 内跑的验收脚本（15 项） |

## 4. 从零重建 / 销毁

```bash
# 同步到 pve1 并执行（只在宿主上操作 pve 资源）
tar -C sandbox/gondolin -cf - . | ssh lab_pve 'rm -rf /tmp/orbit-gondolin && mkdir -p /tmp/orbit-gondolin && tar -xf - -C /tmp/orbit-gondolin'
ssh lab_pve 'bash /tmp/orbit-gondolin/provision.sh'              # 首次
ssh lab_pve 'RECREATE=1 bash /tmp/orbit-gondolin/provision.sh'   # 销毁并重建（仅限本 CT）
ssh lab_pve 'pct stop 123 && pct destroy 123 --purge'            # 只删本 CT
```

`provision.sh` 的护栏：CT ID 已存在但 hostname 不是 `orbit-gondolin` 时拒绝操作；
未设 `RECREATE=1` 时不销毁任何东西。

## 5. 编码镜像 `orbit-coding:0.2.0`

- 基底：Alpine 3.23.7 minirootfs，`linux-virt`（6.18.65-0-virt）
- 工具链：`git`、`build-base`（gcc/make/musl-dev）、`python3` + `python3-dev` + `py3-pip`（`pip`/`pip3`）、`nodejs`(24.22.3)/`npm`、`uv`、`curl`、`bash`、`openssh`
- 文档/运维工具箱（0.2.0 新增，均为 Alpine 官方源直装）：`poppler-utils`（`pdftotext`/`pdfinfo`）、`jq`、`ripgrep`（`rg`）、`zip`、`sqlite`（`sqlite3`）、`file`、Python 文档/表格/图片库 `py3-pillow`、`py3-openpyxl`、`py3-yaml`、`py3-requests`、`py3-lxml`
- 注：`fitz`（PyMuPDF）不在 Alpine 官方源，沙盒内有 `pip` + pypi 白名单（pypi.org / files.pythonhosted.org），Agent 可运行时 `pip install pypdf`（纯 Python）或 `pip install pymupdf`
- 构建：`gondolin build --config orbit-coding.json --output assets` → 打补丁 → `gondolin image import assets --tag orbit-coding:0.2.0`
- **本 CT 实测 buildId**：0.1.0 = `1137b767-a37c-5297-8082-71d452f69cab`（2026-11-29）；0.2.0 = `b45267ff-7c69-55ac-bd3a-ef023d2f14ac`（2026-12-03，`/root/orbit-setup/image-inspect.txt`）
- krun 内核 sha256：`b42ae6c7457adb81d5b6bb41d6d8024e283f38800924a18a146274a1c08ef972`（取自 alpine-base:0.5.0）

**上游 0.14.0 x86_64 的 krun 内核 bug + 本仓库的修法**

`gondolin build` 想下载 `libkrunfw-prebuilt-x86_64.tgz`，但 libkrunfw 各版本只有
aarch64 的 prebuilt，x86_64 会 fallback 到 `libkrunfw-x86_64.tgz`——那是 **shared library
（`.so`）**，被误当成 kernel 写进 assets。用这种镜像跑 krun 会立刻失败：
`virtio bridge error: write EPIPE` + `panicked ... Kernel doesn't fit in RAM`。

修法（`ct-setup.sh` 自动执行）：把官方镜像 `alpine-base:0.5.0`（同为 libkrunfw v5.2.1）
里的 `krun-kernel`（ELF，sha256 `b42ae6c7…`）拷进新 assets，重算 manifest checksum 与
buildId，再 `image import`。官方源镜像 buildId 固定校验为
`4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9`，防止上游漂移。

**digest 锁定**：`alpine-base:0.5.0` 按 buildId 验证；`orbit-coding:0.2.0` 的 tag 与镜像对象
落在 CT 的 `~/.cache/gondolin/images/`。ext4 rootfs 含时间戳，重建不保证逐字节复现，
所以跨机器重建后要重新记录 `image-inspect.txt`（不要在多台机器间假设同一 buildId）。

## 6. 网络策略（#213，最重要）

**Gondolin 默认 allow-all**：不传 `allowedHosts` 时 `undefined → ["*"]`，沙盒可访问任意公网。
实测：裸跑 `gondolin exec -- curl https://example.com` 返回 200。

- 网关/脚本**必须**始终传非空 `allowedHosts`；一旦有白名单，未列出的 host 返回 **HTTP 403**（默认拒绝）。
- 内网段（127/8、10/8、172.16/12、192.168/16、169.254/16 含云元数据、100.64/10）即使 allow-all 也阻断（403）。
- UDP 仅 DNS:53；不支持 HTTP/2、HTTP/3；TLS 由宿主 MITM（自签 CA 注入 guest），可配密钥占位符替换。
- 需要裸 TCP 时才用 `tcp.hosts` 映射（会绕过 hooks，慎用）。

建议白名单（按需最小化）：

```
registry.npmjs.org  npmjs.com
pypi.org  files.pythonhosted.org
github.com  codeload.github.com  api.github.com
objects.githubusercontent.com  release-assets.githubusercontent.com
dl-cdn.alpinelinux.org          # Alpine guest 的 apk
deb.debian.org  security.debian.org   # 若将来用 Debian guest
```

CLI 演示（每个 `--allow-host` 累加）：

```bash
gondolin exec --vmm krun --image orbit-coding:0.2.0 \
  --allow-host registry.npmjs.org --allow-host pypi.org -- \
  sh -lc 'npm view left-pad version'
```

## 7. 文件进出（#179）

- **用挂载**：SDK `nativeMounts.host(dir)` / CLI `--mount-hostfs HOST:GUEST[:ro]`，宿主目录实时可见，零往返。
- **不要**在 exec 运行期间用 `vm.fs.*` 读写 rootfs/tmpfs：会静默等到所有 exec 结束（#179）。
- 没有目录整传 API；Artifact Store 是真相源，VM 只是工作副本（挂载内容不进 checkpoint、`vm.close()` 后不保留）。
- smoke 已验证：`/srv/orbit-gondolin/smoke` ↔ guest `/workspace` 双向往返。

## 8. 给 L5 网关的接入要点（本轮只记录，不实现）

1. **控制协议**：进程内 import SDK，控制器与 `gondolind` 走 **stdin/stdout length-prefixed CBOR**；没有 REST/gRPC/HTTP 控制面。
2. **每沙盒一个 daemon**：一个 `gondolind` 只服务一台 VM。并发 = 进程数，CT 内硬限 **2**（信号量），超限返回自定义 `sandbox_capacity`。
3. **CT 内常驻薄桥接**：systemd 服务跑 Node 控制器（专用非 root 用户、`/dev/kvm` 该用户可读），对外暴露 L5 自己的 HTTP/JSON 契约；不要把它做成多租户边界。
4. **生命周期**：按 task/turn 建 VM，跑完 `vm.close()`；控制器崩溃 → daemon stdin 关闭 → VM 自动死，无需 GC。不要长期保活预热池（内存是瓶颈）。
5. **网络**：`createHttpHooks({ allowedHosts: [...], secrets })`，列表永不为空；secret 真值不进 guest，只在宿主按 host 替换；日志脱敏。
6. **文件**：工作目录 `nativeMounts.host('/srv/gondolin/<session>/workspace')` 挂 `/workspace`；产物由网关与 Artifact Store 同步，不依赖 `vm.fs` 扫 rootfs。
7. **超时**：每请求超时 + 强杀 `vm.close()`（#182 串口丢中断会卡死、#216 无资源治理）。
8. **逃生通道**：每 session 有 unix socket（`~/.cache/gondolin/sessions/<uuid>.sock`），网关重启后可用 `gondolin exec --sock` / `attach` 接管存量 VM；`attach` 的 PTY 不适合做生产控制面（#131）。
9. **远端 daemon**：同一 CBOR 协议可跑在任意字节管道（官方示例 `ssh host gondolind`），将来把沙盒迁到新机器时网关协议不变。

## 9. 运行与排障

```bash
ssh lab_pve 'pct exec 123 -- bash -lc "gondolin image ls"'          # 本地镜像
ssh lab_pve 'pct exec 123 -- bash -lc "gondolin exec --vmm krun --image orbit-coding:0.2.0 -- sh -lc \"uname -a\""'
ssh lab_pve 'pct exec 123 -- bash /root/orbit-setup/smoke.sh'        # 重跑验收，日志在 /root/orbit-setup/smoke-*.log
ssh lab_pve 'pct exec 123 -- systemctl status gondolin-registry'     # registry 镜像（127.0.0.1:8879）
```

- **krun 不稳时回退 QEMU**：`--vmm qemu` 或 `GONDOLIN_VMM=qemu`。CLI 的默认后端其实是 **qemu**（不是 krun），本 CT 在 `/etc/profile.d/gondolin.sh` 里把 `GONDOLIN_VMM` 设为 krun。
- **registry**：`raw.githubusercontent.com` 在本 LAN 不可达；两个 registry JSON 已 vendored 并由 CT 内 `gondolin-registry.service`（python http.server，127.0.0.1:8879）提供。升级镜像时 `REFRESH_REGISTRIES=1` 重新拉取。
- **IPv6 黑洞**：本 LAN 到部分 CDN 的 IPv6 不通，Node fetch 会 ETIMEDOUT 而 curl 正常；已全局 `NODE_OPTIONS=--dns-result-order=ipv4first`。
- **首次启动**：镜像 import 后第一次 boot 需建 qcow2 overlay，约 13 s；之后稳定 ~0.9 s。

## 10. Smoke 实测（2026-11-29）

| 项 | 结果 |
| --- | --- |
| 后端 | **krun（libkrun）**，非 QEMU |
| 冷启动（boot+exec+teardown） | min 828 ms / **median 865 ms** / avg 885 ms / max 973 ms（5/5 成功） |
| QEMU 回退（同镜像） | 2468–2735 ms |
| shell / python3 / node | OK（`shell-ok`、`42`、v24.22.3） |
| 工具链 | git 2.52.1、gcc 15.2.0、Python 3.12.16、node v24.22.3 |
| guest 规格 | `nproc=2`，`MemTotal≈1011896 kB`（1 GiB） |
| 文件进出 | `/srv/orbit-gondolin/smoke` ↔ `/workspace` 双向 OK（挂载） |
| egress 白名单 | example.com → 200；registry.npmjs.org（未列）→ 403；169.254.169.254 → 403 |
| 单沙盒宿主 RSS | 159 MiB（2 进程） |
| 残留进程 | 无 |

## 11. 已知问题与风险

| # | 问题 | 影响/处置 |
| --- | --- | --- |
| 1 | 上游 0.14.0 x86_64 krun kernel 提取 bug | 已用官方镜像 kernel 打补丁；升级版本时先重验 |
| 2 | #213 默认 allow-all | 网关必须显式 allowedHosts，列表非空 |
| 3 | #216 无 per-VM cgroup/资源校验 | 依赖 CT 级 cgroup（2C/3GiB）+ 并发 2 + 超时 |
| 4 | #179 exec 期间 vm.fs 挂起 | 文件一律走挂载 |
| 5 | 无认证、非多租户 | 网关只监听内网；一个网关 = 一个信任域 |
| 6 | 无内存快照 | 只能磁盘 checkpoint（overlay），挂载/tmpfs 不进快照 |
| 7 | 不支持 HTTP/2、HTTP/3、QUIC | 依赖这些协议的工具会失败 |
| 8 | 镜像 rebuild 非逐字节可复现 | 以 tag + `image-inspect.txt` 为准，跨机重建重新记录 |
| 9 | `raw.githubusercontent.com` 不可达 | vendored registry + 本地 127.0.0.1:8879 镜像 |
