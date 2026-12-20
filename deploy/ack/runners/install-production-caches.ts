import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import type { renderSelectedProductionWorkloadCandidate } from "../production-workload-adoption.ts";
import { accessObjects, cacheContract, type CacheManifestObject, marker, release, roleName } from "./production-cache-access.ts";

const dedicatedHistory = "agent-infra-helm-history";
const owner = "production-release-caches";
const grantAttempt = "agent-infra.agora.io/cache-grant-attempt";
const configInvalid = "RUNNER_CACHE_TARGET_INVALID";
const historyInvalid = "RUNNER_CACHE_HISTORY_INVALID";
const targetChanged = "RUNNER_CACHE_INSTALLATION_CHANGED";
const bindingRoute = "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/" + roleName;

type Lane = {
	release: string;
	namespace: string;
	helmHistoryNamespace?: string;
	cluster: { kubeSystemUid: string };
};
type Result = { status: number; stdout: string; stderr: string };
type SelectedInput = Parameters<typeof renderSelectedProductionWorkloadCandidate>[0];
type CandidateInput = Omit<SelectedInput, "installer">;
type WorkloadSource = Omit<CandidateInput, "serverVersion" | "namespaceUid"> & {
	installer: Pick<SelectedInput["installer"], "chart" | "requireUnchanged">;
	workload: { renderSelectedProductionWorkloadCandidate(input: CandidateInput): ReturnType<typeof renderSelectedProductionWorkloadCandidate> };
};
type Installer = {
	/** The existing protected installer loader supplies the staged workload module and prepared installer. */
	prepare(): Promise<WorkloadSource>;
	/** Both commands are already bound to the verified installer identity and API endpoint. */
	kubectl(args: string[], input?: string): Promise<Result>;
	helm(args: string[], env: { HELM_DRIVER: "secret" }): Promise<Result>;
	delay?(ms: number): Promise<void>;
};
type AccessObjects = ReturnType<typeof accessObjects>;
type AccessObject = AccessObjects[Exclude<keyof AccessObjects, "revision">];
type LiveObject = {
	apiVersion?: string;
	kind?: string;
	metadata?: {
		name?: string;
		namespace?: string;
		uid?: string;
		resourceVersion?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		ownerReferences?: unknown[];
	};
	data?: unknown;
	rules?: unknown;
	spec?: unknown;
	roleRef?: unknown;
	subjects?: unknown;
};

function readJson<T>(text: string, error: string): T {
	try { return JSON.parse(text) as T; } catch { throw new Error(error); }
}

function manifestObjects(text: string) {
	const docs = parseAllDocuments(text, { logLevel: "silent" });
	assert(docs.every(doc => doc.errors.length === 0), "RUNNER_CACHE_MANIFEST_INVALID");
	return docs.map(doc => doc.toJS() as CacheManifestObject | null);
}

function workloadNamespaceSupport(chart: string) {
	const schemaInvalid = "RUNNER_CACHE_CHART_WORKLOAD_NAMESPACE_UNSUPPORTED";
	try {
		const schema = readJson<{ properties?: { workloadNamespace?: { type?: string } } }>(
			readFileSync(join(chart, "values.schema.json"), "utf8"), schemaInvalid,
		);
		assert(schema?.properties?.workloadNamespace?.type === "string");
	} catch {
		throw new Error(schemaInvalid);
	}
}

async function confirmAdmission(io: Installer, revision: string) {
	const probe = JSON.stringify({
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: { generateName: "production-cache-probe-", labels: { "agent-infra.agora.io/cache-access-probe": "true" } },
		spec: {
			images: ["registry.invalid/probe@sha256:" + "0".repeat(64)],
			imagePullSecrets: ["agent-infra:probe"],
			imageCacheSize: 20,
		},
	});
	// The APIStatus Invalid cause may identify the generateName prefix or the generated object.
	const expected = "ValidatingAdmissionPolicy '" + roleName + "' with binding '" + roleName +
		"' denied request: PRODUCTION_CACHE_NAME_" + revision;
	for (let attempt = 0; attempt < 20; attempt += 1) {
		const result = await io.kubectl([
			"--request-timeout=10s", "create", "--dry-run=server", "-f", "-", "-o", "name",
		], probe).catch(() => undefined);
		if (result && result.status !== 0 && !result.stderr.includes("PRODUCTION_CACHE_INPUTS_UNAVAILABLE")) {
			const diagnostics = result.stderr.trimEnd().split(/\r?\n/u)
				.filter(line => line && !line.startsWith("Warning: "));
			if (diagnostics.length === 1) {
				const cause = /^The imagecaches "production-cache-probe-(?:[a-z0-9]{5})?" is invalid: : (.+)$/u.exec(diagnostics[0]);
				if (cause?.[1] === expected) return;
			}
		}
		await (io.delay ?? setTimeout)(500);
	}
	throw new Error("RUNNER_CACHE_ADMISSION_UNCONFIRMED");
}

