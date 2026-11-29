#!/usr/bin/env bash
# Orbit redroid 健康检查（在工作站上跑，依赖 adb）。
#
# 用法：./health.sh [serial]        serial 默认 192.168.211.230:5555
# 环境：SAMPLES（默认 10）、ORBIT_PACKAGE（默认 dev.orbit.phone）
# 阈值：SHELL_P50_MAX=100ms SHELL_P95_MAX=200ms
#       SCREENCAP_P50_MAX=1000ms SCREENCAP_P95_MAX=1500ms
# 退出码：0 = 无 FAIL（WARN 允许），1 = 有 FAIL。

set -u

SERIAL="${1:-${REDROID_SERIAL:-192.168.211.230:5555}}"
SAMPLES="${SAMPLES:-10}"
PKG="${ORBIT_PACKAGE:-dev.orbit.phone}"
SHELL_P50_MAX="${SHELL_P50_MAX:-100}"
SHELL_P95_MAX="${SHELL_P95_MAX:-200}"
SCREENCAP_P50_MAX="${SCREENCAP_P50_MAX:-1000}"
SCREENCAP_P95_MAX="${SCREENCAP_P95_MAX:-1500}"

PASS=0; WARN=0; FAIL=0
ok()   { printf '[PASS] %s\n' "$*"; PASS=$((PASS+1)); }
warn() { printf '[WARN] %s\n' "$*"; WARN=$((WARN+1)); }
info() { printf '[INFO] %s\n' "$*"; }
bad()  { printf '[FAIL] %s\n' "$*"; FAIL=$((FAIL+1)); }
die()  { bad "$*"; printf 'summary: pass=%d warn=%d fail=%d\n' "$PASS" "$WARN" "$FAIL"; exit 1; }

command -v adb >/dev/null 2>&1 || die "找不到 adb"

now_ms() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import time;print(int(time.time()*1000))'
  elif command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes -e 'printf "%d\n", Time::HiRes::time()*1000'
  else
    echo $(( $(date +%s) * 1000 ))
  fi
}

