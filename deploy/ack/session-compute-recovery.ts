import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import {
	parseWorkloadExecutionCapacityV1,
	workloadResourceConfigurationHashV1,
} from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { configurationMount } from "./configuration-mount.ts";
import { workerConfigurationRecoveryBindings } from "./configuration-source-preflight.ts";
import {
	admittedSessionComputes,
	codexAcsPlacementV1,
	observedSessionComputes,
	readPlatformSessionAdmissionV1,
	renderedWorkloadPlacementV1,
} from "./networkpolicy-enforcement.mjs";
import { matchesTemplateDriverProtocol } from "./paseo-template.mjs";
import { preflightCapacityInputSha256, profileKey, unpack, type ResultSnapshot } from "./preflight-results.ts";
import { matchesDeploymentTemplate } from "./publication-channel.ts";
import { validateCapacityBindings } from "./workload-capacity.ts";

const profileFile = "execution-capacity-profiles.json";
const configurationFile = "session-capacity.json";
const acsPlacement = { compute: "acs", architecture: "amd64" } as const;
const computePolicy = "-session-network-compute";

function resources(manifest: string) {
	return parseAllDocuments(manifest).flatMap(document => {
		assert.equal(document.errors.length, 0);
		const resource = document.toJSON();
		return resource?.kind ? [resource] : [];
	});
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** Use the image and capacity inputs the stored Deployment actually mounts. */
export function sessionRecoveryDeployment(manifest: string, namespace: string, kubectl?: (args: string[]) => string) {
	const documents = resources(manifest);
	const workers = documents.filter(doc => doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker");
	if (workers.length === 0) return;
	assert.equal(workers.length, 1);
	const worker = workers[0];
	const placement = codexAcsPlacementV1(worker, namespace);
	const session = (placement?.session ?? "eci") as "eci" | "acs";
	const agent = (placement?.agent ?? "eci") as "eci" | "acs";
	let admission = admittedSessionComputes(documents, namespace);
	let platformAdmission: ReturnType<typeof readPlatformSessionAdmissionV1>;
	let platformAdmissionSha256: string | undefined;
	if (!admission && kubectl && namespace === "agent-infra" && agent === "eci" && session === "acs") {
		platformAdmission = readPlatformSessionAdmissionV1(manifest, namespace, kubectl);
		const policy = platformAdmission?.find((item: any) => item.kind === "ValidatingAdmissionPolicy");
		assert(policy?.metadata.generation && policy.status?.observedGeneration === policy.metadata.generation &&
			!policy.status?.typeChecking?.expressionWarnings?.length, "SESSION_PLACEMENT_UNPROVEN");
		admission = observedSessionComputes(platformAdmission, namespace);
		assert.deepEqual(admission, ["eci", "acs"], "SESSION_PLACEMENT_UNPROVEN");
		platformAdmissionSha256 = sha256(JSON.stringify(platformAdmission.map((item: any) => item.metadata.uid)));
	}
	const writes = documents.filter(doc => [
		"ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding",
	].includes(doc.kind) && doc.metadata?.name === namespace + computePolicy);
	return { documents, worker, agent, session, admission, writes, platformAdmission, platformAdmissionSha256 };
}

type SessionDeployment = NonNullable<ReturnType<typeof sessionRecoveryDeployment>>;

const sdkWritePhaseVariable = "AGENT_INFRA_SDK_SESSION_WRITE_PHASE";
const sdkWriteDigestVariable = "AGENT_INFRA_SDK_SESSION_WRITE_APPROVALS_SHA256";
const sdkWriteApprovalsFile = "sdk-session-write-approvals.json";
const sdkWriteDrift = "SESSION_RECOVERY_WRITE_ADMISSION_DRIFT";
const validKubernetesUid = (uid: unknown): uid is string =>
	typeof uid === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(uid);

export function sdkSessionWritePhase(manifest: string, namespace: string) {
	const documents = resources(manifest);
	const sides = (["api", "worker"] as const).map(component => {
		const deployment = documents.find(row => row.kind === "Deployment" && row.metadata?.name === `agent-infra-${component}`);
		const spec = deployment?.spec?.template?.spec;
		const container = spec?.containers?.find((row: any) => row.name === `platform-${component}`);
		const env = (name: string) => {
			const variables = container?.env?.filter((row: any) => row.name === name) ?? [];
			assert(variables.length <= 1, sdkWriteDrift);
			if (variables.length) assert(typeof variables[0].value === "string" && !variables[0].valueFrom, sdkWriteDrift);
			return variables[0]?.value;
		};
		return { component, spec, phase: env(sdkWritePhaseVariable), digest: env(sdkWriteDigestVariable) };
	});
	if (sides.every(side => !side.phase && !side.digest)) return;
	const [first, second] = sides;
	assert(first && second && first.phase === second.phase && first.digest === second.digest, sdkWriteDrift);
	const phase = first.phase;
	assert(phase === "compatibility" || phase === "enabled", sdkWriteDrift);
	if (phase === "enabled") assert(first.digest === undefined, sdkWriteDrift);
	else assert(/^[a-f0-9]{64}$/u.test(first.digest ?? ""), sdkWriteDrift);
	const bytesBySide = sides.map(({ component, spec }) => {
		const directory = component === "api" ? "/app/deployment" : "/var/run/agent-infra/deployment";
		const container = spec?.containers?.find((row: any) => row.name === `platform-${component}`);
		const mounts = container?.volumeMounts?.filter((row: any) =>
			row.mountPath === directory || row.mountPath === `${directory}/${sdkWriteApprovalsFile}`) ?? [];
		assert(mounts.length === 1 && mounts[0].mountPath === directory &&
			mounts[0].readOnly === true && !mounts[0].subPath && !mounts[0].subPathExpr, sdkWriteDrift);
		const volumes = spec.volumes?.filter((row: any) => row.name === mounts[0].name) ?? [];
		assert(volumes.length === 1 && typeof volumes[0].secret?.secretName === "string" &&
			!volumes[0].secret.items && volumes[0].secret.optional !== true, sdkWriteDrift);
		const secrets = documents.filter(row => row.kind === "Secret" && row.metadata?.name === volumes[0].secret.secretName &&
			(!row.metadata.namespace || row.metadata.namespace === namespace));
		assert(secrets.length === 1 && secrets[0].immutable === true, sdkWriteDrift);
		assert(!Object.hasOwn(secrets[0].stringData ?? {}, sdkWriteApprovalsFile), sdkWriteDrift);
		const encoded = secrets[0].data?.[sdkWriteApprovalsFile];
		if (phase === "enabled") {
			assert(!Object.hasOwn(secrets[0].data ?? {}, sdkWriteApprovalsFile), sdkWriteDrift);
			return;
		}
		assert(typeof encoded === "string" && encoded, sdkWriteDrift);
		const bytes = Buffer.from(encoded, "base64");
		assert(bytes.toString("base64") === encoded && sha256(bytes) === first.digest, sdkWriteDrift);
		return bytes;
	});
	if (phase === "enabled") return { phase, sha256: undefined, approvals: undefined, bytes: undefined } as const;
	const [apiBytes, workerBytes] = bytesBySide;
	assert(apiBytes && workerBytes && apiBytes.equals(workerBytes), sdkWriteDrift);
	const value = JSON.parse(apiBytes.toString("utf8"));
	assert(value.schemaVersion === 1 && Array.isArray(value.approvals), sdkWriteDrift);
	return { phase, sha256: first.digest, approvals: value.approvals, bytes: apiBytes } as const;
}


/** Read each mounted gate from the running rollout and tie every Ready Pod to its Deployment. */
export function confirmSdkSessionWriteRollout(
	manifest: string,
	namespace: string,
	kubectl: (args: string[]) => string,
) {
	const expected = sdkSessionWritePhase(manifest, namespace);
	assert(expected, sdkWriteDrift);
	const documents = resources(manifest);
	const adopted: unknown[] = [];
	const seenPodUids = new Set<string>();
	const binding = (spec: any, role: "api" | "worker") => {
		const containers = spec.containers.filter((row: any) => row.name === `platform-${role}`);
		assert(containers.length === 1, sdkWriteDrift);
		const [container] = containers;
		const directory = role === "api" ? "/app/deployment" : "/var/run/agent-infra/deployment";
		const moduleNames = role === "api"
			? ["PLATFORM_API_DEPLOYMENT_MODULE", "PLATFORM_API_CONFIGURATION_MODULE"]
			: ["PLATFORM_WORKER_DEPLOYMENT_MODULE"];
		const modules = moduleNames.map(name => {
			const variables = container.env?.filter((row: any) => row.name === name);
			assert(variables?.length === 1 && typeof variables[0].value === "string" && !variables[0].valueFrom, sdkWriteDrift);
			return variables[0].value;
		});
		const bootstrap = role === "api" && modules[0] === "file:///app/deployment/bootstrap-deployment.mjs";
		assert((bootstrap || modules[0] === "file:///app/dist/deployment.mjs") &&
			(role !== "api" || modules[1] === "file:///app/deployment/configuration.mjs"), sdkWriteDrift);
		const configuration = configurationMount(spec, role);
		const paths = [directory, "/app/dist/deployment.mjs", role === "api" ? "/app/deployment/configuration.mjs" : "/app/dist/configuration.mjs"];
		const mounts = container.volumeMounts?.filter((mount: any) => paths.some(path => {
			const mounted = mount.mountPath?.replace(/\/$/u, "");
			return mounted === path || path.startsWith(`${mounted}/`) || mounted?.startsWith(`${directory}/`);
		}));
		const env = container.env?.filter((row: any) => [sdkWritePhaseVariable, sdkWriteDigestVariable].includes(row.name));
		return { image: container.image, env, modules, mounts, configuration, bootstrap };
	};
	const mountedVolumes = (spec: any, mounts: any[]) => spec.volumes?.filter((row: any) =>
		mounts?.some(mount => mount.name === row.name)).map((volume: any) => volume.secret ?
			{ ...volume, secret: { defaultMode: 420, optional: false, ...volume.secret } } : volume);
	const result = (resource: string, ...args: string[]) => JSON.parse(kubectl(["get", resource, ...args, "-o", "json"]));
	for (const role of ["api", "worker"] as const) {
		const name = `agent-infra-${role}`;
		const [stored, ...duplicates] = documents.filter(row => row.kind === "Deployment" && row.metadata?.name === name);
		const live = result("deployment", name);
		const replicas = stored?.spec?.replicas;
		assert(stored && !duplicates.length && validKubernetesUid(live.metadata?.uid) &&
			live.metadata.name === name && live.metadata.namespace === namespace && !live.metadata.deletionTimestamp &&
			Number.isSafeInteger(replicas) && replicas > 0 && matchesDeploymentTemplate(live, stored) &&
			Number.isSafeInteger(live.metadata.generation) && live.status?.observedGeneration === live.metadata.generation &&
			live.status.replicas === replicas && live.status.readyReplicas === replicas &&
			live.status.availableReplicas === replicas && live.status.updatedReplicas === replicas, sdkWriteDrift);
		const spec = stored.spec.template.spec;
		const bound = binding(spec, role);
		assert.deepEqual(binding(live.spec.template.spec, role), bound, sdkWriteDrift);
		assert.deepEqual(mountedVolumes(live.spec.template.spec, bound.mounts), mountedVolumes(spec, bound.mounts), sdkWriteDrift);
		const pods = result("pods", "-l", `app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-${role}`).items;
		assert(Array.isArray(pods) && pods.length === replicas, sdkWriteDrift);
		let replicaSet: { name: string; uid: string } | undefined;
		for (const pod of pods) {
			const owners = pod.metadata?.ownerReferences?.filter((owner: any) => owner.controller) ?? [];
			const [owner] = owners;
			const podUid = pod.metadata?.uid;
			const statuses = pod.status?.containerStatuses?.filter((row: any) => row.name === `platform-${role}`) ?? [];
			const imageDigest = /@(sha256:[a-f0-9]{64})$/u.exec(bound.image)?.[1];
			assert(validKubernetesUid(podUid) && !seenPodUids.has(podUid) &&
				owners.length === 1 && owner.kind === "ReplicaSet" && validKubernetesUid(owner.uid) &&
				typeof owner.name === "string" && owner.name.startsWith(`${name}-`) && /^[a-z0-9-]+$/u.test(owner.name) &&
				pod.metadata.namespace === namespace && !pod.metadata.deletionTimestamp &&
				pod.status?.conditions?.some((condition: any) => condition.type === "Ready" && condition.status === "True") &&
				statuses.length === 1 && statuses[0].ready && statuses[0].state?.running && imageDigest &&
				statuses[0].imageID?.endsWith("@" + imageDigest), sdkWriteDrift);
			seenPodUids.add(podUid);
			replicaSet ??= { name: owner.name, uid: owner.uid };
			assert(replicaSet.name === owner.name && replicaSet.uid === owner.uid, sdkWriteDrift);
			assert.deepEqual(binding(pod.spec, role), bound, sdkWriteDrift);
			assert.deepEqual(mountedVolumes(pod.spec, bound.mounts), mountedVolumes(spec, bound.mounts), sdkWriteDrift);
		}
		assert(replicaSet, sdkWriteDrift);
		const controller = result("replicaset", replicaSet.name);
		const parents = controller.metadata?.ownerReferences?.filter((owner: any) => owner.controller) ?? [];
		assert(controller.metadata?.name === replicaSet.name && controller.metadata.uid === replicaSet.uid &&
			controller.metadata.namespace === namespace && !controller.metadata.deletionTimestamp &&
			parents.length === 1 && parents[0].kind === "Deployment" &&
			parents[0].name === name && parents[0].uid === live.metadata.uid, sdkWriteDrift);
		for (const volume of spec.volumes ?? []) {
			if (!bound.mounts?.some((mount: any) => mount.name === volume.name)) continue;
			const name = volume.secret?.secretName;
			assert(typeof name === "string", sdkWriteDrift);
			const secret = result("secret", name);
			if (name === bound.configuration.name) {
				const approved = documents.find(row => row.kind === "Secret" && row.metadata?.name === name &&
					(!row.metadata.namespace || row.metadata.namespace === namespace));
				const files = bound.bootstrap ? ["configuration.mjs", "bootstrap-deployment.mjs"] : ["configuration.mjs"];
				assert(approved?.immutable === true && secret.immutable === true && files.every(file =>
					typeof approved.data?.[file] === "string" && secret.data?.[file] === approved.data[file]), sdkWriteDrift);
			}
			adopted.push(secret);
		}
		adopted.push(live);
	}
	const proofManifest = adopted.map(row => JSON.stringify(row)).join("\n---\n");
	const actual = sdkSessionWritePhase(proofManifest, namespace);
	assert.deepEqual(actual, expected, sdkWriteDrift);
	return expected;
}

export function hasVerifiedPlatformEciAdmission(manifest: string, namespace: string, kubectl: (args: string[]) => string) {
	try {
		const admission = readPlatformSessionAdmissionV1(manifest, namespace, kubectl);
		if (!admission || !isDeepStrictEqual(observedSessionComputes(admission, namespace), ["eci"])) return false;
		const placement = renderedWorkloadPlacementV1(manifest, namespace, admission);
		return isDeepStrictEqual(placement.sessionAdmission, ["eci"]);
	} catch {
		return false;
	}
}
type ImmutableRelease = {
	source: { sha: string };
	manifests: Record<string, { images: Record<string, { digest: string }> }>;
};

export function readSdkSessionRecoveryConfiguration(
	deployment: SessionDeployment,
	namespace: string,
	release: ImmutableRelease,
) {
	const source = release.source.sha;
	const sdkDigest = release.manifests["templates-amd64"]?.images.codex?.digest;
	const workerDigest = release.manifests["platform-amd64"]?.images.platformWorker?.digest;
	assert(/^[a-f0-9]{40}$/u.test(source) && /^sha256:[a-f0-9]{64}$/u.test(sdkDigest ?? ""));
	assert(/^sha256:[a-f0-9]{64}$/u.test(workerDigest ?? ""));
	const spec = deployment.worker.spec.template.spec;
	const workers = spec.containers.filter((candidate: {name: string}) => candidate.name === "platform-worker");
	assert(workers.length === 1 && workers[0].image.endsWith("/platform-worker@" + workerDigest));
	const inspected = workerCapacityMount(spec);
	const secrets = deployment.documents.filter(doc => doc.kind === "Secret" && doc.metadata?.name === inspected.name &&
		(!doc.metadata.namespace || doc.metadata.namespace === namespace));
	assert(secrets.length === 1 && secrets[0].immutable === true);
	const secret = secrets[0];
	const declaration = Buffer.from(secret.data[configurationFile] ?? "", "base64");
	assert(declaration.length && declaration.toString("base64") === secret.data[configurationFile]);
	const policy = JSON.parse(declaration.toString("utf8"));
	assert(policy.schemaVersion === 1 && !policy.sessionRuntimePlacement && !policy.codexSessionExecutor);
	return { source, sdkDigest: sdkDigest!, workerDigest, policy, declaration, secret };
}

function workerCapacityMount(spec: any) {
	const workers = spec.containers.filter((candidate: {name: string}) => candidate.name === "platform-worker");
	assert(workers.length === 1);
	const mount = workers[0].volumeMounts.filter((candidate: {mountPath: string}) => candidate.mountPath === "/var/run/agent-infra/deployment");
	assert(mount.length === 1 && mount[0].readOnly === true && !mount[0].subPath && !mount[0].subPathExpr);
	const mounted = spec.volumes.filter((candidate: {name: string}) => candidate.name === mount[0].name);
	const inspected = configurationMount(spec, "worker");
	assert(mounted.length === 1 && mounted[0].secret?.secretName === inspected.name && !mounted[0].secret.items &&
		mounted[0].secret.optional !== true, "SESSION_RECOVERY_MOUNT_DRIFT");
	return inspected;
}

type RecoveryConfiguration = ReturnType<typeof readSdkSessionRecoveryConfiguration>;

export type VerifySdkSessionRecoveryAdoption = (source: string, files: ResultSnapshot["files"], sdkDigest: string) => void;

/** Add one preflight target with the same SDK and the opposite permitted Session compute. */
export function sdkSessionRecoveryMeasurement(input: {
	manifest: string;
	namespace: string;
	release: ImmutableRelease;
	releaseBinding: { templateId: string; imageDigest: string; driver: string; protocol: string; transport?: string };
	workerBindings: readonly { templateId: string; imageDigest: string; driver: string; protocol: string; transport?: string }[];
}) {
	const { manifest, namespace, release, releaseBinding, workerBindings } = input;
	const deployment = sessionRecoveryDeployment(manifest, namespace);
	if (deployment?.agent !== "eci" || !deployment.admission?.includes("eci") ||
		!deployment.admission.includes("acs")) return;
	const { policy: base, sdkDigest } = readSdkSessionRecoveryConfiguration(deployment, namespace, release);
	const candidates = workerBindings.filter(binding => binding.templateId === "codex" && binding.imageDigest === sdkDigest);
	assert(releaseBinding?.templateId === "codex" && releaseBinding.imageDigest === sdkDigest &&
		releaseBinding.transport === "paseo-sdk-pod" && matchesTemplateDriverProtocol(releaseBinding) &&
		candidates.length === 1 && candidates[0]?.transport === releaseBinding.transport &&
		matchesTemplateDriverProtocol(candidates[0]),
		"SESSION_RECOVERY_RELEASE_DRIFT");
	const session = deployment.session === "acs" ? "eci" : "acs";
	const compute = { agent: deployment.agent, session } as const;
	const policy = { ...base, ...(session === "acs" && { sessionRuntimePlacement: acsPlacement }) };
	return { compute, policy, resourceConfigurationHash: workloadResourceConfigurationHashV1(policy) };
}

/** Both entries share a release digest. Their original resource hashes and evidence remain independent. */
export function approvedSdkSessionRecoveryCapacity(
	configuration: RecoveryConfiguration,
	snapshot: ResultSnapshot,
	session: "eci" | "acs",
	verifyAdoption: VerifySdkSessionRecoveryAdoption,
) {
	const { source, sdkDigest, policy, declaration, secret } = configuration;
	assert.equal(snapshot.source, source);
	assert.equal(snapshot.capacity, preflightCapacityInputSha256(declaration, { agent: "eci", session }));
	verifyAdoption(source, snapshot.files, sdkDigest);
	const profilesBytes = snapshot.files[profileKey]!;
	assert.equal(profilesBytes, secret.data[profileFile], "SESSION_RECOVERY_MOUNT_DRIFT");
	return sdkSessionRecoveryApprovals(configuration, snapshot, session);
}

export function sdkSessionRecoveryApprovals(configuration: RecoveryConfiguration, snapshot: ResultSnapshot, session?: "eci" | "acs") {
	const { source, sdkDigest, policy } = configuration;
	const profiles = sdkSessionRecoveryProfiles(snapshot);
	return Object.fromEntries((["eci", "acs"] as const).map(compute => {
		const selected = { ...policy, sourceSha: source, ...(compute === "acs" && { sessionRuntimePlacement: acsPlacement }) };
		const resourceConfigurationHash = workloadResourceConfigurationHashV1(selected);
		const matches = profiles.filter(row => row.imageDigest === sdkDigest &&
			row.resourceProfileRef === selected.resourceProfileRef &&
			row.resourceConfigurationHash === resourceConfigurationHash);
		assert(matches.length === 1, "SESSION_RECOVERY_CAPACITY_MISSING");
		const profile = matches[0]!;
		const encoded = snapshot.files[`evidence/capacity/${profile.conformanceEvidenceHash}.json`];
		assert(encoded, "SESSION_RECOVERY_CAPACITY_MISSING");
		const bytes = Buffer.from(encoded, "base64");
		validateCapacityBindings([{ source: { kind: "standard", templateId: "codex" } }],
			[{ templateId: "codex", imageDigest: sdkDigest, transport: "paseo-sdk-pod" }],
			selected, profiles, new Map([[sdkDigest, bytes]]), compute, measured => {
				assert(measured.completedAt <= Date.now(), "SESSION_RECOVERY_CAPACITY_CLOCK_INVALID");
				if (compute === session) {
					const preflight = JSON.parse(Buffer.from(snapshot.files["evidence/template-validation/codex/preflight.json"]!, "base64").toString("utf8"));
					assert(measured.completedAt === preflight.validatedAt && measured.modelOperationCount === preflight.modelOperationCount,
						"SESSION_RECOVERY_MODEL_EVIDENCE_DRIFT");
				}
			});
		return [compute, profile];
	})) as Record<"eci" | "acs", ReturnType<typeof parseWorkloadExecutionCapacityV1>>;
}

function sdkSessionRecoveryProfiles(snapshot: ResultSnapshot) {
	const profilesBytes = snapshot.files[profileKey]!;
	const contents = JSON.parse(Buffer.from(profilesBytes, "base64").toString("utf8"));
	assert(contents.schemaVersion === 1 && contents.sourceSha === snapshot.source && Array.isArray(contents.profiles));
	return contents.profiles.map(parseWorkloadExecutionCapacityV1) as ReturnType<typeof parseWorkloadExecutionCapacityV1>[];
}

export function storedSdkSessionRecovery(
	manifest: string, values: { deploymentPreflightResults?: string }, namespace: string, release: ImmutableRelease,
	verifyAdoption: VerifySdkSessionRecoveryAdoption,
	kubectl?: (args: string[]) => string,
) {
	const deployment = sessionRecoveryDeployment(manifest, namespace, kubectl);
	assert(deployment?.admission?.includes("acs") && deployment.admission.includes("eci"));
	const configuration = readSdkSessionRecoveryConfiguration(deployment, namespace, release);
	const [snapshot, extra] = unpack(values.deploymentPreflightResults);
	assert(snapshot && !extra, "SESSION_RECOVERY_CAPACITY_MISSING");
	const capacity = approvedSdkSessionRecoveryCapacity(configuration, snapshot, deployment.session, verifyAdoption);
	const writes = [...deployment.writes, configuration.secret, deployment.worker].map(resource =>
		({ kind: resource.kind as string, name: resource.metadata.name as string, sha256: sha256(JSON.stringify(resource)) }));
	return { configuration, capacity, snapshot, writes, manifestSha256: sha256(manifest), archiveSha256: sha256(values.deploymentPreflightResults!),
		platformAdmissionSha256: deployment.platformAdmissionSha256 };
}

export function assertCompatibleSdkSessionRecoveryPolicy(left: RecoveryConfiguration, right: RecoveryConfiguration) {
	assert(isDeepStrictEqual(left.policy, right.policy), "SESSION_RECOVERY_POLICY_DRIFT");
}

/** Retain the exact approvals already embedded in verified Agents and their archived receipts. */
export function assertRetainsSdkSessionRecoveryCapacity(
	target: ResultSnapshot,
	original: Pick<ReturnType<typeof storedSdkSessionRecovery>, "configuration" | "capacity" | "snapshot">,
	exceptDigest?: string,
) {
	const { resourceProfileRef, resourceConfigurationHash } = original.capacity.acs;
	const originalProfiles = sdkSessionRecoveryProfiles(original.snapshot);
	const targetProfiles = sdkSessionRecoveryProfiles(target);
	const digests = new Set(originalProfiles.filter(profile =>
		profile.resourceProfileRef === resourceProfileRef && profile.resourceConfigurationHash === resourceConfigurationHash).map(profile => profile.imageDigest));
	const eciHash = original.capacity.eci.resourceConfigurationHash;
	let workerBindings: ReturnType<typeof workerConfigurationRecoveryBindings> | undefined;
	for (const profile of originalProfiles) {
		if (profile.imageDigest === exceptDigest || profile.resourceProfileRef !== resourceProfileRef ||
			![eciHash, resourceConfigurationHash].includes(profile.resourceConfigurationHash)) continue;
		const key = `evidence/capacity/${profile.conformanceEvidenceHash}.json`;
		const encoded = original.snapshot.files[key];
		if (!digests.has(profile.imageDigest)) {
			workerBindings ??= workerConfigurationRecoveryBindings(Buffer.from(original.configuration.secret.data["configuration.mjs"], "base64").toString("utf8"));
			const { codexTransports, templateImages } = workerBindings;
			const knownNonSdk = codexTransports.has(profile.imageDigest)
				? codexTransports.get(profile.imageDigest) === undefined
				: [...templateImages.values()].some(images => images.has(profile.imageDigest));
			// A historical digest with no remaining catalog entry can still back an allocation.
			if (knownNonSdk) continue;
		}
		const matches = targetProfiles.filter(next => next.imageDigest === profile.imageDigest &&
			next.resourceProfileRef === profile.resourceProfileRef && next.resourceConfigurationHash === profile.resourceConfigurationHash);
		assert(matches.length === 1 && isDeepStrictEqual(matches[0], profile), "SESSION_RECOVERY_RETAINED_CAPACITY_DRIFT");
		assert(encoded && target.files[key] === encoded &&
			sha256(Buffer.from(target.files[key]!, "base64")) === profile.conformanceEvidenceHash, "SESSION_RECOVERY_RETAINED_EVIDENCE_DRIFT");
	}
}

export function confirmLiveSdkSessionRecovery(
	manifest: string,
	namespace: string,
	kubectl: (args: string[]) => string,
	expectedPlatformAdmissionSha256?: string,
) {
	const expected = sessionRecoveryDeployment(manifest, namespace, kubectl);
	assert(expected);
	assert.equal(expected.platformAdmissionSha256, expectedPlatformAdmissionSha256);
	const get = (kind: string, name: string) => JSON.parse(kubectl(["get", kind, name, "-o", "json"]));
	const policy = get("validatingadmissionpolicy", namespace + computePolicy);
	const binding = get("validatingadmissionpolicybinding", namespace + computePolicy);
	const computeAdmission = [policy, binding];
	if (expected.platformAdmission) {
		// The final read must still refer to the same validated objects and specs.
		for (const [object, kind] of [[policy, "ValidatingAdmissionPolicy"], [binding, "ValidatingAdmissionPolicyBinding"]]) {
			const approved = expected.platformAdmission.find((item: any) => item.kind === kind);
			assert(approved && object.kind === approved.kind && object.apiVersion === approved.apiVersion &&
				object.metadata?.name === approved.metadata.name && object.metadata.uid === approved.metadata.uid &&
				object.metadata.resourceVersion === approved.metadata.resourceVersion &&
				isDeepStrictEqual(object.spec, approved.spec), "SESSION_PLACEMENT_UNPROVEN");
		}
	}
	assert.deepEqual(admittedSessionComputes(computeAdmission, namespace), expected.admission);
	const namedWorker = get("deployment", expected.worker.metadata.name);
	const expectedSpec = expected.worker.spec.template.spec;
	const actualSpec = namedWorker.spec.template.spec;
	const workerImage = (spec: any) => spec.containers.find((container: any) => container.name === "platform-worker")?.image;
	assert.equal(workerImage(actualSpec), workerImage(expectedSpec), "SESSION_RECOVERY_IMAGE_DRIFT");
	assert.deepEqual(codexAcsPlacementV1(namedWorker, namespace), codexAcsPlacementV1(expected.worker, namespace));
	const mount = workerCapacityMount(expectedSpec);
	assert.deepEqual(workerCapacityMount(actualSpec), mount);
	const target = expected.documents.find(doc => doc.kind === "Secret" && doc.metadata.name === mount.name);
	const secret = get("secret", mount.name);
	assert(target?.immutable === true && secret.immutable === true);
	assert.equal(secret.data[profileFile], target.data[profileFile]);
	assert.equal(secret.data[configurationFile], target.data[configurationFile]);
	assert.equal(secret.data["configuration.mjs"], target.data["configuration.mjs"]);
}

export function assertSameSdkSessionRecovery(
	left: RecoveryConfiguration,
	right: RecoveryConfiguration,
) {
	assert(left.source === right.source && left.workerDigest === right.workerDigest && left.sdkDigest === right.sdkDigest &&
		isDeepStrictEqual(left.policy, right.policy), "SESSION_RECOVERY_RELEASE_DRIFT");
}

export function assertSameSdkSessionRecoveryBudget(
	left: ReturnType<typeof approvedSdkSessionRecoveryCapacity>,
	right: ReturnType<typeof approvedSdkSessionRecoveryCapacity>,
) {
	for (const compute of ["eci", "acs"] as const) {
		const { conformanceEvidenceHash: _leftEvidence, ...expected } = left[compute];
		const { conformanceEvidenceHash: _rightEvidence, ...actual } = right[compute];
		assert.deepEqual(actual, expected, "SESSION_RECOVERY_CAPACITY_DRIFT");
	}
}
