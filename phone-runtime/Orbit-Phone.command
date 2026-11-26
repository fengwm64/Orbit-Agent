#!/bin/zsh
set -eu
ROOT="${0:A:h}"
HOST="$ROOT/host"
cd -- "$ROOT"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
for argument in "$@"; do
  case "$argument" in
    --help|-h) exec node host/src/mirror.mjs "$@" ;;
  esac
done
if [[ ! -d "$HOST/node_modules/smol-toml" ]]; then
  print -r -- "缺少 phone-runtime/host 依赖。首次使用请在项目根目录执行：npm --prefix phone-runtime/host ci" >&2
  exit 1
fi
exec node host/src/mirror.mjs "$@"
