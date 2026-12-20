import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import {
	type prepareProductionEvaluationInstallation,
	requireProductionEvaluationLiveSecret,
	requireProductionEvaluationSecret,
} from "../production-evaluation-input.ts";
import {
	history, knownTypes, name, namespace, owner, rbac, release,
	type ReleaseSecretContract, releaseSecretAuthorization,
} from "./production-release-secret-policy.ts";

const error = "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED";
const config = /^agent-infra-(api|worker|operations)-configuration-[a-f0-9]{10}$/u;
const dnsName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const attemptKey = "agent-infra.agora.io/release-secret-grant-attempt";
const probeName = "agent-infra-release-secret-admission-probe";
const denialCode = "PRODUCTION_RELEASE_SECRET_NAME";

type Lane = {
	release: typeof release;
	namespace: typeof namespace;
	helmHistoryNamespace?: typeof history;
	cluster: { kubeSystemUid: string };
};
type EvaluationInstaller = ReturnType<typeof prepareProductionEvaluationInstallation>;
type BoundSource = {
	app: string;
	selection: Omit<Parameters<EvaluationInstaller["renderSelectedValues"]>[1], "environment">;
	approvedManifest: unknown;
	registryRead: string;
	requireEnvironmentUnchanged(): void;
	installer: Pick<EvaluationInstaller, "chart" | "renderSelectedValues" | "requireUnchanged">;
};
type Result = { status: number; stdout: string; stderr: string };
type Installer = {
	/** Supply deployment data from the same protected source selected by the original installer. */
	prepare(): Promise<BoundSource>;
	/** Both commands are already bound to the verified installation identity and API endpoint. */
	kubectl(args: string[], input?: string): Promise<Result>;
	helm(args: string[], env: { HELM_DRIVER: "secret" }, input?: string): Promise<Result>;
	delay?(ms: number): Promise<void>;
};
type KubeObject = {
	apiVersion?: string;
	kind?: string;
	metadata?: {
		name?: string;
		namespace?: string;
		uid?: string;
		resourceVersion?: string;
		deletionTimestamp?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		ownerReferences?: unknown[];
	};
	type?: unknown;
	immutable?: unknown;
	rules?: unknown;
	spec?: unknown;
	roleRef?: unknown;
	subjects?: unknown;
};
type EvaluationSource = Parameters<typeof requireProductionEvaluationSecret>[1];
type FixedItem = { type?: unknown; keep?: boolean };
type HistoryRow = { revision: number; status: string };

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function knownType(value: unknown): value is ReleaseSecretContract["type"] {
	return knownTypes.some(type => type === value);
}
function fixedItems(manifest: unknown): Record<string, FixedItem> {
	assert(record(manifest) && record(manifest.items));
	for (const [key, item] of Object.entries(manifest.items)) {
		assert(key.length <= 253 && dnsName.test(key) && record(item) && knownType(item.type ?? "Opaque") &&
			(item.keep === undefined || typeof item.keep === "boolean"));
	}
	return manifest.items as Record<string, FixedItem>;
}
function projectSecret(secret: KubeObject, retained: boolean, fixed: Record<string, FixedItem>): ReleaseSecretContract {
	const { name: key, namespace: where, labels = {} } = secret.metadata ?? {};
	assert(secret.apiVersion === "v1" && typeof key === "string" && key &&
		(where === namespace || (retained && where === undefined)));
	const type = secret.type || "Opaque";
	assert(knownType(type));
	if (Object.hasOwn(fixed, key)) {
		assert(type === (fixed[key].type || "Opaque") && secret.immutable !== true);
		return { key, type, immutable: false, keep: fixed[key].keep !== false };
	}
	const component = config.exec(key)?.[1];
	assert(component && type === "Opaque" && secret.immutable === true &&
		labels["app.kubernetes.io/component"] === (component === "operations" ? "operations" : "platform-" + component));
	return { key, type, immutable: true, keep: false };
}

