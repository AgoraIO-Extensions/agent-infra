import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { currentWindow, pilotGrant, pilotReaderSubject, pilotReview, pilotReviews, pilotSubject, verifyPilotSecret, type PilotExecution, type PilotGrant } from "./pilot-access.ts";
import { pilotBytes, pilotConfiguration, pilotRepositorySha256, pilotKey, pilotNamespace, pilotOidcUser, pilotSelection } from "./pilot-version.ts";
import { verifyPilotExecution } from "./pilot-execution.ts";
import type { PilotRelease } from "./pilot-release.ts";
import { productionEvaluationReference, readProductionEvaluationInput } from "./production-evaluation-input.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";

export const namespace = "agent-infra";
export const PILOT_HELM_READ_TIMEOUT_MS = 120_000;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
type Kubectl = (args: string[], timeoutMs?: number, input?: string) => string;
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

// The ordinary deploy identity is never used to GET versioned input. The
// read credential must be authorized separately for this process and attempt.
export function bootstrapPilot(work: string, app: string, release: PilotRelease, execution: PilotExecution,
	identity: string | undefined, kubectl: Kubectl, reader: Kubectl, approval: PilotGrant) {
	const startedAt = Date.now();
	const timed = (client: Kubectl): Kubectl => (args, _timeout, input) => {
		const remaining = PILOT_HELM_READ_TIMEOUT_MS - (Date.now() - startedAt);
		if (remaining <= 0) fail("PILOT_INPUT_TIMEOUT", "helm-input-read", "timeout", startedAt);
		return client(args, Math.min(remaining, 30_000), input);
	};
	const ordinary = timed(kubectl);
	const restricted = timed(reader);
	try {
		const unit = verifyPilotExecution(approval, "launch");
		const selection = pilotSelection(app, release.source.sha);
		const actor = (client: Kubectl) => pilotSubject(client(["auth", "whoami", "-o", "json"]));
		const deployer = actor(ordinary);
		assert((identity === undefined || identity === productionDeployServiceAccount) &&
			deployer.username === (identity ?? pilotOidcUser) && Array.isArray(deployer.groups) &&
			deployer.groups.includes("system:authenticated") && !deployer.groups.includes("system:masters") &&
			!deployer.groups.includes("system:unauthenticated"));
		const authorize = () => pilotGrant(actor(restricted), "pilot-read", selection, approval, execution);
		const grant = authorize();
		const check = (purpose: "ordinary" | "pilot-read", client: Kubectl) => {
			for (const review of pilotReviews(selection.version, purpose, pilotReaderSubject(grant)))
				review.verify(client(review.args, undefined, review.input));
		};
		check("ordinary", ordinary);
		check("pilot-read", restricted);
		const { binding } = grant;
		verifyPilotTarget(binding, ordinary);
		const materials = JSON.parse(ordinary(["get", "namespace", pilotNamespace, "-o", "json"])).metadata;
		assert(materials.name === pilotNamespace && materials.uid === grant.namespaceUid && !materials.deletionTimestamp);
		const [repository, acceptance] = ordinary(["get", "secret", "production-deployer", "-n", pilotNamespace, "-o",
			'jsonpath={.data.helm-repository}{"\\n"}{.data.acceptance\\.json}']).split("\n");
		assert(binding.repositorySha256 === pilotRepositorySha256(pilotBytes(repository!).toString("utf8")));
		const { relayKey } = JSON.parse(pilotBytes(acceptance!).toString("utf8"));
		assert(typeof relayKey === "string" && relayKey.trim());
		verifyPilotExecution(grant, "receive", unit);
		const raw = restricted(["get", "secret", pilotKey(selection.version), "-n", pilotNamespace, "-o", "json"]);
		const { files } = verifyPilotSecret(raw, grant, grant.createdUid!);
		assert(isDeepStrictEqual(grant, authorize()));
		// A second GET must no longer be authorized. The owner withdraws the
		// one-use grant, never the deployment process or the database client.
		const closed = pilotReview({ namespace: pilotNamespace, resource: "secrets",
			name: pilotKey(selection.version), verb: "get" }, false);
		closed.verify(restricted(closed.args, undefined, closed.input));
		verifyPilotExecution(grant, "closed", unit);
		const chart = join(work, "helm", "agent-infra");
		mkdirSync(join(work, "helm"), { mode: 0o700 });
		for (const [path, bytes] of Object.entries(files)) {
			const file = join(chart, path);
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
		}
		const inputs = preparePilot(chart, release, ordinary);
		const relayFile = join(work, "preflight-relay-key");
		writeFileSync(relayFile, relayKey, { flag: "wx", mode: 0o600 });
		currentWindow(grant);
		return { chart, relayFile, inputs };
	} catch (error) {
		fail("PILOT_HELM_INPUTS_INVALID", "helm-input-validation",
			pilotFailureCategory(error, Date.now() - startedAt, PILOT_HELM_READ_TIMEOUT_MS), startedAt);
	}
}

function verifyPilotTarget({ installationId, namespaceUid, clusterUid: pinnedCluster }: {
	installationId: string; namespaceUid: string; clusterUid: string;
}, kubectl: Kubectl) {
	const clusterUid = kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], PILOT_HELM_READ_TIMEOUT_MS).trim();
	assert(clusterUid && clusterUid === pinnedCluster, "PILOT_CLUSTER_INVALID");
	const { metadata } = JSON.parse(kubectl(["get", "namespace", namespace, "-o", "json"], PILOT_HELM_READ_TIMEOUT_MS));
	assert(metadata?.name === namespace && metadata.uid === namespaceUid && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/environment"] === "prod" &&
		metadata.labels["agent-infra.agora.io/bootstrap-id"] === installationId, "PILOT_NAMESPACE_INVALID");
	return clusterUid;
}

export function preparePilot(chart: string, release: PilotRelease, kubectl: Kubectl) {
	const { installationId, namespaceUid, clusterUid: pinnedCluster, prefix, codex } =
		pilotConfiguration(file => readFileSync(join(chart, file), "utf8"));
	const clusterUid = verifyPilotTarget({ installationId, namespaceUid, clusterUid: pinnedCluster }, kubectl);
	const context = { sourceCommit: release.source.sha, clusterUid, namespace, namespaceUid, installationId };
	const reference = productionEvaluationReference(json(join(chart, ".secrets/prod/secrets.json")));
	const evaluationRuntime = reference && readProductionEvaluationInput(reference, kubectl).runtime;
	return { context, prefix, codex, evaluationRuntime };
}
