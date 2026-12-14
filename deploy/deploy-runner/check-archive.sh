#!/usr/bin/env bash
set -euo pipefail

action_sha=043fb46d1a93c77aae656e7c1c64a875d1fc6a0a
archive_sha=d14fb1cada435a236a66b448fbb370cd126564c2c2d6cb52abd14d20bcbb9748
cache=/opt/runner-action-archives
repository="$cache/actions_upload-artifact"
archive="$repository/$action_sha.tar.gz"

if [[ $(id -un) != runner || $(id -u) == 0 || ${ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE:-} != "$cache" ]]; then
  echo "Expected the default runner user and the runner action archive cache" >&2
  exit 1
fi

for directory in / /opt "$cache" "$repository"; do
  if [[ ! -d $directory || -L $directory || -w $directory || $(stat -c '%u:%g' "$directory") != 0:0 ]]; then
    echo "Expected a root-owned directory that the runner cannot replace or write to: $directory" >&2
    exit 1
  fi
done

if [[ ! -f $archive || -L $archive || $(stat -c '%u:%g:%a:%s' "$archive") != 0:0:444:1912055 ]]; then
  echo "Expected the root-owned read-only upload-artifact archive at $archive" >&2
  exit 1
fi
if ( : >> "$archive" ) 2>/dev/null || ln -sf /dev/null "$archive" 2>/dev/null; then
  echo "Runner could modify or replace the cached archive" >&2
  exit 1
fi
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum -c -

extracted=$(mktemp -d)
trap 'rm -rf "$extracted"' EXIT
tar -xzf "$archive" -C "$extracted"
action="$extracted/upload-artifact-$action_sha"
grep -Fxq "  using: 'node24'" "$action/action.yml"
grep -Fxq "  main: 'dist/upload/index.js'" "$action/action.yml"
test -s "$action/dist/upload/index.js"