stats() { # stdin: 每行一个毫秒数；输出 "min p50 p95 max n"
  sort -n | awk '
    {a[NR]=$1}
    END {
      if (NR==0) { print "0 0 0 0 0"; exit }
      i50=int((NR+1)*0.5); if (i50<1) i50=1;
      i95=int((NR+1)*0.95); if (i95>NR) i95=NR;
      printf "%d %d %d %d %d\n", a[1], a[i50], a[i95], a[NR], NR
    }'
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

printf 'Orbit redroid health · serial=%s · samples=%d\n' "$SERIAL" "$SAMPLES"

# 1. 设备在线
STATE="$(adb -s "$SERIAL" get-state 2>/dev/null | tr -d '\r' || true)"
if [[ "$STATE" != "device" && "$SERIAL" == *:* ]]; then
  adb connect "$SERIAL" >/dev/null 2>&1 || true
  for _ in $(seq 1 10); do
    STATE="$(adb -s "$SERIAL" get-state 2>/dev/null | tr -d '\r' || true)"
    [[ "$STATE" == "device" ]] && break
    sleep 1
  done
fi
[[ "$STATE" == "device" ]] || die "adb 设备不可用（state=${STATE:-none}）"
ok "adb 设备在线"

prop() { adb -s "$SERIAL" shell getprop "$1" 2>/dev/null | tr -d '\r'; }

# 2. 系统启动完成
BOOT="$(prop sys.boot_completed)"
if [[ "$BOOT" == "1" ]]; then
  ok "sys.boot_completed=1"
else
  bad "sys.boot_completed=${BOOT:-空}（系统未就绪）"
fi

# 3. Orbit App
if adb -s "$SERIAL" shell pm list packages 2>/dev/null | tr -d '\r' | grep -qx "package:${PKG}"; then
  ok "Orbit 已安装：${PKG}"
else
  bad "Orbit 未安装：${PKG}（phone-runtime 一键脚本安装）"
fi

# 4. 无障碍绑定
A11Y_SVC="$(adb -s "$SERIAL" shell settings get secure enabled_accessibility_services 2>/dev/null | tr -d '\r')"
A11Y_EN="$(adb -s "$SERIAL" shell settings get secure accessibility_enabled 2>/dev/null | tr -d '\r')"
if [[ "$A11Y_EN" == "1" && "$A11Y_SVC" == *"${PKG}/"* ]]; then
  ok "无障碍已启用并绑定（accessibility_enabled=1）"
else
  bad "无障碍未绑定（enabled=${A11Y_EN:-空}, services=${A11Y_SVC:-空}；工作台 ensureAccessibility 会在下次任务时重绑）"
fi

# 5. 进程（仅参考）
APP_PID="$(adb -s "$SERIAL" shell pidof "$PKG" 2>/dev/null | tr -d '\r')"
if [[ -n "$APP_PID" ]]; then
  info "Orbit 进程 pid=${APP_PID}"
else
  info "Orbit 进程未运行（不影响健康判定，任务启动时会拉起）"
fi

# 6. adb shell 往返
: > "$TMP/shell.txt"
for _ in $(seq 1 "$SAMPLES"); do
  S_MS="$(now_ms)"
  adb -s "$SERIAL" shell true >/dev/null 2>&1 || true
  E_MS="$(now_ms)"
  echo $((E_MS - S_MS)) >> "$TMP/shell.txt"
done
read -r S_MIN S_P50 S_P95 S_MAX S_N <<< "$(stats < "$TMP/shell.txt")"
if (( S_P50 <= SHELL_P50_MAX && S_P95 <= SHELL_P95_MAX )); then
  ok "adb shell 往返 n=${S_N} min=${S_MIN} p50=${S_P50} p95=${S_P95} max=${S_MAX} ms（阈值 ${SHELL_P50_MAX}/${SHELL_P95_MAX}）"
else
  bad "adb shell 往返 n=${S_N} min=${S_MIN} p50=${S_P50} p95=${S_P95} max=${S_MAX} ms，超过阈值 ${SHELL_P50_MAX}/${SHELL_P95_MAX}"
fi

# 7. 截图延迟（exec-out screencap -p）
: > "$TMP/shot.txt"
SHOT_BYTES=0
for _ in $(seq 1 "$SAMPLES"); do
  S_MS="$(now_ms)"
  if adb -s "$SERIAL" exec-out screencap -p > "$TMP/shot.png" 2>/dev/null; then
    E_MS="$(now_ms)"
    echo $((E_MS - S_MS)) >> "$TMP/shot.txt"
    SHOT_BYTES=$(wc -c < "$TMP/shot.png" | tr -d ' ')
  fi
done
read -r C_MIN C_P50 C_P95 C_MAX C_N <<< "$(stats < "$TMP/shot.txt")"
if (( C_N == 0 )); then
  bad "screencap 全部失败"
elif (( C_P50 <= SCREENCAP_P50_MAX && C_P95 <= SCREENCAP_P95_MAX )); then
  ok "screencap n=${C_N} min=${C_MIN} p50=${C_P50} p95=${C_P95} max=${C_MAX} ms，png=${SHOT_BYTES}B（阈值 ${SCREENCAP_P50_MAX}/${SCREENCAP_P95_MAX}）"
else
  bad "screencap n=${C_N} min=${C_MIN} p50=${C_P50} p95=${C_P95} max=${C_MAX} ms，超过阈值 ${SCREENCAP_P50_MAX}/${SCREENCAP_P95_MAX}"
fi
if command -v file >/dev/null 2>&1 && [[ -s "$TMP/shot.png" ]]; then
  info "截图：$(file -b "$TMP/shot.png" | cut -d, -f1-2)"
fi

# 8. 安全提示（不计入 FAIL）
ADB_SECURE="$(prop ro.adb.secure)"
[[ "$ADB_SECURE" == "0" ]] && warn "ro.adb.secure=0：adbd 不校验 adb key，任何能连到 5555 的主机都可进 shell"
if [[ "$SERIAL" == *:* && "$SERIAL" != 127.0.0.1:* && "$SERIAL" != localhost:* ]]; then
  warn "adb 明文直连 LAN（${SERIAL}）：生产应绑 127.0.0.1 + SSH 隧道"
fi

printf 'summary: pass=%d warn=%d fail=%d\n' "$PASS" "$WARN" "$FAIL"
[[ "$FAIL" -eq 0 ]]
