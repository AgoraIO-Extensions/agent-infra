import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicRolloutPeerV1 } from "./networkpolicy-enforcement.mjs";
import { isAgentAdmissionSlot } from "./preview-agent-admission.ts";
import { previewChartDocuments } from "./preview-chart.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { previewNamespace } from "./preview-slot.ts";

const gate = "deploy/ack/networkpolicy-enforcement.mjs";
const placementEnv = "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function workloadAdmission(documents: Record<string, any>[], namespace: string, externalAgentAdmission: boolean) {
	const invalid = "PREVIEW_NETWORKPOLICY_ADMISSION_INVALID";
	const name = namespace + "-agent-workload-eci";
	const worker = documents.filter(doc => doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker");
	const entries = worker[0]?.spec?.template?.spec?.containers?.filter((container: any) => container.name === "platform-worker")
		.flatMap((container: any) => container.env ?? []).filter((entry: any) => entry.name === placementEnv) ?? [];
	const policies = documents.filter(doc => doc.kind === "ValidatingAdmissionPolicy" && doc.metadata.name === name);
	const bindings = documents.filter(doc => doc.kind === "ValidatingAdmissionPolicyBinding" &&
		(doc.metadata.name === name || doc.spec?.policyName === name));
	if (!entries.length && !policies.length && !bindings.length) return false;
	assert(worker.length === 1 && entries.length === 1 && typeof entries[0].value === "string" && !entries[0].valueFrom, invalid);
	const { architecture, compute = "eci" } = JSON.parse(entries[0].value);
	assert(["amd64", "arm64"].includes(architecture), invalid);
	if (externalAgentAdmission) {
		// The enforcement command verifies the named live pair against this Worker placement.
		assert((namespace === previewNamespace("p1") || compute === "eci") && policies.length === 0 && bindings.length === 0, invalid);
		return true;
	}
	assert(policies.length === 1 && bindings.length === 1, invalid);
	const scope = {
		namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
		objectSelector: { matchExpressions: [{ key: "agent-infra.agora.io/agent", operator: "Exists" }] },
	};
	const policy = policies[0]!.spec;
	const binding = bindings[0]!;
	assert(policy?.failurePolicy === "Fail" &&
		isDeepStrictEqual(policy.matchConstraints, { ...scope, resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] }] }) &&
		policy.validations?.length === 5 &&
		policy.validations[0]?.expression?.includes(`{"type": "virtual-kubelet", "kubernetes.io/arch": "${architecture}"}`) &&
		binding.metadata.name === name && binding.spec?.policyName === name && isDeepStrictEqual(binding.spec?.validationActions, ["Deny"]) &&
		isDeepStrictEqual(binding.spec?.matchResources, scope) && binding.spec.paramRef === undefined, invalid);
	return true;
}

type GateArgs = {
	slot: PreviewInstallationSlot;
	workspace: string;
	work: string;
	env: NodeJS.ProcessEnv;
	manifestPath: string;
	helm: (args: string[]) => string;
	externalAgentAdmission: boolean;
};

