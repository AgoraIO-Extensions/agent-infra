import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { configurationMount } from "./configuration-mount.ts";
import {
	type SessionRecoveryBindingV1,
	type SessionRecoveryInstallationV1,
	type SessionRecoveryPlanV1,
	type SessionRecoveryWriterReadbackV1,
	SessionRecoveryWriterReadbackV1Schema,
	sessionRecoveryWriterArtifactNameV1,
} from "../../packages/contracts/src/pilot/session-compute-recovery.ts";
import {
	parseSessionSandboxReserveConfigurationV1,
	type SessionSandboxReserveConfigurationV1,
	sessionSandboxReserveDigestV1,
} from "../../packages/platform-core/src/session-sandbox-reserves.ts";
import { sessionRecoveryEffectiveConfigurationSha256V1 } from "../../packages/platform-core/src/session-recovery-writer-configuration.ts";
import {
	openCodeCompanionResourceProfileRefV1,
	parseWorkloadExecutionCapacityV1,
	resolveNewSessionCapacityV1,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import {
	readSdkSessionRecoveryConfiguration,
	sessionRecoveryDeployment,
	storedSdkSessionRecovery,
	type VerifySdkSessionRecoveryAdoption,
} from "./session-compute-recovery.ts";
import { assertWorkerCapacityPolicy } from "./workload-capacity.ts";

const namespace = "agent-infra";
const components = ["platform-api", "platform-worker"] as const;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const loose = (value: unknown): Record<string, any> => {
	assert(value && typeof value === "object" && !Array.isArray(value), "RECOVERY_WRITER_CONFIGURATION_UNAVAILABLE");
	return value as Record<string, any>;
};

type Component = typeof components[number];
type WriterConfiguration = SessionRecoveryWriterReadbackV1["live"][number];
type WriterAdoption = NonNullable<SessionRecoveryWriterReadbackV1["adoption"]>;

const credentialMounts: Record<string, readonly string[]> = {
	"proxy-token": ["token"],
	"encryption-public-key": ["public.pem"],
	"directory-ca": ["ca.crt", "tls.crt"],
	"directory-snapshot": ["read-token"],
	"runtime-auth": ["runtime-grant.pem", "service-token"],
	"keyring": ["keyring.pem"],
	"directory": ["read-token"],
	"template-publication": ["publications.json"],
};

type ConfigurationKind = "Secret" | "ConfigMap";
type ReadConfiguration = (name: string, kind: ConfigurationKind) => unknown;

function supportsPodGeneration(kubectl: (args: string[]) => string) {
	try {
		const server = loose(JSON.parse(kubectl(["-n", namespace, "get", "--raw", "/version"])));
		const match = /^v(\d+)\.(\d+)\.\d+(?:[-+][a-z0-9.+-]+)?$/i.exec(server.gitVersion);
		return !!match && Number(match[1]) === 1 && Number(match[2]) >= 36;
	} catch {
		return false;
	}
}

/** Capture the upper time bound before adopting a fresh release on the verified conformant control plane. */
export function readSessionRecoveryPodGenerationCutoffV1(
	kubectl: (args: string[]) => string,
	verifiedMaximumClockSkewMs: number,
) {
	assert(Number.isSafeInteger(verifiedMaximumClockSkewMs) &&
		verifiedMaximumClockSkewMs >= 0 && verifiedMaximumClockSkewMs <= 30_000 &&
		supportsPodGeneration(kubectl), "RECOVERY_POD_GENERATION_UNAVAILABLE");
	return new Date(Date.now() + verifiedMaximumClockSkewMs).toISOString();
}

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, entry]) => [key, stable(entry)]));
}

function fieldReference(input: unknown) {
	const { apiVersion = "v1", fieldPath, ...other } = loose(input);
	assert(apiVersion === "v1" && typeof fieldPath === "string" &&
		/^metadata\.(?:uid|name|namespace)$/.test(fieldPath) && !Object.keys(other).length);
	return { apiVersion, fieldPath };
}

