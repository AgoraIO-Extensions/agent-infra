#!/usr/bin/env bash
# Only public, pinned client tools. Registry credentials belong to the later copy step.
set -euo pipefail
trap 'echo MIRROR_TOOL_INSTALL_FAILED >&2' ERR

tools="${RUNNER_TEMP:?}/mirror-tools"
mkdir -p "$tools/bin"

source "$(dirname "${BASH_SOURCE[0]}")/../../deploy/ack/fetch-deploy-tool.sh"

image_cache=/opt/deploy-tool-archives
crane_sha=0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0
gh_sha=79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f

matches_image_archive() {
	local file=$1 expected=$2 actual
	[[ -d "$image_cache" && ! -L "$image_cache" && -f "$file" && ! -L "$file" ]] || return 1
	[[ $(stat -c '%u:%g:%a' "$image_cache") == 0:0:555 && $(stat -c '%u:%g:%a' "$file") == 0:0:444 ]] || return 1
	actual=$(sha256sum "$file") || return 1
	[[ "$actual" == "$expected "* ]]
}

mirror_fetch() {
	local status
	# Ignore runner curl configuration and keep external errors out of job logs.
	if fetch "$1" "$2" "$3" 240 1024 20 4 65 "mirror tool" 2>/dev/null; then
		return 0
	else
		status=$?
	fi
	if [[ "$status" == 65 ]]; then
		echo MIRROR_TOOL_CHECKSUM_MISMATCH >&2
	else
		echo MIRROR_TOOL_DOWNLOAD_FAILED >&2
	fi
	return 1
}

mirror_archive() {
	local name=$1 expected=$2 url=$3
	local image_archive="$image_cache/mirror-$name.tgz"
	if matches_image_archive "$image_archive" "$expected" 2>/dev/null; then
		printf 'Mirror tool archive cache hit: %s\n' "$name" >&2
		printf '%s\n' "$image_archive"
	else
		mirror_fetch "$url" "$expected" "$tools/$name.tgz" || return 1
		printf '%s\n' "$tools/$name.tgz"
	fi
}

crane_archive=$(mirror_archive crane "$crane_sha" https://api.github.com/repos/google/go-containerregistry/releases/assets/543544389)
tar -xzf "$crane_archive" -C "$tools/bin" crane

gh_archive=$(mirror_archive gh "$gh_sha" https://api.github.com/repos/cli/cli/releases/assets/761188566)
tar -xzf "$gh_archive" -C "$tools/bin" --strip-components=2 gh_2.105.0_linux_amd64/bin/gh

echo "$tools/bin" >> "${GITHUB_PATH:?}"
