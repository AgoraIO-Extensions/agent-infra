#!/usr/bin/env bash
# Pinned client tools for the in-cluster deploy executor (workflow Spec §10.3).
# Every download is checked against a fixed SHA-256 before use.
# kubectl comes from the Aliyun mirror of pkgs.k8s.io because dl.k8s.io is slow from the cluster;
# the extracted binary must also match the official dl.k8s.io checksum.
set -euo pipefail

profile=${1:-}
gh_sha=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
helm_diff_sha=504e99410611daa70702362e1b10dc74929df8a912cb3f6b5d21d1ee9d0cb7d9
image_cache=/opt/deploy-tool-archives
image_gh_archive="$image_cache/gh.tgz"
image_helm_diff_archive="$image_cache/helm-diff.tgz"

matches_archive() {
	local file=$1 expected=$2 actual
	[[ -f "$file" && ! -L "$file" ]] || return 1
	actual=$(sha256sum "$file") || return 1
	[[ "$actual" == "$expected "* ]]
}

matches_image_archive() {
	[[ ! -L "$image_cache" ]] && matches_archive "$@" 2>/dev/null
}

if [[ "$profile" == read-plan-archives ]]; then
	# Apply can skip downloading even a valid Plan artifact when its image has both tools.
	if [[ -n ${DEPLOY_TOOL_ARTIFACT_ID:-} ]] && (
		# Only the artifact reader below needs the credential.
		unset DEPLOY_TOOL_ARTIFACT_TOKEN
		matches_image_archive "$image_gh_archive" "$gh_sha" &&
			matches_image_archive "$image_helm_diff_archive" "$helm_diff_sha"
	); then
		exit 0
	fi
	exec node "${BASH_SOURCE[0]%/*}/read-plan-deploy-tools.ts" "$gh_sha" "$helm_diff_sha"
fi

stage_plan_archives() (
	local directory
	[[ -f "$gh_archive" && ! -L "$gh_archive" && -f "$helm_diff_archive" && ! -L "$helm_diff_archive" ]] || return 1
	directory=$(mktemp -d "$RUNNER_TEMP/deploy-tool-publish-XXXXXX") || return 1
	trap 'rm -rf -- "$directory"' EXIT
	install -m 0600 "$gh_archive" "$helm_diff_archive" "$directory" || return 1
	printf 'directory=%s\n' "$directory" >> "$GITHUB_OUTPUT" || return 1
	trap - EXIT
)

kubectl_limits=("")
pnpm_limits=("")
if [[ "$profile" == directory-tls ]]; then
	# Two 40s attempts and 1s backoff per tool, within the 3m install step.
	limits=(40 65536 10 2 1)
	kubectl_limits=("${limits[@]}" kubectl)
	pnpm_limits=("${limits[@]}" pnpm)
fi

install_gh=0
install_helm=0
install_helm_diff=0
install_pnpm=0
case "$profile" in
	kubectl) ;;
	directory-tls|kubectl-pnpm) install_pnpm=1 ;;
	receiver) install_gh=1 ;;
	production-status) install_helm=1 ;;
	pilot) install_gh=1; install_helm=1; install_pnpm=1 ;;
	production-accept)
		install_gh=1
		install_helm=1
		;;
	*)
		install_gh=1
		install_helm=1
		install_helm_diff=1
		install_pnpm=1
		;;
esac

tools="${RUNNER_TEMP:?}/deploy-tools"
mkdir -p "$tools/bin" "$tools/download"
if (( install_helm_diff )) || [[ "$profile" == kubectl || "$profile" == receiver ]]; then
	mkdir -p "$tools/helm-plugins"
fi

source "$(dirname "${BASH_SOURCE[0]}")/fetch-deploy-tool.sh"

archive_dir="$tools/download"
restore_dir=${DEPLOY_TOOL_RESTORE_DIR:-}
restore_prefix="$RUNNER_TEMP/deploy-tool-restore-"
if [[ -z "$profile" && "$restore_dir" == "$restore_prefix"* && "${restore_dir#"$restore_prefix"}" =~ ^[[:alnum:]]+$ && ! -L "$restore_dir" ]]; then
	# Cleanup is best-effort and must preserve the install status.
	trap 'rm -rf -- "$restore_dir" 2>/dev/null || printf "%s\n" "Deploy tool artifact: cleanup failed" >&2 || :' EXIT
	if { matches_archive "$restore_dir/gh.tgz" "$gh_sha" &&
		matches_archive "$restore_dir/helm-diff.tgz" "$helm_diff_sha"; } 2>/dev/null; then
		archive_dir=$restore_dir
		echo "Deploy tool artifact: hit (2 archives)"
	else
		echo "Deploy tool artifact: miss (staged archives invalid)"
	fi
