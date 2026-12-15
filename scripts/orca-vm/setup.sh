#!/usr/bin/env bash
set -eo pipefail

fail() {
  echo "Orca setup: $1" >&2
  exit 1
}

unset CDPATH
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." || fail "Cannot enter the workspace checkout"
node_pin=$(cat .node-version) || fail "Cannot read .node-version"
[[ "$node_pin" =~ ^[0-9]+([.][0-9]+){0,2}$ ]] || fail "Invalid version in .node-version"

matches_node_pin() {
  local actual
  actual=$(node --version 2>/dev/null) || return 1
  [[ "$actual" == "v$node_pin" || "$actual" == "v$node_pin".* ]]
}

if ! matches_node_pin; then
  nvm_script="${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  [[ -s "$nvm_script" ]] || fail "Node.js $node_pin is required on PATH or via nvm"
  # shellcheck source=/dev/null
  source "$nvm_script" --no-use || fail "Cannot load nvm"
  nvm use --silent "$node_pin" || fail "Install Node.js $node_pin on the host with nvm"
  matches_node_pin || fail "nvm did not select Node.js $node_pin"
fi

pnpm_pin=$(node -p 'require("./package.json").packageManager?.match(/^pnpm@([0-9]+\.[0-9]+\.[0-9]+)$/)?.[1] ?? ""') ||
  fail "Cannot read packageManager in package.json"
[[ -n "$pnpm_pin" ]] || fail "Set an exact pnpm version in packageManager"
command -v pnpm >/dev/null || fail "Install pnpm $pnpm_pin for Node.js $node_pin on the host"
actual_pnpm=$(pnpm --version) || fail "Cannot resolve pnpm $pnpm_pin"
[[ "$actual_pnpm" == "$pnpm_pin" ]] || fail "Expected pnpm $pnpm_pin from packageManager"
CI=1 pnpm install --frozen-lockfile || fail "pnpm $pnpm_pin install --frozen-lockfile failed"
