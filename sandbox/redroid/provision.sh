#!/usr/bin/env bash
# 在 PVE 宿主（root）上从零重建一台等价 CT121 的 redroid 沙盒。
#
# 默认值 = 2026-11-29 CT121 的实测配置。脚本拒绝覆盖已存在的 VMID；
# 不会停止、修改任何既有 guest。内核缺 binder 时直接报错，不编译内核。
#
# 用法：
#   sudo ./provision.sh              # 按 CT121 默认值创建
#   sudo ./provision.sh --check      # 只做宿主/模板预检，不创建
#   BIND=127.0.0.1 HOST_PORT=15555 sudo -E ./provision.sh   # 生产加固端口
#
# 可覆盖的环境变量：VMID CT_HOSTNAME CT_IP CT_GW CT_DNS STORAGE DISK_GB
#   BRIDGE CORES MEMORY_MB SWAP_MB TEMPLATE GPU_MODE HOST_PORT BIND DATA_DIR

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

VMID="${VMID:-121}"
CT_HOSTNAME="${CT_HOSTNAME:-android}"
CT_IP="${CT_IP:-192.168.211.230/24}"
CT_IP_ADDR="${CT_IP%%/*}"
CT_GW="${CT_GW:-192.168.211.1}"
CT_DNS="${CT_DNS:-223.5.5.5}"
STORAGE="${STORAGE:-ssd}"
DISK_GB="${DISK_GB:-32}"
BRIDGE="${BRIDGE:-vmbr0}"
CORES="${CORES:-8}"
MEMORY_MB="${MEMORY_MB:-8192}"
SWAP_MB="${SWAP_MB:-2048}"
TEMPLATE="${TEMPLATE:-local:vztmpl/ubuntu-26.04-standard_26.04-1_amd64.tar.zst}"
GPU_MODE="${GPU_MODE:-host}"
HOST_PORT="${HOST_PORT:-5555}"
BIND="${BIND:-0.0.0.0}"
DATA_DIR="${DATA_DIR:-/opt/redroid/data}"

# 基础镜像锁 digest（Docker Hub OCI index，2024-05-28 push）。
BASE_IMAGE="${BASE_IMAGE:-redroid/redroid:14.0.0-latest@sha256:a3e654caad74faed03cd5ead057a989e06f507778cda678e5d3b9772e0092f1c}"
IMAGE_TAG="${IMAGE_TAG:-redroid-adb:14.0.0}"

CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

log()  { printf '[provision] %s\n' "$*"; }
die()  { printf '[provision] ERROR: %s\n' "$*" >&2; exit 1; }

# ---------- 1. 宿主预检 ----------
[[ ${EUID} -eq 0 ]] || die "必须在 PVE 宿主上以 root 执行"
command -v pct >/dev/null || die "找不到 pct：请确认这是 PVE 宿主"
command -v pveversion >/dev/null || die "找不到 pveversion"
log "host=$(hostname) kernel=$(uname -r) pve=$(pveversion | cut -d/ -f2 | cut -d' ' -f1)"

if ! modinfo binder_linux >/dev/null 2>&1; then
  die "宿主内核没有 binder_linux 模块。不要在本机编译内核：改用 VM 形态，或换带 binder 的内核。"
fi

if ! grep -qw binder /proc/filesystems || ! mountpoint -q /dev/binderfs; then
  if [[ "$CHECK_ONLY" == "1" ]]; then
    die "binderfs 未就绪；--check 只读，不写模块/挂载单元。去掉 --check 再执行。"
  fi
  log "binderfs 未挂载，准备宿主侧 binderfs（模块 + mount unit）"
  [[ -f /etc/modules-load.d/redroid-binder.conf ]] || echo binder_linux > /etc/modules-load.d/redroid-binder.conf
  modprobe binder_linux
  if [[ ! -f /etc/systemd/system/dev-binderfs.mount ]]; then
    cat > /etc/systemd/system/dev-binderfs.mount <<'EOF'
[Unit]
Description=binderfs for Android containers
After=systemd-modules-load.service
Before=lxc.service

[Mount]
What=binder
Where=/dev/binderfs
Type=binder
Options=defaults

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
  fi
  mkdir -p /dev/binderfs
  systemctl enable --now dev-binderfs.mount