/** Reconcile access for the selected production release and all retained revisions. */
export async function installProductionImageCacheAccess(lane: Lane, io: Installer) {
	const namespace = lane?.helmHistoryNamespace === undefined ? release : lane.helmHistoryNamespace;
	assert(lane?.release === release && lane.namespace === release &&
		(namespace === release || namespace === dedicatedHistory) &&
		typeof lane.cluster?.kubeSystemUid === "string" && lane.cluster.kubeSystemUid, configInvalid);
	const clusterUid = lane.cluster.kubeSystemUid;
	const call = async (result: Promise<Result>, error: string) => {
		const outcome = await result.catch(() => undefined);
		assert(outcome?.status === 0, error);
		return outcome.stdout.trim();
	};
	const kubectl = (args: string[], input?: string) => call(io.kubectl(args, input), "RUNNER_CACHE_KUBECTL_FAILED");
	const helm = (args: string[]) => call(io.helm(["-n", namespace, ...args], { HELM_DRIVER: "secret" }), "RUNNER_CACHE_HELM_FAILED");

	const { workload, installer, ...source } = await io.prepare();
	installer.requireUnchanged();
	workloadNamespaceSupport(installer.chart);
	const namespaceUid = (name: string) => kubectl(["get", "namespace", name, "-o", "jsonpath={.metadata.uid}"]);
	const uid = await namespaceUid(release);
	assert(uid && await namespaceUid("kube-system") === clusterUid, configInvalid);
	if (namespace === dedicatedHistory) {
		assert(await kubectl(["get", "namespace", namespace, "-o", 'go-template={{index .metadata.labels "agent-infra.agora.io/role"}}']) ===
			"production-helm-history", "RUNNER_CACHE_HISTORY_OWNER_INVALID");
	}
	const retained = async () => {
		const rows = readJson<{ status: string; revision: number }[]>(await helm(["history", release, "--max", "256", "-o", "json"]), historyInvalid);
		assert(Array.isArray(rows) && rows.length > 0 && rows.length < 256 &&
			rows.every(row => Number.isSafeInteger(row?.revision) && row.revision > 0 &&
				["deployed", "superseded", "failed"].includes(row.status)) &&
			rows.filter(row => row.status === "deployed").length === 1 &&
			new Set(rows.map(row => row.revision)).size === rows.length, historyInvalid);
		return rows.map(({ status, revision }) => ({ status, revision }));
	};

	const before = await retained();
	const manifests = [];
	for (const row of before) {
		manifests.push(manifestObjects(await helm(["get", "manifest", release, "--revision", String(row.revision)])));
	}
	const serverVersion = readJson<{ serverVersion?: { gitVersion?: string } }>(
		await kubectl(["version", "-o", "json"]), "RUNNER_CACHE_SERVER_VERSION_INVALID",
	)?.serverVersion?.gitVersion;
	assert(typeof serverVersion === "string" && /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(serverVersion),
		"RUNNER_CACHE_SERVER_VERSION_INVALID");
	const candidate = await workload.renderSelectedProductionWorkloadCandidate({ ...source, serverVersion, namespaceUid: uid });
	const contract = cacheContract([...manifests, candidate.objects]);
	const { config, policy, binding, role, grant, revision } = accessObjects(contract, uid);

	const objectNamespace = (obj: AccessObject) => "namespace" in obj.metadata ? obj.metadata.namespace : undefined;
	const owns = (live: LiveObject | undefined, desired: AccessObject) =>
		live?.metadata?.name === desired.metadata.name && live.metadata.namespace === objectNamespace(desired) &&
		live.apiVersion === desired.apiVersion && live.kind === desired.kind &&
		live.metadata.labels?.[marker] === owner &&
		isDeepStrictEqual(live.metadata.ownerReferences, grant.metadata.ownerReferences);
	const live = async (obj: AccessObject) => {
		const scope = objectNamespace(obj);
		const raw = await kubectl([
			...(scope ? ["-n", scope] : []), "get", obj.kind, obj.metadata.name, "--ignore-not-found", "-o", "json",
		]);
		return raw ? readJson<LiveObject>(raw, "RUNNER_CACHE_LIVE_OBJECT_INVALID") : undefined;
	};
	const preconditions = (obj: LiveObject | undefined, desired: AccessObject) => {
		assert(owns(obj, desired), "RUNNER_CACHE_FOREIGN_AUTHORIZATION_OBJECT");
		const { uid, resourceVersion } = obj!.metadata!;
		assert(typeof uid === "string" && uid && typeof resourceVersion === "string" && resourceVersion,
			"RUNNER_CACHE_AUTHORIZATION_IDENTITY_MISSING");
		return { uid, resourceVersion };
	};
	const persist = async (obj: AccessObject) => {
		const previous = await live(obj);
		const record = previous ? { ...obj, metadata: { ...obj.metadata, ...preconditions(previous, obj) } } : obj;
		await kubectl([previous ? "replace" : "create", "-f", "-", "-o", "json"], JSON.stringify(record));
	};
	const withdraw = async (obj: LiveObject) => {
		const previous = preconditions(obj, grant);
		await kubectl(["delete", "--raw", bindingRoute, "-f", "-"], JSON.stringify({
			apiVersion: "v1", kind: "DeleteOptions", preconditions: previous,
		}));
	};
	const stable = async () => {
		assert(await namespaceUid(release) === uid && isDeepStrictEqual(await retained(), before), targetChanged);
		candidate.requireUnchanged();
	};

	await stable();
	const previous = await live(grant);
	if (previous) await withdraw(previous);
	for (const item of [config, policy, binding, role]) await persist(item);
	await confirmAdmission(io, revision);

	const readback = [
		[role, "rules", role.rules], [config, "data", config.data],
		[policy, "spec", policy.spec], [binding, "spec", binding.spec],
	] as const;
	for (const [object, field, expected] of readback) {
		const installed = await live(object);
		assert(owns(installed, object) && isDeepStrictEqual(installed?.[field], expected),
			"RUNNER_CACHE_INSTALLED_CONTRACT_INVALID");
	}
	await stable();
	const attempt = randomUUID();
	const request = {
		...grant,
		metadata: { ...grant.metadata, annotations: { [grantAttempt]: attempt } },
	};
	const matchesAttempt = (object: LiveObject | undefined): object is LiveObject =>
		owns(object, grant) && object?.metadata?.annotations?.[grantAttempt] === attempt &&
		isDeepStrictEqual(object.roleRef, grant.roleRef) && isDeepStrictEqual(object.subjects, grant.subjects);
	let installed: LiveObject | undefined;
	try {
		const response = readJson<LiveObject>(
			await kubectl(["create", "-f", "-", "-o", "json"], JSON.stringify(request)), "RUNNER_CACHE_GRANT_INVALID",
		);
		assert(matchesAttempt(response), "RUNNER_CACHE_GRANT_INVALID");
		preconditions(response, grant);
		installed = response;
		await stable();
	} catch (cause) {
		if (installed) {
			await withdraw(installed);
		} else {
			// A failed or malformed response can follow a committed create. A named read
			// reconciles only this attempt; the delete still fences UID and resourceVersion.
			const observed = await live(grant);
			if (matchesAttempt(observed)) {
				try {
					await stable();
				} finally {
					await withdraw(observed);
				}
			}
		}
		throw cause;
	}

	return {
		revisions: before.map(row => row.revision),
		caches: Object.keys(contract.caches),
		clusterReads: contract.namedReads,
	};
}
