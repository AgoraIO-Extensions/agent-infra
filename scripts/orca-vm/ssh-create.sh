#!/usr/bin/env bash
set -euo pipefail

# Desktop launches may omit Homebrew from PATH.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null; then
  echo "Orca SSH create requires Node.js on the desktop PATH" >&2
  exit 1
fi
exec node "$(dirname "$0")/ssh-create.mjs"
