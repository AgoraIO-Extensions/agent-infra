import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";
import type { PilotRelease } from "./pilot-release.ts";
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
// including access to the private repository and the evaluation runtime.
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

export function preparePilot(chart: string, release: PilotRelease, kubectl: Kubectl) {
	const lane = json(join(chart, "environments/prod/lane.json"));
	const values = parse(readFileSync(join(chart, "values-prod.yaml"), "utf8"));
	const secrets = join(chart, ".secrets/prod");
	const material = json(join(secrets, "material/installation.json"));
	const { installationId, namespaceUid } = material;
	const prefix: string = lane.images.pullPrefix;
	const host = values.ingress.host;
	assert(lane.environment === "prod" && lane.namespace === namespace && lane.release === "agent-infra" &&
		(lane.helmHistoryNamespace ?? namespace) === namespace &&
		material.environment === "prod" && material.namespace === namespace && installationId && namespaceUid &&
		values.postgres.enabled === true && prefixPattern.test(prefix) && !prefix.startsWith("ghcr.io/") &&
		lane.images.pullSecret, "PILOT_INPUTS_INVALID");
	assert(values.ingress.enabled && host && values.publicOrigin === "https://" + host &&
		lane.productionHosts.includes(host) && values.certificates.some((cert: { secretName: string; dnsNames: string[] }) =>
			cert.secretName === values.ingress.tlsSecret && cert.dnsNames.includes(host)), "PILOT_HOST_INVALID");
	const clusterUid = kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], PILOT_HELM_READ_TIMEOUT_MS).trim();
	assert(clusterUid && clusterUid === lane.cluster.kubeSystemUid, "PILOT_CLUSTER_INVALID");
	const { metadata } = JSON.parse(kubectl(["get", "namespace", namespace, "-o", "json"], PILOT_HELM_READ_TIMEOUT_MS));
	assert(metadata?.name === namespace && metadata.uid === namespaceUid && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/environment"] === "prod" &&
		metadata.labels["agent-infra.agora.io/bootstrap-id"] === installationId, "PILOT_NAMESPACE_INVALID");
	const context = { sourceCommit: release.source.sha, clusterUid, namespace, namespaceUid, installationId };
	const { codex } = json(join(chart, "environments/prod/template-preflight.json")).templates;
	assert(codex?.modelId && codex.configurationRevision, "PILOT_CODEX_ONLY");
	const reference = productionEvaluationReference(json(join(secrets, "secrets.json")));
	const evaluationRuntime = reference && readProductionEvaluationInput(reference, kubectl).runtime;
	return { context, prefix, codex, evaluationRuntime };
}
