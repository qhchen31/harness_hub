#!/bin/sh
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
launcher=$repo/dist/src/daemon/web-token.js
if [ ! -f "$launcher" ]; then
  printf '%s\n' 'MultiHarnessHub has not been built. Run npm run build from the repository root.' >&2
  exit 1
fi
exec node "$launcher" "$@"
