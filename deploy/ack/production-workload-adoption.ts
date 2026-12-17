import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import {
	ordinaryManifestRevision,
	type OrdinaryManifestArchive,
} from "./ordinary-manifest-revision.ts";
import { parseProductionEnvironmentValues, type prepareProductionEvaluationInstallation } from "./production-evaluation-input.ts";

const release = "agent-infra";
const dedicatedHistory = "agent-infra-helm-history";
const worker = "agent-infra-worker";
const installation = "agent-infra.agora.io/ordinary-readback-installation";
const namespaceKey = "AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID";
const sourceKey = "AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA";
const publicationService = "agent-infra-template-publication";
const postgres = "agent-infra-postgres";
const objectStorage = "agent-infra-minio";
// Both production history namespaces use the private rollback command's last-ten window.
const rollbackWindow = 10;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const sha = /^[a-f0-9]{40}$/u;
const workloadKinds = new Set(["Deployment", "StatefulSet", "Pod", "Job"]);

type PreparedInstaller = ReturnType<typeof prepareProductionEvaluationInstallation>;
type WorkloadInput = {
	app: string;
	work: string;
	serverVersion: string;
	kubeconfig: string;
	namespaceUid: string;
	installer: { chart: string; requireUnchanged: () => unknown };
};
type Input = WorkloadInput & { installer: Pick<PreparedInstaller, "renderValues"> };
type SelectedInput = WorkloadInput & {
	installer: Pick<PreparedInstaller, "renderSelectedValues">;
	selection: Omit<Parameters<PreparedInstaller["renderSelectedValues"]>[1], "environment">;
};
type Document = {
	kind: string;
	metadata: {
		name: string;
		namespace?: string;
		uid?: string;
		deletionTimestamp?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
	};
	spec?: Record<string, unknown>;
};
type ReleaseValues = {
	bootstrap?: { databaseOnly?: boolean };
	postgres?: { enabled?: boolean };
	skillHub?: { objectStorage?: { enabled?: boolean } };
	ordinaryProductionReadback?: {
		enabled?: boolean;
		namespaceUid?: string;
		directoryTokenSecretName?: string;
	};
	deploymentRelease?: { source?: { repository?: string; sha?: string } };
	automaticTemplatePublication?: {
		enabled?: boolean;
		origin?: string;
		secretRef?: { name?: string; key?: string };
		clusterTLS?: {
			caConfigMapName?: string;
			serverSecretName?: string;
			deployerPort?: boolean;
		};
	};
};
type ReleaseSource = NonNullable<ReleaseValues["deploymentRelease"]>["source"];
type Archive = OrdinaryManifestArchive & { values: ReleaseValues; namespace: string };
type HelmRecord = {
	name: string;
	namespace: string;
	version: number;
	info?: { status: string; description?: string };
	config: ReleaseValues;
	manifest: string;
	hooks?: { manifest: string }[];
};

const unavailable = () => new Error("DEPLOY_PRODUCTION_WORKLOAD_ADOPTION_UNPROVEN");
function json<T>(text: string): T {
	try {
		return JSON.parse(text);
	} catch {
		throw unavailable();
	}
}

