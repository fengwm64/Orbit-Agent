#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Deploy the Orbit Gondolin gateway (L5 M1) from the Mac to CT123.
#
#   sandbox/gondolin/gateway/deploy.sh
#
# Syncs gateway code (tar over ssh), ensures the orbit-gw user, the SDK
# node_modules symlink, the gondolin asset cache, and restarts the systemd
# service. Idempotent; never touches CT121/VM130 or other guests, never
# deletes sessions (workspace/checkpoint survive deploys).
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

CTID="${CTID:-123}"
PVE_SSH="${PVE_SSH:-lab_pve}"
GW_USER="${GW_USER:-orbit-gw}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "==> $*"; }
# pct exec does not parse shell syntax; run everything through bash -c with
# printf %q quoting (PVE host shell is bash).
ct() { ssh "$PVE_SSH" "pct exec $CTID -- bash -c $(printf '%q' "$1")"; }

command -v ssh >/dev/null || die "ssh not found"

# ── guardrails: only our CT ──────────────────────────────────────────────────
[ "$(ct hostname)" = "orbit-gondolin" ] || die "CT $CTID is not orbit-gondolin; refusing to touch it"
ct "test -x /usr/bin/node" || die "node missing in CT $CTID"
ct "test -d /usr/lib/node_modules/@earendil-works/gondolin" || die "gondolin SDK missing in CT $CTID (run ct-setup.sh first)"
ct "getent group kvm >/dev/null" || die "kvm group missing in CT $CTID"

# ── sync code (tar over ssh via a staging file on the PVE host) ──────────────
log "syncing gateway code to CT $CTID"
COPYFILE_DISABLE=1 tar -C "$HERE" --exclude=./node_modules --exclude=.DS_Store --exclude='._*' --exclude='*.log' -cf /tmp/orbit-gateway.tar .
ssh "$PVE_SSH" "cat > /tmp/orbit-gateway.tar" < /tmp/orbit-gateway.tar
rm -f /tmp/orbit-gateway.tar
ssh "$PVE_SSH" "pct push $CTID /tmp/orbit-gateway.tar /tmp/orbit-gateway.tar --perms 0644"
ct "mkdir -p /srv/orbit-gondolin/gateway /srv/orbit-gondolin/sessions /srv/orbit-gondolin/cache/gondolin/sessions"
ct "tar -xf /tmp/orbit-gateway.tar --no-same-owner -C /srv/orbit-gondolin/gateway"
ct "rm -f /tmp/orbit-gateway.tar"
ct "find /srv/orbit-gondolin/gateway -name '._*' -delete"

# ── prune files the deployment set no longer contains ────────────────────────
# tar over ssh overwrites but never deletes: files removed or renamed in the
# repo would keep living on the CT (the smoke.mjs one-line drift was exactly
# this). node_modules is managed below and never pruned; sessions and the
# asset cache live outside the gateway directory and are never touched.
log "pruning files no longer in the deployment set"
COPYFILE_DISABLE=1 tar -C "$HERE" --exclude=./node_modules --exclude=.DS_Store --exclude='._*' --exclude='*.log' -cf - . | tar -tf - | grep -v '/$' | LC_ALL=C sort > /tmp/orbit-gateway.files
# The list is consumed inside the CT, so relay it via the PVE host like the tar
# above: pct push is the only way across the CT boundary.
ssh "$PVE_SSH" "cat > /tmp/orbit-gateway.files" < /tmp/orbit-gateway.files
ssh "$PVE_SSH" "pct push $CTID /tmp/orbit-gateway.files /tmp/orbit-gateway.files --perms 0644"
ssh "$PVE_SSH" "rm -f /tmp/orbit-gateway.files"
rm -f /tmp/orbit-gateway.files
ct "cd /srv/orbit-gondolin/gateway && find . -mindepth 1 -name node_modules -prune -o -type f -print -o -type l -print | LC_ALL=C sort > /tmp/orbit-gateway.present"
ct "comm -13 /tmp/orbit-gateway.files /tmp/orbit-gateway.present > /tmp/orbit-gateway.stale"
ct "cd /srv/orbit-gondolin/gateway && while IFS= read -r f; do rm -f -- \"\$f\"; done < /tmp/orbit-gateway.stale"
ct "rm -f /tmp/orbit-gateway.files /tmp/orbit-gateway.present /tmp/orbit-gateway.stale"
ct "find /srv/orbit-gondolin/gateway -depth -type d -empty -not -path '*/node_modules*' -delete"

# ── user + groups (non-root, /dev/kvm readable via kvm group) ────────────────
log "ensuring user $GW_USER (kvm group)"
ct "id '$GW_USER' >/dev/null 2>&1 || useradd --system --home-dir /srv/orbit-gondolin --shell /usr/sbin/nologin '$GW_USER'"
ct "usermod -aG kvm '$GW_USER'"

# ── SDK resolution: symlink the globally installed gondolin package ──────────
log "linking global gondolin SDK into gateway/node_modules"
ct "mkdir -p /srv/orbit-gondolin/gateway/node_modules/@earendil-works"
ct "ln -sfn /usr/lib/node_modules/@earendil-works/gondolin /srv/orbit-gondolin/gateway/node_modules/@earendil-works/gondolin"

# ── asset cache: copy images/build/helpers out of root's cache ───────────────
log "syncing gondolin asset cache to /srv/orbit-gondolin/cache"
ct "for d in images build sandbox-helpers ssl; do if [ -d /root/.cache/gondolin/\$d ]; then rm -rf /srv/orbit-gondolin/cache/gondolin/\$d; cp -a /root/.cache/gondolin/\$d /srv/orbit-gondolin/cache/gondolin/\$d; fi; done"
ct "chown -R '$GW_USER:$GW_USER' /srv/orbit-gondolin/gateway /srv/orbit-gondolin/sessions /srv/orbit-gondolin/cache"

# ── systemd unit (pct push reads from the PVE host, so stage it via ssh) ─────
log "installing systemd unit"
ssh "$PVE_SSH" "cat > /tmp/orbit-gateway.service" < "$HERE/orbit-gateway.service"
ssh "$PVE_SSH" "pct push $CTID /tmp/orbit-gateway.service /etc/systemd/system/orbit-gateway.service --perms 0644"
ssh "$PVE_SSH" "rm -f /tmp/orbit-gateway.service"
ct "systemctl daemon-reload"
ct "systemctl enable orbit-gateway.service >/dev/null 2>&1"
log "restarting orbit-gateway.service"
ct "systemctl restart orbit-gateway.service"

# ── health check ─────────────────────────────────────────────────────────────
for _ in $(seq 1 20); do
  if ct "curl -sf http://127.0.0.1:8871/status >/dev/null 2>&1"; then
    log "gateway is healthy"
    ct "curl -s http://127.0.0.1:8871/status"
    exit 0
  fi
  sleep 1
done
ct "journalctl -u orbit-gateway -n 30 --no-pager"
die "gateway did not become healthy within 20s"