function projectedManifest(text: string, retained: boolean, fixed: Record<string, FixedItem>, evaluationSource: EvaluationSource) {
	const documents = parseAllDocuments(text).map(document => {
		assert(document.errors.length === 0);
		return document.toJS() as unknown;
	});
	const evaluation = requireProductionEvaluationSecret(documents, evaluationSource);
	const contracts = documents.flatMap(document => {
		if (!record(document) || document.kind !== "Secret") return [];
		const secret = document as KubeObject;
		if (evaluation && secret.metadata?.name === evaluation.key) return [];
		return [projectSecret(secret, retained, fixed)];
	});
	if (evaluation) {
		const { sha256, ...contract } = evaluation;
		contracts.push(contract);
		return { contracts, evaluation: { key: evaluation.key, sha256 } };
	}
	return { contracts };
}

async function confirmAdmission(io: Installer, generation: string) {
	// The generic Secret subcommand wraps the API error in its own diagnostic.
	const prefix = 'error: failed to create secret secrets "' + probeName + '" is forbidden: ' +
		"ValidatingAdmissionPolicy '" + name + "' with binding '" + name + "' denied request: ";
	const expected = prefix + denialCode + "_" + generation;
	for (let attempt = 0; attempt < 15; attempt += 1) {
		const response = await io.kubectl(["--request-timeout=30s", "-n", namespace, "create", "secret", "generic",
			probeName, "--from-literal=probe=fixture", "--dry-run=server", "-o", "name"]);
		if (response.status !== 0) {
			const diagnostics = response.stderr.trimEnd().split(/\r?\n/u).filter(line => line && !line.startsWith("Warning: "));
			assert(diagnostics.length === 1);
			const [line] = diagnostics;
			if (line === expected) return;
			assert(line.startsWith(prefix) && /^PRODUCTION_RELEASE_SECRET_NAME(?:_[a-f0-9]{64})?$/u.test(line.slice(prefix.length)));
		}
		if (attempt < 14) await (io.delay ?? setTimeout)(1000);
	}
	throw new Error(error);
}

