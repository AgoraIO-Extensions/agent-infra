import assert from "node:assert/strict";
import { createHash, createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { preflightResultSecret, type createPreflightAttemptStore, type LegacyMeasurementEvidence } from "./preflight-attempts.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";

const namespace = "agent-infra";
const resultNamespace = "agent-infra-deployer";
const ownerLabel = "agent-infra.validation-owner";
const sourceLabel = "agent-infra.validation-source";
const scopeLabel = "agent-infra.validation-scope";
const purpose = "isolated-template-real-model";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const resourceName = /^[a-z0-9][-a-z0-9.]{0,252}$/u;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

type Kubectl = (args: string[], input?: string) => string;
type Reader = ReturnType<typeof previewArtifactReader>;
type Store = ReturnType<typeof createPreflightAttemptStore>;
type Template = "opencode" | "pi";
type PodIdentity = { name: string; uid: string; resourceVersion: string };
type Installation = { clusterUid: string; namespaceUid: string; installationId: string };

// The observed immutable identities for the two receivers in the approved Issue.
// Resource versions are always taken from the live Plan.
const receivers = [
	{
		template: "opencode",
		name: "ack-preflight-opencode-cb3df379",
		uid: "47d9b405-5897-4340-9419-c7e81b54108c",
		owner: "cb3df379-df23-4797-9c95-bd07990116bd",
		appSource: "c6620f15744df7c2be01cdb2d0b142521b6df0f7",
		imageDigest: "sha256:b2a2d645952e48f91622ed3f0db256dcbba2a8d88e2e3f2ded0d2d8131cc164c",
		driver: "acp",
		publicKeySha256: "4c1444f05be9e2492992a8a20ec2d1899051b99fa835de397f0238febb860156",
		pvcUid: "091c1bf1-85b0-4463-b519-22235048ee70",
		pvUid: "77915872-4a99-4f1f-a743-4afa9df051cb",
		serviceMaterialUid: "907de7fc-36ce-42f1-86c2-eca94618b718",
		saUid: "5b0550d9-79b7-47dc-8be3-6c155ed981bf",
		policyUid: "a51c4b7a-c94a-45a5-a0a9-b1168e26d7af",
		candidate: { run: "46544287520", attempt: "1", executorSha: "4ef7cf2bbee9af9960d5c67262b9844476ad52ed",
			id: "15438845284", digest: "sha256:42ebab5e4da71a510150db688e70cdd5d39093d9c1ee32236504554692ec2fd9" },
		applyJob: 142292519879,
	},
	{
		template: "pi",
		name: "ack-preflight-pi-b4f01847",
		uid: "0bfa494a-bb10-4ca9-b845-0c41b140000c",
		owner: "b4f01847-b34c-4813-a0be-50bd6b9baeb8",
		appSource: "eadc4875e9f99682c703c9a027be893da6173470",
		imageDigest: "sha256:61f5876dd98b911edafaa03f13a733f1f06416354242b6ef815e80531a53130c",
		driver: "pi",
		publicKeySha256: "f166cd4839610f5461585e7c313d9d1e69760a1572b46427929384a79083c35b",
		pvcUid: "89ed858b-7f5c-4c9c-88ac-4497a8396103",
		pvUid: "79fcfc73-d7e8-4c2a-b58c-fdafb7eabfcb",
		serviceMaterialUid: "0c9cb62b-5b9c-4bed-bc72-b6061ec7751f",
		saUid: "8ba6878e-fe46-4270-b3f8-54184aa062a6",
		policyUid: "136e5922-d6bf-4521-8583-4c33bf6509c4",
		candidate: { run: "46646499217", attempt: "1", executorSha: "c117e25428dabcc92fde7d089e6a2c5463c03369",
			id: "15489043404", digest: "sha256:e105c94cbb7f42d57b366309d1eb77c4a5ef4c8d13cdd79fad97e4407b9b7920" },
		applyJob: 142657317420,
	},
] as const;

type Receiver = (typeof receivers)[number];

function objectRef(value: any, kind: string, name: string, uid: string, ns?: string) {
	const metadata = value?.metadata;
	assert(value?.kind === kind && metadata?.name === name && metadata.uid === uid &&
		metadata.namespace === ns && !metadata.deletionTimestamp && !metadata.ownerReferences?.length &&
		typeof metadata.resourceVersion === "string" && metadata.resourceVersion.length > 0, "RETIREMENT_OBJECT_CHANGED");
	return { kind, name, uid, resourceVersion: metadata.resourceVersion as string };
}

function readReceiver(kube: Kubectl, target: Receiver) {
	const { name, uid, owner, appSource } = target;
	const get = (kind: string, resourceName: string, projection = "json") =>
		JSON.parse(kube(["-n", namespace, "get", kind, resourceName, "-o", projection]));
	const owned = (value: any) => {
		const labels = value?.metadata?.labels;
		assert(labels?.[ownerLabel] === owner && labels[sourceLabel] === appSource && labels[scopeLabel] === purpose,
			"RETIREMENT_OWNER_CHANGED");
	};
	const pod = get("pod", name);
	const identity = objectRef(pod, "Pod", name, uid, namespace);
	owned(pod);
	const runtime = pod.spec?.containers?.find((item: { name: string }) => item.name === "runtime");
	const running = pod.status?.containerStatuses?.find((item: { name: string }) => item.name === "runtime");
	const imageID = typeof running?.imageID === "string" ? running.imageID.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "") : "";
	const runtimeDigest = imageID.slice(imageID.lastIndexOf("@") + 1);
	assert(running?.ready === true && running.state?.running && runtimeDigest === target.imageDigest, "RETIREMENT_IMAGE_UNCONFIRMED");
	const environment = new Map<string, any>(runtime?.env?.map((item: { name: string }) => [item.name, item]));
	const env = (name: string) => environment.get("AGENT_INFRA_RUNTIME_" + name)?.value;
	const token = environment.get("AGENT_INFRA_RUNTIME_SERVICE_TOKEN")?.valueFrom?.secretKeyRef;
	const key = createPublicKey(env("GRANT_PUBLIC_KEY"));
	assert(pod.status?.phase === "Running" && pod.status.conditions?.some((condition: { type: string; status: string }) =>
		condition.type === "Ready" && condition.status === "True") &&
		pod.spec.restartPolicy === "Never" && pod.spec.automountServiceAccountToken === false && pod.spec.serviceAccountName === name &&
		pod.spec.nodeSelector?.type === "virtual-kubelet" && pod.spec.nodeName?.startsWith("virtual-kubelet-") &&
		runtime?.image?.endsWith(`@${target.imageDigest}`) &&
		env("GRANT_ISSUER") === "ack-template-validation" && env("GRANT_KEY_ID") === "ack-validation-v1" &&
		env("WORKER_ID") === "ack-template-validator" && env("DRIVER") === target.driver &&
		env("AGENT_ID") === `template-validation-agent-${target.template}-${owner.slice(0, 8)}` &&
		env("CONTAINER_BOUNDARY_SCOPE") === name && key.asymmetricKeyType === "ed25519" &&
		sha256(key.export({ type: "spki", format: "der" })) === target.publicKeySha256 &&
		token?.name === name && token.key === "service-token", "RETIREMENT_RUNTIME_BINDING_CHANGED");
	const claims = pod.spec.volumes.filter((item: { persistentVolumeClaim?: object }) => item.persistentVolumeClaim);
	assert(claims.length === 1 && claims[0].persistentVolumeClaim.claimName === name, "RETIREMENT_VOLUME_CHANGED");

	const pvc = get("pvc", name);
	owned(pvc);
	const claim = objectRef(pvc, "PersistentVolumeClaim", name, target.pvcUid, namespace);
	assert(pvc.status?.phase === "Bound" && pvc.spec?.storageClassName === "alicloud-disk-essd" &&
		resourceName.test(pvc.spec?.volumeName ?? ""), "RETIREMENT_VOLUME_CHANGED");
	const pvName = pvc.spec.volumeName as string;
	const pv = JSON.parse(kube(["get", "pv", pvName, "-o", "json"]));
	const volume = objectRef(pv, "PersistentVolume", pvName, target.pvUid);
	assert(pv.status?.phase === "Bound" && pv.spec.storageClassName === pvc.spec.storageClassName &&
		pv.spec.persistentVolumeReclaimPolicy === "Delete" && pv.spec.claimRef?.namespace === namespace &&
		pv.spec.claimRef.name === name && pv.spec.claimRef.uid === claim.uid, "RETIREMENT_VOLUME_CHANGED");
	const secretMetadata = get("secret", name, "jsonpath-as-json={.metadata}")[0];
	const secret = { kind: "Secret", metadata: secretMetadata };
	const sa = get("serviceaccount", name);
	const policy = get("networkpolicy", name);
	for (const value of [secret, sa, policy]) owned(value);
	assert(sa.automountServiceAccountToken === false && policy.spec?.podSelector?.matchLabels?.[ownerLabel] === owner &&
		policy.spec.podSelector.matchLabels[sourceLabel] === appSource &&
		policy.spec.podSelector.matchLabels[scopeLabel] === purpose, "RETIREMENT_DEPENDENCY_CHANGED");

	return {
		...identity, owner, purpose, appSource, sessionCompute: "eci" as const, imageDigest: target.imageDigest, runtimeDigest, template: target.template,
		createdAt: String(pod.metadata.creationTimestamp), driver: target.driver, publicKeySha256: target.publicKeySha256,
		credentialReference: { name, key: "service-token" },
		preserve: {
			claim: { ...claim, phase: "Bound", storageClass: "alicloud-disk-essd" },
			volume: { ...volume, phase: "Bound", reclaimPolicy: "Delete" },
			secret: objectRef(secret, "Secret", name, target.serviceMaterialUid, namespace),
			serviceAccount: objectRef(sa, "ServiceAccount", name, target.saUid, namespace),
			networkPolicy: objectRef(policy, "NetworkPolicy", name, target.policyUid, namespace),
		},
	};
}

