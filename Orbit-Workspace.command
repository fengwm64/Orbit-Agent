#!/bin/zsh
# Orbit 工作台一键启动器：前端由后端静态托管，固定端口，始终只有一个实例。
set -eu

ROOT="${0:A:h}"
BACKEND="$ROOT/backend"
CONFIG="$BACKEND/ui.config.toml"
TRACES="$ROOT/traces"
LOG="$TRACES/workspace.log"
export PATH="/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! cfg=$(cd -- "$BACKEND" && node -e '
  try {
    const config = require("smol-toml").parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const { host, port, browserApplication } = config;
    if (typeof host !== "string" || !host || host.includes("\r") || host.includes("\n"))
      throw new Error("host 必须是非空且不含换行的字符串。");
    if (host !== "127.0.0.1")
      throw new Error("当前工作台仅支持监听 127.0.0.1。");
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
      throw new Error("port 必须是 1 到 65535 的安全整数。");
    if (typeof browserApplication !== "string" || !browserApplication || browserApplication.includes("\r") || browserApplication.includes("\n"))
      throw new Error("browserApplication 必须是非空且不含换行的字符串。");
    process.stdout.write(`${host}\n${port}\n${browserApplication}`);
  } catch (error) {
    console.error(`无法读取 ${process.argv[1]}：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
' "$CONFIG"); then
  print -r -- "工作台配置读取失败：$CONFIG" >&2
  exit 1
fi
typeset -a config_fields
config_fields=("${(@f)cfg}")
if (( ${#config_fields} != 3 )) || [[ -z "${config_fields[1]}" || -z "${config_fields[2]}" || -z "${config_fields[3]}" ]] \
  || [[ "${config_fields[1]}" == *$'\r'* || "${config_fields[1]}" == *$'\n'* || "${config_fields[3]}" == *$'\r'* || "${config_fields[3]}" == *$'\n'* ]] \
  || [[ "${config_fields[2]}" != <-> && "${config_fields[2]}" != -<-> ]]; then
  print -r -- "工作台配置桥接输出无效：必须恰有非空的 host、port、browserApplication 三行，且 port 为 1 到 65535 的安全整数。" >&2
  exit 1
fi
HOST="${config_fields[1]}"
PORT="${config_fields[2]}"
BROWSER="${config_fields[3]}"
URL="http://$HOST:$PORT"

usage() {
  print -r -- "用法：Orbit-Workspace.command [选项]
  (无参数)        前台启动（终端窗口保持，Ctrl+C 停止）；已在运行时只报告状态
  --background    后台启动，日志写入 traces/workspace.log，启动后等待就绪
  --restart       重载：检查无运行任务 → 停止本项目旧实例 → 同端口重启
  --status        只报告当前实例状态，不启动
  --open          启动后自动打开浏览器（默认不打开）
  --serial <设备> 指定 ADB 设备序列号
  --help          显示本说明
配置：$CONFIG（端口固定为 $PORT，禁止递增端口另起实例）"
}

listener_pid() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true
}
is_ours() {
  local cmd
  cmd=$(ps -p "$1" -o command= 2>/dev/null || true)
  [[ "$cmd" == *"src/app/ui.ts"* ]]
}
REDROID_LOCAL=15555
REDROID_REMOTE=192.168.211.230:5555
# ssh 别名 lab_pve（~/.ssh/config 的 Match 段自动选路：LAN 直连 → 54 跳板 → CF）。
REDROID_SSH=lab_pve
redroid_listening() {
  lsof -nP -iTCP:"$REDROID_LOCAL" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true
}
ensure_redroid() {
  local pid
  pid=$(redroid_listening)
  if [[ -n "$pid" ]]; then
    print -r -- "redroid 隧道已在运行：127.0.0.1:$REDROID_LOCAL（PID $pid）"
  else
    print -r -- "建立 redroid 隧道：127.0.0.1:$REDROID_LOCAL → $REDROID_REMOTE（经 $REDROID_SSH）..."
    if ssh -f -N -L "127.0.0.1:$REDROID_LOCAL:$REDROID_REMOTE" \
        -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
        -o ConnectTimeout=8 "$REDROID_SSH" 2>&2; then
      adb connect "127.0.0.1:$REDROID_LOCAL" >/dev/null 2>&1 || true
      print -r -- "redroid 隧道已建立，adb connect 127.0.0.1:$REDROID_LOCAL 完成。"
    else
      print -r -- "警告：redroid 隧道建立失败（54 或跳板不可达？），工作台将继续启动，仅有实体机可用。" >&2
    fi
  fi
}
open_browser() {
  if [[ "$(uname)" == "Darwin" ]]; then open -a "$BROWSER" "$URL" || true; fi
}
state_summary() {
  curl -sS "$URL/api/bootstrap" | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      try {
        const j = JSON.parse(s);
        const busySessions = (j.conversations || []).filter(c => Boolean(c.busy)).length;
        const subagents = (j.conversations || []).reduce((sum, c) => sum + (Number(c.runningSubagentCount) || 0), 0);
        console.log(`会话：${j.conversations.length} · 运行中主会话：${busySessions} · 后台子任务：${subagents}`);
      } catch { console.log("状态接口暂无响应"); }
    });
  ' || true
}

background=0
restart=0
status_only=0
open=0
serial=""
while (( $# )); do
  case "$1" in
    --background|-b) background=1 ;;
    --restart|-r) restart=1 ;;
    --status) status_only=1 ;;
    --open) open=1 ;;
    --serial) if (( $# < 2 )); then print -r -- "--serial 需要设备序列号" >&2; exit 2; fi; shift; serial="$1" ;;
    --help|-h) usage; exit 0 ;;
    *) print -r -- "未知参数：$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

cd -- "$BACKEND"

if (( status_only )); then
  pid=$(listener_pid)
  if [[ -z "$pid" ]]; then
    print -r -- "工作台未运行（$URL 空闲）"
  elif is_ours "$pid"; then
    print -r -- "工作台运行中：PID $pid · $URL"
    state_summary
  else
    print -r -- "端口 $PORT 被其它进程占用，不会停止它。PID $pid" >&2
    ps -p "$pid" -o pid,command= >&2
    exit 1
  fi
  exit 0
fi

pid=$(listener_pid)
if [[ -n "$pid" ]]; then
  if ! is_ours "$pid"; then
    print -r -- "端口 $PORT 已被其它进程占用；不会停止无关服务，也不会另起实例。" >&2
    ps -p "$pid" -o pid,command= >&2
    exit 1
  fi
  if (( ! restart )); then
    print -r -- "工作台已在运行：PID $pid · $URL（不会启动第二个实例）"
    state_summary
    if (( open )); then open_browser; fi
    exit 0
  fi

  # 重载：调用服务端原子停机入口（先冻住新任务受理并检查主会话与子任务均空闲，再优雅关闭）。
  # 连接失败、状态异常或未返回 { ok: true } 一律安全中止，禁止盲发 SIGTERM。
  if ! shutdown_out=$(curl -sS -w '\n%{http_code}' -X POST "$URL/api/shutdown" 2>/dev/null); then
    print -r -- "无法连接旧实例停机接口（$URL/api/shutdown），已安全中止重载。" >&2
    exit 1
  fi
  shutdown_code="${shutdown_out##*$'\n'}"
  shutdown_body="${shutdown_out%$'\n'*}"
  if [[ "$shutdown_code" == "409" ]]; then
    shutdown_msg=$(print -r -- "$shutdown_body" | node -e '
      let s=""; process.stdin.on("data", d => s += d).on("end", () => {
        try { const j = JSON.parse(s); process.stdout.write(j.message || "当前有运行中的主会话或后台子任务，不能重载。"); }
        catch { process.stdout.write("当前有运行中的主会话或后台子任务，不能重载。"); }
      });
    ')
    print -r -- "$shutdown_msg" >&2
    exit 1
  elif [[ "$shutdown_code" != "200" ]] || ! print -r -- "$shutdown_body" | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      try { const j = JSON.parse(s); process.exit(j && j.ok === true ? 0 : 1); }
      catch { process.exit(1); }
    });
  '; then
    print -r -- "旧实例停机接口返回异常（HTTP ${shutdown_code:-无响应}），已安全中止重载。" >&2
    exit 1
  fi
  for _ in {1..60}; do
    if [[ -z "$(listener_pid)" ]] && ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.5
  done
  if [[ -n "$(listener_pid)" ]] || kill -0 "$pid" 2>/dev/null; then
    print -r -- "旧实例（PID $pid）未在超时内完全退出并释放排他锁，已中止重载。" >&2
    exit 1
  fi
  print -r -- "旧实例已完全退出并释放排他锁，将在同一端口 $PORT 重启。"
fi

typeset -a ui_args
ensure_redroid
ui_args=()
if (( open )); then ui_args+=(--open); fi
if [[ -n "$serial" ]]; then ui_args+=(--serial "$serial"); fi

if (( ! background )); then
  exec npm run ui -- "${ui_args[@]}"
fi

mkdir -p "$TRACES"
: > "$LOG"
nohup npm run ui -- "${ui_args[@]}" > "$LOG" 2>&1 &
bg_pid=$!
print -r -- "启动中（PID $bg_pid），日志：$LOG"
ready=0
for _ in {1..40}; do
  if curl -fsS "$URL/api/bootstrap" > /dev/null 2>&1; then ready=1; break; fi
  if ! kill -0 "$bg_pid" 2>/dev/null; then break; fi
  sleep 1
done
if (( ! ready )); then
  print -r -- "启动失败或超时，请查看日志：$LOG" >&2
  tail -n 20 "$LOG" >&2
  exit 1
fi
print -r -- "Orbit 工作台已就绪：$URL"
state_summary
