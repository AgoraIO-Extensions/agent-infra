#!/usr/bin/env node
// Read-only NetworkPolicy enforcement gate (Engineering Spec §10.1, ADR-0049, #4351).
// It never creates probes or writes to the cluster; it only checks approved evidence.
import { networkEvidenceMaxAgeMsV1 as maxEvidenceAgeMs, verifiedMaintenanceAcsSampleV1 } from "../../packages/platform-core/src/maintenance-network-evidence.ts";
import { activeWorkerSpecs, isolatedAckMirrorPrefix } from "./active-codex-trial.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { directWorkerBindings, equivalentWorkerFile, supportedWorkerMountHelper, workerNetworkObservationSources } from "./worker-network-source.ts";
import { fail, instant, namePattern, NetworkPolicyEnforcementError, parseNetworkPolicyEvidence, record, text, uidPattern, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import { fileStorageSecrets, verifyFileStorageSecret } from "./file-storage-secret.ts";
import { agentAdmissionTarget, isAgentAdmissionSlot, ownsAgentAdmission } from "./preview-agent-admission.ts";
import { postgresHbaName, postgresHbaVolume } from "./postgres-hba.ts";
import { privateJson } from "./private-input.ts";
import { configurationMount, validateConfigurationSourceBindings, workerConfigurationSource, workerNetworkFiles } from "./configuration-source-preflight.ts";
import { workerNetworkFields } from "./chart/files/worker-network-fields.mjs";
import {
	agentNetworkPolicyOwnerLabelV1,
	labelsSatisfySelectorV1,
	canonicalJsonValueV1,
	networkPolicyEvidenceSha256V1,
	networkPolicySpecSha256V1,
	networkPolicySpecV1,
	networkPolicyTemplateDigestsV1,
	networkPolicyVariantsV1,
	parseNetworkPolicyDeploymentConfigV1,
	resolveWorkerEffectiveEgressV1,
} from "../../packages/platform-core/src/workload-network-policy.ts";

import {
	acsPodMetadataV1,
	matchesComputeLabelsV1,
	matchesComputePodMetadataV1,
	observedComputeInstanceIdV1,
	validateSessionRuntimePlacementV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";

export { labelsSatisfySelectorV1, matchesComputeLabelsV1, networkPolicySpecSha256V1, NetworkPolicyEnforcementError };

const defaultComputes = { agent: "eci", session: "eci" };
export function probedRuntime(probes) {
	const providers = new Set(probes.map((probe) => probe.destination.compute ?? "eci"));
	return providers.size > 1 ? "mixed" : [...providers][0];
}

export { maxEvidenceAgeMs };
const ownerLabel = agentNetworkPolicyOwnerLabelV1;
// Written by the Worker with the placement it injected (apps/platform-worker agent-workload-placement.ts).
const placementAnnotation = "agent-infra.agora.io/agent-workload-placement";
const placementEnvironment = "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT";
const maintenancePlacementEnvironment = "AGENT_INFRA_MAINTENANCE_PLACEMENT";
const providerToleration = {
	key: "virtual-kubelet.io/provider",
	operator: "Equal",
	value: "alibabacloud",
	effect: "NoSchedule",
};
const blocked = new Set(["timeout", "refused", "reset"]);

const canonical = canonicalJsonValueV1;
const same = (a, b) =>
	JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** The only Agent-level placement the Worker accepts (same as Session ECI admission). */
export function eciPlacementFieldsV1(architecture) {
	return {
		nodeSelector: {
			type: "virtual-kubelet",
			"kubernetes.io/arch": architecture,
		},
		tolerations: [{ ...providerToleration }],
	};
}

// Maintenance view Jobs created by existing Workers have no placement record.
// Their snapshot template selects ECI even when the business Agent selects ACS.
function controllerPlacementRecord(item) {
	const recorded = item.metadata?.annotations?.[placementAnnotation];
	if (recorded !== undefined || item.kind !== "Job") return recorded;
	const labels = item.metadata?.labels;
	const template = item.spec?.template;
	const podLabels = template?.metadata?.labels;
	const agent = labels?.[ownerLabel];
	const directory = "agent-infra.agora.io/maintenance-directory";
	const component = "app.kubernetes.io/component";
	const release = "app.kubernetes.io/instance";
	if (labels?.[component] !== "agent-maintenance-view" ||
		!/^agent-[a-f0-9]{32}$/.test(agent ?? "") || labels[directory] !== agent ||
		!labels[release] || ![component, release, ownerLabel, directory].every((key) => podLabels?.[key] === labels[key]))
		return undefined;
	const snapshotName = /^maint-(?:view-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:check|refs)-[a-f0-9]{40})$/;
	if (!snapshotName.test(item.metadata.name) || !matchesComputeLabelsV1("eci", podLabels) ||
		Object.keys(acsPodMetadataV1("acs").annotations).some((key) => Object.hasOwn(template.metadata.annotations ?? {}, key)))
		return undefined;
	const containers = template.spec?.containers;
	const snapshot = containers?.[0];
	if (containers?.length !== 1 || snapshot?.name !== "snapshot" ||
		snapshot.command?.[0] !== "node" || snapshot.command?.[1] !== "/app/dist/maintenance-view.mjs")
		return undefined;
	if (item.metadata.name.startsWith("maint-refs-")) {
		const [, , project, sandbox, digest, flag] = snapshot.command;
		if (snapshot.command.length !== 6 || !/^--(?:claude|codex|opencode|pi)-native$/.test(project) ||
			!uidPattern.test(sandbox) || !/^[a-f0-9]{64}$/.test(digest) || flag !== "--skill-references")
			return undefined;
	}
	return template.spec?.nodeSelector?.["kubernetes.io/arch"];
}

/** Same rule as the Worker: a controller is judged by the placement recorded on it. */
function templateShape(item) {
	const spec = item.spec?.template?.spec;
	const record = controllerPlacementRecord(item);
	if (
		spec?.affinity !== undefined ||
		spec?.runtimeClassName !== undefined ||
		spec?.nodeName !== undefined
	)
		return { shape: "foreign" };
	const selector = spec?.nodeSelector ?? {};
	const tolerations = spec?.tolerations ?? [];
	if (record === undefined)
		return {
			shape:
				Object.keys(selector).length === 0 && tolerations.length === 0
					? "unplaced"
					: "foreign",
		};
	const compute = record === "acs:amd64" ? "acs" : "eci";
	const architecture = compute === "acs" ? "amd64" : record;
	if (!["amd64", "arm64"].includes(architecture)) return { shape: "foreign" };
	const metadata = item.spec?.template?.metadata;
	if (!matchesComputePodMetadataV1(compute, metadata)) return { shape: "foreign" };
	const fields = eciPlacementFieldsV1(architecture);
	return same(selector, fields.nodeSelector) &&
		same(tolerations, fields.tolerations)
		? { shape: "placed", architecture, compute }
		: { shape: "foreign" };
}

function tolerated(taint, tolerations) {
	return tolerations.some(
		(entry) =>
			entry.key === taint.key &&
			(entry.operator === "Exists" || entry.value === taint.value) &&
			(entry.effect === undefined || entry.effect === taint.effect),
	);
}

/** Nodes the Worker's Agent-level placement can land on (the probes' scope). */
export function eciCandidateNodesV1(nodes, architecture) {
	const fields = eciPlacementFieldsV1(architecture);
	return nodes.filter((node) => {
		const labels = node.metadata?.labels ?? {};
		return (
			Object.entries(fields.nodeSelector).every(
				([key, value]) => labels[key] === value,
			) &&
			(node.spec?.taints ?? [])
				.filter(
					(taint) =>
						taint.effect === "NoSchedule" || taint.effect === "NoExecute",
				)
				.every((taint) => tolerated(taint, fields.tolerations))
		);
	});
}

function renderedDocuments(renderedManifest) {
	if (typeof renderedManifest !== "string" || !renderedManifest)
		fail("RENDERED_MANIFEST_REQUIRED");
	try {
		return parseAllDocuments(renderedManifest)
			.map((document) => {
				if (document.errors.length) throw new Error();
				return document.toJS();
			})
			.filter(Boolean);
	} catch {
		fail("RENDERED_MANIFEST_INVALID");
	}
}

/** Read only the deployment-owned values that the named Worker receives. */
function workerComputePlacementV1(spec) {
	const containers = spec?.containers?.filter((entry) => entry.name === "platform-worker");
	if (containers?.length !== 1) fail("WORKER_PLACEMENT_INVALID");
	const container = containers[0];
	if (importsEnvironment(container, [placementEnvironment, maintenancePlacementEnvironment, "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT"]))
		fail("ACS_WORKER_PLACEMENT_UNPROVEN");
	const placement = workerAgentPlacement(container, placementEnvironment);
	const configuredMaintenance = workerAgentPlacement(container, maintenancePlacementEnvironment);
	if (configuredMaintenance && configuredMaintenance.architecture !== placement?.architecture)
		fail("WORKER_PLACEMENT_INVALID");
	return {
		placement,
		maintenancePlacement: configuredMaintenance ?? placement,
		sessionPlacement: workerSessionPlacement(container),
	};
}

function workerAgentPlacement(container, key) {
	const env = (container.env ?? []).filter((entry) => entry.name === key);
	let placement;
	if (env.length) {
		if (
			env.length !== 1 ||
			typeof env[0].value !== "string" ||
			env[0].valueFrom !== undefined
		)
			fail("WORKER_PLACEMENT_INVALID");
		try {
			placement = JSON.parse(env[0].value);
		} catch {
			fail("WORKER_PLACEMENT_INVALID");
		}
		record(
			placement,
			[
				"architecture",
				"legacyUnplaced",
				...(placement.compute === undefined ? [] : ["compute"]),
			],
			"WORKER_PLACEMENT_INVALID",
		);
		if (
			!["amd64", "arm64"].includes(placement.architecture) ||
			(placement.compute !== undefined &&
				!["eci", "acs"].includes(placement.compute)) ||
			(placement.compute === "acs" && placement.architecture !== "amd64") ||
			!["retain-until-lifecycle", "reject"].includes(placement.legacyUnplaced)
		)
			fail("WORKER_PLACEMENT_INVALID");
	}
	return placement;
}

function workerSessionPlacement(container) {
	const sessionEnv = (container?.env ?? []).filter(entry => entry.name === "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT");
	if (sessionEnv.length > 1) fail("SESSION_PLACEMENT_UNPROVEN");
	let sessionPlacement;
	if (sessionEnv.length) {
		try {
			if (typeof sessionEnv[0].value !== "string" || sessionEnv[0].valueFrom)
				throw new Error();
			sessionPlacement = JSON.parse(sessionEnv[0].value);
			validateSessionRuntimePlacementV1(sessionPlacement);
			if (!sessionPlacement) throw new Error();
		} catch {
			fail("SESSION_PLACEMENT_UNPROVEN");
		}
	}
	return sessionPlacement;
}

/** ACS supports new standard Codex SDK workloads only. Legacy deployments still qualify all templates. */
export function renderedCodexAcsPlacementV1(renderedManifest, namespace) {
	const documents = renderedDocuments(renderedManifest);
	const workers = documents.filter((item) =>
		item.kind === "Deployment" && item.metadata?.name === "agent-infra-worker");
	if (workers.length !== 1) fail("RENDERED_MANIFEST_INVALID");
	const compute = codexAcsPlacementV1(workers[0], namespace);
	if (compute) {
		if (assertSessionEciAdmissionRenderedV1(documents, namespace, compute.session) !== "amd64") fail("SESSION_PLACEMENT_UNPROVEN");
		const name = namespace + "-agent-workload-eci";
		for (const kind of ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"])
			if (documents.filter(d => d.kind === kind && d.metadata?.name === name).length !== 1) fail("WORKER_PLACEMENT_INVALID");
	}
	return compute;
}

export function codexAcsPlacementV1(worker, namespace) {
	const { placement, sessionPlacement } = workerComputePlacementV1(worker.spec?.template?.spec);
	if (placement?.compute !== "acs" && !sessionPlacement) return undefined;
	if (!placement || placement.architecture !== "amd64" || (worker.metadata.namespace && worker.metadata.namespace !== namespace))
		fail("WORKER_PLACEMENT_INVALID");
	return { agent: placement?.compute ?? "eci", session: sessionPlacement?.compute ?? "eci" };
}

/** A single Agent measurement must cover every Worker that can consume the result. */
export function singleAgentSessionComputeV1(specs) {
	const observed = specs.map(workerComputePlacementV1);
	const acs = observed.find(({ placement, sessionPlacement }) => placement?.compute === "acs" || sessionPlacement);
	if (!acs) return undefined;
	const session = acs.sessionPlacement?.compute ?? "eci";
	for (const { placement, sessionPlacement } of observed) {
		if (placement?.architecture !== "amd64" || (sessionPlacement && sessionPlacement.architecture !== "amd64"))
			fail("ACS_WORKER_PLACEMENT_UNPROVEN");
		if ((sessionPlacement?.compute ?? "eci") !== session) fail("RUNTIME_INPUT_COMPUTE_DRIFT");
	}
	return session;
}

// Ordinary releases enforce this set on CREATE, including re-creation from a
// persisted allocation whose Session Pod no longer exists.
export function admittedSessionComputes(documents, namespace) {
	const name = `${namespace}-session-network-compute`;
	const one = (kind) => {
		const found = documents.filter((doc) => doc.kind === kind && doc.metadata?.name === name);
		return found.length === 1 ? found[0].spec : undefined;
	};
	const policy = one("ValidatingAdmissionPolicy");
	const binding = one("ValidatingAdmissionPolicyBinding");
	const scope = {
		namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
		objectSelector: { matchExpressions: [{ key: "agent-infra.agora.io/sandbox-id", operator: "Exists" }] },
	};
	const rules = [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"], scope: "*" }];
	if (!policy && !binding) return undefined;
	// The API server adds these defaults to objects originally installed by Helm.
	const bindingMatch = { matchPolicy: "Equivalent", ...binding?.matchResources };
	const policyMatch = { matchPolicy: "Equivalent", ...policy?.matchConstraints };
	if (Array.isArray(policyMatch.resourceRules))
		policyMatch.resourceRules = policyMatch.resourceRules.map((rule) => ({ scope: "*", ...rule }));
	if (policy?.failurePolicy !== "Fail" || policy.matchConditions?.length || binding?.policyName !== name ||
		!same(binding.validationActions, ["Deny"]) || !same(bindingMatch, { ...scope, matchPolicy: "Equivalent" }) ||
		!same(policyMatch, { ...scope, matchPolicy: "Equivalent", resourceRules: rules }) || policy.validations?.length !== 1)
		fail("SESSION_COMPUTE_ADMISSION_UNPROVEN");
	for (const computes of [["eci"], ["acs"], ["eci", "acs"]]) {
		const expression = '(("alibabacloud.com/acs" in object.metadata.labels && object.metadata.labels["alibabacloud.com/acs"] == "true") ? "acs" : "eci") in ' + JSON.stringify(computes);
		if (policy.validations[0].expression === expression) return computes;
	}
	fail("SESSION_COMPUTE_ADMISSION_UNPROVEN");
}

// Until the admission controller has observed the current policy, either backend may still run.
export function observedSessionComputes(documents, namespace) {
	const admitted = admittedSessionComputes(documents, namespace);
	if (!admitted) return undefined;
	const policy = documents.find(item => item.kind === "ValidatingAdmissionPolicy" &&
		item.metadata?.name === namespace + "-session-network-compute");
	return policy?.metadata?.generation && policy.status?.observedGeneration === policy.metadata.generation &&
		!policy.status?.typeChecking?.expressionWarnings?.length ? admitted : ["eci", "acs"];
}

function postgresBootstrapPod(statefulSet, hba) {
	const pod = statefulSet.spec.template.spec;
	const [pg] = pod.containers;
	const data = { name: "data", mountPath: "/var/lib/postgresql/data" };
	const mounts = [data];
	const volumes = [];
	const args = [];
	const configured = pod.volumes ?? [];
	if (!Array.isArray(configured)) return false;

	const initialization = configured.find((volume) => volume.name === "initialization");
	if (initialization) {
		const secretName = initialization.secret?.secretName;
		if (typeof secretName !== "string" || !namePattern.test(secretName)) return false;
		volumes.push({ name: "initialization", secret: { secretName, items: [{ key: "01-roles.sql", path: "01-roles.sql" }] } });
		mounts.push({ name: "initialization", mountPath: "/docker-entrypoint-initdb.d", readOnly: true });
	}

	const tls = configured.find((volume) => volume.name === "postgres-tls");
	if (tls) {
		const secretName = tls.secret?.secretName;
		if (typeof secretName !== "string" || !namePattern.test(secretName) || pod.securityContext?.fsGroup !== 999) return false;
		const path = "/var/run/agent-infra/postgres-tls";
		volumes.push({ name: "postgres-tls", secret: { secretName, defaultMode: 0o640, items: [
			{ key: "tls.crt", path: "tls.crt" },
			{ key: "tls.key", path: "tls.key" },
		] } });
		mounts.push({ name: "postgres-tls", mountPath: path, readOnly: true });
		args.push("-c", "ssl=on", "-c", `ssl_cert_file=${path}/tls.crt`, "-c", `ssl_key_file=${path}/tls.key`);
	}

	if (hba) {
		if (!tls || !postgresHbaVolume(hba, statefulSet)) return false;
		const path = "/var/run/agent-infra/postgres-hba";
		volumes.push({ name: "postgres-hba", configMap: { name: postgresHbaName } });
		mounts.push({ name: "postgres-hba", mountPath: path, readOnly: true });
		args.push("-c", `hba_file=${path}/pg_hba.conf`);
	}

	const init = pod.initContainers ?? [];
	if (!Array.isArray(init) || init.length > 1) return false;
	if (init.length === 1 && !same(init[0], {
		name: "dashboard-tls-key-mode",
		image: pg.image,
		imagePullPolicy: "IfNotPresent",
		securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
		command: ["/bin/sh", "-ec"],
		env: [{ name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" }],
		args: ['key="$PGDATA/dashboard-tls/server.key"\nif [ -f "$key" ]; then chmod 0600 "$key"; fi\n'],
		resources: { requests: { cpu: "5m", memory: "8Mi" }, limits: { cpu: "100m", memory: "32Mi" } },
		volumeMounts: [data],
	})) return false;
	return !pg.command && same(pg.args ?? [], args) && same(pg.volumeMounts, mounts) && same(configured, volumes);
}

function databaseBootstrapSecret(secret) {
	const { metadata, type, data } = secret;
	return !Object.hasOwn(secret, "stringData") && namePattern.test(metadata?.name ?? "") &&
		["Opaque", "kubernetes.io/tls", "kubernetes.io/dockerconfigjson"].includes(type) &&
		data && typeof data === "object" && !Array.isArray(data) &&
		Object.keys(data).length > 0 && Object.entries(data).every(([key, value]) =>
			/^[-._a-zA-Z0-9]+$/u.test(key) && typeof value === "string" && /^[A-Za-z0-9+/]*={0,2}$/u.test(value));
}

// The first Helm revision contains PostgreSQL, bootstrap Secrets and, when
// enabled, the chart's Skill object storage. Helm stores hooks separately.
function databaseBootstrap(documents) {
	const postgres = "agent-infra-postgres";
	const pgLabels = { "app.kubernetes.io/name": postgres };
	const component = "app.kubernetes.io/component";
	const byId = new Map(documents.map(doc => [doc.kind + "/" + doc.metadata?.name, doc]));
	if (byId.size !== documents.length) return false;
	const service = byId.get("Service/" + postgres);
	const stateful = byId.get("StatefulSet/" + postgres);
	const hba = byId.get("ConfigMap/" + postgresHbaName);
	const template = stateful?.spec?.template;
	const pod = template?.spec;
	const pg = pod?.containers?.[0];
	if (service?.apiVersion !== "v1" || service.spec?.clusterIP !== "None" ||
		!same(service.spec.selector, pgLabels) || !same(service.spec.ports, [{name: "postgres", port: 5432, targetPort: "postgres"}]) ||
		stateful?.apiVersion !== "apps/v1" || stateful.spec?.serviceName !== postgres ||
		!same(stateful.spec.selector, {matchLabels: pgLabels}) || !same(stateful.spec.template?.metadata?.labels, pgLabels) ||
		pod?.automountServiceAccountToken !== false || pod.containers?.length !== 1 || pg?.name !== "postgres" ||
		pg.readinessProbe?.exec?.command?.[0] !== "pg_isready" ||
		!stateful.spec.volumeClaimTemplates?.some(claim => claim.metadata?.name === "data") ||
		!postgresBootstrapPod(stateful, hba)) return false;
	const minio = "agent-infra-minio";
	const storage = byId.get("Deployment/" + minio);
	const hasStorage = !!storage && byId.has("Service/" + minio) && byId.has("PersistentVolumeClaim/" + minio);
	return documents.every(doc => {
		if (doc === service || doc === stateful || doc === hba) return true;
		const labels = doc.metadata?.labels;
		if (labels?.["app.kubernetes.io/name"] !== "agent-infra" || labels["app.kubernetes.io/managed-by"] !== "Helm") return false;
		if (doc.apiVersion === "v1" && doc.kind === "Secret") return databaseBootstrapSecret(doc);
		if (doc.apiVersion === "v1" && doc.kind === "ResourceQuota" && doc.metadata.name === "agent-infra-ack-quota") return true;
		if (!hasStorage || labels[component] !== "skill-object-storage") return false;
		if (doc.apiVersion === "v1" && ["Service", "PersistentVolumeClaim"].includes(doc.kind)) return doc.metadata.name === minio;
		const template = doc.spec?.template;
		const containers = template?.spec?.containers;
		if (containers?.length !== 1 || template.spec.automountServiceAccountToken !== false || template.spec.initContainers?.length)
			return false;
		if (doc === storage) return doc.apiVersion === "apps/v1" && template.metadata?.labels?.[component] === "skill-object-storage" &&
			containers[0].name === "minio" && same(containers[0].command, ["/usr/bin/minio"]);
		return doc.apiVersion === "batch/v1" && doc.kind === "Job" && doc.metadata.name === minio + "-bucket" &&
			doc.metadata.annotations?.["helm.sh/hook"] === "post-install,post-upgrade" &&
			template.metadata?.labels?.[component] === "skill-object-storage-init" && containers[0].name === "bucket";
	});
}

function rolloutFileStorageSecrets(documents, namespace, recovery) {
	try {
		return fileStorageSecrets(documents, namespace, recovery ? [recovery] : []);
	} catch (error) {
		fail(error?.message === "FILE_STORAGE_CREDENTIALS_ALIAS"
			? "FILE_STORAGE_CREDENTIALS_ALIAS"
			: "FILE_STORAGE_CREDENTIALS_INVALID");
	}
}

function verifyRolloutFileStorage(target, recovery, namespace, kubectl) {
	const references = rolloutFileStorageSecrets(target.documents, namespace, recovery?.documents);
	for (const name of new Set(references.map(reference => reference.name))) {
		try {
			verifyFileStorageSecret(name, namespace, kubectl);
		} catch {
			fail("FILE_STORAGE_CREDENTIALS_UNAVAILABLE");
		}
	}
}

function renderedWorkers(renderedManifest, namespace, rollout = false) {
	const documents = renderedDocuments(renderedManifest);
	const p3 = platformPreviewSlot(namespace) === "p3";
	const workers = documents.filter(
		(item) =>
			item.kind === "Deployment" &&
			item.spec?.template?.metadata?.labels?.["app.kubernetes.io/component"] ===
				"platform-worker",
	);
	if (rollout || p3) {
		if (documents.some(doc => doc.metadata?.namespace && doc.metadata.namespace !== namespace))
			fail("RENDERED_MANIFEST_INVALID");
		rolloutFileStorageSecrets(documents, namespace);
		// Helm normally omits metadata.namespace; these cluster-scoped objects
		// carry the release namespace in their names.
		for (const doc of documents) {
			if (!/^(?:Mutating|Validating)AdmissionPolicy(?:Binding)?$/.test(doc.kind)) continue;
			for (const name of [doc.metadata?.name, ...(p3 ? [doc.spec?.policyName] : [])]) {
				const suffix = ["-session-eci", "-agent-workload-eci", "-session-network-compute"].find(end => name?.endsWith(end));
				if (suffix && name !== namespace + suffix) fail("RENDERED_MANIFEST_INVALID");
			}
		}
		if (workers.length && workers[0].metadata?.name !== "agent-infra-worker") fail("RENDERED_MANIFEST_INVALID");
		if (p3 && documents.filter(doc => doc.kind === "Deployment" && doc.metadata?.name === "agent-infra-worker").length !== workers.length)
			fail("RENDERED_MANIFEST_INVALID");
	}
	return { documents, workers };
}

function renderedRolloutTarget(renderedManifest, namespace, rollout = false) {
	const { documents, workers } = renderedWorkers(renderedManifest, namespace, rollout);
	if (rollout && workers.length === 0 && databaseBootstrap(documents)) return { namespace, documents, requiredComputes: [] };
	if (workers.length !== 1) fail("RENDERED_MANIFEST_INVALID");
	const { placement, maintenancePlacement, sessionPlacement } = workerComputePlacementV1(workers[0].spec.template.spec);
	const computes = {
		agent: placement?.compute ?? "eci",
		session: sessionPlacement?.compute ?? "eci",
	};
	return {
		namespace,
		placement,
		maintenancePlacement,
		sessionPlacement,
		computes,
		sessionAdmission: admittedSessionComputes(documents, namespace),
		requiredComputes: workerBackends(workers[0].spec.template.spec, computes, maintenancePlacement),
		deployment: workers[0].metadata?.name,
		worker: workers[0],
		documents,
	};
}

const platformPreviewSlot = (namespace) => /^agent-infra-preview-(p[1-5])$/u.exec(namespace)?.[1];
const previewPlatformNamespace = "agent-infra-preview-p1";

function previewPlatformOwnsAdmission(metadata, slot = "p1") {
	return metadata?.labels?.["app.kubernetes.io/managed-by"] === "agent-infra-preview-installer" &&
		metadata?.annotations?.["meta.helm.sh/release-name"] === undefined &&
		metadata?.annotations?.[`agent-infra.agora.io/${slot}-platform`] === slot;
}

function normalizedAdmissionSpec(object) {
	const spec = structuredClone(object.spec);
	const match = spec.matchConstraints ?? spec.matchResources;
	// The API server defaults these on admissionregistration v1 objects.
	if (match.matchPolicy === "Equivalent") delete match.matchPolicy;
	for (const rule of match.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
	return spec;
}

export function verifyAgentAdmissionSlot(namespace, slot) {
	const target = platformPreviewSlot(namespace);
	if (slot !== undefined && (!isAgentAdmissionSlot(slot) || slot !== target))
		fail("AGENT_ADMISSION_UNPROVEN");
	return target;
}

export function readPlatformAgentAdmissionV1(renderedManifest, namespace, kubectl, externalSlot) {
	const p3 = verifyAgentAdmissionSlot(namespace, externalSlot) === "p3";
	if (namespace !== previewPlatformNamespace && !externalSlot && !p3) return undefined;
	const name = namespace + "-agent-workload-eci";
	const { documents, workers } = renderedWorkers(renderedManifest, namespace);
	// The release must not also install the externally managed pair.
	if (documents.some((doc) =>
		(doc.kind === "ValidatingAdmissionPolicy" && doc.metadata?.name === name) ||
		(doc.kind === "ValidatingAdmissionPolicyBinding" &&
			(doc.metadata?.name === name || doc.spec?.policyName === name))
	)) fail("AGENT_ADMISSION_UNPROVEN");
	if (!externalSlot && workers.length === 0) return undefined;
	if (workers.length !== 1) fail("RENDERED_MANIFEST_INVALID");
	const { placement } = workerComputePlacementV1(workers[0].spec.template.spec);
	if (p3 && placement && !externalSlot) fail("AGENT_ADMISSION_UNPROVEN");
	if (externalSlot && (!placement || (placement.compute ?? "eci") !== "eci")) fail("AGENT_ADMISSION_UNPROVEN");
	if (!placement) return undefined;

	try {
		const target = externalSlot ? agentAdmissionTarget(externalSlot, kubectl, "AGENT_ADMISSION_UNPROVEN") : undefined;
		const identities = [];
		const expected = renderedDocuments(execFileSync("helm", [
			"template", "agent-infra", fileURLToPath(new URL("./chart", import.meta.url)),
			"--namespace", namespace, "--kube-version", "1.36.0",
			"--show-only", "templates/agent-workload-eci.yaml",
			"--set", `agentWorkloadScheduling.enabled=true,agentWorkloadScheduling.manageAdmissionPolicy=true,agentWorkloadScheduling.architecture=${placement.architecture}`,
		], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] }));
		for (const [kind, resource] of [
			["ValidatingAdmissionPolicy", "validatingadmissionpolicies"],
			["ValidatingAdmissionPolicyBinding", "validatingadmissionpolicybindings"],
		]) {
			const desired = expected.find((doc) => doc.kind === kind && doc.metadata?.name === name);
			const live = JSON.parse(kubectl(["get", resource, name, "-o", "json"]));
			const metadata = live?.metadata;
			if (!desired || live?.kind !== kind || live.apiVersion !== desired.apiVersion ||
				metadata?.name !== name || metadata.namespace || metadata.deletionTimestamp ||
				metadata.annotations?.["meta.helm.sh/release-namespace"] !== undefined ||
				!(target ? ownsAgentAdmission(metadata, target) : previewPlatformOwnsAdmission(metadata)) ||
				!same(normalizedAdmissionSpec(desired), normalizedAdmissionSpec(live)))
				fail("AGENT_ADMISSION_UNPROVEN");
			if (p3) {
				if (!uidPattern.test(metadata.uid ?? "")) fail("AGENT_ADMISSION_UNPROVEN");
				identities.push([metadata.uid, metadata.annotations["agent-infra.agora.io/agent-eci-plan"]]);
			}
		}
		return { policy: name, binding: name, architecture: placement.architecture,
			...(p3 && { installationSha256: sha256(JSON.stringify({ target, identities })) }) };
	} catch {
		fail("AGENT_ADMISSION_UNPROVEN");
	}
}

function platformSessionCompute(target) {
	const { namespace, worker, placement, sessionPlacement, requiredComputes, computes } = target;
	if (computes.session === "eci" && !requiredComputes.includes("acs") &&
		(namespace === "agent-infra" || platformPreviewSlot(namespace))) return "eci";

	if (namespace === "agent-infra" && computes.agent === "eci" &&
		sessionPlacement?.compute === "acs" && placement?.architecture === "amd64" &&
		worker.metadata.name === "agent-infra-worker" &&
		(!worker.metadata.namespace || worker.metadata.namespace === namespace)) {
		const container = worker.spec.template.spec.containers.find(item => item.name === "platform-worker");
		const fallbackKey = "AGENT_INFRA_PI_SESSION_ECI_PLACEMENT";
		const fallback = workerAgentPlacement(container, fallbackKey);
		if (fallback?.architecture === sessionPlacement.architecture &&
			(fallback.compute ?? "eci") === "eci" && fallback.legacyUnplaced === "reject" &&
			!importsEnvironment(container, [fallbackKey])) return "acs";
	}
	fail("SESSION_PLACEMENT_UNPROVEN");
}

export function readPlatformSessionAdmissionV1(renderedManifest, namespace, kubectl) {
	const production = namespace === "agent-infra";
	const preview = platformPreviewSlot(namespace);
	if (!production && !preview) return undefined;
	const name = namespace + "-session-eci";
	const documents = renderedDocuments(renderedManifest);
	if (documents.some((doc) =>
		(doc.kind === "MutatingAdmissionPolicy" && doc.metadata?.name === name) ||
		(doc.kind === "MutatingAdmissionPolicyBinding" &&
			(doc.metadata?.name === name || doc.spec?.policyName === name))
	)) return undefined;

	let compute = "eci";
	if (production) {
		const computeName = namespace + "-session-network-compute";
		if (documents.some((doc) => doc.metadata?.name === computeName))
			fail("SESSION_PLACEMENT_UNPROVEN");
		const worker = documents.find((doc) => doc.kind === "Deployment" &&
			doc.spec?.template?.metadata?.labels?.["app.kubernetes.io/component"] === "platform-worker");
		if (!worker) return undefined;
		const target = renderedRolloutTarget(renderedManifest, namespace);
		if (!target.placement) return undefined;
		compute = platformSessionCompute(target);
	}

	const read = (resource, kind, expectedName = name) => {
		const object = JSON.parse(kubectl(["get", resource, expectedName, "-o", "json"]));
		const metadata = object?.metadata;
		const release = metadata?.annotations?.["meta.helm.sh/release-name"];
		const manager = metadata?.labels?.["app.kubernetes.io/managed-by"];
		const owned = production
			? manager === "Helm" && release === "agent-infra" &&
				metadata?.annotations?.["meta.helm.sh/release-namespace"] === "agent-infra"
			: previewPlatformOwnsAdmission(metadata, preview);
		if (object?.kind !== kind || object.apiVersion !== "admissionregistration.k8s.io/v1" ||
			metadata?.name !== expectedName || metadata.namespace || metadata.deletionTimestamp || !owned ||
			(compute === "acs" && !uidPattern.test(metadata.uid ?? "")))
			fail("SESSION_PLACEMENT_UNPROVEN");
		return object;
	};
	try {
		const installed = [
			read("mutatingadmissionpolicies", "MutatingAdmissionPolicy"),
			read("mutatingadmissionpolicybindings", "MutatingAdmissionPolicyBinding"),
		];
		if (production) {
			const computeName = namespace + "-session-network-compute";
			installed.push(
				read("validatingadmissionpolicies", "ValidatingAdmissionPolicy", computeName),
				read("validatingadmissionpolicybindings", "ValidatingAdmissionPolicyBinding", computeName),
			);
		}
		// The protected Worker render chooses the chart's admission variant.
		const expected = renderedDocuments(execFileSync("helm", [
			"template", "agent-infra", fileURLToPath(new URL("./chart", import.meta.url)),
			"--namespace", namespace, "--kube-version", "1.36.0",
			"--show-only", "templates/session-eci-placement.yaml",
			...(production ? ["--show-only", "templates/session-networkpolicy-compute.yaml",
				"--set", "agentWorkloadScheduling.enabled=true"] : []),
			"--set", `sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.manageAdmissionPolicy=true,sessionRuntimeScheduling.architecture=amd64,sessionRuntimeScheduling.compute=${compute}`,
		], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] }));
		if (expected.length !== installed.length || !installed.every((live) => {
			const desired = expected.find((object) =>
				object.kind === live.kind && object.apiVersion === live.apiVersion && object.metadata?.name === live.metadata.name);
			return desired && same(normalizedAdmissionSpec(desired), normalizedAdmissionSpec(live));
		})) fail("SESSION_PLACEMENT_UNPROVEN");
		return installed;
	} catch {
		fail("SESSION_PLACEMENT_UNPROVEN");
	}
}

export function renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission) {
	const target = renderedRolloutTarget(renderedManifest, namespace);
	if (!target.placement) fail("WORKER_PLACEMENT_MISSING");
	let admissionDocuments = target.documents;
	if (platformSessionAdmission) {
		const compute = platformSessionCompute(target);
		admissionDocuments = [...admissionDocuments, ...platformSessionAdmission];
		if (namespace === "agent-infra" && !same(admittedSessionComputes(admissionDocuments, namespace),
			compute === "acs" ? ["eci", "acs"] : ["eci"])) fail("SESSION_PLACEMENT_UNPROVEN");
	}
	const sessionArchitecture = assertSessionEciAdmissionRenderedV1(admissionDocuments, namespace, target.computes.session);
	if (target.sessionPlacement && target.sessionPlacement.architecture !== sessionArchitecture)
		fail("SESSION_PLACEMENT_UNPROVEN");
	return { ...target, sessionArchitecture, sessionAdmission: admittedSessionComputes(admissionDocuments, namespace) };
}

/** The exact Helm recovery revision shared by deployment and its probe plan. */
export function atomicRolloutPeerV1(manifest, namespace, kubectl) {
	if (manifest === undefined) return undefined;
	let peer = renderedRolloutTarget(manifest, namespace, true);
	const platformSessionAdmission = kubectl && namespace === "agent-infra" && peer.placement
		? readPlatformSessionAdmissionV1(manifest, namespace, kubectl)
		: undefined;
	if (platformSessionAdmission)
		peer = renderedWorkloadPlacementV1(manifest, namespace, platformSessionAdmission);
	return { ...peer, platformSessionAdmission, renderedManifestSha256: sha256(manifest) };
}

function workerBackends(spec, computes, maintenancePlacement) {
	const worker = spec.containers.find((container) => container.name === "platform-worker");
	const maintenance = worker.env?.some((entry) =>
		["PLATFORM_MAINTENANCE_IMAGE", "PLATFORM_MAINTENANCE_CONSUMER_IMAGE"].includes(entry.name) &&
		(entry.valueFrom !== undefined || Boolean(entry.value)));
	return [...new Set([...Object.values(computes), ...(maintenance ? [maintenancePlacement?.compute ?? "eci"] : [])])];
}

function liveRolloutWorkerSpecs(writers) {
	if (!Array.isArray(writers)) fail("ACS_WORKER_OBSERVATION_REQUIRED");
	// The candidate Deployment is checked separately. A fully drained Deployment
	// is no longer a writer, while its terminating Pods or ReplicaSets still count.
	return activeWorkerSpecs(writers.filter((item) =>
		item.kind !== "Deployment" || item.spec?.replicas !== 0 || (item.status?.replicas ?? 0) > 0));
}

function hasAcsMetadata(metadata) {
	const annotations = metadata?.annotations ?? {};
	return !matchesComputeLabelsV1("eci", metadata?.labels) ||
		Object.keys(acsPodMetadataV1("acs").annotations).some(key => Object.hasOwn(annotations, key)) ||
		annotations["alibabacloud.com/instance-id"]?.startsWith("acs-");
}

/** Include writers that can still create workloads during an ACS rollout. */
export function acsRolloutBackends(rendered, writers, sessions = [], liveAdmission, controllers = [], atomicPeer) {
	const active = liveRolloutWorkerSpecs(writers);
	if (atomicPeer?.worker) active.push(...liveRolloutWorkerSpecs([atomicPeer.worker]));
	const placements = active.map((spec) => {
		return { spec, ...workerComputePlacementV1(spec) };
	});
	const backends = new Set([...rendered.requiredComputes, ...(rendered.sessionAdmission ?? []),
		...(atomicPeer?.requiredComputes ?? []), ...(atomicPeer?.sessionAdmission ?? [])]);
	// A new or surviving Worker can restore allocations made before the previous writer drained.
	const admissions = [liveAdmission, rendered.sessionAdmission];
	if (atomicPeer) admissions.push(atomicPeer.sessionAdmission);
	const recoveryCanAdmitAcs = admissions.some(allowed => !allowed || allowed.includes("acs"));
	const hasRecoveryWriter = active.length > 0 || (rendered.worker && liveRolloutWorkerSpecs([rendered.worker]).length > 0);
	if (hasRecoveryWriter && recoveryCanAdmitAcs && writers.some(item => {
		if (!["Deployment", "ReplicaSet"].includes(item.kind) || item.spec?.replicas !== 0 || (item.status?.replicas ?? 0) > 0)
			return false;
		const worker = item.spec.template?.spec?.containers?.find(container => container.name === "platform-worker");
		try { return workerSessionPlacement(worker)?.compute === "acs"; } catch { return false; }
	})) backends.add("acs");
	for (const { spec, placement, maintenancePlacement, sessionPlacement } of placements) {
		for (const compute of workerBackends(spec, {
			agent: placement?.compute ?? "eci",
			session: sessionPlacement?.compute ?? "eci",
		}, maintenancePlacement)) backends.add(compute);
	}
	for (const item of controllers) {
		const record = controllerPlacementRecord(item);
		if (record !== undefined && !["amd64", "arm64", "acs:amd64"].includes(record)) fail("FOREIGN_PLACEMENT");
		if (record === "acs:amd64") backends.add("acs");
		if (record === "amd64" || record === "arm64") backends.add("eci");
		if (record !== "acs:amd64" && hasAcsMetadata(item.spec?.template?.metadata)) fail("FOREIGN_PLACEMENT");
	}
	const retained = sessions.map((resource) => {
		if (resource.kind === "Pod" && ["Succeeded", "Failed"].includes(resource.status?.phase)) return undefined;
		const metadata = resource.kind === "Pod" ? resource.metadata : resource.spec?.template?.metadata;
		const labels = metadata?.labels;
		const compute = hasAcsMetadata(metadata) ? "acs" : "eci";
		const marker = labels?.["agent-infra.agora.io/managed"];
		const legacy = marker === undefined && metadata?.annotations?.["agent-infra.agora.io/managed"] === "session-sandbox-v1";
		const proven = matchesComputeLabelsV1(compute, labels) &&
			(marker === "session-sandbox-v1" || (legacy && labels?.["agent-infra.agora.io/sandbox-id"] &&
				(resource.kind === "Pod" ? observedComputeInstanceIdV1(compute, metadata.annotations) :
					resource.spec?.template?.spec?.nodeSelector?.type === "virtual-kubelet")));
		return { compute, proven };
	}).filter(Boolean);
	for (const { compute } of retained) backends.add(compute);
	if (liveAdmission?.includes("acs")) backends.add("acs");
	if (backends.has("acs")) {
		if (placements.some(({ spec }) => importsEnvironment(spec.containers.find(container => container.name === "platform-worker"),
			["PLATFORM_MAINTENANCE_IMAGE", "PLATFORM_MAINTENANCE_CONSUMER_IMAGE"]))) fail("ACS_WORKER_PLACEMENT_UNPROVEN");
		if (retained.some((entry) => !entry.proven)) fail("SESSION_PLACEMENT_UNPROVEN");
		for (const compute of rendered.sessionAdmission ?? ["eci", "acs"]) backends.add(compute);
		// Helm can start the candidate Worker before it replaces the admission
		// policy, even after every previous Worker has drained.
		for (const compute of liveAdmission ?? ["eci", "acs"]) backends.add(compute);
		if (atomicPeer) for (const compute of atomicPeer.sessionAdmission ?? ["eci", "acs"]) backends.add(compute);
	}
	if (backends.has("acs") && placements.some(({ placement, sessionPlacement }) =>
		!placement || placement.architecture !== rendered.placement?.architecture ||
		(sessionPlacement && sessionPlacement.architecture !== rendered.sessionArchitecture)))
		fail("ACS_WORKER_PLACEMENT_UNPROVEN");
	return [...backends];
}

function workerProofFailure(code, stage, error) {
	// A child error can contain command arguments, stdin, and arbitrary output.
	const facts = { stage };
	if (Number.isInteger(error?.status) && error.status >= 0 && error.status <= 255)
		facts.childStatus = error.status;
	if (["SIGTERM", "SIGKILL", "SIGINT", "SIGABRT", "SIGSEGV"].includes(error?.signal))
		facts.childSignal = error.signal;
	if (["ENOENT", "EACCES", "EPERM", "ETIMEDOUT", "ENOBUFS", "EAGAIN"].includes(error?.code))
		facts.childErrorCode = error.code;
	throw new NetworkPolicyEnforcementError(code, facts);
}

// Evaluate the previous release's deployable network renderer when its Worker
// image changes. Only the network projection goes to this local container.
function imageNetworkTemplates(image, projected, environment) {
	const proof = publishedWorkerRelease(image);
	if (!proof) workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "publication-source");
	if (!proof.workerMappingMatches)
		workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-mapping");
	const expected = networkPolicyTemplateDigestsV1(effectiveWorkerNetworkConfig(projected, environment));
	if (proof.rendererMatches) return expected;
	const script = `
		const { networkPolicyTemplateDigestsV1, resolveWorkerEffectiveEgressV1 } = await import("@agent-infra/platform-core");
		const { projected, environment } = JSON.parse((await import("node:fs")).readFileSync(0, "utf8"));
		const { runtimeAuth, nativeMetadataGateway, maintenanceAcsNetworkEvidence: _maintenance, ...base } = projected;
		const { policy } = resolveWorkerEffectiveEgressV1({
			policy: { ...base.egress, ...(runtimeAuth ? { runtimeAuth } : {}) }, nativeMetadataGateway, environment,
		});
		const { runtimeAuth: unused, ...egress } = policy;
		process.stdout.write(JSON.stringify(networkPolicyTemplateDigestsV1({ ...base, egress })));
	`;
	let output;
	try {
		output = execFileSync("docker", ["run", "--rm", "-i", "--network=none", "--read-only",
			"--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=32", "--memory=256m",
			"--platform=linux/amd64", "--workdir=/app", "--user=65532:65532", "--entrypoint=node", image,
			"--input-type=module", "-e", script], { input: JSON.stringify({ projected, environment }),
				encoding: "utf8", timeout: 90_000, maxBuffer: 256 * 1024, stdio: ["pipe", "pipe", "ignore"] });
	} catch (error) {
		workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "renderer", error);
	}
	try {
		if (same(JSON.parse(output), expected)) return expected;
	} catch { /* Never include the untrusted output in diagnostics. */ }
	workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "renderer-output");
}

