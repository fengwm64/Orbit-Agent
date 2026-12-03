#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# In-container setup for orbit-gondolin (run as root inside CT 123).
# Called by provision.sh; expects /root/orbit-setup/{orbit-coding.json}.
#
# Installs: Node >= 22.19, @earendil-works/gondolin + krun runner, QEMU runtime,
# a local registry mirror (raw.githubusercontent.com is unreachable in this LAN),
# then builds the orbit-coding guest image with the coding/office toolbox.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export LANG=C.UTF-8 LC_ALL=C.UTF-8
# This LAN blackholes IPv6 to some CDNs: Node's default family autoselection
# times out on AAAA for dl-cdn.alpinelinux.org while curl (IPv4) works.
export NODE_OPTIONS="${NODE_OPTIONS:-} --dns-result-order=ipv4first"

SETUP_DIR="${SETUP_DIR:-/root/orbit-setup}"
GONDOLIN_VERSION="${GONDOLIN_VERSION:-0.14.0}"
IMAGE_REF="${IMAGE_REF:-orbit-coding:0.2.0}"
REGISTRY_PORT="${REGISTRY_PORT:-8879}"
REGISTRY_DIR=/srv/gondolin-registry
REGISTRY_REPO=earendil-works/gondolin

log() { echo "==> $*"; }

# ── 1. base packages ─────────────────────────────────────────────────────────
log "apt: base packages"
apt-get update -qq
apt-get install -y -qq \
  curl ca-certificates gnupg lz4 cpio e2fsprogs jq python3 \
  qemu-utils qemu-system-x86 >/dev/null

# qemu-img is required even by the krun backend (qcow2 overlay creation);
# qemu-system-x86 is the documented fallback if krun is unstable.
command -v qemu-img >/dev/null

# ── 2. Node.js >= 22.19 (Debian 13 ships 20.x) ───────────────────────────────
node_ok=0
if command -v node >/dev/null 2>&1; then
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)' && node_ok=1
fi
if [ "$node_ok" -ne 1 ]; then
  log "installing Node.js 22 (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh >/dev/null 2>&1
  apt-get install -y -qq nodejs >/dev/null
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)'
log "node $(node -v) npm $(npm -v)"

# ── 3. Gondolin SDK + daemon + krun runner ───────────────────────────────────
log "installing @earendil-works/gondolin@${GONDOLIN_VERSION}"
npm i -g "@earendil-works/gondolin@${GONDOLIN_VERSION}" 2>&1 | tail -2
command -v gondolin >/dev/null

# ── 4. /dev/kvm sanity ───────────────────────────────────────────────────────
[ -c /dev/kvm ] || { echo "ERROR: /dev/kvm not present" >&2; exit 1; }
[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "ERROR: /dev/kvm not rw for root" >&2; exit 1; }
log "kvm: $(ls -l /dev/kvm)"

# ── 5. registry mirror (raw.githubusercontent.com blocked in this LAN) ───────
# Both builtin registries are plain JSON on the repo's main branch. They are
# vendored in ./registries/ and pushed by provision.sh so provisioning has no
# dependency on raw.githubusercontent.com (blocked here) or api.github.com
# (unauthenticated rate limit is easily exhausted). Refresh deliberately with
# REFRESH_REGISTRIES=1 (uses jsDelivr, which mirrors the same files).
log "installing local registry mirror on 127.0.0.1:${REGISTRY_PORT}"
install -d "$REGISTRY_DIR"
if [ "${REFRESH_REGISTRIES:-0}" = "1" ]; then
  for f in builtin-image-registry.json builtin-sandbox-helper-registry.json; do
    curl -fsSL --retry 3 "https://cdn.jsdelivr.net/gh/${REGISTRY_REPO}@main/${f}" \
      -o "$SETUP_DIR/registries/$f"
  done
fi
for f in builtin-image-registry.json builtin-sandbox-helper-registry.json; do
  src="$SETUP_DIR/registries/$f"
  [ -s "$src" ] || { echo "ERROR: missing vendored registry $src" >&2; exit 1; }
  install -m 0644 "$src" "$REGISTRY_DIR/$f"
done

cat >/etc/systemd/system/gondolin-registry.service <<EOF
[Unit]
Description=Gondolin registry mirror (raw.githubusercontent.com unreachable in this LAN)
After=network.target

[Service]
ExecStart=/usr/bin/python3 -m http.server ${REGISTRY_PORT} --bind 127.0.0.1 --directory ${REGISTRY_DIR}
Restart=always
DynamicUser=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now gondolin-registry >/dev/null 2>&1
systemctl restart gondolin-registry
sleep 1
curl -fsS -o /dev/null "http://127.0.0.1:${REGISTRY_PORT}/builtin-image-registry.json"

# Persist for interactive shells (krun is the tested backend on this CT).
cat >/etc/profile.d/gondolin.sh <<EOF
export GONDOLIN_IMAGE_REGISTRY_URL=http://127.0.0.1:${REGISTRY_PORT}/builtin-image-registry.json
export GONDOLIN_SANDBOX_HELPER_REGISTRY_URL=http://127.0.0.1:${REGISTRY_PORT}/builtin-sandbox-helper-registry.json
export GONDOLIN_VMM=krun
export NODE_OPTIONS="\${NODE_OPTIONS:-} --dns-result-order=ipv4first"
EOF

