import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PilotRelease } from "./pilot-release.ts";
import {
	pilotBytes, pilotConfiguration, pilotDigest, pilotKey, pilotOidcUser, readPilotInput, requirePilotApproval, type PilotDelivery,
} from "./pilot-input.ts";
import { previewInputRepositoryHost } from "./preview-input-guards.ts";
import { productionEvaluationReference, readProductionEvaluationInput } from "./production-evaluation-input.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";

export const namespace = "agent-infra";
export const PILOT_HELM_READ_TIMEOUT_MS = 120_000;
const PILOT_COMMAND_TIMEOUT_MS = 30_000;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
type Kubectl = (args: string[], timeoutMs?: number) => string;
type PilotGit = (args: string[], ssh?: string, timeoutMs?: number, input?: string) => string;
const sha = /^[a-f0-9]{40}$/u;

export type PilotFailureCategory = "invalid-input" | "missing-input" | "missing-path" |
	"mismatch" | "auth" | "transport" | "timeout" | "unknown";

export class PilotFailure extends Error {
	readonly stage: string;
	readonly category: PilotFailureCategory;
	readonly status?: number;

	constructor(code: string, stage: string, category: PilotFailureCategory, startedAt = Date.now(), status?: number) {
		super(`${code} stage=${stage} duration_ms=${Math.max(0, Date.now() - startedAt)} category=${category}`);
		this.name = "PilotFailure";
		this.stage = stage;
		this.category = category;
		this.status = status;
	}
}

export function pilotFailureCategory(error: unknown, elapsed: number, timeoutMs: number): PilotFailureCategory {
	const value = error as { code?: unknown; signal?: unknown; killed?: unknown } | undefined;
	if (elapsed >= timeoutMs || value?.code === "ETIMEDOUT" || value?.signal || value?.killed) return "timeout";
	if (value?.code === "ECONNRESET" || value?.code === "ECONNREFUSED" || value?.code === "ENETUNREACH" ||
		value?.code === "EPIPE" || value?.code === "ENOTFOUND") return "transport";
	if (value?.code === "EACCES" || value?.code === "EAUTH" || value?.code === "EPERM") return "auth";
	if (value?.code === "ENOENT") return "missing-path";
	return "unknown";
}

function fail(code: string, stage: string, category: PilotFailureCategory, startedAt: number, status?: number): never {
	throw new PilotFailure(code, stage, category, startedAt, status);
}

export function verifyPilotSource(expected: string, read: () => string) {
	const startedAt = Date.now();
	let actual: string;
	try {
		actual = read().trim();
	} catch (error) {
		fail("PILOT_SOURCE_READ_FAILED", "application-version-read", pilotFailureCategory(error, Date.now() - startedAt, PILOT_HELM_READ_TIMEOUT_MS), startedAt);
	}
	if (!sha.test(expected) || !sha.test(actual) || actual !== expected) {
		fail("PILOT_SOURCE_MISMATCH", "application-version-validation", "mismatch", startedAt);
	}
	return actual;
}

// Use the same Environment selection as deploy-production for every request,
// including the named input and the evaluation runtime.
export function pilotIdentity(mode: string) {
	if (mode !== "" && mode !== "service-account")
		fail("PILOT_IDENTITY_INVALID", "identity-validation", "invalid-input", Date.now());
	return mode === "service-account" ? productionDeployServiceAccount : undefined;
}