function workerNetworkSource(spec, candidate) {
	const worker = spec.containers.find((c) => c.name === "platform-worker");
	const imagePattern = /^([a-z0-9][a-z0-9./_:-]*)@sha256:[a-f0-9]{64}$/u;
	const repository = imagePattern.exec(worker.image)?.[1];
	let mount;
	try { mount = configurationMount(spec, "worker"); }
	catch { workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source"); }
	if (!repository || repository !== imagePattern.exec(candidate.image)?.[1] ||
		worker.command?.length || worker.args?.length || mount.directory ||
		!worker.env.some((entry) => entry.name === "PLATFORM_WORKER_DEPLOYMENT_MODULE" && entry.value === "file:///app/dist/deployment.mjs") ||
		worker.volumeMounts?.some((volume) => ["/app", "/app/dist", "/app/dist/deployment.mjs"].includes(volume.mountPath)))
		workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source");
	return { worker, name: mount.name };
}

function checkRolloutWorkerSources(rendered, observed, workerConfigurationSha256, expectedTemplates, namespace, targetMatchesSource, publicationCompanionForImage) {
	const candidate = rendered.worker.spec.template.spec.containers.find((c) => c.name === "platform-worker");
	const checked = new Set();
	for (const item of observed.workers) {
		const [active] = liveRolloutWorkerSpecs([item]);
		if (!active) continue;
		const { worker, name } = workerNetworkSource(active, candidate);
		const source = observed.workerSources?.get(name);
		if (!source ||
			(item.kind === "Pod" && !(Date.parse(item.metadata?.creationTimestamp) >= Date.parse(source.createdAt))))
			workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source");
		const environment = workerNetworkEnvironmentV1(worker, namespace);
		const networkBytes = workerNetworkModule(active, source, "ACS_WORKER_SOURCE_UNPROVEN", publicationCompanionForImage);
		const key = JSON.stringify([worker.image, source.digest, canonical(environment)]);
		if (checked.has(key)) continue;
		checked.add(key);
		if (worker.image === candidate.image && source.digest === workerConfigurationSha256 &&
			same(environment, workerNetworkEnvironmentV1(candidate, namespace))) continue;
		if (!networkBytes) workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source");
		const projected = projectWorkerNetworkInputs(networkBytes, environment, networkBytes !== source.bytes);
		const templates = worker.image === candidate.image && targetMatchesSource
			? networkPolicyTemplateDigestsV1(effectiveWorkerNetworkConfig(projected, environment))
			: imageNetworkTemplates(worker.image, projected, environment);
		if (!same(templates, expectedTemplates)) fail("ACS_WORKER_NETWORK_TEMPLATE_MISMATCH");
	}
}

/** The chart must render the Session ECI admission, not a RuntimeClass branch. */
export function assertSessionEciAdmissionRenderedV1(
	input,
	namespace,
	compute = "eci",
) {
	const documents =
		typeof input === "string" ? renderedDocuments(input) : input;
	const name = `${namespace}-session-eci`;
	const policies = documents.filter(
		(item) =>
			item.kind === "MutatingAdmissionPolicy" && item.metadata?.name === name,
	);
	const bindings = documents.filter(
		(item) =>
			item.kind === "MutatingAdmissionPolicyBinding" &&
			item.spec?.policyName === name,
	);
	const policy = policies[0];
	const expressions = (policy?.spec?.mutations ?? []).map(
		(mutation) => mutation?.jsonPatch?.expression ?? "",
	);
	const scoped = (selector) =>
		selector?.objectSelector?.matchLabels?.["agent-infra.agora.io/managed"] ===
			"session-sandbox-v1" &&
		selector?.namespaceSelector?.matchLabels?.[
			"kubernetes.io/metadata.name"
		] === namespace;
	const currentAdmissionCondition =
		policy?.spec?.matchConditions?.length === 1 &&
		policy.spec.matchConditions[0]?.name === "eci-session" &&
		policy.spec.matchConditions[0]?.expression ===
			'!has(object.metadata.labels) || !("alibabacloud.com/acs" in object.metadata.labels) || object.metadata.labels["alibabacloud.com/acs"] != "true"';
	const admissionCondition =
		compute === "acs"
			? currentAdmissionCondition
			: compute === "eci"
				? policy?.spec?.matchConditions === undefined || currentAdmissionCondition
				: false;
	if (
		policies.length !== 1 ||
		bindings.length !== 1 ||
		policy.spec?.failurePolicy !== "Fail" ||
		!admissionCondition ||
		!scoped(policy.spec?.matchConstraints) ||
		!scoped(bindings[0].spec?.matchResources) ||
		expressions.length !== 1 ||
		!expressions[0].includes(
			'path:"/spec/nodeSelector/type",value:"virtual-kubelet"',
		) ||
		!expressions[0].includes('"key":"virtual-kubelet.io/provider"') ||
		expressions[0].includes('path:"/spec/runtimeClassName"')
	)
		fail("SESSION_PLACEMENT_UNPROVEN");
	const architectures = [
		...expressions[0].matchAll(
			/path:"\/spec\/nodeSelector\/kubernetes\.io~1arch",value:"([a-z0-9]+)"/gu,
		),
	].map((match) => match[1]);
	if (
		architectures.length !== 1 ||
		!["amd64", "arm64"].includes(architectures[0])
	)
		fail("SESSION_PLACEMENT_UNPROVEN");
	if (
		(compute === "acs" && architectures[0] !== "amd64") ||
		expressions[0].includes('path:"/metadata/labels')
	)
		fail("SESSION_PLACEMENT_UNPROVEN");
	return architectures[0];
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
/** SHA-256 of the normalized Worker placement fields (`placement.selectorSha256`). */
export function placementSelectorSha256V1(
	architecture,
	computes = defaultComputes,
) {
	return sha256(
		JSON.stringify(
			canonical({
				...eciPlacementFieldsV1(architecture),
				...(Object.values(computes).includes("acs")
					? { computes, acsMetadata: acsPodMetadataV1("acs") }
					: {}),
			}),
		),
	);
}

// Runs in an isolated child: no network, no child processes, only the copied module readable.
const projectionScript = (file, hasPublication) => `
// Node 24's permission model has no network switch, and the loaded module is
// deployment code: close every network entry point before importing it. Native
// bindings, addons, child processes and workers are already denied by --permission.
const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const refuse = () => { throw new Error("NETWORK_DENIED"); };
const lock = (target, key) => {
	if (target && typeof target[key] === "function")
		Object.defineProperty(target, key, { value: refuse, writable: false, configurable: false });
};
const net = require("node:net");
lock(net.Socket.prototype, "connect");
for (const key of ["listen", "listenFd"]) lock(net.Server.prototype, key);
for (const key of ["connect", "createConnection"]) lock(net, key);
const dgram = require("node:dgram");
for (const key of ["bind", "connect", "send", "constructor"]) lock(dgram.Socket.prototype, key);
// A socket's native handle (_handle) sends without the JS methods above: no socket may be created.
for (const key of ["createSocket", "Socket"]) lock(dgram, key);
for (const name of ["node:dns", "node:dns/promises"]) {
	const dns = require(name);
	for (const key of Object.keys(dns)) lock(dns, key);
	for (const key of Object.getOwnPropertyNames(dns.Resolver?.prototype ?? {})) lock(dns.Resolver.prototype, key);
}
for (const name of ["connect"]) { lock(require("node:tls"), name); lock(require("node:http2"), name); }
for (const name of ["fetch", "WebSocket", "EventSource"]) {
	if (name in globalThis) Object.defineProperty(globalThis, name, { value: refuse, writable: false, configurable: false });
}
// The module sees exactly the Worker's rendered network environment. A read of any
// other variable cannot be evaluated equivalently to the real Worker, so it is refused.
// WATCH_REPORT_DEPENDENCIES is read by Node's own module loader and is never set.
const visible = [...${JSON.stringify(workerNetworkEnvironment)}, "WATCH_REPORT_DEPENDENCIES"];
const environment = { ...process.env };
// Any read of another variable, and any write, delete or redefinition, cannot be
// reproduced by the parent's final merge. It is remembered so a module that catches
// the error still cannot pass.
let violated = false;
const deny = () => { violated = true; throw new Error("ENVIRONMENT_UNVERIFIABLE"); };
// The omitted chart export is outside the network projection. Refuse reads of
// its bindings, including reads in policy getters and reads caught by the module.
if (${hasPublication}) for (const key of ["createWorkerPublicationConfiguration", "automaticTemplatePublications"])
	Object.defineProperty(globalThis, key, { get: deny, set: deny, configurable: false });
const known = (key) => typeof key !== "string" || visible.includes(key);
Object.defineProperty(process, "env", {
	value: new Proxy(environment, {
		get: (target, key) => (known(key) ? target[key] : deny()),
		has: (target, key) => (known(key) ? key in target : deny()),
		getOwnPropertyDescriptor: (target, key) =>
			known(key) ? Reflect.getOwnPropertyDescriptor(target, key) : deny(),
		ownKeys: deny,
		set: deny,
		defineProperty: deny,
		deleteProperty: deny,
		setPrototypeOf: deny,
	}),
	writable: false,
	configurable: false,
});
const module = await import(${JSON.stringify(pathToFileURL(file).href)});
if (violated) process.exit(4);
const output = JSON.stringify((${workerNetworkFields.toString()})(module));
if (violated) process.exit(4);
process.stdout.write(output);
process.exit(0);
`;

// Environment names the Worker's final network configuration reads (resolveWorkerEffectiveEgressV1).
const workerNetworkEnvironment = [
	"PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN",
	"PLATFORM_WORKER_FILE_EXCHANGE_EGRESS",
	"PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED",
	"PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT",
	"PLATFORM_WORKER_NAMESPACE",
	"PLATFORM_WORKER_RELEASE_NAME",
];
function importsEnvironment(container, keys) {
	const explicit = new Set(container.env?.map((entry) => entry.name));
	return container.envFrom?.some((source) => keys.some((key) =>
		!explicit.has(key) && key.startsWith(source.prefix ?? "")));
}
function workerNetworkEnvironmentV1(container, namespace) {
	if (!container || importsEnvironment(container, workerNetworkEnvironment))
		fail("WORKER_CONFIGURATION_UNVERIFIABLE");
	const environment = {};
	for (const entry of container.env ?? []) {
		if (!workerNetworkEnvironment.includes(entry.name)) continue;
		if (Object.hasOwn(environment, entry.name))
			fail("WORKER_CONFIGURATION_UNVERIFIABLE");
		if (typeof entry.value === "string" && entry.valueFrom === undefined)
			environment[entry.name] = entry.value;
		else if (
			entry.valueFrom?.fieldRef?.fieldPath === "metadata.namespace" &&
			entry.value === undefined
		)
			environment[entry.name] = namespace;
		else fail("WORKER_CONFIGURATION_UNVERIFIABLE");
	}
	return environment;
}

const publicationFile = "template-publication.mjs";
const publicationImport = "\nimport {createWorkerPublicationConfiguration} from './template-publication.mjs';\n";
const publicationExport = "export const automaticTemplatePublications=process.env.AGENT_INFRA_CACHE_PLAN_COLLECTOR === 'true' ? [] : await createWorkerPublicationConfiguration(";

const networkAssertion = Buffer.concat([Buffer.from("\n"), readFileSync(new URL("./chart/files/worker-network-assertion.mjs", import.meta.url))]);
const checksDeclaredNetwork = (bytes) => bytes?.subarray(-networkAssertion.length).equals(networkAssertion);
const trustedWorkerFields = readFileSync(new URL("./chart/files/worker-network-fields.mjs", import.meta.url));
const trustedPublication = readFileSync(new URL("./chart/files/template-publication.mjs", import.meta.url));
// #5509: installations assembled before deployment-derived bindings still mount the previous reviewed module.
const previousTrustedPublicationSha256 = "21ca8ef64ef338b1f7b9db8b3270839a3c4907f36e6f1ae0e9e45421985dc1f2";
const trustedCompanion = (bytes) => Buffer.isBuffer(bytes) &&
	(bytes.equals(trustedPublication) || sha256(bytes) === previousTrustedPublicationSha256);

function workerConfigurationDigest({ bytes, publication, modules = {} }) {
	if (!checksDeclaredNetwork(bytes))
		return publication ? sha256(JSON.stringify([sha256(bytes), sha256(publication)])) : sha256(bytes);
	const files = { "configuration.mjs": bytes, ...modules, ...(publication && { [publicationFile]: publication }) };
	return sha256(JSON.stringify(Object.keys(files).sort().map((name) => [name, sha256(files[name])])));
}

// The chart appends a separate publication export with literal origin/catalog inputs.
// Prove that exact trailer and its mounted adapter before evaluating the network module.
// Publication credentials and the collector-only environment never enter the evaluator.
function workerNetworkModule(spec, source, code, publicationCompanionForImage) {
	const worker = spec.containers.find((container) => container.name === "platform-worker");
	const mounted = worker.volumeMounts?.some((m) => m.mountPath?.endsWith("/" + publicationFile));
	const verifyCompanion = () => {
		if (trustedCompanion(source.publication) &&
			(!publicationCompanionForImage || targetWorkerReleaseMatches(worker.image))) return;
		const expected = publicationCompanionForImage?.(worker.image);
		if (publicationCompanionForImage && !expected) workerProofFailure(code, "publication-source");
		if (!expected || !source.publication?.equals(expected)) workerProofFailure(code, "publication-companion");
	};
	if (worker.volumeMounts?.some((m) => m.mountPath === "/app/dist/worker-network.mjs") && !checksDeclaredNetwork(source.bytes))
		fail(code);
	if (checksDeclaredNetwork(source.bytes)) {
		try {
			const modules = source.modules ?? {};
			const config = configurationMount(spec, "worker").name;
			if (!modules["worker-network.mjs"] ||
				!modules["worker-network-fields.mjs"]?.equals(trustedWorkerFields)) fail(code);
			// The assertion is appended to a complete module and runs before its exports can supply a Worker.
			execFileSync(process.execPath, ["--check", "--input-type=module"], {
				input: source.bytes.subarray(0, -networkAssertion.length), env: {}, timeout: 20_000, stdio: ["pipe", "ignore", "ignore"],
			});
			const names = Object.keys(modules);
			if (mounted || source.publication) {
				verifyCompanion();
				names.push(publicationFile);
			}
			for (const name of names) {
				const mount = configurationMount(spec, "worker", name);
				if (mount.directory || mount.name !== config) fail(code);
			}
			return modules["worker-network.mjs"];
		} catch (error) {
			if (error instanceof NetworkPolicyEnforcementError && error.facts) throw error;
			workerProofFailure(code, "worker-configuration", error);
		}
	}
	if (!mounted && !source.bytes?.includes(publicationImport)) return source.bytes;
	try {
		const config = configurationMount(spec, "worker");
		const adapter = configurationMount(spec, "worker", publicationFile);
		if (adapter.name !== config.name) workerProofFailure(code, "publication-companion");
		verifyCompanion();
		const text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
		const [base, trailer, repeated] = text.split(publicationImport);
		if (repeated !== undefined || !trailer?.startsWith(publicationExport) || !trailer.endsWith(");\n")) fail(code);
		const args = JSON.parse("[" + trailer.slice(publicationExport.length, -3) + "]");
		if (args.length !== 2 || typeof args[0] !== "string" || !Array.isArray(args[1])) fail(code);
		execFileSync(process.execPath, ["--check", "--input-type=module"], {
			input: source.bytes, env: {}, timeout: 20_000, stdio: ["pipe", "ignore", "ignore"],
		});
		return Buffer.from(base);
	} catch (error) {
		if (error instanceof NetworkPolicyEnforcementError && error.facts) throw error;
		workerProofFailure(code, "worker-configuration", error);
	}
}

/**
 * Derives the NetworkPolicy deployment configuration from the Worker
 * `configuration.mjs` the rendered chart mounts, i.e. the exact bytes the deployment
 * is about to run (Spec §10.1). There is no independently authored copy to go
 * stale. Anything that cannot be read or evaluated is rejected.
 */
export async function deriveNetworkPolicyDeploymentConfigV1({
	bootstrapInputsFile,
	renderedManifest,
	namespace,
	platformSessionAdmission,
	publicationCompanionForImage,
}) {
	const rendered = renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission);
	const spec = rendered.worker.spec.template.spec;
	let source;
	try {
		const name = configurationMount(spec, "worker").name;
		const secrets = rendered.documents.filter((item) => item.kind === "Secret" && item.metadata?.name === name &&
			(!item.metadata.namespace || item.metadata.namespace === namespace));
		if (secrets.length) {
			const [secret] = secrets;
			const decode = (key) => {
				if (typeof secret.stringData?.[key] === "string") return Buffer.from(secret.stringData[key]);
				const value = secret.data?.[key];
				if (value === undefined) return undefined;
				const decoded = Buffer.from(value, "base64");
				if (decoded.toString("base64") !== value) fail("WORKER_CONFIGURATION_UNVERIFIABLE");
				return decoded;
			};
			if (secrets.length !== 1) fail("WORKER_CONFIGURATION_UNVERIFIABLE");
			const modules = Object.fromEntries(workerNetworkFiles.filter((key) =>
				secret.data?.[key] !== undefined || secret.stringData?.[key] !== undefined).map((key) => [key, decode(key)]));
			source = { bytes: decode("configuration.mjs"), publication: decode(publicationFile), modules };
			if (!source.bytes) fail("WORKER_CONFIGURATION_UNVERIFIABLE");
		}
		if (bootstrapInputsFile) {
			const bootstrap = await workerConfigurationSource(bootstrapInputsFile, rendered.documents);
			if (source && workerConfigurationDigest(source) !== workerConfigurationDigest(bootstrap))
				fail("WORKER_CONFIGURATION_UNVERIFIABLE");
			source = bootstrap;
		}
	} catch {
		fail("WORKER_CONFIGURATION_UNVERIFIABLE");
	}
	if (!source) fail("WORKER_CONFIGURATION_REQUIRED");
	const environment = workerNetworkEnvironmentV1(spec.containers.find((c) => c.name === "platform-worker"), namespace);
	const networkBytes = workerNetworkModule(spec, source, "WORKER_CONFIGURATION_UNVERIFIABLE", publicationCompanionForImage);
	const projected = projectWorkerNetworkInputs(networkBytes, environment, networkBytes !== source.bytes);
	return {
		config: effectiveWorkerNetworkConfig(projected, environment),
		workerConfigurationSha256: workerConfigurationDigest(source),
		projected, environment,
	};
}

function projectWorkerNetworkInputs(bytes, environment, hasPublication) {
	const directory = mkdtempSync(
		join(realpathSync(tmpdir()), "agent-infra-np-config-"),
	);
	let projected;
	try {
		chmodSync(directory, 0o700);
		const file = join(directory, "configuration.mjs");
		writeFileSync(file, bytes, { mode: 0o600 });
		projected = JSON.parse(
			execFileSync(
				process.execPath,
				[
					"--permission",
					`--allow-fs-read=${directory}`,
					"--input-type=module",
					"-e",
					projectionScript(file, hasPublication),
				],
				{
					encoding: "utf8",
					timeout: 20_000,
					maxBuffer: 4 * 1024 * 1024,
					stdio: ["ignore", "pipe", "ignore"],
					env: environment,
				},
			),
		);
	} catch {
		fail("WORKER_CONFIGURATION_UNVERIFIABLE");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	return projected;
}

function effectiveWorkerNetworkConfig(projected, environment) {
	// Merge the file exchange and native metadata gateway egress exactly as the Worker
	// does: same function, and the rendered Worker container environment.
	let config;
	try {
		const { runtimeAuth, nativeMetadataGateway, maintenanceAcsNetworkEvidence: _maintenance, ...base } = projected;
		const effective = resolveWorkerEffectiveEgressV1({
			policy: { ...base.egress, ...(runtimeAuth ? { runtimeAuth } : {}) },
			nativeMetadataGateway,
			environment,
		});
		const { runtimeAuth: _runtimeAuth, ...egress } = effective.policy;
		config = parseNetworkPolicyDeploymentConfigV1({ ...base, egress });
	} catch {
		fail("NETWORKPOLICY_CONFIG_INVALID");
	}
	return config;
}

/** Reuses the deployed projection for the named network module, without reading Worker secrets. */
export function projectNamedWorkerNetworkConfigV1(network, worker, namespace) {
	const environment = workerNetworkEnvironmentV1(worker, namespace);
	return effectiveWorkerNetworkConfig(projectWorkerNetworkInputs(Buffer.from(network), environment, false), environment);
}

/** The Worker pod labels, rendered Deployment selector and every Service that selects the Worker. */
function workerSelectors(rendered) {
	const podLabels = rendered.worker.spec?.template?.metadata?.labels ?? {};
	const selectors = [];
	const deploymentSelector = rendered.worker.spec?.selector;
	if (deploymentSelector === undefined) fail("RENDERED_MANIFEST_INVALID");
	selectors.push(deploymentSelector);
	for (const item of rendered.documents) {
		if (item.kind !== "Service") continue;
		const selector = item.spec?.selector;
		if (
			selector &&
			typeof selector === "object" &&
			Object.keys(selector).length > 0 &&
			labelsSatisfySelectorV1(podLabels, selector)
		)
			selectors.push(selector);
	}
	return { podLabels, selectors };
}

function verifyAgentAdmissionEvidence(evidence, platformAgentAdmissionSha256) {
	if (evidence.namespace.platformAgentAdmissionSha256 !== platformAgentAdmissionSha256)
		fail("AGENT_ADMISSION_UNPROVEN");
}

/**
 * Pure gate. `observed` comes from read-only `kubectl get`; any failure to read it
 * is reported by the caller as READ_FAILED. Returns a credential-free summary.
 */
export function validateNetworkPolicyEnforcementV1({
	evidence: input,
	deploymentConfig: configInput,
	maintenanceAcsNetworkEvidence,
	workerConfigurationSha256,
	targetMatchesSource = true,
	renderedManifest,
	platformSessionAdmission,
	platformAgentAdmissionSha256,
	observed,
	atomicPeer,
	publicationCompanionForImage,
	now = Date.now(),
}) {
	const evidence = parseNetworkPolicyEvidence(input);
	verifyAgentAdmissionEvidence(evidence, platformAgentAdmissionSha256);
	const rendered = renderedWorkloadPlacementV1(
		renderedManifest,
		evidence.namespace.name,
		platformSessionAdmission,
	);
	if (
		rendered.placement.architecture !== evidence.placement.architecture ||
		rendered.placement.legacyUnplaced !== evidence.placement.legacyUnplaced
	)
		fail("WORKER_PLACEMENT_MISMATCH");
	const computes = evidence.placement.computes ?? defaultComputes;
	if (!same(rendered.computes, computes)) fail("COMPUTE_PLACEMENT_MISMATCH");
	// The selector and toleration digest must match what the Worker injects.
	if (
		placementSelectorSha256V1(rendered.placement.architecture, computes) !==
		evidence.placement.selectorSha256
	)
		fail("PLACEMENT_SELECTOR_MISMATCH");
	// Session Sandboxes use the same selector and toleration; with the same
	// architecture their candidate nodes are exactly the proven Agent candidates.
	if (rendered.sessionArchitecture !== evidence.placement.architecture)
		fail("SESSION_PLACEMENT_MISMATCH");
	if (evidence.enforcer.component !== "poseidon" || !["eci", "acs", "mixed"].includes(evidence.enforcer.runtime))
		fail("ENFORCER_UNSUPPORTED");

	const { observedAt } = verifyNetworkPolicyEvidenceTime(evidence, now);

	if (
		observed.kubeSystemNamespaceUid !==
			evidence.cluster.kubeSystemNamespaceUid ||
		observed.namespace?.name !== evidence.namespace.name ||
		observed.namespace?.uid !== evidence.namespace.uid
	)
		fail("EVIDENCE_SCOPE_MISMATCH");

	const candidates = eciCandidateNodesV1(observed.nodes ?? [], evidence.placement.architecture);
	if (maintenanceAcsNetworkEvidence !== undefined) {
		const proofs = Array.isArray(maintenanceAcsNetworkEvidence) ? maintenanceAcsNetworkEvidence : [maintenanceAcsNetworkEvidence];
		if (!proofs.length) fail("MAINTENANCE_ISOLATION_UNPROVEN");
		const nodes = new Set();
		const maintenancePods = new Set();
		const worker = rendered.worker.spec.template.spec.containers.find(c => c.name === "platform-worker");
		const env = name => worker?.env?.find(e => e.name === name)?.value;
		for (const proof of proofs) {
			let sample;
			try { sample = verifiedMaintenanceAcsSampleV1(proof, now); }
			catch { fail("MAINTENANCE_ISOLATION_UNPROVEN"); }
			if (nodes.has(sample.node) || maintenancePods.has(sample.uid)) fail("MAINTENANCE_ISOLATION_UNPROVEN");
			nodes.add(sample.node);
			maintenancePods.add(sample.uid);
			if (rendered.maintenancePlacement?.compute !== "acs" || proof.clusterUid !== observed.kubeSystemNamespaceUid ||
				proof.namespace !== observed.namespace.name || proof.observation.namespaceUid !== observed.namespace.uid ||
				proof.workerServiceAccountUid !== observed.maintenanceWorkerServiceAccountUid ||
				!env("PLATFORM_MAINTENANCE_TOKEN_FILE") || proof.release !== env("PLATFORM_MAINTENANCE_RELEASE") || proof.image !== env("PLATFORM_MAINTENANCE_IMAGE") ||
				!candidates.some(node => node.metadata.name === sample.node &&
					node.metadata.uid === proof.nodeUid && !node.metadata.deletionTimestamp))
				fail("MAINTENANCE_ISOLATION_SCOPE_MISMATCH");
		}
	}

	if (candidates.length === 0) fail("NO_CANDIDATE_NODE");
	const proven = new Map(evidence.nodes.map((node) => [node.name, node.uid]));
	for (const node of candidates) {
		const name = node.metadata?.name;
		if (!proven.has(name)) fail("CANDIDATE_NODE_UNPROVEN");
		if (proven.get(name) !== node.metadata?.uid) fail("CANDIDATE_NODE_DRIFT");
		if (
			!(node.spec?.taints ?? []).some(
				(taint) =>
					taint.key === providerToleration.key &&
					taint.value === providerToleration.value &&
					taint.effect === providerToleration.effect,
			)
		)
			fail("CANDIDATE_NODE_UNPROVEN");
	}
	if (proven.size !== candidates.length) fail("CANDIDATE_NODE_DRIFT");

	// The NetworkPolicy deployment configuration the Worker renders from, digested
	// through the Worker's own pure function (Spec §10.1 "NetworkPolicy 规范化模板").
	if (configInput === undefined) fail("NETWORKPOLICY_CONFIG_REQUIRED");
	let config;
	try {
		config = parseNetworkPolicyDeploymentConfigV1(configInput);
	} catch {
		fail("NETWORKPOLICY_CONFIG_INVALID");
	}
	const { podLabels: workerPodLabels, selectors: workerPodSelectors } =
		workerSelectors(rendered);
	if (!labelsSatisfySelectorV1(workerPodLabels, config.workerSelector))
		fail("WORKER_SELECTOR_MISMATCH");
	const templates = networkPolicyTemplateDigestsV1(config);
	const recorded = evidence.networkPolicy.templateSha256;
	if (
		!same(Object.keys(templates).sort(), Object.keys(recorded).sort()) ||
		Object.entries(templates).some(
			([variant, digest]) => recorded[variant] !== digest,
		)
	)
		fail("NETWORKPOLICY_TEMPLATE_MISMATCH");

	// Selectors no probe Pod may satisfy: production Worker selection, and every
	// same-namespace ingress source of the template (#4383 R4 S1).
	const forbidden = [
		config.workerSelector,
		...workerPodSelectors,
		...(atomicPeer?.worker && liveRolloutWorkerSpecs([atomicPeer.worker]).length ? workerSelectors(atomicPeer).selectors : []),
		config.platformApiSelector,
		...(config.routeNamespace === evidence.namespace.name
			? [config.routeSelector]
			: []),
	].filter((selector) => selector !== undefined);
	const forbiddenLabels = (labels) =>
		Object.hasOwn(labels, ownerLabel) ||
		forbidden.some((selector) => labelsSatisfySelectorV1(labels, selector));

	if (evidence.probes.length === 0) fail("PROBE_POSITIVE_MISSING");
	const variants = new Set(networkPolicyVariantsV1(config));
	const candidateNames = new Set(candidates.map((node) => node.metadata?.name));
	for (const probe of evidence.probes) {
		if (!candidateNames.has(probe.destination.nodeName))
			fail("PROBE_SCOPE_MISMATCH");
		const { variant, substitutions, podLabels } = probe.policy;
		if (!variants.has(variant)) fail("PROBE_POLICY_MISMATCH");
		// The probe policy must not select, or be selected through, production labels.
		if (substitutions.agentSelector.key === ownerLabel)
			fail("PROBE_SUBSTITUTION_INVALID");
		if (
			"port" in substitutions &&
			substitutions.port !== probe.destination.port
		)
			fail("PROBE_SUBSTITUTION_INVALID");
		let spec;
		try {
			spec = networkPolicySpecV1({ variant, config, substitutions });
		} catch {
			fail("PROBE_SUBSTITUTION_INVALID");
		}
		// The digest also binds the protected networks the compiler checked the spec against.
		if (
			networkPolicyEvidenceSha256V1(spec, config) !==
			probe.policy.instantiatedSha256
		)
			fail("PROBE_POLICY_MISMATCH");
		for (const labels of Object.values(podLabels))
			if (forbiddenLabels(labels)) fail("PROBE_LABELS_FORBIDDEN");
		const { agentSelector } = substitutions;
		// Judge sources and target against the instantiated policy itself: the target
		// must be selected by the full podSelector (including the service label) and
		// the sources by the variant's real same-namespace ingress peers.
		const allPeers = (spec.ingress ?? []).flatMap((rule) => rule.from ?? []);
		// A policy that admits no ingress source (migration) cannot show an allowed
		// source connecting before deny-all or after recovery, so it is no probe.
		if (allPeers.length === 0) fail("PROBE_VARIANT_NO_INGRESS");
		const peers = allPeers.filter(
			(peer) => peer.namespaceSelector === undefined,
		);
		const selectsSource = (labels) =>
			peers.some((peer) => labelsSatisfySelectorV1(labels, peer.podSelector));
		if (
			podLabels.target[agentSelector.key] !== agentSelector.value ||
			!labelsSatisfySelectorV1(podLabels.target, spec.podSelector) ||
			!selectsSource(podLabels.workerSource) ||
			selectsSource(podLabels.nonWorkerSource) ||
			("workerSource" in substitutions &&
				(!labelsSatisfySelectorV1(
					podLabels.workerSource,
					substitutions.workerSource,
				) ||
					labelsSatisfySelectorV1(
						podLabels.nonWorkerSource,
						substitutions.workerSource,
					)))
		)
			fail("PROBE_LABELS_INCONSISTENT");
		if (
			probe.allow?.outcome !== "connected" ||
			probe.recovery?.outcome !== "connected"
		)
			fail("PROBE_POSITIVE_MISSING");
		if (!probe.deny || probe.deny.outcome === "connected")
			fail("ENFORCEMENT_NOT_OBSERVED");
		if (!blocked.has(probe.deny.outcome)) fail("EVIDENCE_INVALID");
		text(probe.deny.policyUid, uidPattern, "EVIDENCE_INVALID");
		if (!probe.nonWorker) fail("PROBE_NEGATIVE_MISSING");
		if (probe.nonWorker.outcome === "connected") fail("NON_WORKER_REACHABLE");
		if (!blocked.has(probe.nonWorker.outcome)) fail("EVIDENCE_INVALID");
		const allow = instant(probe.allow.at, "EVIDENCE_INVALID");
		const deny = instant(probe.deny.at, "EVIDENCE_INVALID");
		const recovery = instant(probe.recovery.at, "EVIDENCE_INVALID");
		const nonWorker = instant(probe.nonWorker.at, "EVIDENCE_INVALID");
		if (
			!(allow < deny && deny < recovery) ||
			[allow, deny, recovery, nonWorker].some(
				(time) => time > observedAt || observedAt - time > maxEvidenceAgeMs,
			)
		)
			fail("PROBE_ORDER_INVALID");
	}

	// Every node a target may land on needs its own allow→deny→recovery result.
	const probedNodes = new Set(
		evidence.probes.map(
			(probe) =>
				`${probe.destination.nodeName}/${probe.destination.compute ?? "eci"}`,
		),
	);
	const requiredComputes = acsRolloutBackends(rendered, observed.workers, observed.sessions, observed.liveAdmission, observed.controllers, atomicPeer);
	if (requiredComputes.includes("acs"))
		checkRolloutWorkerSources(rendered, observed, workerConfigurationSha256, templates, evidence.namespace.name, targetMatchesSource, publicationCompanionForImage);
	if (
		[...candidateNames].some((name) =>
			requiredComputes.some(
				(compute) => !probedNodes.has(`${name}/${compute}`),
			),
		)
	)
		fail("CANDIDATE_NODE_UNPROBED");

	if (rendered.sessionAdmission && !rendered.sessionAdmission.includes(rendered.computes.session)) fail("SESSION_COMPUTE_ADMISSION_UNPROVEN");
	const measuredRuntime = probedRuntime(evidence.probes);
	const previousRuntime = computes.agent === computes.session ? computes.agent : "mixed";
	if (evidence.enforcer.runtime !== measuredRuntime && evidence.enforcer.runtime !== previousRuntime)
		fail("ENFORCER_UNSUPPORTED");

	// The live Agent-level controllers are checked statically; they need not be
	// listed in the evidence, and the probe Pods are gone by now.
	const controllers = observed.controllers ?? [];
	let placed = 0;
	let legacyActive = 0;
	for (const item of controllers) {
		const { kind } = item;
		const { shape, architecture, compute } = templateShape(item);
		if (shape === "foreign") fail("FOREIGN_PLACEMENT");
		if (shape === "placed") {
			// Its candidate nodes are only proven for the evidence architecture.
			if (
				architecture !== evidence.placement.architecture ||
				[...candidateNames].some(
					(name) => !probedNodes.has(`${name}/${compute}`),
				)
			)
				fail("TARGET_PLACEMENT_UNPROVEN");
			placed++;
			continue;
		}
		const active =
			kind === "Job"
				? !((item.status?.succeeded ?? 0) > 0)
				: (item.spec?.replicas ?? 1) > 0;
		if (active) legacyActive++;
	}
	if (evidence.placement.legacyUnplaced === "reject" && legacyActive > 0)
		fail("LEGACY_UNPLACED_REMAINS");
	return {
		status: "passed",
		scope: "networkpolicy-enforcement",
		requiredComputes,
		namespaceUidSha256: sha256(evidence.namespace.uid),
		enforcer: {
			runtime: measuredRuntime,
			component: "poseidon",
			version: evidence.enforcer.version,
		},
		placement: evidence.placement,
		...(rendered.sessionAdmission ? { sessionRecoveryComputes: rendered.sessionAdmission } : {}),
		workerPlacementSource: {
			deployment: rendered.deployment,
			env: placementEnvironment,
			renderedManifestSha256: sha256(renderedManifest),
		},
		networkPolicyTemplates: templates,
		candidateNodes: candidates.length,
		probes: evidence.probes.length,
		targets: controllers.length,
		placedTargets: placed,
		legacyUnplacedActiveTargets: legacyActive,
		allAgentWorkloadsOnEnforcedForm: legacyActive === 0,
		expiresAt: evidence.expiresAt,
		fieldAcceptanceSigned: false,
	};
}

export function assertCodexTrialNetworkConfiguration(projected) {
	if (projected.maintenanceAcsNetworkEvidence !== undefined) fail("MAINTENANCE_ISOLATION_UNPROVEN");
}

/** Scope of a first-message trial before any candidate or Session workload is running. */
export function validateCodexTrialNetworkScope({
	namespace, source, target, bootstrap, image, liveTrialImage = image, workerImage, workerPublication, rendered, observed,
}) {
	const reject = () => fail("CODEX_TRIAL_SCOPE_UNPROVEN");
	const officialWorker = "ghcr.io/agoraio-extensions/agent-infra/platform-worker";
	const validWorkerImage = workerPublication === undefined
		? /^ghcr\.io\/agoraio-extensions\/agent-infra\/platform-worker@sha256:[a-f0-9]{64}$/u.test(workerImage)
		: /^[a-f0-9]{40}$/u.test(workerPublication?.commitSha) &&
			/^sha256:[a-f0-9]{64}$/u.test(workerPublication.digest) &&
			workerPublication.source === officialWorker + "@" + workerPublication.digest &&
			(workerImage === workerPublication.source ||
				workerImage === `${isolatedAckMirrorPrefix}/platform-worker@${workerPublication.digest}`);
	if (namespace !== "ack-community-m1-4405" || !/^[a-f0-9]{40}$/u.test(source) ||
		target?.sourceCommit !== source || target.namespace !== namespace || bootstrap?.namespace !== namespace ||
		!uidPattern.test(target.clusterUid) || !uidPattern.test(target.namespaceUid) || !uidPattern.test(target.installationId) ||
		bootstrap.clusterUid !== target.clusterUid || bootstrap.installationId !== target.installationId ||
		observed.clusterUid !== target.clusterUid || observed.namespace?.metadata?.uid !== target.namespaceUid ||
		observed.namespace.metadata.name !== namespace || observed.namespace.metadata.deletionTimestamp ||
		observed.namespace.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== target.installationId ||
		!/^ghcr\.io\/agoraio-extensions\/agent-infra\/agent-runtime-codex@sha256:[a-f0-9]{64}$/u.test(image) ||
		!/^ghcr\.io\/agoraio-extensions\/agent-infra\/agent-runtime-codex@sha256:[a-f0-9]{64}$/u.test(liveTrialImage) ||
		!validWorkerImage ||
		rendered.placement?.architecture !== "amd64" || rendered.sessionArchitecture !== "amd64" ||
		!same(rendered.computes, defaultComputes) || (liveTrialImage !== image && !observed.workers.length)) reject();
	// Old writers continue processing persisted work during a rollout. The desired
	// Deployment alone cannot attest that the running Worker already enforces this scope.
	const desired = rendered.worker.spec.template.spec;
	const placementEnv = (worker) => worker.env.filter(entry =>
		[placementEnvironment, maintenancePlacementEnvironment, "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT"].includes(entry.name));
	const desiredWorker = desired.containers.find(container => container.name === "platform-worker");
	for (const [spec, expectedTrialImage] of [[desired, image], ...observed.workers.map(spec => [spec, liveTrialImage])]) {
		const workers = spec?.containers?.filter(c => c.name === "platform-worker");
		const binding = workers?.[0]?.env?.filter(e => e.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE");
		if (workers?.length !== 1 || workers[0].image !== workerImage || binding?.length !== 1 ||
			binding[0].value !== expectedTrialImage || binding[0].valueFrom || workers[0].envFrom?.length ||
			!same(placementEnv(workers[0]), placementEnv(desiredWorker))) reject();
	}
	if (!Array.isArray(observed.workloads) || observed.workloads.length) reject();
	return { schemaVersion: 1, scope: "4405-codex-sdk-first-message", source, target,
		image, ...(liveTrialImage !== image && { liveTrialImage }), workerImage, ...(workerPublication && { workerPublication }), networkDataplaneVerified: false, fieldAcceptanceSigned: false };
}

async function readCodexTrialScope(namespace, renderedManifest, kubectl) {
	const source = process.env.ACK_SOURCE_SHA;
	if (source !== execFileSync("git", ["rev-parse", "HEAD"], {cwd: import.meta.dirname, encoding:"utf8"}).trim())
		fail("CODEX_TRIAL_SOURCE_MISMATCH");
	const [target, bootstrap, platform, templates] = await Promise.all([
		process.env.ACK_TRUSTED_TRIAL_TARGET_FILE, process.env.ACK_BOOTSTRAP_INPUTS_FILE,
		process.env.ACK_IMAGE_MANIFEST, process.env.ACK_TEMPLATE_IMAGE_MANIFEST,
	].map(file => privateJson(file)));
	const imageRef = (manifest, key) => {
		const entry = manifest.images?.[key];
		if (manifest.schemaVersion !== 1 || manifest.platform !== "linux/amd64" ||
			manifest.commitSha !== source || !entry) fail("CODEX_TRIAL_SCOPE_UNPROVEN");
		return entry.repository + "@" + entry.digest;
	};
	record(target, ["namespace", "sourceCommit", "installationId", "clusterUid", "namespaceUid"], "CODEX_TRIAL_SCOPE_UNPROVEN");
	return assertCodexTrialNetworkScope({
		namespace, source, target, bootstrap, image: imageRef(templates, "codex"),
		workerImage: imageRef(platform, "platformWorker"), renderedManifest,
		get: (...args) => JSON.parse(kubectl(["get", ...args, "-o", "json"])),
	});
}

async function readCodexRecoveryTransition(namespace, renderedManifest, kubectl) {
	const { assertRecoveryExecutorSource, runRecoveryCatalogPhase } = await import("./isolated-recovery-release.ts");
	const { readRecoveryCandidate, candidateReceiptName } = await import("./isolated-recovery-candidate.ts");
	const files = process.env;
	const [target, bootstrap, platform, images, approval] = await Promise.all([
		files.ACK_TRUSTED_TRIAL_TARGET_FILE, files.ACK_BOOTSTRAP_INPUTS_FILE, files.ACK_IMAGE_MANIFEST, files.ACK_TEMPLATE_IMAGE_MANIFEST, files.ACK_4405_RECOVERY_CATALOG_FILE,
	].map(file => privateJson(file)));
	try { assertRecoveryExecutorSource(approval.executorSource, files); }
	catch { fail("CODEX_TRIAL_EXECUTOR_SOURCE_MISMATCH"); }
	const worker = platform.images?.platformWorker;
	const image = images.images?.codex;
	if (platform.schemaVersion !== 1 || platform.platform !== "linux/amd64" ||
		platform.commitSha !== files.ACK_SOURCE_SHA || !worker || !image || approval.app?.source !== platform.commitSha ||
		!/^([1-9][0-9]*)$/u.test(approval.app.run) || !/^([1-9][0-9]*)$/u.test(approval.app.attempt))
		fail("CODEX_TRIAL_SCOPE_UNPROVEN");
	const official = "ghcr.io/agoraio-extensions/agent-infra/platform-worker";
	if (![official, isolatedAckMirrorPrefix + "/platform-worker"].includes(worker.repository)) fail("CODEX_TRIAL_SCOPE_UNPROVEN");
	const workerImage = worker.repository + "@" + worker.digest;
	const workerPublication = { commitSha: platform.commitSha, source: official + "@" + worker.digest, digest: worker.digest };
	const get = (...args) => JSON.parse(kubectl(["get", ...args, "-o", "json"]));
	const privateDirectory = await mkdtemp(join(tmpdir(), "ack-4405-transition-"));
	try {
		const candidate = await readRecoveryCandidate(
			() => get("secret", candidateReceiptName), target, files.ACK_4405_CANDIDATE_OPERATION, image.digest, privateDirectory,
		);
		const { officialPublication } = await import("./isolated-maintenance.ts");
		const app = await officialPublication(approval.app, privateDirectory);
		const declarations = parseAllDocuments(renderedManifest).map(document => document.toJSON());
		const components = [
			["web", "agent-infra-web", "web"],
			["platform-api", "agent-infra-api", "platform-api"],
			["platform-worker", "agent-infra-worker", "platform-worker"],
			["enterprise-directory-sync", "agent-infra-directory", "directory"],
		];
		const component = (resource, name) => resource?.spec?.template?.spec?.containers?.find(container => container.name === name);
		const liveModules = {};
		for (const [publishedName, name, container] of components) {
			const proposed = component(declarations.find(d => d?.kind === "Deployment" && d.metadata.name === name), container);
			const installed = get("deployment", name);
			const live = component(installed, container);
			const official = app.get(publishedName);
			if (!official || live?.image !== proposed?.image ||
				![official.source, `${isolatedAckMirrorPrefix}/${publishedName}@${official.digest}`].includes(live?.image))
				fail("CODEX_TRIAL_SCOPE_UNPROVEN");
			if (container === "platform-api" || container === "platform-worker") {
				const componentName = container === "platform-api" ? "api" : "worker";
				const mount = configurationMount(installed.spec.template.spec, componentName);
				const config = get("secret", mount.name);
				if (config.kind !== "Secret" || config.metadata?.name !== mount.name || config.metadata.namespace !== namespace ||
					config.metadata.deletionTimestamp || config.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== target.installationId)
					fail("CODEX_TRIAL_SCOPE_UNPROVEN");
				liveModules[componentName] = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(config.data["configuration.mjs"], "base64"));
			}
			if (publishedName === "platform-worker") {
				const runtime = app.get("agent-runtime-host");
				const expected = name => [{ name, value: name.endsWith("REPOSITORY") ? runtime.source.split("@")[0] : runtime.digest }];
				for (const field of ["AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY", "AGENT_INFRA_RUNTIME_IMAGE_DIGEST"])
					if (!runtime || !same(live.env?.filter(e => e.name === field), expected(field)) ||
						!same(proposed.env?.filter(e => e.name === field), expected(field)))
						fail("CODEX_TRIAL_SCOPE_UNPROVEN");
			}
		}
		if (worker.digest !== app.get("platform-worker")?.digest) fail("CODEX_TRIAL_SCOPE_UNPROVEN");
		const config = await validateConfigurationSourceBindings(
			files.ACK_BOOTSTRAP_INPUTS_FILE, files.ACK_RUNTIME_IMAGE_MANIFEST, files.ACK_TEMPLATE_IMAGE_MANIFEST,
			platform.commitSha, renderedManifest, {
				sourceCommit: target.sourceCommit, imageDigest: image.digest, activeImage: candidate.binding.activeImage, live: liveModules,
			},
		);
		if (config.status !== "passed" || config.runtimeDigest !== app.get("agent-runtime-host")?.digest)
			fail("CODEX_TRIAL_CONFIGURATION_BINDING_MISMATCH");
		const checked = assertCodexTrialNetworkScope({
			namespace, source: target.sourceCommit, target, bootstrap,
			image: candidate.binding.imageReference, liveTrialImage: candidate.binding.activeImage,
			workerImage, workerPublication, renderedManifest, liveApi: get("deployment", "agent-infra-api"), get,
		});
		try {
			await runRecoveryCatalogPhase({
				phase: "check", run: (args, input) => {
					if (input !== undefined)
						return execFileSync("kubectl", args, { input, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] });
					return kubectl(args);
				},
				manifest: renderedManifest, candidateSource: target.sourceCommit,
				operation: files.ACK_4405_CANDIDATE_OPERATION, publicationFile: files.ACK_4405_RECOVERY_CATALOG_FILE,
				targetFile: files.ACK_TRUSTED_TRIAL_TARGET_FILE, templateImages: files.ACK_TEMPLATE_IMAGE_MANIFEST,
			});
		} catch (error) {
			if (error?.message === "RUNTIME_INPUT_RECOVERY_CATALOG_CHANNEL_UNAVAILABLE") fail("CODEX_TRIAL_CATALOG_CHANNEL_UNAVAILABLE");
			if (error?.message === "RUNTIME_INPUT_RECOVERY_CATALOG_NOT_PREPARED") fail("CODEX_TRIAL_CATALOG_NOT_PREPARED");
			throw error;
		}
		candidate.assertCurrent();
		return checked;
	} finally {
		await rm(privateDirectory, { recursive: true, force: true });
	}
}

export function assertCodexTrialNetworkScope({ namespace, source, target, bootstrap, image, liveTrialImage, workerImage, workerPublication, renderedManifest, liveApi, get }) {
	const list = (resources, selector) => {
		const {items} = get(resources, ...(selector ? ["-l",selector] : []));
		if (!Array.isArray(items)) fail("READ_FAILED");
		return items;
	};
	const writers = list("pods,deployments,replicasets", "app.kubernetes.io/component=platform-worker");
	const workers = activeWorkerSpecs(writers);
	const workloads = [
		...list("pods,statefulsets,deployments,replicasets,jobs", ownerLabel),
		...list("pods,statefulsets", "agent-infra.agora.io/managed=session-sandbox-v1"),
		...list("pods", "agent-infra.validation-owner"),
		...list("sandboxes.agents.x-k8s.io"),
	];
	const rendered = renderedWorkloadPlacementV1(renderedManifest, namespace);
	const api = rendered.documents.filter(doc => doc.kind === "Deployment" && doc.metadata?.name === "agent-infra-api");
	const routesNewSessions = (deployment) => {
		const containers = deployment?.spec?.template?.spec?.containers?.filter(c => c.name === "platform-api");
		const pilot = containers?.[0]?.env?.filter(entry => entry.name === "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE");
		return containers?.length === 1 && pilot?.length === 1 && pilot[0].value === namespace && !pilot[0].valueFrom;
	};
	if (api.length !== 1 || !routesNewSessions(api[0]) ||
		(liveApi !== undefined && (liveApi?.metadata?.name !== "agent-infra-api" ||
			liveApi.metadata.namespace !== namespace || !routesNewSessions(liveApi))))
		fail("CODEX_TRIAL_SCOPE_UNPROVEN");
	return validateCodexTrialNetworkScope({
		namespace, source, target, bootstrap, image, liveTrialImage, workerImage, workerPublication, rendered,
		observed: { namespace: get("namespace", namespace), clusterUid: get("namespace", "kube-system").metadata?.uid, workers, workloads },
	});
}

/** Read-only `kubectl get` observation the gate judges the evidence against. */
function verifyMountedWorkerConfig(pod, namespace, source, kubectl) {
	const name = pod.metadata?.name;
	const uid = pod.metadata?.uid;
	const containerId = (item) => item.status?.containerStatuses?.find(
		(container) => container.name === "platform-worker" && container.state?.running,
	)?.containerID;
	const initial = containerId(pod);
	if (!name || pod.metadata.namespace !== namespace || !uidPattern.test(uid) || !initial)
		fail("ACS_WORKER_MOUNT_UNPROVEN");
	try {
		const files = [["/app/dist/configuration.mjs", sha256(source.bytes)]];
		if (checksDeclaredNetwork(source.bytes)) {
			for (const [name, bytes] of Object.entries(source.modules)) files.push(["/app/dist/" + name, sha256(bytes)]);
		}
		if (source.publication && pod.spec.containers.find((c) => c.name === "platform-worker")
			.volumeMounts?.some((m) => m.mountPath === "/app/dist/" + publicationFile))
			files.push(["/app/dist/" + publicationFile, sha256(source.publication)]);
		const output = kubectl(["exec", name, "-c", "platform-worker", "--", "sha256sum", ...files.map(([path]) => path)]);
		const current = JSON.parse(kubectl(["get", "pod", name, "-o", "json"]));
		const expected = files.map(([path, digest]) => digest + "  " + path).join("\n");
		if (output.trimEnd() === expected && current.metadata?.uid === uid && containerId(current) === initial) return;
	} catch { /* A replaced or unavailable Worker cannot attest the mounted revision. */ }
	fail("ACS_WORKER_MOUNT_UNPROVEN");
}

function mountWorkerInput({ image, command, args, env, envFrom, volumeMounts }) {
	return {
		image, command, args,
		env: env?.map((entry) => {
			const ref = entry.valueFrom?.fieldRef;
			if (!ref) return entry;
			return { ...entry, valueFrom: { ...entry.valueFrom, fieldRef: { apiVersion: "v1", ...ref } } };
		}),
		envFrom,
		volumeMounts: volumeMounts?.filter(({ name }) => !name.startsWith("kube-api-access-")),
	};
}

function mountedWorkerFacts(pod, namespace, source, workers) {
	const unavailable = () => fail("ACS_WORKER_MOUNT_UNPROVEN");
	const instance = pod.status?.containerStatuses?.filter(({ name }) => name === "platform-worker") ?? [];
	const [container] = instance;
	const containerId = /^(?:containerd|cri-o|docker):\/\/([a-f0-9]{64})$/u.exec(container?.containerID ?? "")?.[1];
	const owner = (item, kind) => {
		const entries = item.metadata?.ownerReferences?.filter((entry) => entry.controller === true) ?? [];
		if (entries.length !== 1 || entries[0].kind !== kind || !uidPattern.test(entries[0].uid)) unavailable();
		return entries[0];
	};
	const owned = (ref, kind) => {
		const matches = workers.filter((item) => item.kind === kind && item.metadata?.name === ref.name);
		if (matches.length !== 1 || matches[0].metadata.uid !== ref.uid ||
			matches[0].metadata.namespace !== namespace) unavailable();
		return matches[0];
	};
	if (!uidPattern.test(pod.metadata?.uid) || pod.metadata.namespace !== namespace ||
		instance.length !== 1 || !containerId || !container.state?.running?.startedAt ||
		!Number.isSafeInteger(container.restartCount) || container.restartCount < 0 ||
		!source.immutable || !uidPattern.test(source.uid) || !source.version ||
		!(Date.parse(pod.metadata.creationTimestamp) > Date.parse(source.createdAt))) unavailable();
	const controller = owner(pod, "ReplicaSet");
	const replicaSet = owned(controller, "ReplicaSet");
	const deployment = owner(replicaSet, "Deployment");
	owned(deployment, "Deployment");
	const podWorker = pod.spec.containers.filter((item) => item.name === "platform-worker");
	const replicaWorker = replicaSet.spec?.template?.spec?.containers?.filter((item) => item.name === "platform-worker");
	const [worker] = podWorker;
	const revision = worker?.env?.filter(({ name }) => name === "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION");
	const manifestRevision = Number(revision?.[0]?.value);
	if (revision?.length !== 1 || String(manifestRevision) !== revision[0].value ||
		!Number.isSafeInteger(manifestRevision) || manifestRevision < 1)
		unavailable();

	const image = /@(sha256:[a-f0-9]{64})$/u.exec(worker?.image ?? "")?.[1];
	if (podWorker.length !== 1 || replicaWorker?.length !== 1 || !image ||
		!container.imageID?.endsWith("@" + image) ||
		!same(mountWorkerInput(worker), mountWorkerInput(replicaWorker[0])) ||
		configurationMount(pod.spec, "worker").name !== configurationMount(replicaSet.spec.template.spec, "worker").name)
		unavailable();
	const files = { "configuration.mjs": sha256(source.bytes) };
	for (const file of [...workerNetworkFiles, publicationFile]) {
		const data = file === publicationFile ? source.publication : source.modules[file];
		const selected = worker.volumeMounts?.some((mount) => mount.mountPath === "/app/dist/" + file);
		if (!selected) continue;
		if (!data || configurationMount(pod.spec, "worker", file).name !== source.name) unavailable();
		files[file] = sha256(data);
	}
	return {
		uid: pod.metadata.uid, name: pod.metadata.name, containerId,
		startedAt: container.state.running.startedAt, restartCount: container.restartCount,
		controller: controller.uid, deployment: deployment.uid, deploymentName: deployment.name,
		image: worker.image, imageID: container.imageID, manifestRevision, worker: mountWorkerInput(worker),
		secret: [source.name, source.uid, source.version],
		files,
	};
}

function collectRolloutInventory(namespace, kubectl, requireNamedAdmission = false) {
	const read = (args) => JSON.parse(kubectl(args));
	const controllers = read([
		"get",
		"statefulsets,deployments,jobs",
		"-l",
		ownerLabel,
		"-o",
		"json",
	]);
	if (!Array.isArray(controllers?.items)) fail("READ_FAILED");
	const workers = read(["get", "pods,deployments,replicasets", "-l",
		"app.kubernetes.io/component=platform-worker", "-o", "json"])?.items;
	if (!Array.isArray(workers)) fail("ACS_WORKER_OBSERVATION_REQUIRED");
	const sessions = read(["get", "pods,statefulsets", "-l", "agent-infra.agora.io/sandbox-id", "-o", "json"])?.items;
	if (!Array.isArray(sessions)) fail("SESSION_PLACEMENT_UNPROVEN");
	// The release-specific names avoid cluster-wide admission policy inventory.
	const name = namespace + "-session-network-compute";
	const resources = ["validatingadmissionpolicies", "validatingadmissionpolicybindings"].flatMap((kind) => {
		const raw = kubectl(["get", kind, name, "--ignore-not-found", "-o", "json"]);
		if (!raw.trim()) return [];
		const object = JSON.parse(raw);
		const expectedKind = kind === "validatingadmissionpolicies" ? "ValidatingAdmissionPolicy" : "ValidatingAdmissionPolicyBinding";
		if (requireNamedAdmission && (object.kind !== expectedKind || object.metadata?.name !== name)) fail("SESSION_COMPUTE_ADMISSION_UNPROVEN");
		return [object];
	});
	const liveAdmission = observedSessionComputes(resources, namespace);
	return { controllers: controllers.items, workers, sessions, liveAdmission };
}

export function collectNetworkPolicyObservedV1(namespace, kubectl, rendered, readSources = false, atomicPeer, protectedMounts = false) {
	const read = (args) => JSON.parse(kubectl(args));
	const namespaceObject = read(["get", "namespace", namespace, "-o", "json"]);
	const kubeSystem = read(["get", "namespace", "kube-system", "-o", "json"]);
	const nodes = read(["get", "nodes", "-o", "json"]);
	if (!Array.isArray(nodes?.items)) fail("READ_FAILED");
	const { controllers, workers, sessions, liveAdmission } = collectRolloutInventory(namespace, kubectl, !!atomicPeer);
	const workerSources = new Map();
	let mountFacts;
	if (readSources && acsRolloutBackends(rendered, workers, sessions, liveAdmission, controllers, atomicPeer).includes("acs")) {
		const candidate = rendered.worker.spec.template.spec.containers.find((c) => c.name === "platform-worker");
		if (protectedMounts) mountFacts = [];
		for (const item of workers) {
			const [spec] = liveRolloutWorkerSpecs([item]);
			if (!spec) continue;
			const { name } = workerNetworkSource(spec, candidate);
			if (!workerSources.has(name)) {
				const secret = read(["get", "secret", name, "-o", "json"]);
				if (secret.metadata?.name !== name || secret.metadata?.namespace !== namespace ||
					typeof secret.data?.["configuration.mjs"] !== "string") workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source");
				const bytes = Buffer.from(secret.data["configuration.mjs"], "base64");
				const publication = secret.data[publicationFile] === undefined ? undefined : Buffer.from(secret.data[publicationFile], "base64");
				const modules = Object.fromEntries(workerNetworkFiles.filter((key) => secret.data[key] !== undefined)
					.map((key) => [key, Buffer.from(secret.data[key], "base64")]));
				const source = { bytes, publication, modules };
				workerSources.set(name, { ...source, digest: workerConfigurationDigest(source), createdAt: secret.metadata.creationTimestamp,
					version: secret.metadata.resourceVersion, name, uid: secret.metadata.uid, immutable: secret.immutable });
			}
			// A running Pod may still mount a previous subPath revision, even if
			// the Secret has since been made immutable. Only a digest leaves the Pod.
			if (item.kind === "Pod") {
				if (protectedMounts) mountFacts.push(mountedWorkerFacts(item, namespace, workerSources.get(name), workers));
				else verifyMountedWorkerConfig(item, namespace, workerSources.get(name), kubectl);
			}
		}
		for (const [name, source] of workerSources) {
			const current = read(["get", "secret", name, "-o", "json"]);
			if (!source.version || current.metadata?.resourceVersion !== source.version ||
				(protectedMounts && (current.metadata?.uid !== source.uid || current.immutable !== true)))
				workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "worker-source");
		}
	}
	return {
		namespace: {
			name: namespaceObject?.metadata?.name,
			uid: namespaceObject?.metadata?.uid,
		},
		kubeSystemNamespaceUid: kubeSystem?.metadata?.uid,
		nodes: nodes.items,
		controllers,
		workers, sessions, workerSources, liveAdmission, mountFacts,
	};
}