# ── 6. build the coding image ────────────────────────────────────────────────
# Alpine 3.23.7 + git, build-base (gcc/make/libc-dev), python3(+dev/pip), nodejs,
# npm, uv, and the document/ops toolbox (poppler, jq, ripgrep, zip, sqlite,
# py3-pillow/openpyxl/yaml/requests/lxml).
export GONDOLIN_IMAGE_REGISTRY_URL="http://127.0.0.1:${REGISTRY_PORT}/builtin-image-registry.json"
export GONDOLIN_SANDBOX_HELPER_REGISTRY_URL="http://127.0.0.1:${REGISTRY_PORT}/builtin-sandbox-helper-registry.json"
cd "$SETUP_DIR"
rm -rf assets

# libkrunfw archives come from GitHub Releases; Node's fetch to them is flaky
# from this LAN (large redirect to release-assets, intermittent timeouts).
# Pre-seed the build cache with curl (retries) so the build can skip the fetch.
KRUNFW_VERSION="$(jq -r '.alpine.krunfwVersion' orbit-coding.json)"
KRUN_CACHE="$HOME/.cache/gondolin/build/libkrunfw/downloads/${KRUNFW_VERSION}/x86_64"
KRUN_ARCHIVE="$KRUN_CACHE/libkrunfw-x86_64.tgz"
if [ ! -s "$KRUN_ARCHIVE" ]; then
  log "pre-seeding libkrunfw ${KRUNFW_VERSION} archive"
  install -d "$KRUN_CACHE"
  curl -fL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 15 -m 300 \
    "https://github.com/containers/libkrunfw/releases/download/${KRUNFW_VERSION}/libkrunfw-x86_64.tgz" \
    -o "$KRUN_ARCHIVE" || echo "warning: pre-seed failed; build will try its own download" >&2
fi

log "building ${IMAGE_REF} from ${SETUP_DIR}/orbit-coding.json"
build_ok=0
for attempt in 1 2 3; do
  if gondolin build --config orbit-coding.json --output assets 2>&1 | tail -4; then
    build_ok=1
    break
  fi
  echo "build attempt ${attempt} failed; retrying" >&2
done
[ "$build_ok" -eq 1 ] || { echo "ERROR: image build failed after 3 attempts" >&2; exit 1; }

# ── 6.1 workaround: upstream 0.14.0 x86_64 krun kernel bug ──────────────────
# libkrunfw has no `libkrunfw-prebuilt-x86_64.tgz` asset, so `gondolin build`
# falls back to `libkrunfw-x86_64.tgz` (the shared .so!) and records it as
# krun-kernel. krun then panics with "Kernel doesn't fit in RAM".
# Fix: reuse the krun kernel shipped in the official alpine-base:0.5.0 image
# (same libkrunfw v5.2.1), verify the source image's pinned build id, then
# recompute the manifest checksum/buildId and import the patched assets.
log "patching krun kernel from pinned alpine-base:0.5.0"
gondolin image pull alpine-base:0.5.0 --arch x86_64 >/dev/null
DEF_BUILD_ID=4f070f59-d228-53fd-bdcc-0ad0c8c9e7f9
got_id=$(gondolin image inspect alpine-base:0.5.0 --arch x86_64 | awk '/^buildId:/{print $2}')
[ "$got_id" = "$DEF_BUILD_ID" ] || {
  echo "ERROR: alpine-base:0.5.0 buildId $got_id != pinned $DEF_BUILD_ID" >&2
  exit 1
}
DEF_ASSETS=$(gondolin image inspect alpine-base:0.5.0 --arch x86_64 | awk '/^assetDir:/{print $2}')
cp "$DEF_ASSETS/krun-kernel" assets/krun-kernel
NEW_HASH=$(sha256sum assets/krun-kernel | cut -d' ' -f1)

ASSETS="$SETUP_DIR/assets" NEW_HASH="$NEW_HASH" PKG_ROOT="$(npm root -g)/@earendil-works/gondolin" \
node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const { computeAssetBuildId } = await import(process.env.PKG_ROOT + "/dist/src/assets.js");
const p = path.join(process.env.ASSETS, "manifest.json");
const m = JSON.parse(fs.readFileSync(p, "utf8"));
m.checksums.krunKernel = process.env.NEW_HASH;
m.buildId = computeAssetBuildId({ checksums: m.checksums, arch: m.config.arch });
fs.writeFileSync(p, JSON.stringify(m, null, 2));
console.log("patched buildId=" + m.buildId + " krunKernel=" + process.env.NEW_HASH);
'

gondolin image import assets --tag "$IMAGE_REF" 2>&1 | tail -3
gondolin image inspect "$IMAGE_REF" | tee "$SETUP_DIR/image-inspect.txt"

# Final gate: the patched image must actually boot under krun.
gondolin exec --vmm krun --image "$IMAGE_REF" -- sh -lc 'echo krun-ok' | grep -qx 'krun-ok'
log "image ready: $IMAGE_REF"