export function checkoutPilotChart(work: string, commit: string, kubectl: Kubectl,
	git: PilotGit) {
	const startedAt = Date.now();
	if (!sha.test(commit)) fail("PILOT_HELM_COMMIT_INVALID", "helm-version-validation", "invalid-input", startedAt);
	const deadline = startedAt + PILOT_HELM_READ_TIMEOUT_MS;
	const remaining = (stage: string, code: string) => {
		const value = deadline - Date.now();
		if (value <= 0) fail(code, stage, "timeout", startedAt);
		return Math.min(PILOT_COMMAND_TIMEOUT_MS, value);
	};
	const command = (stage: string, code: string, args: string[], ssh: string, input?: string) => {
		const commandStartedAt = Date.now();
		try {
			return git(args, ssh, remaining(stage, code), input);
		} catch (error) {
			if (error instanceof PilotFailure) throw error;
			const value = error as { code?: unknown; status?: unknown } | undefined;
			const category = stage === "helm-checkout" && (value?.code === "ENOENT" || value?.status === 1)
				? "missing-path" : pilotFailureCategory(error, Date.now() - commandStartedAt, PILOT_COMMAND_TIMEOUT_MS);
			fail(code, stage, category, commandStartedAt, typeof value?.status === "number" ? value.status : undefined);
		}
	};
	const projection = String.raw`jsonpath={.data.helm-repository}{"\n"}{.data.helm-deploy-key}{"\n"}{.data.known-hosts}{"\n"}{.data.acceptance\.json}`;
	let fields: string[];
	try {
		fields = kubectl(["get", "secret", "production-deployer", "-n", "agent-infra-deployer", "-o", projection], remaining("helm-repository-prepare", "PILOT_HELM_REPOSITORY_PREPARE_FAILED"))
			.split("\n").map(field => Buffer.from(field, "base64").toString("utf8").trim());
	} catch (error) {
		if (error instanceof PilotFailure) throw error;
		fail("PILOT_HELM_REPOSITORY_PREPARE_FAILED", "helm-repository-prepare", pilotFailureCategory(error, Date.now() - startedAt, PILOT_HELM_READ_TIMEOUT_MS), startedAt);
	}
	const [repository, deployKey, knownHosts, acceptance] = fields;
	if (fields.length !== 4 || !repository || !deployKey || !knownHosts || !acceptance)
		fail("PILOT_HELM_ACCESS_MISSING", "helm-repository-prepare", "missing-input", startedAt);
	if (!previewInputRepositoryHost(repository))
		fail("PILOT_HELM_ACCESS_INVALID", "helm-repository-prepare", "invalid-input", startedAt);
	let relayKey: unknown;
	try {
		relayKey = JSON.parse(acceptance).relayKey;
	} catch {
		fail("PILOT_RELAY_MISSING", "helm-repository-prepare", "invalid-input", startedAt);
	}
	if (typeof relayKey !== "string" || !relayKey.trim())
		fail("PILOT_RELAY_MISSING", "helm-repository-prepare", "missing-input", startedAt);
	const relayFile = join(work, "preflight-relay-key");
	const key = join(work, "key");
	const hosts = join(work, "known_hosts");
	writeFileSync(relayFile, relayKey, { mode: 0o600 });
	writeFileSync(key, deployKey + "\n", { mode: 0o600 });
	writeFileSync(hosts, knownHosts + "\n", { mode: 0o600 });
	const ssh = `ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${hosts}" -i "${key}"`;
	const dir = join(work, "helm");
	command("helm-repository-prepare", "PILOT_HELM_REPOSITORY_PREPARE_FAILED", ["init", "--quiet", dir], ssh);
	command("helm-fixed-fetch", "PILOT_HELM_FIXED_FETCH_FAILED", ["-C", dir, "fetch", "--quiet", "--no-tags", repository, "refs/heads/main"], ssh);
	const fetchedMain = command("helm-version-validation", "PILOT_HELM_VERSION_INVALID", ["-C", dir, "rev-parse", "FETCH_HEAD"], ssh).trim();
	if (!sha.test(fetchedMain)) fail("PILOT_HELM_VERSION_INVALID", "helm-version-validation", "unknown", startedAt);
	const objectFields = command("helm-version-validation", "PILOT_HELM_VERSION_INVALID",
		["-C", dir, "cat-file", "--batch-check=%(objectname) %(objecttype)"], ssh, `${commit}^{commit}\n`).trim().split(/\s+/u);
	const [objectName, objectType] = objectFields;
	if (objectType === "missing") fail("PILOT_HELM_COMMIT_MISMATCH", "helm-version-validation", "mismatch", startedAt);
	if (objectType !== "commit" || !sha.test(objectName ?? ""))
		fail("PILOT_HELM_VERSION_INVALID", "helm-version-validation", "unknown", startedAt);
	if (objectName !== commit) fail("PILOT_HELM_COMMIT_MISMATCH", "helm-version-validation", "mismatch", startedAt);
	try {
		command("helm-version-validation", "PILOT_HELM_VERSION_INVALID", ["-C", dir, "merge-base", "--is-ancestor", commit, "FETCH_HEAD"], ssh);
	} catch (error) {
		if (error instanceof PilotFailure && error.status === 1)
			fail("PILOT_HELM_COMMIT_MISMATCH", "helm-version-validation", "mismatch", startedAt);
		throw error;
	}
	// Even a redeploy of the same source must start with no previous measurements.
	command("helm-checkout", "PILOT_HELM_CHECKOUT_FAILED", ["-C", dir, "checkout", "--quiet", commit, "--", ...[
		".helmignore", "Chart.yaml", "values.yaml", "values.schema.json", "templates", "files", "scripts",
		"values-prod.yaml", "values-generic-chart-prod.yaml", "environments/prod", ".secrets/prod",
	].map(path => "agent-infra/" + path), ...[
		"release-config", "evidence", "config/api/template-validation-*.json", "config/worker/execution-capacity-profiles.json",
	].map(path => ":(exclude)agent-infra/.secrets/prod/" + path)], ssh);
	return { chart: join(dir, "agent-infra"), relayFile };
}