function releaseWorkerSource(release, image) {
	const source = release?.source;
	const manifest = release?.manifests?.["platform-amd64"];
	const worker = manifest?.images?.platformWorker;
	if (source?.repository === "AgoraIO-Extensions/agent-infra" && /^[a-f0-9]{40}$/u.test(source.sha) &&
		Number.isSafeInteger(source.releaseRun) && source.releaseRun > 0 &&
		Number.isSafeInteger(source.attempt) && source.attempt > 0 &&
		manifest?.schemaVersion === 1 && manifest.platform === "linux/amd64" && manifest.commitSha === source.sha &&
		worker?.repository === "ghcr.io/agoraio-extensions/agent-infra/platform-worker" &&
		/^sha256:[a-f0-9]{64}$/u.test(worker.digest) && image.endsWith("/platform-worker@" + worker.digest)) return source;
}

// The production executor already binds the mirrored image digest to an immutable release.
export function targetWorkerReleaseMatches(image) {
	if (!process.env.AGENT_INFRA_RELEASE_FILE) return false;
	try {
		const source = releaseWorkerSource(JSON.parse(readFileSync(process.env.AGENT_INFRA_RELEASE_FILE, "utf8")), image);
		if (!source) return false;
		const verifier = realpathSync(new URL("../../", import.meta.url));
		const git = (cwd, args) => execFileSync("git", args, {
			cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		try {
			if (git(verifier, ["rev-parse", "HEAD"]) === source.sha) {
				git(verifier, ["diff", "--quiet", "HEAD", "--", "deploy/ack", "packages/platform-core/src"]);
				return true;
			}
		} catch {
			// The runner stages its verified archive in an index without a HEAD.
		}
		const tree = process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
		const target = process.env.AGENT_INFRA_SOURCE_WORKTREE;
		if (!/^[a-f0-9]{40}$/u.test(tree ?? "") || !target?.startsWith("/") ||
			realpathSync(process.env.GITHUB_WORKSPACE) !== verifier ||
			realpathSync(git(verifier, ["rev-parse", "--show-toplevel"])) !== verifier ||
			git(target, ["rev-parse", "HEAD"]) !== source.sha ||
			git(target, ["rev-parse", source.sha + "^{tree}"]) !== tree ||
			git(verifier, ["write-tree"]) !== tree) return false;
		git(verifier, ["diff", "--quiet", "--"]);
		git(target, ["diff", "--quiet", "HEAD", "--"]);
		return [verifier, target].every(cwd => !git(cwd, ["ls-files", "--others", "--exclude-standard"]));
	} catch { return false; }
}

// Seal the source that passes mounted policy and snapshot inputs from Worker
// startup through the single- and multi-service renderers. A same-source
// proof must still resolve the public compiler imports to the shared library.
const workerNetworkSources = [
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"turbo.json",
	"apps/platform-worker/Dockerfile",
	"apps/platform-worker/package.json",
	"apps/platform-worker/tsconfig.json",
	"apps/platform-worker/src/index.ts",
	"apps/platform-worker/src/deployment-entry.ts",
	"apps/platform-worker/src/workload-deployment.ts",
	"apps/platform-worker/src/workload-worker.ts",
	"apps/platform-worker/src/workload-runtime.ts",
	"apps/platform-worker/src/kubernetes-runtime-adapter.ts",
	"apps/platform-worker/src/kubernetes-runtime-policy.ts",
	"apps/platform-worker/src/kubernetes-runtime-comparison.ts",
	"apps/platform-worker/src/kubernetes-client.ts",
	"apps/platform-worker/src/workload-network.ts",
	"apps/platform-worker/src/workload-runtime-auth.ts",
	"apps/platform-worker/src/multi-service-runtime.ts",
	"apps/platform-worker/src/hostname-route-configuration.ts",
	"apps/platform-worker/src/agent-workload-placement.ts",
	"apps/platform-worker/src/agent-workload-desired.ts",
	"apps/platform-worker/src/workload-public-route.ts",
	"apps/platform-worker/src/workspace-snapshot-materializer.ts",
	"apps/platform-worker/src/workspace-snapshot-resolver.ts",
	"apps/platform-worker/src/workspace-snapshot-store-resolver.ts",
	"packages/config/package.json",
	"packages/config/tsconfig.base.json",
	"packages/contracts/package.json",
	"packages/contracts/tsdown.config.ts",
	"packages/contracts/src/pilot/index.ts",
	"packages/contracts/src/pilot/multi-service.ts",
	"packages/contracts/src/workload/index.ts",
	"packages/contracts/src/workload/kubernetes.ts",
	"packages/platform-core/package.json",
	"packages/platform-core/tsconfig.json",
	"packages/platform-core/tsdown.config.ts",
	"packages/platform-core/src/index.ts",
	"packages/platform-core/src/workload-reconciliation.ts",
	"packages/platform-core/src/workload-resource-configuration.ts",
];

function workerNetworkMapping(git, cwd, ref) {
	const source = path => git(cwd, ["show", ref + ":" + path]);
	const imports = [
		["index.ts", "./workload-worker.js", "startPlatformWorkloadWorkerFromDeploymentV1"],
		["deployment-entry.ts", "./workload-deployment.js", "createProductionWorkloadWorkerOptionsV1"],
		["workload-worker.ts", "./workload-runtime.js", "createWorkloadRuntimeV1"],
		["workload-runtime.ts", "./kubernetes-runtime-adapter.js", "createKubernetesRuntimeAdapterV1"],
		["workload-runtime.ts", "./multi-service-runtime.js", "createMultiServiceRuntimeOperations"],
		["deployment-entry.ts", "@agent-infra/platform-core", "resolveWorkerEffectiveEgressV1"],
		["workload-network.ts", "@agent-infra/platform-core", "compileWorkloadEgressRulesV1"],
		["kubernetes-runtime-policy.ts", "@agent-infra/platform-core", "networkPolicySpecV1"],
		["multi-service-runtime.ts", "@agent-infra/platform-core", "networkPolicySpecV1"],
	];
	if (!imports.every(([path, module, name]) =>
		directWorkerBindings(source("apps/platform-worker/src/" + path), "import", module, [name])) ||
		!directWorkerBindings(source("packages/platform-core/src/index.ts"), "export", "./workload-network-policy.js",
			["compileWorkloadEgressRulesV1", "resolveWorkerEffectiveEgressV1", "networkPolicySpecV1", "networkPolicyTemplateDigestsV1"]))
		return undefined;
	const entries = git(cwd, ["ls-tree", "-r", ref, "--", ...workerNetworkSources, ...workerNetworkObservationSources]);
	const records = entries.split("\n");
	if (records.some(record => !/^100644 blob [a-f0-9]{40}\t/u.test(record)))
		return undefined;
	const ids = new Map(records.map(record => record.split("\t").reverse()));
	if (!workerNetworkSources.every(path => ids.has(path)) ||
		[...ids.keys()].some(path => !workerNetworkSources.includes(path) && !workerNetworkObservationSources.includes(path))) return undefined;
	return { ids, file: path => ids.has(path) || !workerNetworkObservationSources.includes(path) ? source(path) : "" };
}

// These independently named CLIs do not replace a Worker or renderer entry.
function workerNetworkBuildConfig(git, cwd, ref) {
	return git(cwd, ["show", ref + ":apps/platform-worker/tsdown.config.ts"])
		.replace(/^\t\tagentVolumeReclamation: "\.\/src\/agent-volume-reclamation-cli\.ts",\n/m, "")
		.replace(/^\t\tworkspaceCheckpointArchive: "\.\/src\/workspace-checkpoint-archive-cli\.ts",\n/m, "");
}

function workerSourceProof(git, cwd, ref) {
	const mapping = workerNetworkMapping(git, cwd, ref);
	return mapping && { mapping, build: workerNetworkBuildConfig(git, cwd, ref) };
}

function sameWorkerSource(historical, current) {
	if (!historical || !current || historical.build !== current.build) return false;
	const a = historical.mapping, b = current.mapping;
	const [observer, mountDigest] = workerNetworkObservationSources;
	const additionalSources = new Map([
		["apps/platform-worker/src/deployment-entry.ts", observer],
		["packages/platform-core/src/index.ts", mountDigest],
	]);
	for (const [path, helper] of additionalSources) {
		if (a.ids.get(helper) === b.ids.get(helper)) continue;
		if (!equivalentWorkerFile(path, a.file, b.file) ||
			![a, b].every(mapping => !mapping.ids.has(helper) || supportedWorkerMountHelper(helper, mapping.file(helper)))) return false;
	}
	return workerNetworkSources.every(path => (path !== "apps/platform-worker/Dockerfile" && a.ids.get(path) === b.ids.get(path)) ||
		equivalentWorkerFile(path, a.file, b.file));
}

// Resolve the exact amd64 image lazily. The selected release or Helm history
// identifies the publication, and the verified Publish images artifact proves its digest.
const provenPublishedWorkers = new Map();
function publishedWorkerRelease(image) {
	const revisionsFile = process.env.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS;
	const tree = process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
	const selectedReleaseFile = process.env.AGENT_INFRA_RELEASE_FILE;
	const appCheckout = process.env.AGENT_INFRA_SOURCE_WORKTREE;
	if (!revisionsFile || !/^[a-f0-9]{40}$/u.test(tree ?? "") || !/\/platform-worker@sha256:[a-f0-9]{64}$/u.test(image)) return;
	const key = JSON.stringify([image, tree, revisionsFile, process.env.ACK_NAMESPACE, selectedReleaseFile, appCheckout]);
	if (provenPublishedWorkers.has(key)) return provenPublishedWorkers.get(key);
	let scratch;
	try {
		const verifier = realpathSync(new URL("../../", import.meta.url));
		const run = (cmd, args, options = {}) => execFileSync(cmd, args, {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 90_000, maxBuffer: 64 * 1024 * 1024, ...options,
		}).trim();
		const git = (cwd, args) => run("git", ["--no-replace-objects", "-C", cwd, ...args]);
		if (realpathSync(process.env.GITHUB_WORKSPACE) !== verifier || git(verifier, ["write-tree"]) !== tree ||
			git(verifier, ["diff-files", "--name-only"]) || git(verifier, ["ls-files", "--others", "--exclude-standard"])) return false;
		const scope = JSON.parse(readFileSync(revisionsFile, "utf8"));
		if (scope.namespace !== (process.env.ACK_NAMESPACE ?? "agent-infra") || !/^[a-z0-9-]{1,53}$/u.test(scope.release) ||
			!Array.isArray(scope.revisions) || scope.revisions.length > 101 ||
			scope.revisions.some(rev => !Number.isSafeInteger(rev) || rev < 1)) return false;
		// Older protected receipts colocate history with workloads. A split production lane uses the same fixed location as its executor.
		const historyNamespace = scope.helmHistoryNamespace === undefined ? scope.namespace : scope.helmHistoryNamespace;
		if (historyNamespace !== scope.namespace && !(scope.release === "agent-infra" && scope.namespace === "agent-infra" &&
			historyNamespace === "agent-infra-helm-history")) return false;
		const selectedSource = selectedReleaseFile &&
			releaseWorkerSource(JSON.parse(readFileSync(selectedReleaseFile, "utf8")), image);
		let source = selectedSource;
		for (const revision of scope.revisions) {
			if (source) break;
			const values = JSON.parse(run("helm", ["get", "values", scope.release, "-n", historyNamespace, "--revision", String(revision), "-o", "json"]));
			if (values?.images?.worker === image) source = releaseWorkerSource(values.deploymentRelease, image);
		}
		if (!source) return false;
		scratch = mkdtempSync(join(tmpdir(), "acs-worker-publication-"));
		const planFile = join(scratch, "plan.json");
		run(process.execPath, [join(verifier, "deploy/release/image-mirror.ts"), "plan", planFile], {
			env: { ...process.env, PUBLISH_RUN_ID: String(source.releaseRun), PUBLISH_ATTEMPT: String(source.attempt), MIRROR_REFERENCES: "" },
		});
		const plan = JSON.parse(readFileSync(planFile, "utf8"));
		if (plan.status !== "planned" || plan.sourceSha !== source.sha ||
			!plan.images.some(item => item.name === "platform-worker" && item.digest === image.split("@")[1])) return false;
		let checkout = appCheckout || verifier;
		try {
			git(checkout, ["cat-file", "-e", source.sha + "^{commit}"]);
		} catch {
			checkout = join(scratch, "checkout");
			run(process.execPath, [join(verifier, "deploy/ack/source-checkout.ts"), source.sha, checkout]);
		}
		// The package root and its build must already be proven. The confined
		// invocation compares policy rendering, not package export wiring.
		const rendererPaths = ["packages/platform-core/src/workload-network-policy.ts",
			"packages/contracts/src/workload/public-network-ranges.ts"];
		const blobs = (cwd, ref, paths) => {
			const entries = git(cwd, ["ls-tree", "-r", ref, "--", ...paths]).split("\n");
			if (entries.length !== paths.length ||
				!paths.every(path => entries.some(line => /^100644 blob [a-f0-9]{40}\t/u.test(line) && line.split("\t")[1] === path)))
				throw new Error("unverified renderer");
			return entries.join("\n");
		};
		const sameBlobs = paths => blobs(checkout, source.sha, paths) === blobs(verifier, tree, paths);
		const proved = { workerMappingMatches: false, rendererMatches: false, publication: undefined, sourceSha: source.sha };
		try {
			proved.publication = execFileSync("git", ["--no-replace-objects", "-C", checkout, "show",
				source.sha + ":deploy/ack/chart/files/" + publicationFile],
				{ timeout: 10_000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "ignore"] });
		} catch { /* A release may predate the mounted companion. */ }
		try {
			// A frozen App cannot attest itself. Verify each writer against the executor.
			const worker = workerSourceProof(git, checkout, source.sha);
			const executorWorker = workerSourceProof(git, verifier, tree);
			proved.rendererMatches = sameBlobs(rendererPaths);
			proved.workerMappingMatches = sameWorkerSource(worker, executorWorker);
		} catch { /* Missing Worker mapping remains unproven. */ }
		provenPublishedWorkers.set(key, proved);
		return proved;
	} catch { return false; }
	finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
}

// Production stages a verified executor archive without HEAD. The selected
// App remains a separate, release-pinned checkout.
function protectedOrdinaryRelease() {
	const verifier = realpathSync(new URL("../../", import.meta.url));
	const tree = process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
	const app = process.env.AGENT_INFRA_SOURCE_WORKTREE;
	const git = (cwd, args) => execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", cwd, ...args], {
		encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
	}).trim();
	try {
		if (!/^[a-f0-9]{40}$/u.test(tree ?? "") || realpathSync(process.env.GITHUB_WORKSPACE) !== verifier ||
			realpathSync(git(verifier, ["rev-parse", "--show-toplevel"])) !== verifier ||
			git(verifier, ["write-tree"]) !== tree || git(verifier, ["diff-files", "--name-only"]) ||
			git(verifier, ["ls-files", "--others", "--exclude-standard"])) throw new Error();
		git(verifier, ["ls-files", "--error-unmatch", "--", "deploy/ack/networkpolicy-enforcement.mjs"]);
	} catch {
		fail("DEPLOY_EXECUTOR_SOURCE_INVALID");
	}
	try {
		const release = JSON.parse(readFileSync(process.env.AGENT_INFRA_RELEASE_FILE, "utf8"));
		if (!app?.startsWith("/") || !/^[a-f0-9]{40}$/u.test(release?.source?.sha ?? "") ||
			realpathSync(git(app, ["rev-parse", "--show-toplevel"])) !== realpathSync(app) ||
			git(app, ["rev-parse", "HEAD"]) !== release.source.sha ||
			git(app, ["status", "--porcelain", "--untracked-files=all"])) throw new Error();
		return release;
	} catch {
		workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "selected-app");
	}
}

