#!/usr/bin/env bash
set -euo pipefail
umask 077

# Re-deploy and validate an ACK environment from one immutable source tuple.
# Secrets, kubeconfig and browser state stay outside the repository.

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
chart_dir=${ACK_CHART_DIR:-"$repo_root/deploy/ack/chart"}
namespace=${ACK_NAMESPACE:-agent-infra}
export ACK_NAMESPACE="$namespace"
release=${ACK_RELEASE:-agent-infra-ack}
values_file=${ACK_VALUES_FILE:-}
timeout=${ACK_HELM_TIMEOUT:-15m}
source_sha=${ACK_SOURCE_SHA:-}
export ACK_SOURCE_SHA="$source_sha"
image_manifest=${ACK_IMAGE_MANIFEST:-}
runtime_manifest=${ACK_RUNTIME_IMAGE_MANIFEST:-}
template_manifest=${ACK_TEMPLATE_IMAGE_MANIFEST:-}
export ACK_TEMPLATE_IMAGE_MANIFEST="$template_manifest"
export ACK_RUNTIME_IMAGE_MANIFEST="$runtime_manifest"
evidence_dir=${ACK_EVIDENCE_DIR:-"${TMPDIR:-/tmp}/agent-infra-ack-redeploy-$(date -u +%Y%m%dT%H%M%SZ)"}

die() {
	echo "ack-redeploy: $*" >&2
	exit 2
}

usage() {
	cat <<'EOF'
Usage: deploy/ack/redeploy.sh <capture-inputs|plan|bootstrap-plan|bootstrap-inputs|bootstrap-database|template-preflight|custom-preflight|bootstrap-login|runtime-inputs|bootstrap-credential|cleanup-plan|deploy|provision|validate|clean|destroy|all>

Required for plan/deploy/validate:
  ACK_KUBECONFIG   private kubeconfig path
  ACK_VALUES_FILE  private Helm values file
  ACK_SOURCE_SHA   exact 40-hex commit used to build the immutable images
  ACK_IMAGE_MANIFEST private platform-amd64 image manifest JSON for that commit
  ACK_RUNTIME_IMAGE_MANIFEST private amd64 RuntimeHost manifest JSON for that commit
                           (also accepts published runtime-host.json images.runtimeHost shape)

Required for all:
  ACK_TEMPLATE_PREFLIGHT_JOBS_FILE current-source preflight jobs (Codex SDK for ACS, four templates by default)

Optional validation inputs:
  ACK_TEMPLATE_CONFIG_DIR  directory containing codex.json, claude.json,
                           opencode.json and pi.json for conversation-browser
  ACK_CUSTOM_AGENT_CONFIGS newline-separated private probe config paths
  ACK_CUSTOM_AGENT_PROBE   web (default) or platform-auth
  ACK_CA_CERT_FILE         private CA bundle for the public HTTPS origin
  ACK_EVIDENCE_DIR         external directory for redacted receipts
  ACK_BOOTSTRAP_INPUTS_FILE private Secret/ConfigMap file-reference bundle
  ACK_AGENT_REQUESTS_FILE  private JSON list for API Agent creation/replay
  ACK_TEMPLATE_VALIDATIONS_FILE private four-template validation expectation bundle
  ACK_TEMPLATE_E2E_EVIDENCE_FILE private four-template Web-to-Provider evidence input
  ACK_WORKLOAD_CAPACITY_FILE private capacity profile/evidence and mounted Secret binding
  ACK_CUSTOM_CAPACITY_JOB_FILE private custom ACP capacity job; optional for all
  ACK_TEMPLATE_IMAGE_MANIFEST private amd64 four-template image manifest
  ACK_IMAGE_CACHE_REQUIRED   true enables strict prewarming and Session cache admission
  ACK_IMAGE_PULL_SECRET      existing registry pull Secret (diagnostic bootstrap only)
  ACK_IMAGE_CACHE_SIZE_GIB   cache disk size, 20..100 GiB (default 30)
  ACK_CREDENTIAL_BOOTSTRAP_FILE private browser storageState credential request
  ACK_LOGIN_BOOTSTRAP_FILE private existing login inputs and identity output binding
  ACK_CLEANUP_PLAN_FILE    private cluster/namespace ownership input for cleanup-plan
  ACK_SESSION_RESERVE_PLAN_FILE private approved policy with requestName bindings; all enables it after provisioning
  ACK_AGENT_STATE_DIR      external existing 0700 directory for private ID bindings
  ACK_BROWSER_BLUEPRINT_DIR private browser configs without a fixed Agent ID
  ACK_CAPTURE_DIR          external 0700 directory for read-only ACK input capture

`destroy` requires both ACK_CLEAN_CONFIRM=DELETE_ACK_ENV and
ACK_CLEAN_ALLOW_FOREIGN=DELETE_ALL_ACK_NAMESPACE. It deletes the selected
namespace and the exact Session ECI admission objects after identity checks.

EOF
}

require_file() {
	local name=$1 path=$2
	[[ -n "$path" ]] || die "$name is required"
	[[ -r "$path" ]] || die "$name is not readable: $path"
}

require_source_tuple() {
	require_file ACK_KUBECONFIG "${ACK_KUBECONFIG:-}"
	require_file ACK_VALUES_FILE "$values_file"
	require_file ACK_IMAGE_MANIFEST "$image_manifest"
	require_file ACK_RUNTIME_IMAGE_MANIFEST "$runtime_manifest"
	[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]] || die "ACK_SOURCE_SHA must be a 40-hex commit"
	[[ -d "$chart_dir" ]] || die "chart directory does not exist: $chart_dir"
	local actual
	actual=$(git -C "$repo_root" rev-parse HEAD)
	if [[ -n "${ACK_4405_CANDIDATE_OPERATION:-}" ]]; then
		[[ "${ACK_4405_EXECUTOR_SOURCE:-}" =~ ^[a-f0-9]{40}$ && "$actual" == "$ACK_4405_EXECUTOR_SOURCE" ]] ||
			die "worktree HEAD does not match the approved isolated recovery executor"
		git -C "$repo_root" --no-replace-objects merge-base --is-ancestor "$actual" refs/remotes/origin/main ||
			die "isolated recovery executor must be present in origin/main"
	else
		[[ "$actual" == "$source_sha" ]] || die "worktree HEAD $actual does not match ACK_SOURCE_SHA $source_sha"
	fi
	local worktree_status
	worktree_status=$(git -C "$repo_root" status --porcelain --untracked-files=all) || die "cannot verify worktree cleanliness"
	[[ -z "$worktree_status" ]] || die "source checkout must be clean; commit or remove local changes before redeploying"
	if ! node - "$image_manifest" "$source_sha" <<'NODE'
