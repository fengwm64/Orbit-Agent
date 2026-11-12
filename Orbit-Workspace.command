#!/bin/zsh
set -eu
cd -- "${0:A:h}/backend"
export PATH="/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec npm run ui -- --open "$@"