function command(binary: string, args: readonly string[], input?: string) {
	const result = spawnSync(binary, args, {
		input,
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 128 * 1024 * 1024,
		env: { ...process.env, HELM_DRIVER: "secret" },
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	if (result.status !== 0 || result.error) throw unavailable();
	return result.stdout.trimEnd();
}

function documents(manifest: string): Document[] {
	return parseAllDocuments(manifest, { logLevel: "silent" }).flatMap((item) => {
		if (item.errors.length) throw unavailable();
		const document: Document | null = item.toJS();
		return document?.kind ? [document] : [];
	});
}

function named(objects: Document[], kind: string, name: string, archiveNamespace?: string) {
	const matches = objects.filter(
		(entry) => entry.kind === kind && entry.metadata?.name === name,
	);
	const [entry] = matches;
	if (!entry || matches.length !== 1) throw unavailable();
	const namespace = entry.metadata.namespace;
	if ((namespace === undefined ? archiveNamespace : namespace) !== release)
		throw unavailable();
	return entry;
}

function helmOwnership(document: Document, history: string) {
	const meta = document.metadata;
	if (!uuid.test(meta.uid ?? "") || meta.deletionTimestamp ||
		meta.labels?.["app.kubernetes.io/managed-by"] !== "Helm" ||
		meta.annotations?.["meta.helm.sh/release-name"] !== release ||
		![release, history].includes(meta.annotations?.["meta.helm.sh/release-namespace"] ?? ""))
		throw unavailable();
	return meta;
}

export function productionWorkloadRenderFlags(ordinary: boolean) {
	return [
		"--set-string", `workloadNamespace=${release}`,
		// Pending renders omit model receipts. Ordinary readback still needs the publication TLS service.
		"--set-json", ordinary
			? "automaticTemplatePublication.publicationIds={}"
			: 'automaticTemplatePublication={"enabled":false}',
		"--set-json", "publicationAdminIngress=null",
	];
}

function candidateLayers(input: WorkloadInput) {
	if (!isAbsolute(input.work)) throw unavailable();
	const files = ["values-prod.yaml", "values-generic-chart-prod.yaml"].map(
		(name) => join(input.app, name),
	);
	const sourceLayers = files.map((path) => readFileSync(path));
	const requireLayersUnchanged = () => {
		if (files.some((path, index) => !readFileSync(path).equals(sourceLayers[index]!)))
			throw unavailable();
	};
	return { files, sourceLayers, requireLayersUnchanged };
}

function renderCandidate(input: WorkloadInput, values: string, layers: ReturnType<typeof candidateLayers>) {
	const { installer, serverVersion, namespaceUid } = input;
	const { files, sourceLayers, requireLayersUnchanged } = layers;
	const generated = json<ReleaseValues>(values);
	let environment: ReleaseValues[];
	try {
		environment = sourceLayers.map((source) => parseProductionEnvironmentValues(source.toString("utf8")) ?? {});
	} catch {
		throw unavailable();
	}
	let ordinary = false;
	let directoryTokenSecretName: string | undefined;
	for (const { ordinaryProductionReadback: layer } of [
		...environment,
		generated,
	] as ReleaseValues[]) {
		if (layer === undefined) continue;
		if (layer === null) {
			ordinary = false;
			directoryTokenSecretName = undefined;
			continue;
		}
		if (typeof layer !== "object" || Array.isArray(layer)) throw unavailable();
		if (layer.enabled !== undefined) {
			if (typeof layer.enabled !== "boolean") throw unavailable();
			ordinary = layer.enabled;
		}
		if (layer.directoryTokenSecretName !== undefined) {
			directoryTokenSecretName = typeof layer.directoryTokenSecretName === "string" ?
				layer.directoryTokenSecretName : undefined;
		}
	}
	const args = [...files.flatMap((path) => ["-f", path]), "-f", "-", ...productionWorkloadRenderFlags(ordinary)];
	const manifest = command("helm", [
		"template", release, installer.chart, "-n", dedicatedHistory,
		"--kube-version", serverVersion, ...args,
	], values);
	const objects = documents(manifest);
	const candidateWorker = named(objects, "Deployment", worker);
	if (ordinary) {
		if (!directoryTokenSecretName) throw unavailable();
		validateWorkerAnnotation(candidateWorker, namespaceUid, generated.deploymentRelease?.source, 1);
		publicationPorts(objects);
	}
	const requireUnchanged = () => {
		installer.requireUnchanged();
		requireLayersUnchanged();
	};
	requireUnchanged();
	return { objects, ordinary, directoryTokenSecretName, values, args, generated, requireUnchanged };
}

function legacyCandidate(input: Input) {
	const layers = candidateLayers(input);
	return renderCandidate(input, input.installer.renderValues(input.app, ["--preflight-pending"]), layers);
}

async function selectedCandidate({ installer, selection, ...request }: SelectedInput) {
	// Pin the chart, commands and environment before waiting for the selected values.
	const input: WorkloadInput = {
		...request,
		installer: { chart: installer.chart, requireUnchanged: installer.requireUnchanged.bind(installer) },
	};
	const layers = candidateLayers(input);
	const { publishedPrefix, legacyRegistry } = selection;
	const { json: values } = await installer.renderSelectedValues(input.app,
		{ publishedPrefix, ...(legacyRegistry && { legacyRegistry: { ...legacyRegistry } }), environment: "prod" },
		{ pending: true });
	layers.requireLayersUnchanged();
	return { input, candidate: renderCandidate(input, values, layers) };
}

/** Shared by workload and cache installers after the existing installer source check. */
export function renderProductionWorkloadCandidate(input: Input) {
	const { objects, requireUnchanged } = legacyCandidate(input);
	return { objects, requireUnchanged };
}

/** Render the pending candidate using the installer bound to the selected App. */
export async function renderSelectedProductionWorkloadCandidate(input: SelectedInput) {
	const { candidate: { objects, requireUnchanged } } = await selectedCandidate(input);
	return { objects, requireUnchanged };
}

function validateWorkerAnnotation(
	object: Document,
	namespaceUid: string,
	source: ReleaseSource,
	revision: number,
) {
	const value = object.metadata.annotations?.[installation];
	if (!uuid.test(namespaceUid) || source?.repository !== "AgoraIO-Extensions/agent-infra" ||
		!sha.test(source.sha ?? "") || !value ||
		!isDeepStrictEqual(json(value), { namespaceUid, sourceSha: source.sha, revision }))
		throw unavailable();
	return value;
}

function publicationPorts(objects: Document[]) {
	const service = named(objects, "Service", publicationService);
	const ports = service.spec?.ports;
	if (service.spec?.type !== "ClusterIP" || !Array.isArray(ports) ||
		!isDeepStrictEqual(ports.map((port) => [port.name, port.port, port.targetPort, port.protocol ?? "TCP"]), [
			["https", 443, "publication-tls", "TCP"], ["deploy-https", 4443, "pub-deploy", "TCP"],
		])) throw unavailable();
}

function tlsConfiguration(values: ReleaseValues) {
	const configured = values.automaticTemplatePublication;
	const tls = configured?.clusterTLS;
	const identity = configured?.secretRef;
	if (configured?.enabled !== true || tls?.deployerPort !== true ||
		!configured.origin || !tls.caConfigMapName || !tls.serverSecretName ||
		!identity?.name || !identity.key) throw unavailable();
	return [configured.origin, tls.caConfigMapName, tls.serverSecretName, identity.name, identity.key];
}

export function productionWorkerAnnotationPolicy(values: readonly string[], allowLegacy: boolean) {
	const old = "oldObject.metadata.annotations";
	const next = "object.metadata.annotations";
	const key = JSON.stringify(installation);
	const bindings = [...new Set(values)].sort().map((value) => ({
		value,
		...json<{ namespaceUid: string; sourceSha: string; revision: number }>(value),
	}));
	const namespaceUid = bindings[0]?.namespaceUid;
	if (!namespaceUid || !uuid.test(namespaceUid) || bindings.some((binding) =>
		binding.namespaceUid !== namespaceUid || !sha.test(binding.sourceSha) ||
		!Number.isSafeInteger(binding.revision) || binding.revision < 1
	)) throw unavailable();
	// Keep the exact archive values in a single CEL variable. Only the lookup is repeated for old/new.
	const variable = {
		name: "ordinaryReadbackSources",
		expression: JSON.stringify(Object.fromEntries(bindings.map(({ value, sourceSha }) => [value, sourceSha]))),
	};
	const sources = `variables.${variable.name}`;
	const present = (expression: string) => `(has(${expression}) && ${key} in ${expression})`;
	const allowed = (object: string, expression: string) => {
		const containers = `${object}.spec.template.spec.containers`;
		const value = `${expression}[${key}]`;
		const anEnv = (name: string, value: string) =>
			`c.env.exists(e, e.name == ${JSON.stringify(name)} && has(e.value) && e.value == ${value})`;
		const approved = [
			`${value} in ${sources}`,
			"has(c.env)",
			anEnv(namespaceKey, JSON.stringify(namespaceUid)),
			anEnv(sourceKey, `${sources}[${value}]`),
		].join(" && ");
		const absent = allowLegacy
			? `!has(c.env) || !c.env.exists(e, e.name in ${JSON.stringify([namespaceKey, sourceKey])})`
			: "false";
		return `${containers}.exists(c, c.name == "platform-worker" && (${present(expression)} ? (${approved}) : (${absent})))`;
	};
	const compare = (left: string, right: string) =>
		`(!has(${left}) || ${left}.all(k, k == ${key} || (has(${right}) && k in ${right} && ${left}[k] == ${right}[k])))`;
	const identical = `(has(${old}) == has(${next}) && (!has(${old}) || ${old} == ${next}))`;
	const expression = `(object.metadata.name == "${worker}" && oldObject.metadata.name == "${worker}" && object.metadata.namespace == "${release}" && oldObject.metadata.namespace == "${release}" ? (${allowed("oldObject", old)} && ${allowed("object", next)} && ${compare(old, next)} && ${compare(next, old)}) : ${identical})`;
	return { expression, variable };
}

export function prepareProductionWorkloadAdoption(input: Input) {
	return prepareWorkloadAdoption(input, legacyCandidate(input));
}

/** Use the same selected pending render for admission and its Helm dry run. */
export async function prepareSelectedProductionWorkloadAdoption(input: SelectedInput) {
	const selected = await selectedCandidate(input);
	return prepareWorkloadAdoption(selected.input, selected.candidate);
}

function prepareWorkloadAdoption(input: WorkloadInput, candidate: ReturnType<typeof renderCandidate>) {
	if (!candidate.ordinary)
		return {
			objects: candidate.objects.filter((entry) => workloadKinds.has(entry.kind)),
			workerAnnotationExpression: undefined,
			workerAnnotationVariable: undefined,
			requireUnchanged: candidate.requireUnchanged,
		};

	const { app, installer, kubeconfig, namespaceUid } = input;
	const lanePath = join(app, "environments/prod/lane.json");
	const laneSource = readFileSync(lanePath, "utf8");
	const lane = json<{ release: string; namespace: string; helmHistoryNamespace?: string }>(laneSource);
	const history = process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE ?? lane.helmHistoryNamespace ?? lane.namespace;
	if (lane.release !== release || lane.namespace !== release ||
		![release, dedicatedHistory].includes(history) || !isAbsolute(kubeconfig))
		throw unavailable();
	const helm = (...args: string[]) => command("helm", [
		"--kubeconfig", kubeconfig, "-n", history, ...args,
	]);
	const kubectl = (...args: string[]) => command("kubectl", [
		"--kubeconfig", kubeconfig, "--request-timeout=30s", ...args,
	]);
	function rows() {
		const rows: Array<{ revision: number; status: string }> = json(helm("history", release, "--max", "256", "-o", "json"));
		if (!Array.isArray(rows) || rows.length === 0 || rows.length >= 256 ||
			rows.filter((row) => row.status === "deployed").length !== 1 ||
			rows.some((row) => !Number.isSafeInteger(row.revision) || row.revision < 1 ||
				!["deployed", "superseded", "failed"].includes(row.status)) ||
			new Set(rows.map((row) => row.revision)).size !== rows.length) throw unavailable();
		return rows.map(({ revision, status }) => ({ revision, status })).sort((a, b) => a.revision - b.revision);
	}
	function installationState() {
		const namespace = json<Document>(kubectl("get", "namespace", release, "-o", "json"));
		if (namespace.metadata?.name !== release || namespace.metadata.uid !== namespaceUid || !uuid.test(namespaceUid) ||
			namespace.metadata.deletionTimestamp) throw unavailable();
		if (history === dedicatedHistory) {
			const store = json<Document>(kubectl("get", "namespace", history, "-o", "json"));
			if (store.metadata?.name !== history || store.metadata.labels?.["agent-infra.agora.io/role"] !== "production-helm-history" ||
				store.metadata.deletionTimestamp) throw unavailable();
		}
		const deployed: Document = json(kubectl("-n", release, "get", "deployment", worker, "-o", "json"));
		const meta = helmOwnership(named([deployed], "Deployment", worker), history);
		const service = json<Document>(kubectl("-n", release, "get", "service", publicationService, "-o", "json"));
		const serviceMeta = helmOwnership(service, history);
		publicationPorts([service]);
		return {
			uid: meta.uid,
			owner: meta.annotations?.["meta.helm.sh/release-namespace"],
			ordinary: meta.annotations?.[installation],
			serviceUid: serviceMeta.uid,
			serviceOwner: serviceMeta.annotations?.["meta.helm.sh/release-namespace"],
		};
	}
	const installed = installationState();
	const historyRows = rows();
	const activeRevision = historyRows.find(({ status }) => status === "deployed")?.revision;
	function readArchives() {
		const result = new Map<number, Archive>();
		for (const { revision, status } of historyRows) {
			if (status === "failed") continue;
			const record = json<HelmRecord>(
				helm("status", release, "--revision", String(revision), "-o", "json"),
			);
			if (record.name !== release || record.namespace !== history ||
				record.version !== revision || record.info?.status !== status ||
				typeof record.manifest !== "string" || !record.config)
				throw unavailable();
			result.set(revision, {
				version: revision, info: record.info, manifest: record.manifest,
				values: record.config, namespace: record.namespace,
			});
		}
		return result;
	}
	const archives = readArchives();
	const active = activeRevision === undefined ? undefined : archives.get(activeRevision);
	if (!active) throw unavailable();
	const rollbackRevisions = new Set(historyRows.slice(-rollbackWindow).map(({ revision }) => revision));
	const revision = (historyRows.at(-1)?.revision ?? 0) + 1;
	const dryRun = json<HelmRecord>(command("helm", [
		"--kubeconfig", kubeconfig, "-n", history, "upgrade", release, installer.chart,
		"--dry-run=server", "--hide-secret", "--reset-values", "-o", "json", ...candidate.args,
	], candidate.values));
	const currentReadback = active.values.ordinaryProductionReadback;
	if (dryRun.name !== release || dryRun.namespace !== history || dryRun.version !== revision ||
		dryRun.info?.status !== "pending-upgrade" ||
		dryRun.config?.ordinaryProductionReadback?.enabled !== true ||
		dryRun.config.ordinaryProductionReadback.namespaceUid !== namespaceUid ||
		dryRun.config.ordinaryProductionReadback.directoryTokenSecretName !== candidate.directoryTokenSecretName ||
		(currentReadback?.enabled === true &&
			currentReadback.directoryTokenSecretName !== candidate.directoryTokenSecretName) ||
		!isDeepStrictEqual(dryRun.config.deploymentRelease?.source, candidate.generated.deploymentRelease?.source) ||
		!isDeepStrictEqual(tlsConfiguration(dryRun.config), tlsConfiguration(active.values)))
		throw unavailable();
	const rendered = documents(dryRun.manifest);
	const renderedWorker = named(rendered, "Deployment", worker);
	const next = validateWorkerAnnotation(renderedWorker, namespaceUid, candidate.generated.deploymentRelease?.source, revision);
	const approved = [next];
	let allowLegacy = false;
	for (const archive of archives.values()) {
		const objects = documents(archive.manifest);
		if (archive.values.bootstrap?.databaseOnly === true) {
			// The initial database-only Helm install has no Worker or eligible Worker rollback state.
			if (archive.version !== 1 || archive === active || archive.values.postgres?.enabled !== true)
				throw unavailable();
			const database = named(objects, "StatefulSet", postgres, archive.namespace);
			named(objects, "Service", postgres, archive.namespace);
			const storage = archive.values.skillHub?.objectStorage?.enabled === true
				? named(objects, "Deployment", objectStorage, archive.namespace) : undefined;
			if (storage) {
				named(objects, "Service", objectStorage, archive.namespace);
				named(objects, "PersistentVolumeClaim", objectStorage, archive.namespace);
			}
			if (objects.some((entry) => workloadKinds.has(entry.kind) && entry !== database && entry !== storage))
				throw unavailable();
			continue;
		}
		const implementation = named(objects, "Deployment", worker, archive.namespace);
		const stored = implementation.metadata.annotations?.[installation];
		const eligible = archive === active || rollbackRevisions.has(archive.version);
		if (archive.values?.ordinaryProductionReadback?.enabled === true) {
			const contentRevision = ordinaryManifestRevision(archive, (previous) => archives.get(previous));
			const value = validateWorkerAnnotation(implementation, namespaceUid, archive.values.deploymentRelease?.source, contentRevision);
			if (eligible) approved.push(value);
		} else {
			if (stored !== undefined) throw unavailable();
			if (eligible) allowLegacy = true;
		}
		if (archive === active && stored !== installed.ordinary) throw unavailable();
	}
	const requireUnchanged = () => {
		candidate.requireUnchanged();
		if (readFileSync(lanePath, "utf8") !== laneSource ||
			!isDeepStrictEqual(rows(), historyRows) ||
			!isDeepStrictEqual(installationState(), installed) ||
			!isDeepStrictEqual(readArchives(), archives)) throw unavailable();
	};
	requireUnchanged();
	const hooks = (dryRun.hooks ?? []).flatMap((hook) => documents(hook.manifest));
	const objects = [...rendered, ...hooks].filter((entry) => workloadKinds.has(entry.kind));
	const { expression, variable } = productionWorkerAnnotationPolicy(approved, allowLegacy);
	return { objects, workerAnnotationExpression: expression, workerAnnotationVariable: variable, requireUnchanged };
}