const fs = require("node:fs");
const [file, source] = process.argv.slice(2);
const value = JSON.parse(fs.readFileSync(file, "utf8"));
if (value.schemaVersion !== 1 || value.commitSha !== source || value.platform !== "linux/amd64") process.exit(1);
for (const name of ["web", "platformApi", "platformWorker", "enterpriseDirectorySync"]) {
	const image = value.images?.[name];
	if (!image || typeof image.repository !== "string" || !/^sha256:[0-9a-f]{64}$/.test(image.digest)) process.exit(1);
}
NODE
	then
		die "ACK_IMAGE_MANIFEST does not match ACK_SOURCE_SHA/linux-amd64 or lacks platform image digests"
	fi
	if ! node "$repo_root/deploy/ack/redeploy-evidence.ts" runtime-manifest "$runtime_manifest" "$source_sha"; then
		die "ACK_RUNTIME_IMAGE_MANIFEST does not match ACK_SOURCE_SHA/linux-amd64"
	fi
}

prepare_evidence() {
	mkdir -p "$evidence_dir"
	chmod 700 "$evidence_dir"
	printf '%s\n' "$source_sha" >"$evidence_dir/source-sha"
	date -u +%Y-%m-%dT%H:%M:%SZ >"$evidence_dir/started-at"
}