/** Bind the effective command, immutable image, role and mounted startup inputs. */
export function sessionRecoveryWriterConfigurationV1(
	component: Component,
	specification: unknown,
	readConfiguration: ReadConfiguration,
): WriterConfiguration {
	const spec = loose(specification);
	const runtime = loose(spec.containers?.find((entry: any) => entry.name === component));
	assert(typeof runtime.image === "string" && /@sha256:[a-f0-9]{64}$/.test(runtime.image));
	const role = component === "platform-api" ? "api" : "worker";
	const primaryName = configurationMount(spec, role).name;
	let complete = true;
	const configuration = (kind: ConfigurationKind, name: string, transportOnly = false) => {
		assert(typeof name === "string" && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(name));
		// The mounted, release-bound configuration is already a named deployment
		// input. A separate database credential, keyring or token is not.
		const observed = kind === "Secret" && name !== primaryName
			? undefined : readConfiguration(name, kind);
		if (!observed) {
			complete = false;
			return undefined;
		}
		const source = loose(observed);
		assert(source.kind === kind && source.metadata?.name === name &&
			(!source.metadata?.namespace || source.metadata.namespace === namespace));
		if (source.immutable !== true && !transportOnly) complete = false;
		return source;
	};
	const primary = configuration("Secret", primaryName);
	if (typeof primary?.data?.["configuration.mjs"] !== "string") complete = false;
	const valueFrom = (input: unknown, environment: string) => {
		const ref = loose(input);
		assert.equal(Object.keys(ref).length, 1);
		if (ref.fieldRef) return { fieldRef: fieldReference(ref.fieldRef) };
		const { kind, reference } = ref.secretKeyRef
			? { kind: "Secret" as const, reference: ref.secretKeyRef }
			: { kind: "ConfigMap" as const, reference: ref.configMapKeyRef };
		const { name, key, optional = false } = loose(reference);
		assert(!optional && typeof name === "string" && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(name) && typeof key === "string");
		if (kind === "Secret" && name !== primaryName && environment === "PLATFORM_DATABASE_URL" && key === "url")
			return { kind, name, key };
		const data = configuration(kind, name)?.data?.[key];
		if (typeof data !== "string") complete = false;
		return { kind, name, key, ...(typeof data === "string" && { contentSha256: sha(data) }) };
	};
	const mount = (raw: any, tlsProxy: boolean) => {
		const volume = loose(spec.volumes?.find((item: any) => item.name === raw.name));
		const { mountPath, readOnly = false, subPath = "", subPathExpr = "", mountPropagation = "None" } = raw;
		assert(typeof mountPath === "string" && mountPath.startsWith("/") && !subPathExpr && mountPropagation === "None");
		// The kubelet injects this volume after rendering. Its identity is the
		// already-bound ServiceAccount, not the rotating token.
		if (/^kube-api-access-[a-z0-9]+$/.test(raw.name) && mountPath === "/var/run/secrets/kubernetes.io/serviceaccount") {
			assert(readOnly && !subPath && Array.isArray(volume.projected?.sources));
			const [token, ca, namespaceFile, ...extra] = volume.projected.sources;
			assert(!extra.length && token?.serviceAccountToken?.path === "token" &&
				ca?.configMap?.name === "kube-root-ca.crt" &&
				namespaceFile?.downwardAPI?.items?.length === 1 &&
				fieldReference(namespaceFile.downwardAPI.items[0].fieldRef).fieldPath === "metadata.namespace");
			return undefined;
		}
		if (volume.emptyDir) return { mountPath, readOnly, subPath, emptyDir: volume.emptyDir };
		const kind = volume.secret ? "Secret" : "ConfigMap";
		const sourceRef = loose(volume.secret ?? volume.configMap);
		const { secretName, name, items, optional = false, defaultMode = 420, ...other } = sourceRef;
		assert(!optional && !Object.keys(other).length);
		const sourceName = kind === "Secret" ? secretName : name;
		const suffix = mountPath.startsWith("/var/run/agent-infra/") ? mountPath.slice("/var/run/agent-infra/".length) : "";
		const filenames = tlsProxy && mountPath === "/server" ? ["tls.crt", "tls.key"] : credentialMounts[suffix];
		if (kind === "Secret" && sourceName !== primaryName && filenames && readOnly && !subPath &&
			Array.isArray(items) && items.length > 0 &&
			items.every(({ key, path }: { key: unknown; path: unknown }) =>
				typeof key === "string" && typeof path === "string" && filenames.includes(path) &&
				(path === key || suffix === "template-publication"))) {
			assert(typeof sourceName === "string" && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(sourceName));
			return { mountPath, readOnly, subPath, kind, sourceName, items, defaultMode };
		}
		const publicTransport = kind === "ConfigMap" && readOnly && !subPath &&
			((mountPath === "/var/run/agent-infra/publication-ca" && Array.isArray(items) &&
				items.length === 1 && items[0].key === "ca.crt" && items[0].path === "ca.crt") ||
			(tlsProxy && mountPath === "/config" && sourceName === "agent-infra-publication-proxy"));
		const source = configuration(kind, sourceName, publicTransport);
		if (!source) return { mountPath, readOnly, subPath, kind, sourceName, items, defaultMode };
		const data = { ...source.binaryData, ...source.data };
		if (kind === "Secret" && sourceName === primaryName) {
			delete data["session-compute-recovery.json"];
			delete data["session-compute-recovery.sha256"];
		}
		const files = items ? items.map(({ key, path, mode = defaultMode }: any) => {
			assert(typeof data[key] === "string");
			return { path, mode, contentSha256: sha(data[key]) };
		}) : Object.entries(data).map(([path, content]) => ({ path, mode: defaultMode, contentSha256: sha(content) }));
		return { mountPath, readOnly, subPath, kind, files: files.sort((a: any, b: any) => a.path.localeCompare(b.path)) };
	};
	const effective = (container: any, tlsProxy = false) => {
		assert(!container.envFrom?.length);
		const environment = (container.env ?? []).map((entry: any) => {
			const { name, value, valueFrom: source, ...other } = loose(entry);
			assert(typeof name === "string" && !Object.keys(other).length);
			if (source) {
				assert(value === undefined);
				return { name, valueFrom: valueFrom(source, name) };
			}
			assert(value === undefined || typeof value === "string");
			return { name, value: value ?? "" };
		});
		return {
			name: container.name,
			image: container.image,
			command: container.command ?? [],
			args: container.args ?? [],
			workingDir: container.workingDir ?? "",
			env: environment,
			mounts: (container.volumeMounts ?? []).map((volume: unknown) => mount(volume, tlsProxy)).filter(Boolean)
				.sort((a: any, b: any) => a.mountPath.localeCompare(b.mountPath)),
		};
	};
	assert(!spec.serviceAccount || !spec.serviceAccountName || spec.serviceAccountName === spec.serviceAccount);
	const sidecars = spec.containers.filter((entry: any) => entry !== runtime);
	if (spec.ephemeralContainers?.length || sidecars.some((entry: any) =>
		component !== "platform-api" || entry.name !== "publication-tls" ||
		typeof entry.image !== "string" || !/@sha256:[a-f0-9]{64}$/.test(entry.image) ||
		entry.env?.length || entry.envFrom?.length ||
		!isDeepStrictEqual(entry.command, ["nginx", "-c", "/config/nginx.conf", "-g", "daemon off;"])))
		complete = false;
	const sha256 = sha(stable({
		runtime: effective(runtime),
		init: (spec.initContainers ?? []).map((container: unknown) => effective(container)),
		sidecars: sidecars.map((container: any) => effective(container, container.name === "publication-tls")),
		serviceAccount: spec.serviceAccountName ?? spec.serviceAccount ?? "default",
	}));
	return complete ? { component, sha256 } : { component, sha256, complete: false };
}