function publishedWorkerCompanion(image) {
	return publishedWorkerRelease(image)?.publication;
}

export function readProductionProbeWorkerSourceV1(namespace, rendered, atomicPeer, command) {
	if (namespace !== "agent-infra") return undefined;
	const candidate = rendered.worker.spec.template.spec.containers.find(container => container.name === "platform-worker");
	const peer = atomicPeer?.worker?.spec.template.spec.containers.find(container => container.name === "platform-worker");
	const hasPublicationInputs = [
		process.env.AGENT_INFRA_RELEASE_FILE,
		process.env.AGENT_INFRA_SOURCE_WORKTREE,
		process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE,
		process.env.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS,
	].some(Boolean);
	if (command === "render" && !hasPublicationInputs && (!peer || peer.image === candidate.image)) return undefined;
	const release = protectedOrdinaryRelease();
	if (!releaseWorkerSource(release, candidate.image)) workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "selected-app");
	return {
		targetMatchesSource: targetWorkerReleaseMatches(candidate.image),
		publicationCompanionForImage: publishedWorkerCompanion,
	};
}

export async function verifyRolloutWorkerRenderersV1({
	target, targetMatchesSource, projected, environment, namespace,
	atomicPeer, peerManifest, networkPolicyTemplates,
}) {
	const candidate = target.worker.spec.template.spec.containers.find(container => container.name === "platform-worker");
	workerNetworkSource(target.worker.spec.template.spec, candidate);
	if (!targetMatchesSource &&
		!same(imageNetworkTemplates(candidate.image, projected, environment), networkPolicyTemplates))
		fail("ACS_WORKER_NETWORK_TEMPLATE_MISMATCH");
	if (atomicPeer?.worker && peerManifest && liveRolloutWorkerSpecs([atomicPeer.worker]).length) {
		const { worker } = workerNetworkSource(atomicPeer.worker.spec.template.spec, candidate);
		// A recovery revision must carry its own mounted source. The forward
		// release's external bootstrap inputs cannot attest a historical one.
		const peerConfig = await deriveNetworkPolicyDeploymentConfigV1({
			renderedManifest: peerManifest, namespace, publicationCompanionForImage: publishedWorkerCompanion,
			platformSessionAdmission: atomicPeer.platformSessionAdmission,
		});
		const sameRenderer = worker.image === candidate.image && targetMatchesSource;
		const templates = sameRenderer || targetWorkerReleaseMatches(worker.image)
			? networkPolicyTemplateDigestsV1(peerConfig.config)
			: imageNetworkTemplates(worker.image, peerConfig.projected, peerConfig.environment);
		if (!same(templates, networkPolicyTemplates)) fail("ACS_WORKER_NETWORK_TEMPLATE_MISMATCH");
	}
}

