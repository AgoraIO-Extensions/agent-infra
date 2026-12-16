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

managed_cache=$(git config --local --bool --get orca.managedCache) ||
  [[ $? -eq 1 ]] || fail "Cannot read the local Git setting orca.managedCache"
if [[ "$managed_cache" == true ]]; then
  cache_script="$HOME/.config/agent-infra/orca-cache.mjs"
  [[ -f "$cache_script" ]] || fail "Managed cache is enabled but $cache_script is missing"
  # A sentinel keeps command substitution from stripping extra newlines.
  cache_base=$(node "$cache_script" && printf '.') || fail "Managed cache script failed"
  cache_base="${cache_base%.}"
  cache_base="${cache_base%$'\n'}"
  [[ "$cache_base" == /* && "$cache_base" != *$'\n'* && "$cache_base" != *$'\r'* ]] ||
    fail "Managed cache script must return a single absolute directory path"
  export pnpm_config_store_dir="${cache_base%/}/store"
  export pnpm_config_cache_dir="${cache_base%/}/cache"
fi

CI=1 pnpm install --frozen-lockfile || fail "pnpm $pnpm_pin install --frozen-lockfile failed"

isolation_config="$HOME/.config/agent-infra/orca-docker.json"
if [[ -e "$isolation_config" || -L "$isolation_config" ]]; then
  node scripts/orca-vm/workspace.mjs setup || fail "Isolated workspace setup failed"
fi
