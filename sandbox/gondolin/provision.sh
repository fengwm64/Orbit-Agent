#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# orbit-gondolin: rebuild the Gondolin (Computer/Coding Sandbox) LXC from zero
#
# Run as root ON pve1, together with its sibling files:
#   tar -C sandbox/gondolin -cf - . | ssh lab_pve 'mkdir -p /tmp/orbit-gondolin && tar -xf - -C /tmp/orbit-gondolin'
#   ssh lab_pve 'bash /tmp/orbit-gondolin/provision.sh'
#
# Resource red line (pve1 is memory-tight): 2 cores / 3 GiB / 32 GiB.
# Recreate an existing orbit-gondolin only with RECREATE=1 (destroys CT first).
#
# What this does:
#   1. creates non-privileged Debian 13 CT (2C/3GiB/32GiB, static IP .232)
#   2. passes /dev/kvm through via PVE dev0 (see note below)
#   3. runs ct-setup.sh inside: Node 22, @earendil-works/gondolin, custom coding image
#   4. runs smoke.sh inside and prints the report
#
# NOTE on /dev/kvm: the "standard" lxc.cgroup2.devices.allow + lxc.mount.entry
# pair was tried first and fails on an *unprivileged* CT: the bind-mounted host
# node keeps host ownership (root:kvm 660) which is unmapped inside the CT and
# shows up as 65534:65534, so CT root gets EACCES. PVE's `dev0` passthrough is
# the supported equivalent: it adds the same cgroup2 allow rule and mknods the
# node in the CT's private /dev owned by the CT root. Verified KVM_RW_OK.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

CTID="${CTID:-123}"
CT_NAME="orbit-gondolin"
CT_IP="${CT_IP:-192.168.211.232/24}"
CT_GW="${CT_GW:-192.168.211.1}"
STORAGE="${STORAGE:-ssd}"
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-local}"
TEMPLATE="${TEMPLATE:-debian-13-standard_13.1-2_amd64.tar.zst}"
CORES="${CORES:-2}"
MEMORY_MB="${MEMORY_MB:-3072}"
SWAP_MB="${SWAP_MB:-1024}"
DISK_GB="${DISK_GB:-32}"
RECREATE="${RECREATE:-0}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CT_DIR=/root/orbit-setup

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "==> $*"; }

[ "$(id -u)" -eq 0 ] || die "run as root on the PVE host"
command -v pct >/dev/null || die "pct not found: run this on the PVE host"
[ -c /dev/kvm ] || die "/dev/kvm missing on host"

# ── 0. refuse to touch anything that is not ours ─────────────────────────────
if pct status "$CTID" >/dev/null 2>&1; then
  existing_name="$(pct config "$CTID" | awk -F': ' '/^hostname:/{print $2}')"
  if [ "$existing_name" != "$CT_NAME" ]; then
    die "CT $CTID exists with hostname '$existing_name', not '$CT_NAME'; refusing to touch it"
  fi
  if [ "$RECREATE" != "1" ]; then
    die "CT $CTID ($CT_NAME) already exists; set RECREATE=1 to destroy and rebuild"
  fi
  log "RECREATE=1: destroying existing CT $CTID ($CT_NAME)"
  pct stop "$CTID" >/dev/null 2>&1 || true
  pct destroy "$CTID" --purge
fi

# ── 1. template ──────────────────────────────────────────────────────────────
if ! pveam list "$TEMPLATE_STORAGE" | grep -q "$TEMPLATE"; then
  log "template $TEMPLATE missing; refreshing pveam index"
  pveam update >/dev/null
  candidate="$(pveam available --section system \
    | awk '{print $2}' | grep -E '^debian-13-standard_.*_amd64\.tar\.(zst|gz)$' \
    | sort -V | tail -1)"
  [ -n "$candidate" ] || die "no debian-13 template available from pveam"
  TEMPLATE="$candidate"
  log "downloading $TEMPLATE"
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE"
fi

# ── 2. create CT (limits are hard caps; do not raise) ────────────────────────
log "creating CT $CTID ($CT_NAME) ${CORES}C/${MEMORY_MB}MiB/${DISK_GB}GiB on $STORAGE"
pct create "$CTID" "${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE}" \
  --hostname "$CT_NAME" \
  --cores "$CORES" --memory "$MEMORY_MB" --swap "$SWAP_MB" \
  --rootfs "${STORAGE}:${DISK_GB}" \
  --unprivileged 1 --features nesting=1 \
  --net0 "name=eth0,bridge=vmbr0,ip=${CT_IP},gw=${CT_GW}" \
  --onboot 1 --start 0

# ── 3. /dev/kvm passthrough + start ──────────────────────────────────────────
pct set "$CTID" -dev0 /dev/kvm
pct start "$CTID"
for _ in $(seq 1 30); do
  pct exec "$CTID" -- true >/dev/null 2>&1 && break
  sleep 1
done
pct exec "$CTID" -- true

# ── 4. in-CT setup ───────────────────────────────────────────────────────────
log "pushing setup files into CT"
pct exec "$CTID" -- mkdir -p "$CT_DIR/registries"
for f in ct-setup.sh smoke.sh orbit-coding.json; do
  pct push "$CTID" "$HERE/$f" "$CT_DIR/$f"
done
for f in "$HERE"/registries/*.json; do
  pct push "$CTID" "$f" "$CT_DIR/registries/$(basename "$f")"
done

log "running ct-setup.sh (Node 22 + Gondolin + coding image)"
pct exec "$CTID" -- bash "$CT_DIR/ct-setup.sh"

# ── 5. smoke test ────────────────────────────────────────────────────────────
log "running smoke.sh"
pct exec "$CTID" -- bash "$CT_DIR/smoke.sh"

log "done: CT $CTID ($CT_NAME). Latest smoke report:"
pct exec "$CTID" -- bash -lc 'ls -t /root/orbit-setup/smoke-*.log | head -1 | xargs cat'
