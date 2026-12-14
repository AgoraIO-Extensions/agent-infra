#!/usr/bin/env bash
set -euo pipefail

action_sha=043fb46d1a93c77aae656e7c1c64a875d1fc6a0a
archive_sha=d14fb1cada435a236a66b448fbb370cd126564c2c2d6cb52abd14d20bcbb9748
cache=/opt/runner-action-archives
repository="$cache/actions_upload-artifact"
archive="$repository/$action_sha.tar.gz"
tools=/opt/deploy-tool-archives
gh="$tools/gh.tgz"
helm_diff="$tools/helm-diff.tgz"
mirror_crane="$tools/mirror-crane.tgz"
mirror_gh="$tools/mirror-gh.tgz"

if [[ $(id -un) != runner || $(id -u) == 0 || ${ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE:-} != "$cache" ]]; then
  echo "Expected the default runner user and the runner action archive cache" >&2
  exit 1
fi

for directory in / /opt "$cache" "$repository" "$tools"; do
  if [[ ! -d $directory || -L $directory || -w $directory || $(stat -c '%u:%g' "$directory") != 0:0 ]]; then
    echo "Expected a root-owned directory that the runner cannot replace or write to: $directory" >&2
    exit 1
  fi
done

check_archive() {
  local file=$1 size=$2 digest=$3
  if [[ ! -f $file || -L $file || $(stat -c '%u:%g:%a:%s' "$file") != "0:0:444:$size" ]]; then
    echo "Expected the root-owned read-only archive at $file" >&2
    exit 1
  fi
  if ( : >> "$file" ) 2>/dev/null || ln -sf /dev/null "$file" 2>/dev/null; then
    echo "Runner could modify or replace the cached archive" >&2
    exit 1
  fi
  printf '%s  %s\n' "$digest" "$file" | sha256sum -c -
}

check_archive "$archive" 1912055 "$archive_sha"
check_archive "$gh" 15031972 4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
check_archive "$helm_diff" 34673986 504e99410611daa70702362e1b10dc74929df8a912cb3f6b5d21d1ee9d0cb7d9

check_archive "$mirror_crane" 16496784 0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0
check_archive "$mirror_gh" 15050573 79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f

extracted=$(mktemp -d)
trap 'rm -rf "$extracted"' EXIT
tar -xzf "$archive" -C "$extracted"
action="$extracted/upload-artifact-$action_sha"
grep -Fxq "  using: 'node24'" "$action/action.yml"
grep -Fxq "  main: 'dist/upload/index.js'" "$action/action.yml"
test -s "$action/dist/upload/index.js"

tar -xzf "$gh" -C "$extracted" --strip-components=2 gh_2.103.3_linux_amd64/bin/gh
test -x "$extracted/gh"
gh_version=$("$extracted/gh" --version)
[[ $gh_version == "gh version 2.103.3 "* ]]

tar -xzf "$helm_diff" -C "$extracted" diff/plugin.yaml diff/bin/diff
test -x "$extracted/diff/bin/diff"
test -s "$extracted/diff/plugin.yaml"
"$extracted/diff/bin/diff" --help >/dev/null

mkdir "$extracted/mirror"
tar -xzf "$mirror_crane" -C "$extracted/mirror" crane
tar -xzf "$mirror_gh" -C "$extracted/mirror" --strip-components=2 gh_2.105.0_linux_amd64/bin/gh
test -x "$extracted/mirror/crane"
test -x "$extracted/mirror/gh"
[[ $("$extracted/mirror/crane" version) == "0.22.1" ]]
mirror_gh_version=$("$extracted/mirror/gh" --version)
[[ $mirror_gh_version == "gh version 2.105.0 "* ]]