fi
gh_archive="$archive_dir/gh.tgz"
helm_diff_archive="$archive_dir/helm-diff.tgz"
image_hits=0
if (( install_gh )) && matches_image_archive "$image_gh_archive" "$gh_sha"; then
	gh_archive=$image_gh_archive
	(( image_hits += 1 ))
fi
if (( install_helm_diff )) && matches_image_archive "$image_helm_diff_archive" "$helm_diff_sha"; then
	helm_diff_archive=$image_helm_diff_archive
	(( image_hits += 1 ))
fi
image_candidates=$(( install_gh + install_helm_diff ))
if (( image_hits > 0 )); then
	echo "Deploy tool image cache: hit ($image_hits/$image_candidates archives)"
elif (( image_candidates > 0 )); then
	echo "Deploy tool image cache: miss (requested archives unavailable or invalid)"
fi

fetch https://mirrors.aliyun.com/kubernetes-new/core/stable/v1.36/deb/amd64/kubectl_1.36.6-1.1_amd64.deb \
	0588c400146c5287c40deaa007bdff8aecdf8a93d5ae0e374a99c61b76b8d83a "$tools/download/kubectl.deb" "${kubectl_limits[@]}"
dpkg-deb --fsys-tarfile "$tools/download/kubectl.deb" | tar -x -C "$tools/download" ./usr/bin/kubectl
if [[ "$(sha256sum "$tools/download/usr/bin/kubectl" | awk '{print $1}')" != 29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634 ]]; then
	echo "kubectl differs from the official v1.36.6 binary" >&2
	exit 1
fi
install -m 0755 "$tools/download/usr/bin/kubectl" "$tools/bin/kubectl"

# GitHub release assets resume across attempts; the cluster's GitHub route can drop to ~10 KB/s (#5590).
github_limits=(600 0 0 8)
if (( install_gh )); then
	if [[ "$gh_archive" == "$tools/download/gh.tgz" ]]; then
		fetch https://api.github.com/repos/cli/cli/releases/assets/679195621 "$gh_sha" "$gh_archive" "${github_limits[@]}"
	fi
	tar -xzf "$gh_archive" -C "$tools/bin" --strip-components=2 gh_2.103.3_linux_amd64/bin/gh

	if [[ "$profile" == receiver ]]; then
		command -v unzip >/dev/null || { echo "Receiver artifact reader requires unzip" >&2; exit 1; }
	fi
fi

if (( install_helm )); then
	# Huawei Cloud mirrors get.helm.sh byte for byte and is local to the cluster; the SHA-256 stays the official one.
	fetch https://mirrors.huaweicloud.com/helm/v3.18.5/helm-v3.18.5-linux-amd64.tar.gz \
		9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5 "$tools/download/helm.tgz"
	tar -xzf "$tools/download/helm.tgz" -C "$tools/bin" --strip-components=1 linux-amd64/helm
fi

if (( install_helm_diff )); then
	if [[ "$helm_diff_archive" == "$tools/download/helm-diff.tgz" ]]; then
		fetch https://api.github.com/repos/databus23/helm-diff/releases/assets/589788383 "$helm_diff_sha" "$helm_diff_archive" "${github_limits[@]}"
	fi
	tar -xzf "$helm_diff_archive" -C "$tools/helm-plugins" diff/plugin.yaml diff/bin/diff
fi

if (( install_pnpm )); then
	fetch https://registry.npmmirror.com/pnpm/-/pnpm-11.20.0.tgz \
		34e198cb1e43237517ecedfd31f9ae26a6c0a3e5366ce58a2d05f4b21fb5f19a "$tools/download/pnpm.tgz" "${pnpm_limits[@]}"
	mkdir -p "$tools/pnpm"
	tar -xzf "$tools/download/pnpm.tgz" -C "$tools/pnpm" --strip-components=1
	printf '#!/usr/bin/env bash\nexec node %q "$@"\n' "$tools/pnpm/bin/pnpm.mjs" > "$tools/bin/pnpm"
	chmod 0755 "$tools/bin/pnpm"
fi

if [[ -z "$profile" && ${DEPLOY_TOOL_PUBLISH_ARCHIVES:-} == 1 && -n ${GITHUB_OUTPUT:-} ]] && (( image_hits < image_candidates )); then
	stage_plan_archives 2>/dev/null || echo "Deploy tool artifact: miss (staging unavailable)"
fi
rm -rf "$tools/download"
echo "$tools/bin" >> "${GITHUB_PATH:?}"
if (( install_helm_diff )); then
	echo "HELM_PLUGINS=$tools/helm-plugins" >> "${GITHUB_ENV:?}"
fi
