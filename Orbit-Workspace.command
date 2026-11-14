#!/bin/zsh
# Orbit 工作台一键启动器：前端由后端静态托管，固定端口，始终只有一个实例。
set -eu

ROOT="${0:A:h}"
BACKEND="$ROOT/backend"
CONFIG="$BACKEND/ui.config.json"
TRACES="$ROOT/traces"
LOG="$TRACES/workspace.log"
export PATH="/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

cfg=$(node -e '
  const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(`${c.host} ${c.port} ${c.browserApplication}`);
' "$CONFIG")
HOST=${cfg%% *}
rest=${cfg#* }
PORT=${rest%% *}
BROWSER=${rest#* }
URL="http://$HOST:$PORT"

usage() {
  print -r -- "用法：Orbit-Workspace.command [选项]
  (无参数)        前台启动（终端窗口保持，Ctrl+C 停止）；已在运行时只报告并打开页面
  --background    后台启动，日志写入 traces/workspace.log，启动后等待就绪
  --restart       重载：检查无运行任务 → 导出会话记录到 traces/ → 停止本项目旧实例 → 同端口重启
  --status        只报告当前实例状态，不启动
  --no-open       不自动打开浏览器（默认打开）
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
open_browser() {
  if [[ "$(uname)" == "Darwin" ]]; then open -a "$BROWSER" "$URL" || true; fi
}
state_summary() {
  curl -sS "$URL/api/state" | node -e '
    let s=""; process.stdin.on("data", d => s += d).on("end", () => {
      try { const j = JSON.parse(s); console.log(`状态：${j.status} · 运行中任务：${j.busy} · 模型：${j.model}`); }
      catch { console.log("状态接口暂无响应"); }
    });
  ' || true
}

background=0
restart=0
status_only=0
open=1
serial=""
while (( $# )); do
  case "$1" in
    --background|-b) background=1 ;;
    --restart|-r) restart=1 ;;
    --status) status_only=1 ;;
    --open) open=1 ;;
    --no-open) open=0 ;;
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

  # 重载：先检查运行任务，再保存会话/请求记录，最后只停止本项目进程。
  state=$(curl -sS "$URL/api/state" 2>/dev/null || true)
  if print -r -- "$state" | grep -q '"busy":true'; then
    print -r -- "当前有运行中的任务，按约定不能重载；请先停止任务。" >&2
    exit 1
  fi
  mkdir -p "$TRACES"
  backup="$TRACES/workspace-events-$(date +%Y%m%d-%H%M%S).jsonl"
  curl -sS --max-time 5 "$URL/api/events?after=0" > "$backup" 2>/dev/null || true
  events=$(grep -c '^data: ' "$backup" || true)
  print -r -- "已导出会话记录：$backup（${events:-0} 条事件）"
  parent=$(ps -o ppid= -p "$pid" | tr -d ' ')
  kill "$pid" 2>/dev/null || true
  if [[ -n "$parent" ]] && ps -p "$parent" -o command= 2>/dev/null | grep -q 'npm run ui'; then
    kill "$parent" 2>/dev/null || true
  fi
  for _ in {1..20}; do
    if [[ -z "$(listener_pid)" ]]; then break; fi
    sleep 0.5
  done
  if [[ -n "$(listener_pid)" ]]; then
    print -r -- "旧实例未释放端口 $PORT，已中止重载。" >&2
    exit 1
  fi
  print -r -- "旧实例已停止，将在同一端口 $PORT 重启。"
fi

typeset -a ui_args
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
  if curl -fsS "$URL/api/state" > /dev/null 2>&1; then ready=1; break; fi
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