/** The caller supplies the same protected source and TLS client used by the production entry. */
export async function verifyProtectedWorkerMounts({
	observed, templates, rendered, atomicPeer, namespace, kubectl,
	resolveWorkerSourceSha, readProof,
}) {
	try {
		const facts = observed.mountFacts;
		if (facts.length === 0 || new Set(facts.map(({ uid }) => uid)).size !== facts.length) throw new Error();
		for (const item of observed.workers) {
			if (item.kind !== "Deployment" && item.kind !== "ReplicaSet") continue;
			const desired = item.spec?.replicas ?? 1;
			const reported = item.status?.replicas ?? 0;
			const ownerUid = item.kind === "Deployment" ? "deployment" : "controller";
			const count = facts.filter((fact) => fact[ownerUid] === item.metadata?.uid).length;
			if (![desired, reported].every((number) => Number.isSafeInteger(number) && number >= 0) ||
				count < Math.max(desired, reported)) throw new Error();
		}
		const assemblySha256 = sha256(JSON.stringify(templates));
		const workers = facts.map((fact) => {
			const { uid, containerId, files, manifestRevision } = fact;
			const sourceSha = resolveWorkerSourceSha(fact);
			if (!sourceSha) throw new Error();
			return { uid, mount: { sourceSha, manifestRevision, containerId, files, assemblySha256 } };
		});
		const response = await readProof({
			workers,
			namespaceUid: observed.namespace.uid,
			inventorySha256: sha256(JSON.stringify(facts.toSorted((left, right) => left.uid.localeCompare(right.uid)))),
		});
		const confirmed = collectNetworkPolicyObservedV1(namespace, kubectl, rendered, true, atomicPeer, true);
		const canonFacts = (items) => items.toSorted((left, right) => left.uid.localeCompare(right.uid));
		if (!Number.isSafeInteger(response.observedAt) ||
			response.observedAt > Date.now() + 1_000 || response.observedAt < Date.now() - 6_000 ||
			!same(canonFacts(facts), canonFacts(confirmed.mountFacts)) ||
			!same(observed.namespace, confirmed.namespace) || observed.kubeSystemNamespaceUid !== confirmed.kubeSystemNamespaceUid ||
			!same(observed.liveAdmission, confirmed.liveAdmission) ||
			!same(observed.workers, confirmed.workers) || !same(observed.sessions, confirmed.sessions) ||
			!same(observed.controllers, confirmed.controllers)) throw new Error();
	} catch {
		fail("ACS_WORKER_MOUNT_UNPROVEN");
	}
}

