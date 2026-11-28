#!/usr/bin/env bash
set -euo pipefail
umask 077
state_dir=${1:?temporary directory from workload.sh}
cluster=${2:?kind cluster from workload.sh}
release_source=e423c29734e17aad2414c2ed09fba6dc0586ee21
release_dir="$state_dir/codex-boundary-release"
inputs="$state_dir/codex-boundary-inputs"
renderer=apps/platform-worker/src/codex-boundary-render.kind.test.ts

# Use the exact Worker source and dependency lock that produced this release.
git init --quiet "$release_dir"
git -C "$release_dir" fetch --quiet --depth=1 --no-tags https://github.com/AgoraIO-Extensions/agent-infra.git "$release_source"
git -C "$release_dir" checkout --quiet --detach FETCH_HEAD
[[ $(git -C "$release_dir" rev-parse HEAD) == "$release_source" ]]
mkdir -m 700 "$inputs"
cp "$renderer" "$release_dir/$renderer"
(
  cd "$release_dir"
  pnpm install --frozen-lockfile
  pnpm --filter '@agent-infra/platform-worker^...' run build
  CODEX_BOUNDARY_OUTPUT_DIR="$inputs" pnpm exec vitest run "$renderer"
)

# Keep synthetic keys in state_dir, which workload.sh removes. Only receipts are exported.
image=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1])).runtimeImage)' "$inputs/render-receipt.json")
docker exec "$cluster-control-plane" crictl pull "$image"
cp "$inputs/render-receipt.json" "$WORKLOAD_KIND_EVIDENCE_DIR/codex-boundary-render.json"
node deploy/kind/codex-boundary-startup.mjs --manifest "$inputs/resources.json" \
  --evidence-dir "$WORKLOAD_KIND_EVIDENCE_DIR" --cluster "$cluster" --context "$WORKLOAD_KIND_CONTEXT"