render_manifest() {
	local output=$1
	shift
	local kube_version
	kube_version=$(kubectl --kubeconfig "$ACK_KUBECONFIG" version --request-timeout=10s -o json 2>/dev/null | node -e '
let data="";process.stdin.on("data", chunk=>data+=chunk).on("end",()=>{
 try {const version=JSON.parse(data).serverVersion.gitVersion;
 if(!/^v[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*$/.test(version))process.exit(1);
 process.stdout.write(version);}catch{process.exit(1)}
});') || die "ACK_CLUSTER_VERSION_READ_FAILED"
	local -a render_values=("$@")
	if [[ $# == 0 ]]; then
		render_values=(--values "$values_file")
		if [[ "${ACK_IMAGE_CACHE_REQUIRED:-false}" == true && -f "$evidence_dir/image-cache.values.json" ]]; then
			render_values+=(--values "$evidence_dir/image-cache.values.json")
		fi
	fi
	helm template "$release" "$chart_dir" \
		--namespace "$namespace" --kube-version "$kube_version" \
		"${render_values[@]}" >"$output" 2>/dev/null || die "HELM_RENDER_FAILED"
	for placeholder in \
		"sha256:0000000000000000000000000000000000000000000000000000000000000000" \
		"https://ack.example.invalid" \
		"ww0000000000000000"; do
		if grep -qF -- "$placeholder" "$output"; then
			die "rendered values still contain placeholder: $placeholder"
		fi
	done
	node "$repo_root/deploy/ack/redeploy-evidence.ts" render "$output" "$image_manifest" "$runtime_manifest"

}

snapshot() {
	local prefix=${1:-snapshot}
	export KUBECONFIG="$ACK_KUBECONFIG"
	node "$repo_root/deploy/ack/redeploy-evidence.ts" snapshot "$namespace" "$release" "$source_sha" "${2:-}" >"$evidence_dir/$prefix.json"
}

configuration_source_preflight() {
	if [[ -z "${ACK_BOOTSTRAP_INPUTS_FILE:-}" ]]; then
		return 0
	fi
	require_file ACK_BOOTSTRAP_INPUTS_FILE "$ACK_BOOTSTRAP_INPUTS_FILE"
	require_file ACK_TEMPLATE_IMAGE_MANIFEST "$ACK_TEMPLATE_IMAGE_MANIFEST"
	if ! node --experimental-strip-types "$repo_root/deploy/ack/configuration-source-preflight.ts" \
		"$ACK_BOOTSTRAP_INPUTS_FILE" "$runtime_manifest" "$ACK_TEMPLATE_IMAGE_MANIFEST" "$source_sha" \
		"$evidence_dir/configuration-source-preflight.json" "$1" >"$evidence_dir/configuration-source-preflight.stdout"; then
		die "source-bound configuration preflight failed; no Helm write was attempted"
	fi
}

bootstrap_inputs() {
	require_source_tuple
	require_file ACK_BOOTSTRAP_INPUTS_FILE "${ACK_BOOTSTRAP_INPUTS_FILE:-}"
	prepare_evidence
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest"
	configuration_source_preflight "$rendered_manifest"
	if [[ "$1" == apply ]]; then image_cache_gate; fi
	node "$repo_root/deploy/ack/bootstrap-inputs.ts" "$1" "$ACK_BOOTSTRAP_INPUTS_FILE" "$rendered_manifest" >"$evidence_dir/bootstrap-inputs.json"
	unlink "$rendered_manifest"
	trap - EXIT
}

bootstrap_database() {
	require_source_tuple
	require_file ACK_BOOTSTRAP_INPUTS_FILE "${ACK_BOOTSTRAP_INPUTS_FILE:-}"
	prepare_evidence
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest"
	node "$repo_root/deploy/ack/bootstrap-database.ts" "${1:-apply}" "$ACK_BOOTSTRAP_INPUTS_FILE" "$rendered_manifest" "$chart_dir" "$values_file" >"$evidence_dir/bootstrap-database.json"
	unlink "$rendered_manifest"
	trap - EXIT
}

bootstrap_credential() {
	require_file ACK_CREDENTIAL_BOOTSTRAP_FILE "${ACK_CREDENTIAL_BOOTSTRAP_FILE:-}"
	prepare_evidence
	if ! node "$repo_root/deploy/ack/bootstrap-credential.mjs" "$ACK_CREDENTIAL_BOOTSTRAP_FILE" >"$evidence_dir/api-credential.json"; then
		die "API credential bootstrap failed; inspect only the redacted receipt: $evidence_dir/api-credential.json"
	fi
	echo "ack-redeploy: API credential bootstrap passed; evidence=$evidence_dir"
}

bootstrap_login() {
	require_file ACK_LOGIN_BOOTSTRAP_FILE "${ACK_LOGIN_BOOTSTRAP_FILE:-}"
	prepare_evidence
	if ! node "$repo_root/deploy/ack/bootstrap-login.ts" "$ACK_LOGIN_BOOTSTRAP_FILE" >"$evidence_dir/login.json"; then
		die "fresh login or private identity preparation failed"
	fi
}

image_cache_gate() {
	if [[ "${ACK_IMAGE_CACHE_REQUIRED:-false}" != true ]]; then
		local existing_cache_policy
		existing_cache_policy=$(kubectl --kubeconfig "$ACK_KUBECONFIG" --request-timeout=30s get validatingadmissionpolicy "${namespace}-session-image-cache" --ignore-not-found -o name 2>/dev/null) || die "cannot verify existing cache admission"
		[[ -z "$existing_cache_policy" ]] || die "strict cache admission is already enabled; ACK_IMAGE_CACHE_REQUIRED=true must be retained"
		return 0
	fi
	require_file ACK_KUBECONFIG "${ACK_KUBECONFIG:-}"
	require_file ACK_RUNTIME_IMAGE_MANIFEST "$runtime_manifest"
	require_file ACK_TEMPLATE_IMAGE_MANIFEST "$template_manifest"
	if ! node "$repo_root/deploy/ack/image-cache-deployment.ts" "$evidence_dir"; then
		die "image caches are not Ready; new images were not enabled"
	fi
}

activate_cache_admission() (
	[[ "${ACK_IMAGE_CACHE_REQUIRED:-false}" == true ]] || return 0
	node "$repo_root/deploy/ack/image-cache-worker.ts" check || die "compatible Worker must be fully rolled out before cache admission"
	local policy final_manifest=${1:-}
	policy=$(mktemp "$evidence_dir/image-cache-admission.XXXXXXXX")
	if [[ -z "$final_manifest" ]]; then
		source "$repo_root/deploy/ack/preflight.sh"
		local -a release_values upgrade_values
		ack_redeploy_values
		final_manifest=$(mktemp)
		trap "$(printf 'rm -f -- %q' "$final_manifest")" EXIT
		render_manifest "$final_manifest" "${release_values[@]}" --values "$evidence_dir/image-cache.values.json"
	fi
	node "$repo_root/deploy/ack/redeploy-evidence.ts" cache-admission "$namespace" "$final_manifest" >"$policy" ||
		die "cache admission rendering failed before image activation"
	kubectl --kubeconfig "$ACK_KUBECONFIG" apply -f "$policy" >/dev/null || die "cache admission update failed before image activation"
	local deadline=$((SECONDS + 30))
	while ! kubectl --kubeconfig "$ACK_KUBECONFIG" --request-timeout=5s get -f "$policy" -o json |
		node "$repo_root/deploy/ack/redeploy-evidence.ts" cache-admission "$namespace" "$final_manifest" --check 2>/dev/null; do
		((SECONDS < deadline)) || die "live Session compute policy differs after cache activation"
		sleep 1
	done
)

custom_preflight() {
	[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]] || die "ACK_SOURCE_SHA must be the 40-hex application commit"
	require_file ACK_KUBECONFIG "${ACK_KUBECONFIG:-}"
	require_file ACK_CUSTOM_CAPACITY_JOB_FILE "${ACK_CUSTOM_CAPACITY_JOB_FILE:-}"
	require_file ACK_WORKLOAD_CAPACITY_FILE "${ACK_WORKLOAD_CAPACITY_FILE:-}"
	require_file ACK_AGENT_REQUESTS_FILE "${ACK_AGENT_REQUESTS_FILE:-}"
	prepare_evidence
	image_cache_gate
	local attempt_receipt
	attempt_receipt=$(mktemp "$evidence_dir/custom-preflight.XXXXXXXX")
	if ! node --experimental-strip-types "$repo_root/deploy/ack/custom-capacity-register.mts" \
		"$ACK_CUSTOM_CAPACITY_JOB_FILE" "$ACK_WORKLOAD_CAPACITY_FILE" "$ACK_AGENT_REQUESTS_FILE" \
		"$source_sha" "$ACK_KUBECONFIG" "$namespace" >"$attempt_receipt"; then
		if [[ ! -s "$attempt_receipt" ]]; then
			printf '%s\n' '{"status":"failed","code":"CUSTOM_CAPACITY_INTERRUPTED","recoveryRequired":true,"businessVerified":false}' >"$attempt_receipt"
		fi
		die "custom capacity measurement or registration failed; inspect the private attempt receipt"
	fi
	echo "ack-redeploy: custom capacity registered; mounted Worker verification remains required"
}

runtime_inputs() {
	require_source_tuple
	require_file ACK_BOOTSTRAP_INPUTS_FILE "${ACK_BOOTSTRAP_INPUTS_FILE:-}"
	require_file ACK_LOGIN_BOOTSTRAP_FILE "${ACK_LOGIN_BOOTSTRAP_FILE:-}"
	require_file ACK_TEMPLATE_VALIDATIONS_FILE "${ACK_TEMPLATE_VALIDATIONS_FILE:-}"
	require_file ACK_WORKLOAD_CAPACITY_FILE "${ACK_WORKLOAD_CAPACITY_FILE:-}"
	require_file ACK_AGENT_REQUESTS_FILE "${ACK_AGENT_REQUESTS_FILE:-}"
	prepare_evidence
	image_cache_gate
	activate_cache_admission
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest"
	local attempt_receipt
	attempt_receipt=$(mktemp "$evidence_dir/runtime-inputs.XXXXXXXX")
	if ! node "$repo_root/deploy/ack/runtime-inputs.ts" apply "$ACK_BOOTSTRAP_INPUTS_FILE" \
		"$ACK_TEMPLATE_VALIDATIONS_FILE" "$ACK_WORKLOAD_CAPACITY_FILE" "$ACK_AGENT_REQUESTS_FILE" \
		"$rendered_manifest" ${trial_scope:+"$trial_scope"} >"$attempt_receipt"; then
		if [[ ! -s "$attempt_receipt" ]]; then
			printf '%s\n' '{"schemaVersion":1,"kind":"ack-runtime-inputs","status":"failed","failureCode":"RUNTIME_INPUTS_INTERRUPTED","mutationStatus":"unknown","recoveryRequired":true,"loginVerified":false,"businessVerified":false}' >"$attempt_receipt"
		fi
		cp "$attempt_receipt" "$evidence_dir/runtime-inputs.json"
		die "fresh Runtime inputs could not be published and read back"
	fi
	cp "$attempt_receipt" "$evidence_dir/runtime-inputs.json"
	unlink "$rendered_manifest"
	trap - EXIT
	validate_workload_capacity
	echo "ack-redeploy: fresh Runtime inputs published and loaded; evidence=$evidence_dir"
}

template_preflight() {
	require_source_tuple
	require_file ACK_BOOTSTRAP_INPUTS_FILE "${ACK_BOOTSTRAP_INPUTS_FILE:-}"
	local jobs=${ACK_TEMPLATE_PREFLIGHT_JOBS_FILE:-}
	require_file ACK_TEMPLATE_PREFLIGHT_JOBS_FILE "$jobs"
	require_file ACK_TEMPLATE_IMAGE_MANIFEST "$template_manifest"
	prepare_evidence
	image_cache_gate
	local gate_manifest list_file
	gate_manifest=$(mktemp)
	list_file=$(mktemp)
	trap 'rm -f "$gate_manifest" "$list_file"' EXIT
	source "$repo_root/deploy/ack/preflight.sh"
	local -a release_values upgrade_values
	ack_redeploy_values
	render_manifest "$gate_manifest" "${upgrade_values[@]}"
	local cache_receipt=""
	if [[ "${ACK_IMAGE_CACHE_REQUIRED:-false}" == true ]]; then
		cache_receipt="$evidence_dir/image-cache.ready.json"
		require_file ACK_IMAGE_CACHE_READY_FILE "$cache_receipt"
	fi
	if ! ACK_TEMPLATE_PREFLIGHT_CACHE_RECEIPT="$cache_receipt" ACK_RENDERED_MANIFEST_FILE="$gate_manifest" node --experimental-strip-types "$repo_root/deploy/ack/prepare-template-preflight.ts" "$jobs" "$template_manifest" "$evidence_dir" "$repo_root" "$ACK_BOOTSTRAP_INPUTS_FILE" ${trial_scope:+"$trial_scope"} >"$list_file"; then
		die "template preflight inputs do not match the source/image/target tuple"
	fi
	# Only a qualified SDK measurement can produce a single job outside a trial.
	local first_job network_receipt
	IFS= read -r first_job <"$list_file"
	network_receipt="$(dirname "$first_job")/template-network-capability.json"
	if [[ -z "$trial_scope" && -z "${ACK_NETWORKPOLICY_EVIDENCE_FILE:-}" && $(wc -l <"$list_file") -eq 1 ]]; then
		node - "$first_job" "$network_receipt" <<'NODE'
const fs = require("node:fs");
const [jobFile, receiptFile] = process.argv.slice(2);
const { sourceCommit, imageDigest, namespace } = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const receipt = {
	scope: "isolated-codex-sdk-template", networkPolicy: "unknown", source: "no-dataplane-receipt",
	sourceCommit, imageDigest, namespace, fieldAcceptanceSigned: false,
};
fs.writeFileSync(receiptFile, JSON.stringify(receipt) + "\n", { mode: 0o600, flag: "wx" });
NODE
	elif ! KUBECONFIG="$ACK_KUBECONFIG" ACK_RENDERED_MANIFEST_FILE="$gate_manifest" \
		node "$repo_root/deploy/ack/networkpolicy-enforcement.mjs" ${trial_scope:+"$trial_scope"} >"$network_receipt"; then
		die "NetworkPolicy enforcement evidence is missing or does not match"
	fi
	local job template run_directory index=0
	while IFS= read -r job; do
		template=$(node - "$job" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.stdout.write(value.templateId);
NODE
)
		run_directory=$(dirname "$job")
		if ! node --experimental-strip-types "$repo_root/deploy/ack/template-model-preflight.mjs" "$job" ${trial_scope:+"$trial_scope"} >"$run_directory/$template.log" 2>&1; then
			die "real-runtime template preflight failed: $template"
		fi
		index=$((index + 1))
	done <"$list_file"
	local expectations=${ACK_TEMPLATE_VALIDATIONS_FILE:-"$evidence_dir/template-validations.json"}
	node - "$list_file" "$expectations" <<'NODE'
const fs = require("node:fs");
const [listFile, output] = process.argv.slice(2);
const jobs = fs.readFileSync(listFile, "utf8").split("\n").filter(Boolean).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
const driver = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" };
const result = {
	schemaVersion: 1,
	sourceSha: process.env.ACK_SOURCE_SHA,
	minValidityMs: 300_000,
	templates: jobs.map((job) => ({
		templateId: job.templateId,
		driver: driver[job.templateId],
		...(job.transport ? {transport: job.transport} : {}),
		...(job.companionCpuLimitPercent !== undefined ? { companionCpuLimitPercent: job.companionCpuLimitPercent } : {}),
		imageDigest: job.imageDigest,
		configurationRevision: job.configurationRevision,
		modelId: job.modelId,
		validationFile: `${job.outputDirectory}/template-validation-${job.templateId}.candidate.json`,
		preflightFile: `${job.outputDirectory}/template-model-validation.receipt.json`,
	})),
};
fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
NODE
	export ACK_TEMPLATE_VALIDATIONS_FILE="$expectations"
	validate_template_receipts "$gate_manifest"
	rm -f "$gate_manifest" "$list_file"
	trap - EXIT
	echo "ack-redeploy: $index template real-runtime preflights passed; evidence=$evidence_dir"
}

capture_inputs() {
	require_file ACK_KUBECONFIG "${ACK_KUBECONFIG:-}"
	local output=${ACK_CAPTURE_DIR:-"${TMPDIR:-/tmp}/agent-infra-ack-inputs-$(date -u +%Y%m%dT%H%M%SZ)"}
	mkdir -p "$output"
	chmod 700 "$output"
	if ! node --experimental-strip-types "$repo_root/deploy/ack/capture-inputs.ts" "$output" >"$output/capture.stdout.json"; then
		die "ACK input capture failed; no deployment was attempted"
	fi
	chmod 600 "$output/capture.stdout.json"
	echo "ack-redeploy: existing ACK inputs captured read-only; source-bound image manifests remain required; capsule=$output"
}

preflight_agent_requests() {
	require_file ACK_AGENT_REQUESTS_FILE "${ACK_AGENT_REQUESTS_FILE:-}"
	prepare_evidence
	if ! node --experimental-strip-types "$repo_root/deploy/ack/agent-request-preflight.ts" "$ACK_AGENT_REQUESTS_FILE" >"$evidence_dir/agent-request-preflight.json"; then
		die "Agent request shape preflight failed; no cluster write was attempted"
	fi
}

cleanup_plan() {
	require_file ACK_CLEANUP_PLAN_FILE "${ACK_CLEANUP_PLAN_FILE:-}"
	prepare_evidence
	if ! node "$repo_root/deploy/ack/cleanup-plan.ts" "$ACK_CLEANUP_PLAN_FILE" >"$evidence_dir/cleanup-plan.json"; then
		die "cleanup plan failed closed; inspect only the bounded status code"
	fi
	echo "ack-redeploy: cleanup plan created; deletion remains disabled; evidence=$evidence_dir"
}

plan() {
	require_source_tuple
	prepare_evidence
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest"
	configuration_source_preflight "$rendered_manifest"
	helm lint "$chart_dir" --values "$values_file" --strict >/dev/null 2>&1 || die "HELM_LINT_FAILED"
	reserve_plan_preflight
	snapshot plan "$rendered_manifest"
	unlink "$rendered_manifest"
	trap - EXIT
	echo "ack-redeploy: plan passed; evidence=$evidence_dir"
}

deploy() {
	require_source_tuple
	prepare_evidence
	image_cache_gate
	source "$repo_root/deploy/ack/preflight.sh"
	local -a release_values upgrade_values
	ack_redeploy_values
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest" "${upgrade_values[@]}"
	if [[ -z "${ACK_4405_CANDIDATE_OPERATION:-}" ]]; then
		configuration_source_preflight "$rendered_manifest"
	fi
	ack_release_preflight "$rendered_manifest" "$trial_scope" "${upgrade_values[@]}"
	[[ -z "${ACK_4405_CANDIDATE_OPERATION:-}" ]] || die "use the protected adopt-codex-recovery command for this transition"
	export KUBECONFIG="$ACK_KUBECONFIG"
	node "$repo_root/deploy/ack/api-rollout-observation.ts" "$namespace" "$rendered_manifest" \
		"$evidence_dir/api-rollout-deploy.json" "$timeout" -- \
		helm upgrade --install "$release" "$chart_dir" \
		--namespace "$namespace" \
		--create-namespace \
		"${upgrade_values[@]}" \
		--wait \
		--timeout "$timeout"
	kubectl -n "$namespace" rollout status deployment/agent-infra-api --timeout="$timeout"
	kubectl -n "$namespace" rollout status deployment/agent-infra-web --timeout="$timeout"
	kubectl -n "$namespace" rollout status deployment/agent-infra-worker --timeout="$timeout"
	kubectl -n "$namespace" rollout status deployment/agent-infra-directory --timeout="$timeout"
	image_cache_gate
	if [[ "${ACK_IMAGE_CACHE_REQUIRED:-false}" == true ]]; then
		render_manifest "$rendered_manifest" "${release_values[@]}" --values "$evidence_dir/image-cache.values.json"
		activate_cache_admission "$rendered_manifest"
	fi
	snapshot deployed "$rendered_manifest"
	unlink "$rendered_manifest"
	trap - EXIT
	echo "ack-redeploy: deploy passed; evidence=$evidence_dir"
}

provision() {
	require_source_tuple
	local requests=${ACK_AGENT_REQUESTS_FILE:-}
	require_file ACK_AGENT_REQUESTS_FILE "$requests"
	prepare_evidence
	image_cache_gate
	activate_cache_admission
	validate_template_receipts
	validate_workload_capacity
	[[ -n "${ACK_AGENT_STATE_DIR:-}" && -n "${ACK_BROWSER_BLUEPRINT_DIR:-}" ]] || die "Agent state and browser blueprint directories are required"
	if ! node "$repo_root/deploy/ack/agent-bindings.ts" provision "$requests" "$ACK_AGENT_STATE_DIR" "$ACK_BROWSER_BLUEPRINT_DIR" "$source_sha" >"$evidence_dir/agent-provision.json"; then
		die "one or more Agent API creation requests failed; inspect redacted receipt: $evidence_dir/agent-provision.json"
	fi
	export ACK_TEMPLATE_CONFIG_DIR="$ACK_AGENT_STATE_DIR/browser"
	echo "ack-redeploy: Agent provision passed; evidence=$evidence_dir"
}

validate_workload_capacity() {
	require_file ACK_WORKLOAD_CAPACITY_FILE "${ACK_WORKLOAD_CAPACITY_FILE:-}"
	if ! node "$repo_root/deploy/ack/workload-capacity.ts" "$ACK_WORKLOAD_CAPACITY_FILE" "$ACK_AGENT_REQUESTS_FILE" "$ACK_TEMPLATE_VALIDATIONS_FILE" >"$evidence_dir/workload-capacity.json"; then
		die "Session capacity is missing, ambiguous, unverified, or differs from the mounted Worker Secret"
	fi
}

reserve_plan_preflight() {
	[[ -n "${ACK_SESSION_RESERVE_PLAN_FILE:-}" ]] || return 0
	require_file ACK_SESSION_RESERVE_PLAN_FILE "$ACK_SESSION_RESERVE_PLAN_FILE"
	require_file ACK_SESSION_RESERVES_FILE "${ACK_SESSION_RESERVES_FILE:-}"
	if ! node --experimental-strip-types "$repo_root/deploy/ack/bind-session-reserves.ts" check >"$evidence_dir/session-reserve-plan.json"; then
		die "reserve plan source, template or request binding is invalid; no deployment was attempted"
	fi
}

bind_session_reserves() {
	node --experimental-strip-types "$repo_root/deploy/ack/bind-session-reserves.ts" bind >"$evidence_dir/session-reserve-bind.json" \
		|| die "fresh Agent bindings could not produce the approved reserve configuration"
}

wait_session_reserves() {
	node --experimental-strip-types "$repo_root/deploy/ack/bind-session-reserves.ts" wait >"$evidence_dir/session-reserve-ready.json" \
		|| die "approved reserve minimum is not ready"
}

validate_template_receipts() {
	local expectations=${ACK_TEMPLATE_VALIDATIONS_FILE:-}
	require_file ACK_TEMPLATE_VALIDATIONS_FILE "$expectations"
	local manifest=${1:-}
	local temporary=""
	if [[ -z "$manifest" ]]; then
		temporary=$(mktemp)
		manifest=$temporary
		render_manifest "$manifest"
	fi
	local status=0
	ACK_NAMESPACE="$namespace" ACK_RENDERED_MANIFEST_FILE="$manifest" node "$repo_root/deploy/ack/template-validation.mjs" "$expectations" ${trial_scope:+"$trial_scope"} >"$evidence_dir/template-validation.json" || status=$?
	if [[ -n "$temporary" ]]; then unlink "$temporary"; fi
	if ((status != 0)); then
		die "template real-runtime validation is missing, expired, or drifted; inspect redacted receipt: $evidence_dir/template-validation.json"
	fi
}

validate_endpoint() {
	local origin=${ACK_PUBLIC_ORIGIN:-}
	[[ "$origin" =~ ^https://[^/]+$ ]] || die "ACK_PUBLIC_ORIGIN must be an HTTPS origin"
	local -a tls_args=()
	if [[ -n "${ACK_CA_CERT_FILE:-}" ]]; then
		require_file ACK_CA_CERT_FILE "$ACK_CA_CERT_FILE"
		tls_args+=(--cacert "$ACK_CA_CERT_FILE")
	fi
	local status
	status=$(curl --silent --show-error "${tls_args[@]}" --connect-timeout 10 --max-time 30 --output /dev/null --write-out '%{http_code}' "$origin/" || true)
	[[ "$status" == 200 ]] || die "Web readiness expected HTTP 200, got $status"
	status=$(curl --silent --show-error "${tls_args[@]}" --connect-timeout 10 --max-time 30 --output /dev/null --write-out '%{http_code}' "$origin/api/v2/agents" || true)
	[[ "$status" == 401 ]] || die "anonymous API probe expected HTTP 401, got $status"
}

validate_templates() {
	local dir=${ACK_TEMPLATE_CONFIG_DIR:-}
	if [[ -n "${ACK_AGENT_STATE_DIR:-}" ]]; then
		node "$repo_root/deploy/ack/agent-bindings.ts" materialize "${ACK_AGENT_REQUESTS_FILE:-}" "$ACK_AGENT_STATE_DIR" "${ACK_BROWSER_BLUEPRINT_DIR:-}" "$source_sha" >/dev/null
		dir="$ACK_AGENT_STATE_DIR/browser"
	fi
	[[ -n "$dir" ]] || die "ACK_TEMPLATE_CONFIG_DIR is required for four-template validation"
	[[ -d "$dir" ]] || die "template config directory does not exist: $dir"
	local template config out
	local -a journey_configs=("$dir/codex.json" "$dir/claude.json" "$dir/opencode.json" "$dir/pi.json")
	for config in "$dir"/custom-*.json; do
		[[ -f "$config" ]] || continue
		journey_configs+=("$config")
	done
	for config in "${journey_configs[@]}"; do
		template=$(basename "$config" .json)
		[[ -r "$config" ]] || die "missing template config: $config"
		out="$evidence_dir/template-$template.json"
		local run_output receipt_dir
		local run_status=0
		local -a journey_args=("$config")
		if [[ "$template" == opencode ]]; then journey_args+=(--ack-opencode-review); fi
		run_output=$(node "$repo_root/tests/local-real-e2e/conversation-browser.mjs" "${journey_args[@]}" 2>&1) || run_status=$?

		receipt_dir=$(printf '%s\n' "$run_output" | tail -n 1)
		[[ -r "$receipt_dir/evidence.json" ]] || die "template validation did not produce evidence: $template"
		cp "$receipt_dir/evidence.json" "$out"
		node - "$out" <<'NODE'
const fs = require("node:fs");
const file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, "utf8"));
delete value.directory;
delete value.origin;
fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
NODE
		node - "$out" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.result !== "passed" || !Number.isInteger(value.requestedTurnCount) ||
	value.requestedTurnCount < 3 || value.completedTurnCount !== value.requestedTurnCount ||
	!Array.isArray(value.turns) || value.turns.length !== value.requestedTurnCount ||
	value.turns.some(turn => turn.result !== "passed")) process.exit(1);
NODE
		if [[ "$template" == opencode ]]; then
			node --input-type=module - "$repo_root" "$out" "$source_sha" <<'NODE'
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const [, , root, file, expectedCommit] = process.argv;
const { reviewReadbackPassed } = await import(pathToFileURL(root + "/deploy/ack/native-command-readback.mjs"));
const journey = JSON.parse(await readFile(file, "utf8"));
if (journey.commit !== expectedCommit || !reviewReadbackPassed(journey.nativeCommandReadback))
	throw new Error("ACK_OPENCODE_REVIEW_INCOMPLETE");
NODE
		fi
		[[ "$run_status" -eq 0 ]] || die "browser journey failed"
		# Preserve the browser runner evidence and masked screenshots for diagnosis.
	done
}

validate_four_template_e2e_receipt() {
	local input=${ACK_TEMPLATE_E2E_EVIDENCE_FILE:-}
	require_file ACK_TEMPLATE_E2E_EVIDENCE_FILE "$input"
	require_file ACK_TEMPLATE_IMAGE_MANIFEST "$template_manifest"
	local image_digests
	image_digests=$(node - "$template_manifest" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const result = {};
for (const template of ["claude", "pi", "opencode", "codex"]) {
		const digest = value.images?.[template]?.digest;
		if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest)) process.exit(1);
		result[template] = digest;
}
process.stdout.write(JSON.stringify(result));
NODE
	) || die "ACK_TEMPLATE_IMAGE_MANIFEST lacks four immutable template digests"
	if ! node "$repo_root/deploy/ack/four-template-e2e-receipt.mjs" "$input" "$source_sha" "$image_digests" >"$evidence_dir/four-template-e2e-receipt.json"; then
		die "four-template ACK end-to-end evidence is incomplete, drifted, or unknown"
	fi
}

