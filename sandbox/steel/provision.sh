#!/usr/bin/env bash
# Provision the Browser Sandbox (Steel Browser) on pve1 as one VM + Docker.
#
#   ./provision.sh            create the VM and start the stack
#   ./provision.sh destroy    stop and remove only the orbit-steel VM + its snippet
#
# Run from the Mac. Talks to the PVE node over the `lab_pve` SSH alias and
# injects the given SSH public keys into the guest.
#
# Hard limits on pve1: 2 vCPU, 3584 MiB RAM, 20 GiB disk. Do not raise them:
# the host is shared with 13 unrelated guests.
set -euo pipefail
umask 077

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

PVE_HOST=${PVE_HOST:-lab_pve}
VMID=${VMID:-130}
VM_NAME=${VM_NAME:-orbit-steel}
VM_IP=${VM_IP:-192.168.211.240}
VM_GW=${VM_GW:-192.168.211.1}
VM_DNS=${VM_DNS:-192.168.211.1 223.5.5.5}
VM_BRIDGE=${VM_BRIDGE:-vmbr0}
VM_STORAGE=${VM_STORAGE:-ssd}
VM_CORES=${VM_CORES:-2}
VM_MEM_MB=${VM_MEM_MB:-3584}
VM_DISK_GB=${VM_DISK_GB:-20}
STEEL_PORT=${STEEL_PORT:-8443}

IMAGE=/var/lib/vz/import/noble-server-cloudimg-amd64.img
IMAGE_URL=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
SNIPPET=orbit-steel-user.yaml
STEEL_DOMAIN=${STEEL_DOMAIN:-$VM_IP:$STEEL_PORT}
STEEL_TOKEN=${STEEL_TOKEN:-$(openssl rand -hex 32)}

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

SSH_KEYS=()
for key in "${SSH_PUBKEY:-$HOME/.ssh/id_rsa.pub}" "$HOME/.ssh/fwm.pub"; do
  [[ -f $key ]] && SSH_KEYS+=("$key")