function verifyMountedWorkerRevision(fact, namespace, archives) {
	const scope = JSON.parse(readFileSync(process.env.AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS, "utf8"));
	const historyNamespace = scope.helmHistoryNamespace ?? namespace;
	if (scope.release !== namespace || scope.namespace !== namespace ||
		![namespace, "agent-infra-helm-history"].includes(historyNamespace) ||
		!scope.revisions?.includes(fact.manifestRevision)) return undefined;
	const flags = [scope.release, "-n", historyNamespace, "--revision", String(fact.manifestRevision)];
	const read = (args) => execFileSync("helm", args, {
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
	});
	let installed = archives.get(fact.manifestRevision);
	if (!installed) {
		installed = {
			archive: renderedDocuments(read(["get", "manifest", ...flags])),
			values: JSON.parse(read(["get", "values", ...flags, "-o", "json"])),
		};
		archives.set(fact.manifestRevision, installed);
	}
	const { archive, values } = installed;
	const source = releaseWorkerSource(values.deploymentRelease, fact.image);
	if (!source || source.sha !== publishedWorkerRelease(fact.image)?.sourceSha) return undefined;
	const deployments = archive.filter((doc) => doc?.kind === "Deployment" && doc.metadata?.name === "agent-infra-worker");
	const spec = deployments[0]?.spec?.template?.spec;
	const containers = spec?.containers?.filter(({ name }) => name === "platform-worker");
	if (deployments.length !== 1 || deployments[0].metadata.name !== fact.deploymentName ||
		containers?.length !== 1 ||
		!same(mountWorkerInput(containers[0]), fact.worker) ||
		configurationMount(spec, "worker").name !== fact.secret[0]) return undefined;
	const secrets = archive.filter((doc) => doc?.kind === "Secret" && doc.metadata?.name === fact.secret[0]);
	if (secrets.length !== 1 || secrets[0].immutable !== true ||
		Object.entries(fact.files).some(([file, digest]) =>
			typeof secrets[0].data?.[file] !== "string" || sha256(Buffer.from(secrets[0].data[file], "base64")) !== digest))
		return undefined;
	return source.sha;
}