function renderedWriter(
	resources: readonly unknown[],
	component: Component,
	readExternal?: ReadConfiguration,
) {
	const workload = component === "platform-api" ? "agent-infra-api" : "agent-infra-worker";
	const objects = resources.map(loose);
	const [deployment, ...other] = objects.filter((item) => item.kind === "Deployment" && item.metadata?.name === workload);
	assert(deployment && other.length === 0);
	const spec = deployment.spec?.template?.spec;
	const readConfiguration: ReadConfiguration = (name, kind) => {
		const [resource, ...others] = objects.filter((item) => item.kind === kind && item.metadata?.name === name
			&& (!item.metadata?.namespace || item.metadata.namespace === namespace));
		assert(others.length === 0);
		return resource ?? readExternal?.(name, kind);
	};
	return { spec, readConfiguration };
}

function renderWriters(resources: readonly unknown[], readExternal: ReadConfiguration) {
	return components.map((component) => {
		const { spec, readConfiguration } = renderedWriter(resources, component, readExternal);
		return sessionRecoveryWriterConfigurationV1(component, spec, readConfiguration);
	});
}

type SourceRelease = Parameters<typeof storedSdkSessionRecovery>[3];

/** Project only the history for which the existing protected adoption gate can recheck the original measurement. */
export function readSessionRecoveryHistoryV1(input: {
	manifest: string;
	values: { deploymentPreflightResults?: string };
	release: SourceRelease;
	receipt: SessionRecoveryPlanV1["deployed"];
	verifyAdoption: VerifySdkSessionRecoveryAdoption;
}): SessionRecoveryInstallationV1["history"] {
	assert.equal(input.receipt.sourceSha, input.release.source.sha);
	let templateAdoptionSha256: string | undefined;
	const original = storedSdkSessionRecovery(
		input.manifest, input.values, namespace, input.release, (source, files, sdkDigest) => {
			input.verifyAdoption(source, files, sdkDigest);
			const adoption = files["api/template-validation-codex.json"];
			assert(adoption);
			templateAdoptionSha256 = createHash("sha256").update(Buffer.from(adoption, "base64")).digest("hex");
		},
	);
	// Candidate.validUntil only governs first adoption. The verified adopted
	// record, mounted release and exact capacity remain the authority afterward.
	assert(templateAdoptionSha256);
	return (["eci", "acs"] as const).map((compute) => ({
		compute,
		sourceSha: original.configuration.source,
		imageDigest: original.configuration.sdkDigest,
		resourceConfigurationHash: original.capacity[compute].resourceConfigurationHash,
		releaseReceiptSha256: input.receipt.receiptSha256,
		capacityEvidenceSha256: original.capacity[compute].conformanceEvidenceHash,
		templateAdoptionSha256,
	}));
}