// The offline path has no default transport and never falls back to Git.
export function bootstrapPilot(work: string, release: PilotRelease, commit: string, delivery: PilotDelivery | undefined,
	identity: string | undefined, readHead: () => string, kubectl: Kubectl) {
	const startedAt = Date.now();
	let proof;
	try {
		assert(delivery);
		proof = requirePilotApproval(delivery.approval);
		const { workflowSha, runId, attempt, processId } = proof.binding;
		assert(isDeepStrictEqual(delivery.dispatch, {
			program: "deploy/ack/pilot-deploy.ts", workflowSha, runId, attempt, processId,
		}));
	} catch { fail("PILOT_INPUT_AUTHORIZATION_REQUIRED", "helm-input-authorization", "auth", startedAt); }
	const { binding, expectedSha256: expected, capacityBytes } = proof;
	const reader = identity ?? pilotOidcUser;
	if (!sha.test(commit) || release.source.repository !== "AgoraIO-Extensions/agent-infra" ||
		binding.reader !== reader || binding.sourceSha !== release.source.sha || binding.tag !== release.version ||
		binding.helmCommit !== commit || !expected)
		fail("PILOT_INPUT_PIN_INVALID", "helm-version-validation", "invalid-input", startedAt);
	verifyPilotSource(release.source.sha, readHead);
	const read: Kubectl = args => {
		const remaining = PILOT_HELM_READ_TIMEOUT_MS - (Date.now() - startedAt);
		if (remaining <= 0) fail("PILOT_INPUT_TIMEOUT", "helm-input-read", "timeout", startedAt);
		return kubectl(args, remaining);
	};
	try {
		const who = JSON.parse(read(["auth", "whoami", "-o", "json"]));
		assert((reader === pilotOidcUser || reader === productionDeployServiceAccount) &&
			who.kind === "SelfSubjectReview" && /^authentication\.k8s\.io\/v1(?:beta1|alpha1)?$/u.test(who.apiVersion) &&
			who.status.userInfo.username === reader && !who.status.userInfo.groups?.includes("system:unauthenticated"));
		const version = pilotKey(release.version);
		const { name, uid, active, payload, operation, key, occupiedBytes } =
			delivery.readVersion(binding.objectName, version, binding.operation);
		assert(name === binding.objectName && uid === binding.secretUid && active === expected &&
			operation === binding.operation && key === version && Number.isSafeInteger(occupiedBytes) &&
			Buffer.byteLength(payload, "base64") + 64 <= occupiedBytes && occupiedBytes <= capacityBytes);
		const { binding: delivered, files } = readPilotInput(payload, expected);
		assert(isDeepStrictEqual(delivered, binding));
		// The shared object retains its original purposes. No package, pointer or approval is stored there.
		const [repository, acceptance] = read(["get", "secret", "production-deployer", "-n", "agent-infra-deployer", "-o",
			'jsonpath={.data.helm-repository}{"\\n"}{.data.acceptance\\.json}']).split("\n");
		assert(binding.repositorySha256 === pilotDigest(pilotBytes(repository!)));
		const { relayKey } = JSON.parse(pilotBytes(acceptance!).toString("utf8"));
		assert(typeof relayKey === "string" && relayKey.trim());
		const chart = join(work, "helm", "agent-infra");
		mkdirSync(join(work, "helm"), { mode: 0o700 });
		for (const [path, encoded] of Object.entries(files)) {
			const file = join(chart, path);
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, pilotBytes(encoded), { flag: "wx", mode: 0o600 });
		}
		const inputs = preparePilot(chart, release, read);
		const relayFile = join(work, "preflight-relay-key");
		writeFileSync(relayFile, relayKey, { flag: "wx", mode: 0o600 });
		return { chart, relayFile, inputs };
	} catch (error) {
		if (error instanceof PilotFailure) throw error;
		fail("PILOT_HELM_INPUTS_INVALID", "helm-input-validation",
			pilotFailureCategory(error, Date.now() - startedAt, PILOT_HELM_READ_TIMEOUT_MS), startedAt);
	}
}

export function preparePilot(chart: string, release: PilotRelease, kubectl: Kubectl) {
	const { installationId, namespaceUid, clusterUid: pinnedCluster, prefix, codex } =
		pilotConfiguration(file => readFileSync(join(chart, file), "utf8"));
	const clusterUid = kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], PILOT_HELM_READ_TIMEOUT_MS).trim();
	assert(clusterUid && clusterUid === pinnedCluster, "PILOT_CLUSTER_INVALID");
	const { metadata } = JSON.parse(kubectl(["get", "namespace", namespace, "-o", "json"], PILOT_HELM_READ_TIMEOUT_MS));
	assert(metadata?.name === namespace && metadata.uid === namespaceUid && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/environment"] === "prod" &&
		metadata.labels["agent-infra.agora.io/bootstrap-id"] === installationId, "PILOT_NAMESPACE_INVALID");
	const context = { sourceCommit: release.source.sha, clusterUid, namespace, namespaceUid, installationId };
	const reference = productionEvaluationReference(json(join(chart, ".secrets/prod/secrets.json")));
	const evaluationRuntime = reference && readProductionEvaluationInput(reference, kubectl).runtime;
	return { context, prefix, codex, evaluationRuntime };
}