validate_custom_agents() {
	local configs=${ACK_CUSTOM_AGENT_CONFIGS:-}
	if ! ACK_CUSTOM_AGENT_CONFIGS="$configs" node --experimental-strip-types "$repo_root/deploy/ack/custom-validation.ts" \
		"${ACK_AGENT_REQUESTS_FILE:-}" "${ACK_AGENT_STATE_DIR:-}" "$evidence_dir" "$source_sha" >"$evidence_dir/custom-validation-plan.json"; then
		die "custom Agent bindings, conversation evidence, or interaction-mode probes are incomplete"
	fi
	local web_count
	web_count=$(node - "$evidence_dir/custom-validation-plan.json" <<'NODE'
const fs = require("node:fs");
process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[2], "utf8")).webProbeCount));
NODE
)
	[[ "$web_count" -gt 0 ]] || return 0
	local probe=${ACK_CUSTOM_AGENT_PROBE:-web}
	local script
	case "$probe" in
		web) script="$repo_root/tests/local-real-e2e/custom-agent-web-probe.ts" ;;
		platform-auth) script="$repo_root/tests/local-real-e2e/custom-agent-platform-auth-probe.ts" ;;
		*) die "ACK_CUSTOM_AGENT_PROBE must be web or platform-auth" ;;
	esac
	local config index=0
	while IFS= read -r config; do
		[[ -n "$config" ]] || continue
		[[ -r "$config" ]] || die "custom Agent config is not readable: $config"
		local bound_entry
		bound_entry=$(node - "$config" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.stdout.write(value.requestName === undefined ? "false" : "true");
NODE
)
		if [[ "$bound_entry" == true ]]; then
			if ! node --experimental-strip-types "$repo_root/deploy/ack/self-managed-entry.ts" "$config" \
				"$ACK_AGENT_REQUESTS_FILE" "$ACK_AGENT_STATE_DIR" "$evidence_dir" "$source_sha" >"$evidence_dir/custom-agent-$index.json"; then
				die "bound self-managed entry validation failed"
			fi
		elif ! node --experimental-strip-types "$script" "$config" >"$evidence_dir/custom-agent-$index.json"; then
			die "custom Agent probe failed: $config"
		fi
		if ! node - "$evidence_dir/custom-agent-$index.json" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.pass !== true) process.exit(1);
