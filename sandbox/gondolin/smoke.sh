#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Smoke test for orbit-gondolin. Run INSIDE the CT:
#   bash /root/orbit-setup/smoke.sh
#
# Covers: krun backend + /dev/kvm, cold-start latency, shell/python/node exec,
# host-mounted file round-trip (#179 workaround), egress allowlist (#213),
# memory footprint, and no leftover VMM processes.
#
# Exit code: 0 = all checks passed.
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

IMAGE_REF="${IMAGE_REF:-orbit-coding:0.2.0}"
VMM="${VMM:-krun}"
RUNS="${RUNS:-5}"
OUT="${OUT:-/root/orbit-setup/smoke-$(date +%Y%m%d-%H%M%S).log}"

mkdir -p "$(dirname "$OUT")"
exec > >(tee "$OUT") 2>&1

PASS=0
FAIL=0
ok()  { PASS=$((PASS + 1)); echo "[PASS] $*"; }
bad() { FAIL=$((FAIL + 1)); echo "[FAIL] $*"; }
now_ms() { date +%s%3N; }
# Run a command in a fresh micro-VM.
vm() { gondolin exec --vmm "$VMM" --image "$IMAGE_REF" "$@"; }

echo "orbit-gondolin smoke test — $(date -Is)"
echo "image=$IMAGE_REF vmm=$VMM host=$(hostname)"
echo

# ── 1. prerequisites ─────────────────────────────────────────────────────────
echo "── 1. prerequisites"
node -v >/dev/null 2>&1 && ok "node $(node -v)" || bad "node missing"
command -v gondolin >/dev/null && ok "gondolin $(command -v gondolin)" || bad "gondolin missing"
[ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ] && ok "/dev/kvm rw ($(ls -l /dev/kvm))" || bad "/dev/kvm not rw"
gondolin image inspect "$IMAGE_REF" >/dev/null 2>&1 && ok "image $IMAGE_REF present" || bad "image $IMAGE_REF missing"
echo

# ── 2. cold start latency (fresh VM each run) ────────────────────────────────
echo "── 2. cold start (boot + exec + teardown), ${RUNS} runs"
TIMES=()
BOOT_FAILS=0
for i in $(seq 1 "$RUNS"); do
  s=$(now_ms)
  out=$(vm -- sh -lc 'echo boot-ok' 2>&1)
  rc=$?
  e=$(now_ms)
  ms=$((e - s))
  if [ "$rc" -eq 0 ] && [ "$out" = "boot-ok" ]; then
    TIMES+=("$ms")
    echo "  run $i: ${ms} ms"
  else
    BOOT_FAILS=$((BOOT_FAILS + 1))
    echo "  run $i: FAILED (rc=$rc): $out"
  fi