fi
[[ -e /dev/binderfs/binder ]] || die "/dev/binderfs/binder 不存在，binderfs 不可用"
BINDER_MAJOR=$((16#$(stat -c %t /dev/binderfs/binder)))
log "binderfs ok: major=${BINDER_MAJOR} devices=$(ls /dev/binderfs | tr '\n' ' ')"

GPU_NODE=""
if [[ "$GPU_MODE" == "host" ]]; then
  [[ -e /dev/dri/renderD128 ]] || die "GPU_MODE=host 但缺少 /dev/dri/renderD128；改用 GPU_MODE=guest。"
  GPU_NODE=/dev/dri/renderD128
  log "GPU: host 模式，使用 ${GPU_NODE}"
else
  log "GPU: ${GPU_MODE} 模式（软件渲染）"
fi

if ! pveam list local | awk '{print $1}' | grep -Fxq "$TEMPLATE"; then
  die "模板不存在：$TEMPLATE（先 pveam update && pveam download local <template>）"
fi
if ! pvesm status --storage "$STORAGE" >/dev/null 2>&1; then
  die "存储不存在：$STORAGE"
fi
if [[ ! -e "/sys/class/net/${BRIDGE}" ]]; then
  die "网桥不存在：${BRIDGE}"
fi

# ---------- 2. 拒绝覆盖既有 guest / 占用既有 IP ----------
if [[ -f "/etc/pve/lxc/${VMID}.conf" ]]; then
  die "VMID ${VMID} 已存在（/etc/pve/lxc/${VMID}.conf）。本脚本只负责从零创建，不覆盖、不重启既有容器。"
fi
if grep -RqsE "ip=${CT_IP_ADDR}(/|,|$)" /etc/pve/lxc /etc/pve/qemu-server 2>/dev/null; then
  die "IP ${CT_IP_ADDR} 已被既有 guest 使用；换 CT_IP 或先确认空闲。"
fi

log "预检通过：vmid=${VMID} ip=${CT_IP} cores=${CORES} mem=${MEMORY_MB}M disk=${DISK_GB}G storage=${STORAGE} bind=${BIND}:${HOST_PORT}"
if [[ "$CHECK_ONLY" == "1" ]]; then
  log "--check 结束，未创建任何东西"
  exit 0
fi

# ---------- 3. 创建 LXC ----------
log "pct create ${VMID}"
pct create "$VMID" "$TEMPLATE" \
  --hostname "$CT_HOSTNAME" \
  --description "Orbit Android sandbox (redroid)" \
  --cores "$CORES" \
  --memory "$MEMORY_MB" \
  --swap "$SWAP_MB" \
  --rootfs "${STORAGE}:${DISK_GB}" \
  --net0 "name=eth0,bridge=${BRIDGE},ip=${CT_IP},gw=${CT_GW}" \
  --nameserver "$CT_DNS" \
  --features nesting=1,keyctl=1 \
  --ostype ubuntu \
  --unprivileged 0 \
  --onboot 1 \
  --start 0

CONF="/etc/pve/lxc/${VMID}.conf"
append_conf() { grep -qxF "$1" "$CONF" || printf '%s\n' "$1" >> "$CONF"; }
append_conf 'lxc.mount.entry: /dev/binderfs dev/binderfs none bind,create=dir 0 0'
append_conf "lxc.cgroup2.devices.allow: c ${BINDER_MAJOR}:* rwm"
append_conf 'lxc.cgroup2.devices.allow: b 7:* rwm'
append_conf 'lxc.cgroup2.devices.allow: c 10:237 rwm'
append_conf 'lxc.cgroup2.devices.allow: a'
if [[ -n "$GPU_NODE" ]]; then
  append_conf 'lxc.mount.entry: /dev/dri dev/dri none bind,create=dir 0 0'
fi
append_conf 'lxc.apparmor.profile: unconfined'

log "start CT"
pct start "$VMID"
for _ in $(seq 1 60); do
  if pct exec "$VMID" -- ip -4 -o addr show eth0 2>/dev/null | grep -q "inet ${CT_IP_ADDR}/"; then
    break
  fi
  sleep 2
done
pct exec "$VMID" -- ip -4 -o addr show eth0 | grep -q "inet ${CT_IP_ADDR}/" \
  || die "CT 网络未就绪（${CT_IP_ADDR}）"

# ---------- 4. 安装 docker + compose ----------
log "apt install docker.io docker-compose-v2（需要外网）"
pct exec "$VMID" -- env DEBIAN_FRONTEND=noninteractive apt-get update -qq
pct exec "$VMID" -- env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2
pct exec "$VMID" -- systemctl enable --now docker
for _ in $(seq 1 30); do
  pct exec "$VMID" -- docker info >/dev/null 2>&1 && break
  sleep 2
done
pct exec "$VMID" -- docker info >/dev/null 2>&1 || die "docker 未就绪"
log "docker: $(pct exec "$VMID" -- docker --version)"

# ---------- 5. 构建镜像（base 锁 digest + adb_tcp.rc） ----------
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cat > "$WORK/Dockerfile" <<EOF
FROM ${BASE_IMAGE}
COPY adb_tcp.rc /vendor/etc/init/adb_tcp.rc
EOF
cat > "$WORK/adb_tcp.rc" <<'EOF'
on early-init
    setprop service.adb.tcp.port 5555
    setprop persist.adb.tcp.port 5555
EOF
pct exec "$VMID" -- mkdir -p /opt/redroid
pct exec "$VMID" -- mkdir -p /opt/redroid/build14
pct push "$VMID" "$WORK/Dockerfile" /opt/redroid/build14/Dockerfile --perms 644
pct push "$VMID" "$WORK/adb_tcp.rc" /opt/redroid/build14/adb_tcp.rc --perms 644
log "docker build ${IMAGE_TAG}（base=${BASE_IMAGE}）"
pct exec "$VMID" -- docker build -t "$IMAGE_TAG" /opt/redroid/build14

IMAGE_ID="$(pct exec "$VMID" -- docker image inspect "$IMAGE_TAG" --format '{{.Id}}')"
[[ "$IMAGE_ID" == sha256:* ]] || die "无法读取构建产物 image id"
log "built ${IMAGE_TAG} ${IMAGE_ID}"

# ---------- 6. 写 compose + .env 并启动 ----------
[[ -f "${SCRIPT_DIR}/docker-compose.yml" ]] || die "缺少 ${SCRIPT_DIR}/docker-compose.yml"
pct push "$VMID" "${SCRIPT_DIR}/docker-compose.yml" /opt/redroid/docker-compose.yml --perms 644
cat > "$WORK/env" <<EOF
REDROID_IMAGE=${IMAGE_TAG}@${IMAGE_ID}
REDROID_BIND=${BIND}
REDROID_HOST_PORT=${HOST_PORT}
REDROID_DATA_DIR=${DATA_DIR}
REDROID_GPU_MODE=${GPU_MODE}
EOF
pct push "$VMID" "$WORK/env" /opt/redroid/.env --perms 600

log "docker compose up -d"
START_TS=$(date +%s)
pct exec "$VMID" -- sh -lc 'cd /opt/redroid && docker compose up -d'

BOOTED=0
for _ in $(seq 1 90); do
  if pct exec "$VMID" -- docker exec android getprop sys.boot_completed 2>/dev/null | grep -qx 1; then
    BOOTED=1
    break
  fi
  sleep 2
done
COLD_START=$(( $(date +%s) - START_TS ))
[[ "$BOOTED" == "1" ]] || die "容器 180s 内未 boot_completed（docker logs android 查看）"

log "boot_completed=1，冷启动耗时 ${COLD_START}s（含 compose up 与首次启动）"
log "完成。下一步（在工作站执行）："
ADB_HOST="$CT_IP_ADDR"
[[ "$BIND" == "127.0.0.1" ]] && ADB_HOST=127.0.0.1
log "  adb connect ${ADB_HOST}:${HOST_PORT}"
if [[ "$BIND" == "127.0.0.1" ]]; then
  log "  端口仅绑本机，远端需隧道：ssh -f -N -L 127.0.0.1:${HOST_PORT}:${CT_IP_ADDR}:${HOST_PORT} <pve-host>"
fi
log "  健康检查：sandbox/redroid/health.sh ${ADB_HOST}:${HOST_PORT}"
log "  装 Orbit APK：在仓库根目录用 phone-runtime 一键脚本（本脚本不负责）"