/**
 * Derive the direct writer set for a verified immutable render. A retained
 * policy can still be restored by either Worker default. Store separately
 * projects that allocation, along with its persisted claim and fence.
 */
export function readSessionRecoveryRenderedWritersV1(
	manifest: string,
	release: SourceRelease,
	bindings: readonly SessionRecoveryBindingV1[],
	effectiveWorkerPolicy: Parameters<typeof assertWorkerCapacityPolicy>[0] & { profiles: unknown },
	readExternal?: ReadConfiguration,
) {
	const rendered = sessionRecoveryDeployment(manifest, namespace);
	assert(rendered);
	const workload = readSdkSessionRecoveryConfiguration(rendered, namespace, release);
	const declared = rendered.session === "acs"
		? { ...workload.policy, sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }
		: workload.policy;
	const selectedHash = workloadResourceConfigurationHashV1(declared);
	assertWorkerCapacityPolicy(effectiveWorkerPolicy, declared, selectedHash);
	const encodedProfiles = workload.secret.data["execution-capacity-profiles.json"];
	assert(typeof encodedProfiles === "string");
	const { schemaVersion, profiles } = JSON.parse(Buffer.from(encodedProfiles, "base64").toString("utf8"));
	assert(schemaVersion === 1 && Array.isArray(profiles));
	assert.deepEqual(profiles, effectiveWorkerPolicy.profiles);
	const { sessionRuntimePlacement: _, ...base } = declared;
	const verifiedResourceHashes = [
		workloadResourceConfigurationHashV1(base),
		workloadResourceConfigurationHashV1({ ...base, sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }),
	];
	const capacity = profiles.map(parseWorkloadExecutionCapacityV1);
	const workerBindings = effectiveWorkerPolicy.templateModelBindings ?? [];
	const workerCapacity = {
		policy: { ...declared, agentWorkloadPlacement: { compute: rendered.agent } },
		executionCapacityProfiles: capacity,
	};
	const admitsNew = (binding: SessionRecoveryBindingV1, scoped: boolean) => {
		const templates = scoped ? workerBindings.map((candidate) => ({
			...candidate, imageDigest: binding.imageDigest,
		})) : workerBindings.filter((candidate) => candidate.imageDigest === binding.imageDigest);
		// A scoped adopted binding inherits the template's driver and transport
		// and can replace its digest for one Agent. Include every eligible base.
		return [...templates, undefined].some((template) => {
			const selected = resolveNewSessionCapacityV1(workerCapacity,
				binding.imageDigest, template, workerBindings);
			return selected?.resourceConfigurationHash === binding.resourceConfigurationHash;
		});
	};
	const baseRef = declared.resourceProfileRef;
	const profileRefs = [baseRef, openCodeCompanionResourceProfileRefV1(baseRef)];
	const retainedCapacity = bindings.flatMap((binding) => {
		if (!verifiedResourceHashes.includes(binding.resourceConfigurationHash)) return [];
		return profileRefs.flatMap((ref) => {
			const matches = capacity.filter((profile) => profile.resourceConfigurationHash === binding.resourceConfigurationHash &&
				profile.imageDigest === binding.imageDigest && profile.resourceProfileRef === ref);
			return matches.length === 1 ? [{ ...binding, resourceProfileRef: ref,
				maximumConcurrentExecutions: matches[0].maximumConcurrentExecutions, verifiedResourceHashes }] : [];
		});
	});
	return components.map((component) => {
		const { spec, readConfiguration } = renderedWriter(rendered.documents, component, readExternal);
		const configuration = sessionRecoveryWriterConfigurationV1(component, spec, readConfiguration);
		const role = component === "platform-api" ? "api" : "worker";
		const ref = spec.volumes.find((item: any) => item.name === role + "-configuration")?.secret?.secretName;
		const runtime = spec.containers.find((entry: any) => entry.name === component);
		const variable = role === "api" ? "PLATFORM_API_SESSION_RESERVES_FILE" : "PLATFORM_WORKER_SESSION_RESERVES_FILE";
		const defaults = role === "api" ? "/app/deployment" : "/var/run/agent-infra/deployment";
		const declarations = (runtime.env ?? []).filter((item: any) => item.name === variable);
		assert(declarations.length <= 1 && (!declarations.length || declarations[0].value === defaults + "/session-reserves.json"));
		const mounts = runtime.volumeMounts.filter((item: any) => item.mountPath === defaults);
		assert(mounts.length === 1 && mounts[0].name === role + "-configuration" &&
			mounts[0].readOnly === true && !mounts[0].subPath && !mounts[0].subPathExpr);
		const bytes = loose(readConfiguration(ref, "Secret")).data["session-reserves.json"];
		// Without the explicit immutable file the startup module can choose the
		// reserve policy on its own. That writer cannot be excluded.
		assert(typeof bytes === "string");
		const { sourceSha, ...reserveInput } = JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
		assert(sourceSha === undefined || sourceSha === release.source.sha);
		const reserves = parseSessionSandboxReserveConfigurationV1(reserveInput as SessionSandboxReserveConfigurationV1);
		assert.equal(reserves.namespace, namespace);
		const reserveAdmits = (binding: SessionRecoveryBindingV1) =>
			reserves.enabled && reserves.profiles.some((profile) =>
				profile.resourceConfigurationHash === binding.resourceConfigurationHash &&
				profile.imageDigest === binding.imageDigest);
		return {
			...configuration,
			processConfigurationSha256: sessionRecoveryEffectiveConfigurationSha256V1(role === "api" ? {
				component: "platform-api",
				reserveSha256: sessionSandboxReserveDigestV1(reserves),
			} : {
				component: "platform-worker",
				reserveSha256: sessionSandboxReserveDigestV1(reserves),
				selectedResourceHash: selectedHash,
				agentCompute: rendered.agent,
				profiles: capacity,
				templateBindings: workerBindings,
			}),
			...(component === "platform-worker" && { retainedCapacity }),
			reserveConfigurationSha256: sessionSandboxReserveDigestV1(reserves),
			reserveAdmissions: bindings.filter(reserveAdmits),
			admissions: bindings.filter((binding) => component === "platform-worker" && admitsNew(binding, false)),
			possibleAdmissions: bindings.filter((binding) => reserveAdmits(binding) ||
				(component === "platform-worker" && admitsNew(binding, true))),
		};
	});
}