NODE
		then
			die "custom Agent probe failed: $config"
		fi
		index=$((index + 1))
	done <<<"$configs"
	if ! node - "$evidence_dir/validated.json" "$configs" <<'NODE'
const fs = require("node:fs");
const [workloadsFile, configs] = process.argv.slice(2);
const workloads = JSON.parse(fs.readFileSync(workloadsFile, "utf8"));
const hash = value => require("node:crypto").createHash("sha256").update(value).digest("hex");
const images = new Set(workloads.resources.flatMap(resource => resource.images.map(image => image.digestHash)));
for (const file of configs.split("\n").filter(Boolean)) {
		const input = JSON.parse(fs.readFileSync(file, "utf8"));
		// Bound entry probes already verify the exact Agent's complete workload and imageIDs.
		if (input.requestName !== undefined) continue;
		if (!/^sha256:[a-f0-9]{64}$/.test(input.imageDigest) || !images.has(hash(input.imageDigest))) process.exit(1);
}
NODE
	then
		die "custom Agent declared image digest was not found in Kubernetes workload readback"
	fi
}

validate() {
	require_source_tuple
	prepare_evidence
	rendered_manifest=$(mktemp)
	trap 'unlink "$rendered_manifest"' EXIT
	render_manifest "$rendered_manifest"
	unlink "$rendered_manifest"
	trap - EXIT
	export KUBECONFIG="$ACK_KUBECONFIG"
	kubectl -n "$namespace" wait --for=condition=available deployment/agent-infra-api deployment/agent-infra-web deployment/agent-infra-worker deployment/agent-infra-directory --timeout="$timeout"
	validate_endpoint
	validate_template_receipts
	validate_templates
	validate_four_template_e2e_receipt
	snapshot validated
	validate_custom_agents
	date -u +%Y-%m-%dT%H:%M:%SZ >"$evidence_dir/completed-at"
	echo "ack-redeploy: browser/entry checks passed; full rebuild acceptance remains unverified; evidence=$evidence_dir"
}