async function install(lane: Lane, io: Installer) {
	assert(lane?.release === release && lane.namespace === namespace &&
		(lane.helmHistoryNamespace === undefined || lane.helmHistoryNamespace === history) &&
		typeof lane.cluster?.kubeSystemUid === "string" && lane.cluster.kubeSystemUid.trim() === lane.cluster.kubeSystemUid &&
		lane.cluster.kubeSystemUid);
	const checked = async (pending: Promise<Result>) => {
		const result = await pending;
		assert(result.status === 0);
		return result.stdout.trim();
	};
	const kube = (args: string[], input?: string) => checked(io.kubectl(["--request-timeout=30s", ...args], input));
	const helm = (args: string[], input?: string) => checked(io.helm(args, { HELM_DRIVER: "secret" }, input));
	const get = async (kind: string, key: string, scope?: string): Promise<KubeObject | undefined> => {
		const raw = await kube([...(scope ? ["-n", scope] : []), "get", kind, key, "--ignore-not-found", "-o", "json"]);
		return raw ? JSON.parse(raw) as KubeObject : undefined;
	};
	const namespaceObject = async (key: string) => {
		const object = await get("namespace", key);
		assert(object?.kind === "Namespace" && object.metadata?.name === key &&
			typeof object.metadata.uid === "string" && object.metadata.uid && !object.metadata.deletionTimestamp);
		return object;
	};
	assert((await namespaceObject("kube-system")).metadata!.uid === lane.cluster.kubeSystemUid);
	const uid = (await namespaceObject(namespace)).metadata!.uid!;
	const { app, selection, approvedManifest, registryRead, installer, requireEnvironmentUnchanged } = await io.prepare();
	assert(isAbsolute(app) && isAbsolute(installer.chart) && typeof registryRead === "string" &&
		registryRead.length <= 253 && dnsName.test(registryRead));
	const fixed = fixedItems(approvedManifest);
	const paths = ["values-prod.yaml", "values-generic-chart-prod.yaml"].map(file => join(app, file));
	const originalLayers = paths.map(path => readFileSync(path));
	const unchanged = () => {
		installer.requireUnchanged();
		requireEnvironmentUnchanged();
		assert(paths.every((path, i) => readFileSync(path).equals(originalLayers[i]!)));
	};
	unchanged();
	const schema = JSON.parse(readFileSync(join(installer.chart, "values.schema.json"), "utf8"));
	assert(schema?.properties?.workloadNamespace?.type === "string");
	const historyReference = async () => {
		const object = await namespaceObject(history);
		assert(object.metadata!.labels?.[owner] === "production-helm-history");
		return object.metadata!.uid!;
	};
	const historyUid = await historyReference();
	const checkNamespaces = async () => {
		assert((await namespaceObject(namespace)).metadata!.uid === uid && await historyReference() === historyUid);
	};
	const version = JSON.parse(await kube(["version", "-o", "json"]))?.serverVersion?.gitVersion;
	assert(typeof version === "string" && /^v?\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(version));
	const { json: generated } = await installer.renderSelectedValues(app, { ...selection, environment: "prod" });
	await checkNamespaces();
	unchanged();
	const manifest = await helm(["template", release, installer.chart, "-n", history, "--kube-version", version,
		...paths.flatMap(path => ["-f", path]), "-f", "-", "--set-string", "workloadNamespace=" + namespace], generated);

	const revisions = async (): Promise<HistoryRow[]> => {
		const releases: unknown = JSON.parse(await helm(["list", "--all", "-n", history, "--filter", "^agent-infra$", "-o", "json"]));
		assert(Array.isArray(releases) && releases.length <= 1);
		if (!releases.length) return [];
		const [entry] = releases;
		assert(entry?.name === release && entry.namespace === history &&
			(typeof entry.revision === "number" || (typeof entry.revision === "string" && /^[1-9]\d*$/u.test(entry.revision))));
		const latest = Number(entry.revision);
		assert(Number.isSafeInteger(latest) && latest > 0);
		const rows: HistoryRow[] = JSON.parse(await helm(["history", release, "-n", history, "--max", String(latest), "-o", "json"]));
		assert(Array.isArray(rows) && rows.length > 0 && rows.every(row => Number.isSafeInteger(row?.revision) &&
			row.revision > 0 && row.revision <= latest && ["deployed", "superseded", "failed", "uninstalled"].includes(row.status)) &&
			new Set(rows.map(row => row.revision)).size === rows.length && rows.some(row => row.revision === latest));
		return rows.map(({ revision, status }) => ({ revision, status }));
	};
	const target = projectedManifest(manifest, false, fixed, { approvedManifest });
	const names = new Map(target.contracts.map(contract => [contract.key, contract]));
	assert(names.size === target.contracts.length && Object.keys(fixed).every(key => names.has(key)) &&
		["api", "worker", "operations"].every(component => target.contracts.some(item => config.exec(item.key)?.[1] === component)));
	const inventory = await revisions();
	const evaluation = target.evaluation ? [target.evaluation] : [];
	for (const { revision } of inventory) {
		const args = [release, "-n", history, "--revision", String(revision)];
		const retained = await helm(["get", "manifest", ...args]);
		const retainedValues: unknown = JSON.parse(await helm(["get", "values", ...args, "-o", "json"]));
		const projected = projectedManifest(retained, true, fixed, { retainedValues });
		assert(new Set(projected.contracts.map(contract => contract.key)).size === projected.contracts.length);
		if (projected.evaluation) evaluation.push(projected.evaluation);
		for (const contract of projected.contracts) {
			assert(!names.has(contract.key) || isDeepStrictEqual(names.get(contract.key), contract));
			names.set(contract.key, contract);
		}
	}
	assert(!names.has(registryRead) && !names.has(probeName));
	const checkEvaluation = async () => {
		if (evaluation.length) {
			const live = await get("secret", evaluation[0]!.key, namespace);
			requireProductionEvaluationLiveSecret(live, evaluation);
		}
	};
	await checkEvaluation();
	const contracts = [...names.values()].sort((a, b) => a.key.localeCompare(b.key, "en"));
	const { policy, binding, role } = releaseSecretAuthorization(contracts, registryRead);
	const generation = createHash("sha256").update(JSON.stringify([policy.spec, binding.spec])).digest("hex");
	policy.spec.validations[0]!.message = denialCode + "_" + generation;

	const owners = [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid }];
	const roleRef = { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name };
	const subjects = [{ kind: "ServiceAccount", namespace: "agent-infra-deployer", name: "production-deployer" }];
	const readGrant = () => get("rolebinding", name, namespace);
	const identifiesGrant = (object: KubeObject | undefined): object is KubeObject =>
		object?.apiVersion === rbac && object.kind === "RoleBinding" && object.metadata?.name === name &&
		object.metadata.namespace === namespace && !object.metadata.deletionTimestamp &&
		isDeepStrictEqual(object.metadata.ownerReferences, owners);
	const preconditions = (object: KubeObject) => {
		assert(identifiesGrant(object));
		const { uid, resourceVersion } = object.metadata!;
		assert(typeof uid === "string" && uid && typeof resourceVersion === "string" && resourceVersion);
		return { uid, resourceVersion };
	};
	const withdraw = (object: KubeObject) => kube(["delete", "--raw",
		"/apis/rbac.authorization.k8s.io/v1/namespaces/" + namespace + "/rolebindings/" + name, "-f", "-"],
		JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: preconditions(object) }));
	const previous = await readGrant();
	unchanged();
	if (previous) await withdraw(previous);

	const authorizations = [policy, binding, role].map(object => {
		const scope = object.kind === "Role" ? namespace : undefined;
		const readback = () => get(object.kind, name, scope);
		const owned = (actual: KubeObject | undefined) =>
			actual?.apiVersion === object.apiVersion && actual.kind === object.kind && actual.metadata?.name === name &&
			actual.metadata.namespace === scope && actual.metadata.labels?.[owner] === name && !actual.metadata.deletionTimestamp;
		const verify = async () => {
			const actual = await readback();
			assert(actual && owned(actual) && ("rules" in object ? isDeepStrictEqual(actual.rules, object.rules) :
				isDeepStrictEqual(actual.spec, object.spec)));
		};
		return {
			verify,
			async apply() {
				const old = await readback();
				assert(!old || owned(old));
				await kube(["apply", "--server-side", "--field-manager=production-release-secrets", "-f", "-"], JSON.stringify(object));
				await verify();
			},
		};
	});
	for (const authorization of authorizations) await authorization.apply();
	await confirmAdmission(io, generation);
	const metadataProjection =
		'{{.metadata.name}}|{{.type}}|{{if .immutable}}true{{else}}false{{end}}|{{index .metadata.labels "app.kubernetes.io/managed-by"}}|{{index .metadata.annotations "meta.helm.sh/release-name"}}|{{index .metadata.annotations "meta.helm.sh/release-namespace"}}';
	for (const contract of contracts) {
		const actual = await kube(["-n", namespace, "get", "secret", contract.key,
			"--ignore-not-found", "-o", "go-template=" + metadataProjection]);
		assert(!actual || [namespace, history].some(owner => actual ===
			[contract.key, contract.type, String(contract.immutable), "Helm", release, owner].join("|")));
	}
	const stable = async () => {
		await checkNamespaces();
		assert(isDeepStrictEqual(await revisions(), inventory));
		unchanged();
		for (const authorization of authorizations) await authorization.verify();
	};
	await stable();
	const attempt = randomUUID();
	const grant = {
		apiVersion: rbac, kind: "RoleBinding",
		metadata: { name, namespace, ownerReferences: owners, annotations: { [attemptKey]: attempt } },
		roleRef, subjects,
	};
	const matchesAttempt = (object: KubeObject | undefined): object is KubeObject =>
		identifiesGrant(object) && object.metadata?.annotations?.[attemptKey] === attempt &&
		isDeepStrictEqual(object.roleRef, roleRef) && isDeepStrictEqual(object.subjects, subjects);
	let created: KubeObject | undefined;
	try {
		const response: KubeObject = JSON.parse(await kube(["create", "-f", "-", "-o", "json"], JSON.stringify(grant)));
		assert(matchesAttempt(response));
		preconditions(response);
		created = response;
		await stable();
	} catch (cause) {
		// Never repeat an unknown write. Read the exact name and retract only this attempt.
		const observed = created ?? await readGrant();
		if (matchesAttempt(observed)) await withdraw(observed);
		throw cause;
	}
	return { namespace, release, chartSecrets: contracts.map(({ key, keep }) => ({ name: key, keep })), registryRead };
}

export async function installProductionReleaseSecrets(lane: Lane, io: Installer) {
	try {
		return await install(lane, io);
	} catch {
		throw new Error(error);
	}
}