function originalEvidence(reader: Reader, workflowId: number, repositoryId: number, target: Receiver, createdAt: string) {
	const candidate = target.candidate;
	const run = Number(candidate.run);
	const route = `actions/runs/${run}/attempts/${candidate.attempt}`;
	const native = reader.json(route);
	const job = reader.json(`actions/jobs/${target.applyJob}`);
	const archive = reader.readVerified(run, `deploy-plan-receipt-${candidate.attempt}`, "deploy-receipt.json");
	assert(native?.id === run && native.run_attempt === Number(candidate.attempt) && native.workflow_id === workflowId &&
		native.head_branch === "main" && native.event === "workflow_dispatch" && native.head_sha === candidate.executorSha &&
		native.status === "completed" && native.conclusion === "cancelled" &&
		job?.id === target.applyJob && job.run_id === run && job.run_attempt === Number(candidate.attempt) &&
		job.name === "Apply" && job.conclusion === "cancelled" && Date.parse(job.started_at) <= Date.parse(createdAt) &&
		Date.parse(createdAt) <= Date.parse(job.completed_at) &&
		archive?.run?.id === run && archive.run.repository_id === repositoryId && archive.run.head_repository_id === repositoryId &&
		archive.run.head_sha === candidate.executorSha && archive.run.head_branch === "main" &&
		archive.id === Number(candidate.id) && archive.digest === candidate.digest, "RETIREMENT_ORIGINAL_EVIDENCE_UNCONFIRMED");
	const receipt = JSON.parse(archive.text);
	assert(receipt.kind === "agent-infra-production-deploy" && receipt.schemaVersion === 1 &&
		receipt.phase === "plan" && receipt.passed === true && receipt.command === "deploy" &&
		receipt.run?.id === candidate.run && receipt.run.attempt === candidate.attempt &&
		receipt.preflight === "required" && receipt.sourceSha === target.appSource, "RETIREMENT_ORIGINAL_EVIDENCE_UNCONFIRMED");
	return {
		candidate, applyJob: target.applyJob, applyConclusion: "cancelled", finishedAt: job.completed_at as string,
		creationAttribution: "unknown", originalOperation: "unknown", originalReadAuthority: "unknown",
		originalRead: "no verified original operation binding",
		oldSubmissionAuthority: "unknown",
	} as const;
}

