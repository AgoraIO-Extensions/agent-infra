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
} from "../../packages/platform-core/src/session-sandbox-reserves.ts";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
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


/** Bind the effective command, immutable image, role and mounted startup inputs. */
export function sessionRecoveryWriterConfigurationV1(
	component: Component,
	specification: unknown,
	readSecret: (name: string) => unknown,
): WriterConfiguration {
	const spec = loose(specification);
	const runtime = loose(spec.containers?.find((entry: any) => entry.name === component));
	assert(typeof runtime.image === "string" && /@sha256:[a-f0-9]{64}$/.test(runtime.image));
	assert(!runtime.envFrom?.length);
	const role = component === "platform-api" ? "api" : "worker";
	const name = role + "-configuration";
	const reference = loose(spec.volumes?.find((item: any) => item.name === name)?.secret);
	assert(!reference.optional && !reference.items && /^[a-z0-9][a-z0-9-]{0,252}$/.test(reference.secretName));
	assert.equal(configurationMount(spec, role).name, reference.secretName);
	const secret = loose(readSecret(reference.secretName));
	assert(secret.kind === "Secret" && secret.metadata?.name === reference.secretName &&
		(!secret.metadata?.namespace || secret.metadata.namespace === namespace) &&
		secret.immutable === true && typeof secret.data?.["configuration.mjs"] === "string");
	return {
		component,
		sha256: sha({
			image: runtime.image,
			command: runtime.command ?? [],
			args: runtime.args ?? [],
			workingDir: runtime.workingDir ?? "",
			env: runtime.env ?? [],
			serviceAccount: spec.serviceAccountName ?? "default",
			configurationMounts: runtime.volumeMounts
				.filter((volume: any) => volume.name === name)
				.sort((left: any, right: any) => left.mountPath.localeCompare(right.mountPath)),
			startupFiles: Object.entries(secret.data)
				.filter(([file]) => file !== "session-compute-recovery.json" && file !== "session-compute-recovery.sha256")
				.sort(([left], [right]) => left.localeCompare(right)),
		}),
	};
}

function renderedWriter(
	resources: readonly unknown[],
	component: Component,
) {
	const workload = component === "platform-api" ? "agent-infra-api" : "agent-infra-worker";
	const objects = resources.map(loose);
	const [deployment, ...other] = objects.filter((item) => item.kind === "Deployment" && item.metadata?.name === workload);
	assert(deployment && other.length === 0);
	const spec = deployment.spec?.template?.spec;
	const readSecret = (name: string) => {
		const [secret, ...others] = objects.filter((item) => item.kind === "Secret" && item.metadata?.name === name);
		assert(secret && others.length === 0);
		return secret;
	};
	return { spec, readSecret };
}

function renderWriters(resources: readonly unknown[]) {
	return components.map((component) => {
		const { spec, readSecret } = renderedWriter(resources, component);
		return sessionRecoveryWriterConfigurationV1(component, spec, readSecret);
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
	effectiveWorkerPolicy: Parameters<typeof assertWorkerCapacityPolicy>[0],
) {
	const rendered = sessionRecoveryDeployment(manifest, namespace);
	assert(rendered);
	const workload = readSdkSessionRecoveryConfiguration(rendered, namespace, release);
	const declared = rendered.session === "acs"
		? { ...workload.policy, sessionRuntimePlacement: { compute: "acs", architecture: "amd64" } }
		: workload.policy;
	const selectedHash = workloadResourceConfigurationHashV1(declared);
	assertWorkerCapacityPolicy(effectiveWorkerPolicy, declared, selectedHash);
	return components.map((component) => {
		const { spec, readSecret } = renderedWriter(rendered.documents, component);
		const configuration = sessionRecoveryWriterConfigurationV1(component, spec, readSecret);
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
		const bytes = readSecret(ref).data["session-reserves.json"];
		// Without the explicit immutable file the startup module can choose the
		// reserve policy on its own. That writer cannot be excluded.
		assert(typeof bytes === "string");
		const { sourceSha, ...reserveInput } = JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
		assert(sourceSha === undefined || sourceSha === release.source.sha);
		const reserves = parseSessionSandboxReserveConfigurationV1(reserveInput as SessionSandboxReserveConfigurationV1);
		assert.equal(reserves.namespace, namespace);
		return {
			...configuration,
			admissions: bindings.filter((binding) =>
				(component === "platform-worker" &&
					binding.resourceConfigurationHash === selectedHash &&
					binding.imageDigest === workload.sdkDigest) ||
				(reserves.enabled && reserves.profiles.some((profile) =>
					profile.resourceConfigurationHash === binding.resourceConfigurationHash &&
					profile.imageDigest === binding.imageDigest,
				)),
			),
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
	const collect = () => {
		const list = read(["get", "pods,deployments,replicasets", "-l",
			"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component in (platform-api,platform-worker)", "-o", "json"]);
		assert(Array.isArray(list.items) && !list.metadata?.continue);
		return list.items.map(loose).sort((left: any, right: any) => String(left.metadata?.uid).localeCompare(String(right.metadata?.uid)));
	};
	const rows = collect();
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
		if (kind === "ReplicaSet") {
			assert(metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "Deployment" && owner.uid === deployment.metadata.uid));
			if (row.spec?.replicas === 0 && !(row.status?.replicas > 0)) continue;
		} else if (kind === "Pod") {
			const parent = rows.find((item: any) => item.kind === "ReplicaSet" && metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "ReplicaSet" && owner.uid === item.metadata.uid));
			assert(parent?.metadata.ownerReferences?.some((owner: any) => owner.controller === true && owner.kind === "Deployment" && owner.uid === deployment.metadata.uid));
			if (["Failed", "Succeeded"].includes(row.status?.phase)) continue;
		} else {
			assert(kind === "Deployment" && row === deployment);
		}
		const spec = kind === "Pod" ? row.spec : row.spec?.template?.spec;
		live.push(sessionRecoveryWriterConfigurationV1(component, spec, (name) => read(["get", "secret", name, "-o", "json"])));
	}
	assert.deepEqual(await readInstallation(), install);
	const boundary = (items: any[]) => items.map((row) => [row.metadata.uid, row.metadata.resourceVersion]);
	assert.deepEqual(boundary(collect()), boundary(rows));
	const writerReadback = SessionRecoveryWriterReadbackV1Schema.parse({
		observedAt: new Date().toISOString(),
		boundarySha256: sha(boundary(rows)),
		...install,
		live: [...new Map(live.map((row) => [row.component + row.sha256, row])).values()],
		target: renderWriters(input.target),
		atomicPeer: renderWriters(input.atomicPeer),
	});
	return {
		writerReadback,
		artifactName: sessionRecoveryWriterArtifactNameV1(input.phase, plan.attempt, input.planSha256, sha(writerReadback)),
	};
}