clean() {
	die "ACK cleanup is disabled until an exact resource inventory and restore verification are implemented"
}

destroy() {
	[[ "${ACK_CLEAN_CONFIRM:-}" == DELETE_ACK_ENV ]] || die "destroy requires ACK_CLEAN_CONFIRM=DELETE_ACK_ENV"
	require_file ACK_KUBECONFIG "${ACK_KUBECONFIG:-}"
	require_file ACK_CLEANUP_PLAN_FILE "${ACK_CLEANUP_PLAN_FILE:-}"
	[[ "${ACK_CLEAN_ALLOW_FOREIGN:-}" == DELETE_ALL_ACK_NAMESPACE ]] || die "destroy requires ACK_CLEAN_ALLOW_FOREIGN=DELETE_ALL_ACK_NAMESPACE"
	prepare_evidence
	export KUBECONFIG="$ACK_KUBECONFIG"
	local expected_cluster expected_namespace
	expected_cluster=$(node - "$ACK_CLEANUP_PLAN_FILE" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!/^[a-f0-9-]{36}$/u.test(value.clusterUid) || !/^[a-f0-9-]{36}$/u.test(value.namespaceUid) ||
	!/^[a-f0-9-]{36}$/u.test(value.installationId) || value.namespace !== process.env.ACK_NAMESPACE ||
	value.release !== process.env.ACK_RELEASE) process.exit(1);
process.stdout.write(`${value.clusterUid}\n`);
NODE
) || die "cleanup identity input is invalid"
	expected_namespace=$(node - "$ACK_CLEANUP_PLAN_FILE" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.stdout.write(`${value.namespaceUid}\n`);
NODE
) || die "cleanup namespace identity input is invalid"
	local live_cluster live_namespace namespace_json
	live_cluster=$(kubectl --kubeconfig "$ACK_KUBECONFIG" get namespace kube-system -o jsonpath='{.metadata.uid}' 2>/dev/null) || die "cleanup cluster identity read failed"
	live_namespace=$(kubectl --kubeconfig "$ACK_KUBECONFIG" get namespace "$namespace" -o jsonpath='{.metadata.uid}' 2>/dev/null) || die "cleanup namespace identity read failed"
	[[ "$live_cluster" == "$expected_cluster" && "$live_namespace" == "$expected_namespace" ]] || die "cleanup UID identity mismatch"
	namespace_json=$(kubectl --kubeconfig "$ACK_KUBECONFIG" get namespace "$namespace" -o json 2>/dev/null) || die "cleanup namespace read failed"
	if ! node - "$namespace_json" "$ACK_CLEANUP_PLAN_FILE" <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(process.argv[2]);