export async function readLegacyRetirementPlan(input: {
	installation: Installation; target?: Template; workflowId: number; repositoryId: number; expectedActor: string;
}, kube: Kubectl, reader: Reader, store: Store) {
	const { installation, target, workflowId, repositoryId } = input;
	assert(installation && Object.keys(installation).length === 3 &&
		[installation.clusterUid, installation.namespaceUid, installation.installationId].every(value =>
			typeof value === "string" && uuid.test(value)), "RETIREMENT_INSTALLATION_INVALID");
	const system = JSON.parse(kube(["get", "namespace", "kube-system", "-o", "json"]));
	const live = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"]));
	objectRef(system, "Namespace", "kube-system", installation.clusterUid);
	objectRef(live, "Namespace", namespace, installation.namespaceUid);
	assert(live.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === installation.installationId, "RETIREMENT_INSTALLATION_CHANGED");
	const actor: unknown = JSON.parse(kube(["auth", "whoami", "-o", "json"])).status?.userInfo?.username;
	assert(actor === input.expectedActor, "RETIREMENT_IDENTITY_UNCONFIRMED");
	const selected = receivers.filter(item => !target || item.template === target);
	assert(selected.length > 0, "RETIREMENT_TARGET_INVALID");
	const evidence = await store.legacyRetirementEvidence(selected.map(item => item.uid));
	assert(evidence.priorClaims.every(claim => claim.notSent === true), "RETIREMENT_ALREADY_RESERVED");
	const targets = selected.map((item) => {
		const pod = readReceiver(kube, item);
		const retainedProfiles = evidence.archives.filter(archive => archive.source === item.appSource)
			.flatMap(archive => {
				const raw = Buffer.from(archive.files["worker/execution-capacity-profiles.json"]!, "base64");
				const profiles = JSON.parse(raw.toString("utf8")).profiles;
				assert(Array.isArray(profiles), "RETIREMENT_ARCHIVE_INVALID");
				return profiles.some(profile => profile.imageDigest === item.imageDigest)
					? [{ capacityInputSha256: archive.capacity, profilesSha256: sha256(raw) }] : [];
			});
		return { ...pod, original: { ...originalEvidence(reader, workflowId, repositoryId, item, pod.createdAt),
			retainedProfiles, profileAttribution: "unknown" as const } };
	});
	return {
		installation, namespace, identitySha256: sha256(input.expectedActor), protectedResults: { uid: evidence.uid, archiveSha256: evidence.archiveSha256, priorClaims: evidence.priorClaims },
		targets, risk: "Pod removal ends live receiver access. The original operation and original read authority are unknown. The bound volumes and dependency objects are retained.",
	};
}