/** The protected producer reads all potentially active writers, including terminating and non-Ready Pods. */
export async function readSessionRecoveryWriterReadbackV1(input: {
	plan: SessionRecoveryPlanV1;
	planSha256: string;
	phase: "plan" | "apply";
	readDeployedRelease: () => Promise<SessionRecoveryPlanV1["deployed"]>;
	kubectl: (args: string[]) => string;
	target: readonly unknown[];
	atomicPeer: readonly unknown[];
	adoption?: WriterAdoption;
}) {
	const { plan } = input;
	const read = (args: string[]) => loose(JSON.parse(input.kubectl(["-n", namespace, ...args])));
	const namespaceUid = (name: string) => {
		const metadata = read(["get", "namespace", name, "-o", "json"]).metadata;
		assert.equal(metadata?.name, name);
		return metadata.uid;
	};
	const readInstallation = async () => ({
		deployed: await input.readDeployedRelease(),
		clusterUid: namespaceUid("kube-system"),
		namespaceUid: namespaceUid(namespace),
	});
	const install = await readInstallation();
	assert.equal(install.clusterUid, plan.clusterUid);
	assert.equal(install.namespaceUid, plan.namespaceUid);
	assert.deepEqual(install.deployed, plan.deployed);
	const adoption = input.adoption && supportsPodGeneration(input.kubectl) ? input.adoption : undefined;
	const cutoff = Date.parse(adoption?.capabilityObservedThrough ?? "");
	const afterCapability = (metadata: any) => Date.parse(metadata?.creationTimestamp) > cutoff;
	const pods: NonNullable<SessionRecoveryWriterReadbackV1["pods"]> = [];
	const collect = () => {
		const list = read(["get", "pods,deployments,replicasets", "-l",
			"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component in (platform-api,platform-worker)", "-o", "json"]);
		assert(Array.isArray(list.items) && !list.metadata?.continue);
		return list.items.map(loose).sort((left: any, right: any) => String(left.metadata?.uid).localeCompare(String(right.metadata?.uid)));
	};
	const rows = collect();
	const dependencies = new Map<string, { kind: ConfigurationKind; name: string; digest: string }>();
	const readConfiguration: ReadConfiguration = (name, kind) => {
		const key = kind + "/" + name;
		let source: ReturnType<typeof read>;
		try {
			source = read(["get", kind.toLowerCase(), name, "-o", "json"]);
		} catch {
			assert(!dependencies.has(key));
			return undefined;
		}
		assert(typeof source.metadata?.uid === "string" && typeof source.metadata?.resourceVersion === "string");
		const digest = sha(stable([source.metadata.uid, source.metadata.resourceVersion, source.immutable, source.data, source.binaryData]));
		const previous = dependencies.get(key);
		if (previous) assert.equal(previous.digest, digest);
		dependencies.set(key, { kind, name, digest });
		return source;
	};
	const deployments = components.map((component) => {
		const name = component === "platform-api" ? "agent-infra-api" : "agent-infra-worker";
		const deployments = rows.filter((row: any) => row.kind === "Deployment" && row.metadata?.name === name && row.metadata?.labels?.["app.kubernetes.io/component"] === component);
		assert.equal(deployments.length, 1);
		return deployments[0];
	});
	const live: WriterConfiguration[] = [];
	for (const row of rows) {
		const { kind, metadata } = row;
		const component = metadata?.labels?.["app.kubernetes.io/component"];
		assert(components.includes(component) && metadata.namespace === namespace && typeof metadata.uid === "string" && typeof metadata.resourceVersion === "string");
		const deployment = deployments[components.indexOf(component)];
		let parent: any;
		if (kind === "ReplicaSet") {
			assert(metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "Deployment" && owner.uid === deployment.metadata.uid));
			if (row.spec?.replicas === 0 && !(row.status?.replicas > 0)) continue;
		} else if (kind === "Pod") {
			parent = rows.find((item: any) => item.kind === "ReplicaSet" && metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "ReplicaSet" && owner.uid === item.metadata.uid));
			assert(parent?.metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "Deployment" && owner.uid === deployment.metadata.uid));
			if (["Failed", "Succeeded"].includes(row.status?.phase)) continue;
		} else {
			assert(kind === "Deployment" && row === deployment);
		}
		const spec = kind === "Pod" ? row.spec : row.spec?.template?.spec;
		const configuration = sessionRecoveryWriterConfigurationV1(component, spec, (name, kind) => {
			const observed = readConfiguration(name, kind);
			if (!observed) return undefined;
			const source = loose(observed);
			if (row.kind === "Pod" && source.immutable === true) {
				const podCreated = Date.parse(metadata.creationTimestamp);
				const sourceCreated = Date.parse(source.metadata.creationTimestamp);
				assert(Number.isFinite(podCreated) && Number.isFinite(sourceCreated) && sourceCreated < podCreated);
			}
			return source;
		});
		live.push(configuration);
		if (kind === "Pod") {
			const adopted = metadata.generation === 1 && afterCapability(parent?.metadata) && afterCapability(metadata) &&
				Date.parse(metadata.creationTimestamp) >= Date.parse(parent.metadata.creationTimestamp) &&
				adoption?.replicaSets.some((entry) => entry.component === component && entry.uid === parent.metadata.uid);
			pods.push({ ...configuration, uid: metadata.uid, ...(adopted && { adoptedReplicaSetUid: parent.metadata.uid }) });
		}
	}
	const target = renderWriters(input.target, readConfiguration);
	const atomicPeer = renderWriters(input.atomicPeer, readConfiguration);
	for (const { name, kind } of dependencies.values()) readConfiguration(name, kind);
	assert.deepEqual(await readInstallation(), install);
	if (adoption) assert(supportsPodGeneration(input.kubectl));
	const boundary = (items: any[]) => items.map(({ kind, metadata, spec, status }) => [
		kind, metadata.uid, metadata.generation, metadata.creationTimestamp, metadata.deletionTimestamp,
		metadata.ownerReferences, metadata.labels?.["app.kubernetes.io/component"],
		kind === "Pod" ? ["Failed", "Succeeded"].includes(status?.phase) : (status?.replicas ?? 0) > 0,
		sha(stable(spec)),
	]);
	assert.deepEqual(boundary(collect()), boundary(rows));
	const writerReadback = SessionRecoveryWriterReadbackV1Schema.parse({
		observedAt: new Date().toISOString(),
		boundarySha256: sha([boundary(rows), [...dependencies.values()].sort((a, b) =>
			(a.kind + "/" + a.name).localeCompare(b.kind + "/" + b.name))]),
		...install,
		live: [...new Map(live.map((row) => [JSON.stringify(row), row])).values()],
		pods,
		...(adoption && { adoption }),
		target,
		atomicPeer,
	});
	return {
		writerReadback,
		artifactName: sessionRecoveryWriterArtifactNameV1(input.phase, plan.attempt, input.planSha256, sha(writerReadback)),
	};
}