const expected = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const labels = value.metadata?.labels ?? {};
if (labels["agent-infra.agora.io/bootstrap-id"] !== expected.installationId) process.exit(1);
NODE
	then
		die "cleanup namespace bootstrap ownership mismatch"
	fi
	cleanup_plan >/dev/null
	local admission="${namespace}-session-eci"
	kubectl --kubeconfig "$ACK_KUBECONFIG" delete mutatingadmissionpolicy "$admission" --ignore-not-found --wait >/dev/null 2>&1 || die "cleanup admission policy deletion failed"
	kubectl --kubeconfig "$ACK_KUBECONFIG" delete mutatingadmissionpolicybinding "$admission" --ignore-not-found --wait >/dev/null 2>&1 || die "cleanup admission binding deletion failed"
	local cache_kind
	for cache_kind in mutatingadmissionpolicybinding validatingadmissionpolicybinding mutatingadmissionpolicy validatingadmissionpolicy; do
		kubectl --kubeconfig "$ACK_KUBECONFIG" delete "$cache_kind" "${namespace}-session-image-cache" --ignore-not-found --wait >/dev/null 2>&1 || die "cleanup cache admission deletion failed"
	done
	kubectl --kubeconfig "$ACK_KUBECONFIG" delete namespace "$namespace" --wait --timeout="$timeout" >/dev/null 2>&1 || die "cleanup namespace deletion failed"
	local remaining_namespace
	remaining_namespace=$(kubectl --kubeconfig "$ACK_KUBECONFIG" get namespace "$namespace" --ignore-not-found -o name 2>/dev/null) \
		|| die "cleanup namespace absence verification failed"
	if [[ -n "$remaining_namespace" ]]; then
		die "cleanup namespace still exists"
	fi
	cat >"$evidence_dir/destroy.json" <<'JSON'
{"schemaVersion":1,"kind":"ack-destroy","namespaceDeleted":true,"sessionAdmissionDeleted":true,"foreignResourcesExplicitlyApproved":true,"dataRestoreVerified":false,"businessVerified":false}
JSON
	chmod 600 "$evidence_dir/destroy.json"
	echo "ack-redeploy: ACK namespace and exact Session ECI objects deleted; evidence=$evidence_dir"
}