export type LegacyRetirementPlan = Awaited<ReturnType<typeof readLegacyRetirementPlan>>;

/** The exact UID and resourceVersion gate the API server's only mutation of a workload. */
export function deletePlannedLegacyReceiver(ns: string, { name, uid, resourceVersion }: PodIdentity, kube: Kubectl) {
	try {
		kube(["delete", "--raw", `/api/v1/namespaces/${ns}/pods/${name}`, "-f", "-"], JSON.stringify({
			apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: "Orphan", preconditions: { uid, resourceVersion },
		}));
	} catch {
		try {
			const current = kube(["-n", ns, "get", "pod", name, "--ignore-not-found", "-o", "json"]).trim();
			if (!current) return "original-absent" as const;
			const currentUid = JSON.parse(current).metadata?.uid;
			if (currentUid && currentUid !== uid) return "replacement" as const;
		} catch { /* A failed read cannot resolve an ambiguous DELETE. */ }
		return "unknown" as const;
	}
	return "accepted" as const;
}

export async function retireApprovedLegacyReceiver(ns: string, target: PodIdentity, kube: Kubectl,
	reserve: () => Promise<() => Promise<void>>, revalidate: () => void) {
	const recordNotSent = await reserve();
	try {
		revalidate();
	} catch (error) {
		await recordNotSent();
		throw error;
	}
	// Any return or failure after this boundary leaves the original reservation blocking future sends.
	return deletePlannedLegacyReceiver(ns, target, kube);
}

export async function applyLegacyRetirement(plan: LegacyRetirementPlan, current: () => Promise<LegacyRetirementPlan>,
	kube: Kubectl, store: Store, artifact: LegacyMeasurementEvidence, applyRun: string,
	checkSource: () => void, outcomes: Array<{ uid: string; outcome: ReturnType<typeof deletePlannedLegacyReceiver> }>) {
	assert(isDeepStrictEqual(await current(), plan), "RETIREMENT_PLAN_CHANGED");
	for (const target of plan.targets) {
		assert(kube(["-n", namespace, "auth", "can-i", "delete", `pods/${target.name}`]).trim() === "yes",
			"RETIREMENT_PERMISSION_DENIED");
	}
	assert(kube(["-n", resultNamespace, "auth", "can-i", "patch", `secrets/${preflightResultSecret}`]).trim() === "yes",
		"RETIREMENT_PERMISSION_DENIED");
	for (const target of plan.targets) {
		const pinned = receivers.find(item => item.name === target.name && item.uid === target.uid);
		const { original, ...approved } = target;
		assert(pinned && isDeepStrictEqual(readReceiver(kube, pinned), approved), "RETIREMENT_TARGET_CHANGED");
		checkSource();
		const reserve = () => store.reserveLegacyReceiverRetirement({
			...plan.installation, appSource: pinned.appSource, templateId: pinned.template, imageDigest: pinned.imageDigest, sessionCompute: target.sessionCompute,
		}, { podUid: target.uid, plan: artifact, applyRun }, {
			boundaryRef: `legacy-receiver-${target.uid}`, evidenceSha256: sha256(JSON.stringify(target)), history: [original.candidate],
		}, plan.protectedResults);
		const outcome = await retireApprovedLegacyReceiver(namespace, target, kube, reserve, () => {
			checkSource();
			assert(isDeepStrictEqual(readReceiver(kube, pinned), approved), "RETIREMENT_TARGET_CHANGED");
		});
		outcomes.push({ uid: target.uid, outcome });
		assert(outcome === "accepted" || outcome === "original-absent", "RETIREMENT_DELETE_UNCONFIRMED");
	}
}