function readProtectedWorkerMounts(scope, renderedManifest, peerManifest) {
	return JSON.parse(execFileSync(process.execPath, [
		fileURLToPath(new URL("./ordinary-production-readback.ts", import.meta.url)), "network-mounts",
	], {
		input: JSON.stringify({
			...scope,
			direction: process.env.ACK_NETWORK_MOUNTS_DIRECTION,
			primarySha256: sha256(renderedManifest),
			peerSha256: sha256(peerManifest),
		}),
		encoding: "utf8", maxBuffer: 1024, timeout: 100_000, stdio: ["pipe", "pipe", "ignore", 3],
	}));
}

async function runGate() {
	const namespace = process.env.ACK_NAMESPACE ?? "agent-infra";
	const evidenceFile = process.env.ACK_NETWORKPOLICY_EVIDENCE_FILE;
	const externalSlot = process.env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION;
	verifyAgentAdmissionSlot(namespace, externalSlot);
	const args = process.argv.slice(2);
	const trial = args.length === 1 && args[0] === "--codex-trial" && namespace === "ack-community-m1-4405";
	const rollout = args.length === 1 && args[0] === "--acs-rollout";
	const protectedOrdinary = args.length === 1 && args[0] === "--production-ordinary" && namespace === "agent-infra";
	if (args.length && !trial && !rollout && !protectedOrdinary) fail("CODEX_TRIAL_SCOPE_UNPROVEN");
	const ordinaryRelease = protectedOrdinary && protectedOrdinaryRelease();
	const proveWorkerSources = rollout || protectedOrdinary;
	const protectedMounts = namespace === "agent-infra" && proveWorkerSources &&
		process.env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account";
	const kubectl = (args) =>
		execFileSync(
			process.env.KUBECTL_BIN ?? "kubectl",
			["--request-timeout=20s", "--namespace", namespace, ...args],
			{
				encoding: "utf8",
				timeout: 30_000,
				maxBuffer: 64 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
	let renderedManifest, peerManifest;
	try {
		renderedManifest = process.env.ACK_RENDERED_MANIFEST_FILE
			? readFileSync(process.env.ACK_RENDERED_MANIFEST_FILE, "utf8")
			: undefined;
		if (proveWorkerSources && process.env.ACK_ATOMIC_PEER_MANIFEST_FILE)
			peerManifest = readFileSync(process.env.ACK_ATOMIC_PEER_MANIFEST_FILE, "utf8");
	} catch {
		fail("RENDERED_MANIFEST_REQUIRED");
	}
	let atomicPeer = atomicRolloutPeerV1(peerManifest, namespace, kubectl);
	const peerReceipt = atomicPeer ? { atomicPeerManifestSha256: atomicPeer.renderedManifestSha256 } : {};
	let workloadManifest = renderedManifest;
	let platformSessionAdmission, platformAgentAdmissionSha256;
	const readEvidence = () => {
		try {
			if (evidenceFile) return JSON.parse(readFileSync(evidenceFile, "utf8"));
		} catch {
			fail("EVIDENCE_INVALID");
		}
	};
	if (rollout) {
		const target = renderedRolloutTarget(renderedManifest, namespace, true);
		verifyRolloutFileStorage(target, atomicPeer, namespace, kubectl);
		// A database-only recovery has no Worker configuration. Its paired release supplies
		// the actual Worker and mounted source used while Helm restores this revision.
		const workload = !target.worker && atomicPeer?.worker ? atomicPeer : target;
		if (workload !== target) {
			workloadManifest = peerManifest;
			atomicPeer = target;
			peerReceipt.renderedManifestSha256 = sha256(renderedManifest);
		}
		platformAgentAdmissionSha256 = readPlatformAgentAdmissionV1(workloadManifest, namespace, kubectl, externalSlot)?.installationSha256;
		if (namespace === "agent-infra" && workload.worker)
			platformSessionAdmission = readPlatformSessionAdmissionV1(workloadManifest, namespace, kubectl);
		const verifiedWorkload = platformSessionAdmission
			? renderedWorkloadPlacementV1(workloadManifest, namespace, platformSessionAdmission)
			: workload;
		const { workers, sessions, liveAdmission, controllers } = collectRolloutInventory(namespace, kubectl, true);
		const backends = acsRolloutBackends({ ...verifiedWorkload, sessionArchitecture:
			workload.sessionPlacement?.architecture ?? workload.placement?.architecture }, workers, sessions, liveAdmission, controllers, atomicPeer);
		if (!backends.includes("acs")) {
			// Database-only rollback uses its paired Worker and stops here without the ordinary ECI gate.
			if (platformAgentAdmissionSha256) {
				if (!evidenceFile) fail("EVIDENCE_REQUIRED");
				verifyAgentAdmissionEvidence(parseNetworkPolicyEvidence(readEvidence()), platformAgentAdmissionSha256);
			}
			process.stdout.write(JSON.stringify({ status: "skipped", scope: "acs-rollout", reason: "NO_ACS_ROLLOUT",
				renderedManifestSha256: sha256(renderedManifest), ...peerReceipt, fieldAcceptanceSigned: false }) + "\n");
			return;
		}
		if (!workload.placement) fail("ACS_WORKER_PLACEMENT_UNPROVEN");
	}
	const evidence = readEvidence();
	if (!rollout && workloadManifest) {
		platformAgentAdmissionSha256 = readPlatformAgentAdmissionV1(workloadManifest, namespace, kubectl, externalSlot)?.installationSha256;
		platformSessionAdmission = readPlatformSessionAdmissionV1(workloadManifest, namespace, kubectl);
	}
	if (!evidenceFile && !trial) {
		let rendered;
		try {
			rendered = renderedWorkloadPlacementV1(workloadManifest, namespace, platformSessionAdmission);
		} catch {
			fail("EVIDENCE_REQUIRED");
		}

		const facts = { networkPolicy: "unknown", computes: rendered.computes,
			renderedManifestSha256: sha256(renderedManifest), ...peerReceipt, fieldAcceptanceSigned: false };
		try {
			const observed = collectNetworkPolicyObservedV1(namespace, kubectl, rendered);
			facts.namespaceUidSha256 = sha256(text(observed.namespace.uid, uidPattern, "READ_FAILED"));
			facts.activeWorkerSpecs = liveRolloutWorkerSpecs(observed.workers).length;
			facts.agentControllers = observed.controllers.length;
			facts.sessionResources = observed.sessions.length;
			facts.requiredComputes = acsRolloutBackends(rendered, observed.workers, observed.sessions, observed.liveAdmission, observed.controllers, atomicPeer);
		} catch (error) {
			facts.observationError = error instanceof NetworkPolicyEnforcementError ? error.code : "READ_FAILED";
		}
		throw new NetworkPolicyEnforcementError("EVIDENCE_REQUIRED", facts);
	}
	if (!renderedManifest) fail("RENDERED_MANIFEST_REQUIRED");
	const publicationCompanionForImage = proveWorkerSources ? publishedWorkerCompanion : undefined;
	const { config: deploymentConfig, workerConfigurationSha256, projected, environment } =
		await deriveNetworkPolicyDeploymentConfigV1({
			bootstrapInputsFile: workloadManifest === renderedManifest ? process.env.ACK_BOOTSTRAP_INPUTS_FILE : undefined,
			renderedManifest: workloadManifest,
			namespace,
			platformSessionAdmission,
			publicationCompanionForImage,
		});

	const scope = trial && process.env.ACK_4405_CANDIDATE_OPERATION
		? await readCodexRecoveryTransition(namespace, renderedManifest, kubectl)
		: trial && !evidenceFile ? await readCodexTrialScope(namespace, renderedManifest, kubectl) : undefined;
	if (scope) assertCodexTrialNetworkConfiguration(projected);
	const target = (!scope || evidenceFile) && renderedWorkloadPlacementV1(workloadManifest, namespace, platformSessionAdmission);
	const candidate = target && target.worker.spec.template.spec.containers.find(container => container.name === "platform-worker");
	if (protectedOrdinary && !releaseWorkerSource(ordinaryRelease, candidate.image))
		workerProofFailure("ACS_WORKER_SOURCE_UNPROVEN", "selected-app");
	const targetMatchesSource = !proveWorkerSources || targetWorkerReleaseMatches(candidate.image);
	const observed = scope && !evidenceFile ? undefined : collectNetworkPolicyObservedV1(namespace, kubectl, target, true, atomicPeer, protectedMounts);
	if (observed && projected.maintenanceAcsNetworkEvidence !== undefined) {
		const account = JSON.parse(kubectl(["get", "serviceaccount", "agent-infra-worker", "-n", namespace, "-o", "json"]));
		if (account.metadata?.namespace !== namespace || account.metadata?.name !== "agent-infra-worker" || account.metadata.deletionTimestamp)
			fail("MAINTENANCE_ISOLATION_SCOPE_MISMATCH");
		observed.maintenanceWorkerServiceAccountUid = account.metadata.uid;
	}
	const summary = !evidenceFile && scope ? scope : validateNetworkPolicyEnforcementV1({
		evidence,
		deploymentConfig,
		maintenanceAcsNetworkEvidence: projected.maintenanceAcsNetworkEvidence,
		renderedManifest: workloadManifest,
		platformSessionAdmission,
		platformAgentAdmissionSha256,
		workerConfigurationSha256,
		targetMatchesSource,
		atomicPeer,
		observed,
		publicationCompanionForImage,
	});
	if (proveWorkerSources) {
		if (rollout && !summary.requiredComputes.includes("acs")) fail("ACS_WORKER_PLACEMENT_UNPROVEN");
		await verifyRolloutWorkerRenderersV1({
			target, targetMatchesSource, projected, environment, namespace, atomicPeer,
			peerManifest: peerManifest === renderedManifest ? undefined : peerManifest,
			networkPolicyTemplates: summary.networkPolicyTemplates,
		});
	}
	if (observed?.mountFacts) {
		const archives = new Map();
		await verifyProtectedWorkerMounts({
			observed, templates: summary.networkPolicyTemplates, rendered: target, atomicPeer, namespace, kubectl,
			resolveWorkerSourceSha: (fact) => verifyMountedWorkerRevision(fact, namespace, archives),
			readProof: (scope) => readProtectedWorkerMounts(scope, renderedManifest, peerManifest),
		});
		if (readFileSync(process.env.ACK_RENDERED_MANIFEST_FILE, "utf8") !== renderedManifest ||
			readFileSync(process.env.ACK_ATOMIC_PEER_MANIFEST_FILE, "utf8") !== peerManifest)
			fail("ACS_WORKER_MOUNT_UNPROVEN");
	}

	process.stdout.write(
		`${JSON.stringify({ ...summary, workerConfigurationSha256, ...peerReceipt })}\n`,
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await runGate();
	} catch (error) {
		const code =
			error instanceof NetworkPolicyEnforcementError
				? error.code
				: "READ_FAILED";
		process.stderr.write(
			`${JSON.stringify({ status: "failed", scope: "networkpolicy-enforcement", code, ...(error instanceof NetworkPolicyEnforcementError ? error.facts : undefined) })}\n`,
		);
		process.exitCode = 2;
	}
}