done
if [ "$BOOT_FAILS" -eq 0 ]; then
  sorted=($(printf '%s\n' "${TIMES[@]}" | sort -n))
  MIN=${sorted[0]}
  MAX=${sorted[${#sorted[@]}-1]}
  MED=${sorted[$((${#sorted[@]} / 2))]}
  AVG=$(printf '%s\n' "${TIMES[@]}" | awk '{s+=$1} END {printf "%.0f", s/NR}')
  ok "cold start min=${MIN}ms median=${MED}ms avg=${AVG}ms max=${MAX}ms (${RUNS}/${RUNS} ok)"
  if [ "$MED" -lt 1000 ]; then
    ok "cold start median < 1000ms target"
  else
    bad "cold start median ${MED}ms >= 1000ms target"
  fi
else
  bad "cold start: ${BOOT_FAILS}/${RUNS} boots failed"
fi
echo

# ── 3. exec: shell / python / node / toolchain ───────────────────────────────
echo "── 3. exec"
out=$(vm -- sh -lc 'echo shell-ok' 2>&1)
[ "$out" = "shell-ok" ] && ok "shell: $out" || bad "shell: $out"

out=$(vm -- sh -lc 'python3 -c "print(6*7)"' 2>&1)
[ "$out" = "42" ] && ok "python3: 6*7=$out" || bad "python3: $out"

out=$(vm -- sh -lc 'node -e "console.log(process.version)"' 2>&1)
case "$out" in v24.*) ok "node: $out" ;; *) bad "node: $out" ;; esac

out=$(vm -- sh -lc 'git --version && gcc --version | head -1 && python3 -V && node -v' 2>&1)
if echo "$out" | grep -q '^git version' \
  && echo "$out" | grep -q '^gcc ' \
  && echo "$out" | grep -q '^Python 3\.' \
  && echo "$out" | grep -q '^v24\.'; then
  ok "coding toolchain: $(echo "$out" | tr '\n' ' ')"
else
  bad "coding toolchain incomplete: $out"
fi

out=$(vm -- sh -lc 'nproc; grep MemTotal /proc/meminfo' 2>&1)
echo "  guest: $(echo "$out" | tr '\n' ' ')"

# toolbox: every command the Agent routinely reaches for must be present
# (session 3806bb46 died on pdftotext/pip 127s).
out=$(vm -- sh -lc '
  for c in python python3 pip pip3 uv node npm git curl jq rg zip unzip file sqlite3 pdftotext pdfinfo; do
    command -v "$c" >/dev/null 2>&1 || echo "MISSING:$c"
  done
  python3 -c "import PIL, openpyxl, yaml, requests, lxml; print(\"py-libs-ok\")"
' 2>&1)
if [ -z "$(echo "$out" | grep 'MISSING:')" ] && echo "$out" | grep -q 'py-libs-ok'; then
  ok "toolbox: pip/jq/rg/zip/sqlite3/poppler + py3-pillow/openpyxl/yaml/requests/lxml"
else
  bad "toolbox incomplete: $(echo "$out" | tr '\n' ' ')"
fi
echo

# ── 4. file round-trip through host mount (#179: exec 期间 vm.fs 会挂) ────────
echo "── 4. file in/out via host mount"
WORKDIR=/srv/orbit-gondolin/smoke
mkdir -p "$WORKDIR"
echo host-to-guest >"$WORKDIR/in.txt"
out=$(vm --mount-hostfs "$WORKDIR:/workspace" -- \
  sh -lc 'cat /workspace/in.txt; echo guest-to-host > /workspace/out.txt' 2>&1)
if [ "$out" = "host-to-guest" ] && [ "$(cat "$WORKDIR/out.txt" 2>/dev/null)" = "guest-to-host" ]; then
  ok "mount $WORKDIR <-> /workspace round-trip"
else
  bad "mount round-trip failed: out='$out' file='$(cat "$WORKDIR/out.txt" 2>/dev/null)'"
fi
echo

# ── 5. egress policy (#213: 无 allowedHosts 时默认 allow-all) ────────────────
echo "── 5. egress allowlist"
code=$(vm -- sh -lc 'curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com' 2>&1)
if [ "$code" = "200" ]; then
  ok "allowlisted host example.com -> 200"
else
  bad "allowlisted host example.com -> $code"
fi

code=$(vm --allow-host example.com -- \
  sh -lc 'curl -sS -m 8 -o /dev/null -w "%{http_code}" https://registry.npmjs.org/' 2>&1)
if [ "$code" = "403" ] || [ "$code" = "000" ]; then
  ok "non-allowlisted host registry.npmjs.org -> $code (denied)"
else
  bad "non-allowlisted host registry.npmjs.org -> $code (NOT denied)"
fi

code=$(vm -- sh -lc 'curl -sS -m 5 -o /dev/null -w "%{http_code}" http://169.254.169.254/' 2>&1)
if [ "$code" = "403" ] || [ "$code" = "000" ]; then
  ok "cloud metadata 169.254.169.254 -> $code (blocked)"
else
  bad "cloud metadata 169.254.169.254 -> $code (NOT blocked)"
fi
echo

# ── 6. memory footprint (per-sandbox host RSS) ──────────────────────────────
echo "── 6. memory"
vm -- sh -lc 'sleep 10' >/dev/null 2>&1 &
VM_PID=$!
sleep 3
ps -eo rss,args | awk '/gondolin-krun-runner|gondolin exec/ && !/awk/ {
  rss += $1;
  if ($1 > max) max = $1;
  n++
} END {
  printf "  host RSS: %d processes, %d MiB total, peak %d MiB\n", n, rss/1024, max/1024
}'
wait "$VM_PID"
echo "  (guest RAM is 1 GiB per VM; CT cgroup is 3 GiB -> 2 concurrent sandboxes)"
echo

# ── 7. leftovers ────────────────────────────────────────────────────────────
echo "── 7. cleanup"
left=$(pgrep -af 'gondolin-krun-runner|gondolind' | grep -v pgrep || true)
if [ -z "$left" ]; then
  ok "no leftover daemon/VMM processes"
else
  bad "leftover processes: $left"
fi
echo

echo "── summary: PASS=$PASS FAIL=$FAIL"
echo "log: $OUT"
[ "$FAIL" -eq 0 ]