done
[[ ${#SSH_KEYS[@]} -gt 0 ]] || die "no SSH public key found; set SSH_PUBKEY"

vm_exists() { ssh -o BatchMode=yes "$PVE_HOST" "qm status $VMID" >/dev/null 2>&1; }
vm_name_on_host() {
  ssh -o BatchMode=yes "$PVE_HOST" "sed -n 's/^name: //p' /etc/pve/qemu-server/$VMID.conf 2>/dev/null || true"
}

if [[ ${1:-} == destroy ]]; then
  vm_exists || { log "VM $VMID does not exist"; exit 0; }
  [[ $(vm_name_on_host) == "$VM_NAME" ]] || die "VM $VMID is not $VM_NAME; refusing to destroy"
  log "stopping $VM_NAME ($VMID)"
  ssh "$PVE_HOST" "qm stop $VMID || true; qm destroy $VMID --purge"
  ssh "$PVE_HOST" "rm -f /var/lib/vz/snippets/$SNIPPET"
  log "destroyed"
  exit 0
fi

[[ -z ${1:-} ]] || die "unknown command: $1 (expected nothing or 'destroy')"
vm_exists && die "VM $VMID already exists; run '$0 destroy' first"
for f in docker-compose.yml Caddyfile; do [[ -f $DIR/$f ]] || die "missing $DIR/$f"; done

log "checking pve1 limits and storage"
ssh "$PVE_HOST" "pvesm status --storage $VM_STORAGE >/dev/null" || die "storage $VM_STORAGE not available"
ssh "$PVE_HOST" "free -m" | awk 'NR==2 { if ($7 < 5000) { print "warning: only " $7 " MiB available on pve1" > "/dev/stderr" } }'

log "ensuring Ubuntu 24.04 cloud image"
ssh "$PVE_HOST" "
  set -e
  if [ ! -f $IMAGE ] || [ \"\$(stat -c %s $IMAGE)\" -lt 600000000 ]; then
    rm -f $IMAGE.part
    curl -fsSL $IMAGE_URL -o $IMAGE.part
    mv $IMAGE.part $IMAGE
  fi
  stat -c 'image bytes: %s' $IMAGE
"

log "rendering cloud-init user-data"
KEYS_TMP=$(mktemp)
USER_DATA_TMP=$(mktemp)
trap 'rm -f "$KEYS_TMP" "$USER_DATA_TMP"' EXIT
for key in "${SSH_KEYS[@]}"; do cat "$key" >>"$KEYS_TMP"; echo >>"$KEYS_TMP"; done
scp -q "$KEYS_TMP" "$PVE_HOST:/tmp/$VM_NAME.keys"

python3 - "$DIR" "$KEYS_TMP" "$VM_NAME" "$STEEL_TOKEN" "$STEEL_DOMAIN" >"$USER_DATA_TMP" <<'PY'
import pathlib, sys

dir_, keys_file, host, token, domain = sys.argv[1:]

def indented(text, spaces):
    pad = " " * spaces
    return "".join(pad + line + "\n" for line in text.splitlines())

keys = [l.strip() for l in pathlib.Path(keys_file).read_text().splitlines() if l.strip()]
compose = pathlib.Path(dir_, "docker-compose.yml").read_text()
caddy = pathlib.Path(dir_, "Caddyfile").read_text()

print(f"""#cloud-config
hostname: {host}
manage_etc_hosts: true
timezone: Asia/Shanghai
users:
  - default
  - name: orbit
    gecos: Orbit
    groups: [adm, sudo]
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
{indented("\n".join("- " + k for k in keys), 6)}ssh_pwauth: false
disable_root: true
package_update: true
apt:
  primary:
    - arches: [default]
      uri: https://mirrors.tuna.tsinghua.edu.cn/ubuntu
  security:
    - arches: [default]
      uri: https://mirrors.tuna.tsinghua.edu.cn/ubuntu
packages:
  - docker.io
  - docker-compose-v2
  - qemu-guest-agent
  - ca-certificates
  - curl
write_files:
  - path: /opt/orbit-steel/docker-compose.yml
    owner: root:root
    permissions: '0644'
    content: |
{indented(compose, 6)}  - path: /opt/orbit-steel/Caddyfile
    owner: root:root
    permissions: '0644'
    content: |
{indented(caddy, 6)}  - path: /opt/orbit-steel/.env
    owner: root:root
    permissions: '0600'
    content: |
      STEEL_TOKEN={token}
      STEEL_DOMAIN={domain}
runcmd:
  - systemctl enable --now qemu-guest-agent
  - systemctl enable --now docker
  - usermod -aG docker orbit
  - [bash, -lc, 'cd /opt/orbit-steel && docker compose up -d']
""")
PY

scp -q "$USER_DATA_TMP" "$PVE_HOST:/var/lib/vz/snippets/$SNIPPET"

log "creating VM $VMID ($VM_NAME: ${VM_CORES} vCPU, ${VM_MEM_MB} MiB, ${VM_DISK_GB} GiB)"
ssh "$PVE_HOST" "
  set -e
  qm create $VMID \
    --name $VM_NAME \
    --memory $VM_MEM_MB \
    --balloon 0 \
    --cores $VM_CORES --sockets 1 --cpu host \
    --machine q35 --ostype l26 --scsihw virtio-scsi-single \
    --net0 virtio,bridge=$VM_BRIDGE,firewall=1 \
    --agent enabled=1 --serial0 socket --vga serial0 \
    --onboot 1 \
    --tags orbit-steel,browser-sandbox
  qm importdisk $VMID $IMAGE $VM_STORAGE --format raw
"
VOLUME=$(ssh "$PVE_HOST" "qm config $VMID" | sed -n 's/^unused0: //p')
[[ -n $VOLUME ]] || die "importdisk did not produce an unused0 volume"
ssh "$PVE_HOST" "
  set -e
  qm set $VMID --scsi0 '$VOLUME,iothread=1,ssd=1'
  qm resize $VMID scsi0 ${VM_DISK_GB}G
  qm set $VMID \
    --ide2 local:cloudinit \
    --boot order=scsi0 \
    --ciuser orbit \
    --sshkeys /tmp/$VM_NAME.keys \
    --ipconfig0 ip=$VM_IP/24,gw=$VM_GW \
    --nameserver '$VM_DNS' \
    --ciupgrade 0 \
    --cicustom user=local:snippets/$SNIPPET
  rm -f /tmp/$VM_NAME.keys
  qm start $VMID
"

log "waiting for Caddy + Steel on http://$VM_IP:$STEEL_PORT (first boot installs Docker and pulls images)"
deadline=$((SECONDS + 900))
code=
while (( SECONDS < deadline )); do
  if [[ $(curl -sS -o /dev/null -m 5 -w '%{http_code}' "http://$VM_IP:$STEEL_PORT/v1/sessions" 2>/dev/null || true) == 401 ]]; then
    code=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' -H "Authorization: Bearer $STEEL_TOKEN" "http://$VM_IP:$STEEL_PORT/v1/sessions" || true)
    [[ $code == 200 ]] && break
  fi
  sleep 5
done
[[ ${code:-} == 200 ]] || die "stack did not become ready; check 'ssh $PVE_HOST qm status $VMID' and the serial console"

cat <<EOF

orbit-steel is up.
  REST base : http://$STEEL_DOMAIN/v1
  CDP       : ws://$STEEL_DOMAIN/ (Authorization: Bearer <token>)
  token     : $STEEL_TOKEN
  token file: /opt/orbit-steel/.env on the VM
              ssh orbit@$VM_IP 'sudo sed -n s/^STEEL_TOKEN=//p /opt/orbit-steel/.env'
  smoke     : STEEL_TOKEN=$STEEL_TOKEN $DIR/smoke.sh

Add to backend/.env (git-ignored):
  STEEL_API_BASE=http://$STEEL_DOMAIN
  STEEL_API_TOKEN=$STEEL_TOKEN
EOF