export function runPreviewNetworkPolicy({ slot, workspace, work, env, manifestPath, helm, externalAgentAdmission }: GateArgs) {
	const { namespace, release } = loadPreviewLane(slot);
	const invalid = "PREVIEW_NETWORKPOLICY_VALIDATION_FAILED";
	const externalSlot = externalAgentAdmission && isAgentAdmissionSlot(slot.id) && namespace === previewNamespace(slot.id)
		? slot.id : undefined;
	assert(!externalAgentAdmission || externalSlot || (slot.id === "p1" && namespace === previewNamespace("p1")), "PREVIEW_NETWORKPOLICY_ADMISSION_INVALID");
	const verifier = realpathSync(workspace);
	const git = (...args: string[]) => execFileSync("git", ["-C", verifier, ...args], {
		env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
	}).trim();
	assert(/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? "") && git("rev-parse", "HEAD") === env.GITHUB_SHA &&
		!git("diff-files", "--name-only") && !git("ls-files", "--others", "--exclude-standard"), "PREVIEW_NETWORKPOLICY_SOURCE_INVALID");
	const tree = git("rev-parse", "HEAD^{tree}");
	assert(git("write-tree") === tree && git("ls-files", "--error-unmatch", "--", gate) === gate, "PREVIEW_NETWORKPOLICY_SOURCE_INVALID");
	const existing = helm(["list", "-n", namespace, "--all", "--filter", "^" + release + "$", "--short"]).trim();
	assert(existing === "" || existing === release, invalid);
	const revisions: number[] = [];
	let peer: string | undefined;
	if (existing) {
		const history = JSON.parse(helm(["history", release, "-n", namespace, "--max", "2147483647", "-o", "json"]));
		assert(Array.isArray(history) && history.length > 0 && history.length <= 100 &&
			history.every(row => Number.isSafeInteger(row.revision) && row.revision > 0 && typeof row.status === "string"), invalid);
		revisions.push(...history.map(row => row.revision));
		const rollback = history.filter(row => ["deployed", "superseded"].includes(row.status))
			.map(row => Number(row.revision)).sort((a, b) => b - a)[0];
		if (rollback) {
			peer = join(work, "atomic-peer.yaml");
			writeFileSync(peer, helm(["get", "manifest", release, "-n", namespace, "--revision", String(rollback)]), { mode: 0o600 });
		}
	}
	const releaseRevisions = join(work, "release-revisions.json");
	writeFileSync(releaseRevisions, JSON.stringify({ namespace, release, revisions }), { mode: 0o600 });
	const evidence = env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
	const config = env.AGENT_INFRA_NETWORKPOLICY_ENFORCER_CONFIG_FILE;
	const check = (target: string, atomicPeer: string | undefined, rollback: boolean) => {
		const text = readFileSync(target, "utf8");
		const documents = previewChartDocuments(text, namespace);
		const placement = workloadAdmission(documents, namespace, externalAgentAdmission);
		const peerText = atomicPeer === undefined ? undefined : readFileSync(atomicPeer, "utf8");
		if (peerText) workloadAdmission(previewChartDocuments(peerText, namespace), namespace, externalAgentAdmission);
		if (externalSlot && !placement) {
			assert(rollback && peerText && !atomicRolloutPeerV1(text, namespace)?.worker,
				"PREVIEW_NETWORKPOLICY_ADMISSION_INVALID");
		}
		const digest = sha256(text);
		const peerDigest = peerText && sha256(peerText);
		function run(rollout: boolean) {
			try {
				const output = execFileSync(process.execPath, [join(verifier, gate), ...(rollout ? ["--acs-rollout"] : [])], {
					env: {
						...env, GITHUB_WORKSPACE: verifier, KUBECONFIG: slot.kubeconfig, KUBECTL_BIN: undefined,
						ACK_NAMESPACE: namespace, ACK_RENDERED_MANIFEST_FILE: target,
						ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: externalSlot,
						ACK_BOOTSTRAP_INPUTS_FILE: undefined,
						ACK_NETWORKPOLICY_EVIDENCE_FILE: evidence,
						ACK_NETWORKPOLICY_ENFORCER_CONFIG_FILE: rollout ? undefined : config,
						ACK_ATOMIC_PEER_MANIFEST_FILE: rollout ? atomicPeer : undefined,
						AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree, AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: releaseRevisions,
					},
					cwd: verifier, encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
				});
				return JSON.parse(output.trim().split("\n").at(-1)!);
			} catch { throw new Error(invalid); }
		}
		const result = run(true);
		assert(result.fieldAcceptanceSigned === false && (!peerDigest || result.atomicPeerManifestSha256 === peerDigest), invalid);
		if (result.status === "passed") {
			assert(evidence && result.scope === "networkpolicy-enforcement" &&
				Array.isArray(result.requiredComputes) && result.requiredComputes.includes("acs"), invalid);
			const workerPlacement = result.workerPlacementSource?.renderedManifestSha256;
			assert(workerPlacement === digest || (rollback && peerDigest && result.renderedManifestSha256 === digest &&
				workerPlacement === peerDigest), invalid);
		} else {
			assert(result.status === "skipped" && result.scope === "acs-rollout" && result.reason === "NO_ACS_ROLLOUT" &&
				result.renderedManifestSha256 === digest, invalid);
			if (!rollback && placement) {
				const eci = run(false);
				assert(eci.status === "passed" && eci.fieldAcceptanceSigned === false, invalid);
			}
		}
	};
	check(manifestPath, peer, false);
	if (peer) check(peer, manifestPath, true);
}