command=${1:-help}
trial_scope=${2:-}
if [[ -n "${ACK_4405_CANDIDATE_OPERATION:-}" || -n "${ACK_4405_RECOVERY_CATALOG_FILE:-}" ]]; then
	[[ "$command" == deploy && "$trial_scope" == --codex-trial &&
		"$namespace" == ack-community-m1-4405 && "$release" == ack4519-d215 &&
		-n "${ACK_4405_CANDIDATE_OPERATION:-}" && -n "${ACK_4405_RECOVERY_CATALOG_FILE:-}" && -n "${ACK_4405_EXECUTOR_SOURCE:-}" ]] ||
		die "invalid isolated Codex recovery transition target"
fi
if [[ -n "$trial_scope" ]]; then
	[[ $# == 2 && "$trial_scope" == "--codex-trial" && "$namespace" == "ack-community-m1-4405" ]] || die "invalid trial scope"
	case "$command" in deploy|runtime-inputs|template-preflight) ;; *) die "trial scope does not apply to this command" ;; esac
fi
case "$command" in
	help|-h|--help) usage ;;
	capture-inputs) capture_inputs ;;
	plan) plan ;;
	bootstrap-plan) bootstrap_inputs plan ;;
	bootstrap-inputs) bootstrap_inputs apply ;;
	bootstrap-database) bootstrap_database ;;
	bootstrap-credential) bootstrap_credential ;;
	bootstrap-login) bootstrap_login ;;
	template-preflight) template_preflight ;;
	custom-preflight) custom_preflight ;;
	runtime-inputs) runtime_inputs ;;
	cleanup-plan) cleanup_plan ;;
	deploy) deploy ;;
	validate) validate ;;
	clean) clean ;;
	destroy) destroy ;;
	provision) provision ;;
	all)
		require_file ACK_TEMPLATE_PREFLIGHT_JOBS_FILE "${ACK_TEMPLATE_PREFLIGHT_JOBS_FILE:-}"
		require_source_tuple
		require_file ACK_BOOTSTRAP_INPUTS_FILE "${ACK_BOOTSTRAP_INPUTS_FILE:-}"
		require_file ACK_WORKLOAD_CAPACITY_FILE "${ACK_WORKLOAD_CAPACITY_FILE:-}"
		require_file ACK_LOGIN_BOOTSTRAP_FILE "${ACK_LOGIN_BOOTSTRAP_FILE:-}"
		prepare_evidence
		rendered_manifest=$(mktemp)
		trap 'unlink "$rendered_manifest"' EXIT
		render_manifest "$rendered_manifest"
		configuration_source_preflight "$rendered_manifest"
		unlink "$rendered_manifest"
		trap - EXIT
		preflight_agent_requests
		reserve_plan_preflight
		image_cache_gate
		if [[ -n "${ACK_BOOTSTRAP_INPUTS_FILE:-}" ]]; then
			bootstrap_database check
			bootstrap_inputs apply
			bootstrap_database
		fi
		deploy
		template_preflight
		if [[ -n "${ACK_CUSTOM_CAPACITY_JOB_FILE:-}" ]]; then
			custom_preflight
		fi
		bootstrap_login
		runtime_inputs
		if [[ -n "${ACK_CREDENTIAL_BOOTSTRAP_FILE:-}" ]]; then
			bootstrap_credential
		fi
		node "$repo_root/deploy/ack/agent-bindings.ts" check "${ACK_AGENT_REQUESTS_FILE:-}" "${ACK_AGENT_STATE_DIR:-}" "${ACK_BROWSER_BLUEPRINT_DIR:-}" "$source_sha" >/dev/null
		provision
		if [[ -n "${ACK_SESSION_RESERVE_PLAN_FILE:-}" ]]; then
			bind_session_reserves
			bootstrap_login
			runtime_inputs
			wait_session_reserves
		else
			:
		fi
		validate
		;;
	*) usage; die "unknown command: $command" ;;
esac
