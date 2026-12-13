import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";
import { installedNamespaceUid, namespaceBindingLabel, namespaceUidPattern, positiveInteger, writerIdentity } from "./bootstrap.ts";
import { readCaller, readPrivate, writeExclusiveOutput } from "./bootstrap-resume.ts";
import { pullAdmissionObjects, pullGuardName, pullOwnerLabel, reviewedProbeNodes, runtimeColdStartPods, runtimeProbeName } from "./pull-admission.ts";
import { pullIsolationCheckpoint, pullReviewDeclarations, verifyPullIsolation } from "./pull-isolation.ts";
import { readHarborSource, stagePullMaterial, verifyPullMaterialReceipt, verifyPullSecretMetadata, verifyRegistryPull } from "./pull-material.ts";
import { receiverRuntime } from "./runtime.ts";
import { productionDeployServiceAccount } from "../production-receiver-permissions.ts";
import {
	controllerDeployment,
	controllerNamespace,
	declaredObjects,
	digest,
	ingressControllerDigest,
	materialName,
	managedKey,
	namespace,
	qualified,
	receiverName,
	runtimePullSecret,
	sha256,
	tlsName,
} from "./objects.ts";
import {
	authorizationsPath,
	hostFor,
	instanceId,
	manifestPath,
	readMaterial,
	sides,
} from "./receiver.ts";

import { auditedCreationFromEvent } from "./restore.ts";

const installerConfig = process.env.ACK_4438_INSTALLER_KUBECONFIG;
const quota = "agent-infra-ack-quota";
const secretsCount = "count/secrets";

function check(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

export function pairedInputs(paths: string[]) {
	check(
		paths.length === 2 && paths[0] !== paths[1],
		"ACK_4438_MATERIAL_FILES_REQUIRED",
	);
	const pair = sides.map((side, index) => {
		const raw: unknown = JSON.parse(readFileSync(paths[index]!, "utf8"));
		return { side, raw, ...readMaterial(side, raw) };
	});
	check(
		pair[0]!.credential !== pair[1]!.credential,
		"ACK_4438_MATERIAL_SCOPE_OVERLAP",
	);
	for (const [index, material] of pair.entries()) {
		const other = pair[1 - index]!.credential;
		check(
			[...material.subjects.values()].every((entry) =>
				Object.values(entry).every((value) => !value.includes(other)),
			),
			"ACK_4438_MATERIAL_SCOPE_OVERLAP",
		);
	}
	return pair;
}

function kubectlResult(args: string[], data?: object) {
	check(installerConfig, "ACK_4438_INSTALLER_KUBECONFIG_REQUIRED");
	return spawnSync(
		"kubectl",
		[
			"--kubeconfig",
			installerConfig,
			"--namespace",
			namespace,
			"--request-timeout=15s",
			...args,
		],
		{
			input: data && JSON.stringify(data),
			encoding: "utf8",
			timeout: 20_000,
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
}

function kubectl(args: string[], data?: object) {
	const result = kubectlResult(args, data);
	check(result.status === 0, "ACK_4438_INSTALLER_API_FAILED");
	return result.stdout.trim();
}

function verifyNamespace(namespaceUid: string, kube = kubectl) {
	check(
		namespaceUidPattern.test(namespaceUid) &&
			kube([
				"get",
				"namespace",
				namespace,
				"-o",
				"jsonpath={.metadata.uid}",
			]) === namespaceUid,
		"ACK_4438_INSTALLER_NAMESPACE_MISMATCH",
	);
}

function quotaPlan(namespaceUid: string, needed: number, kube = kubectl) {
	verifyNamespace(namespaceUid, kube);
	const resource = JSON.parse(
		kube(["get", "resourcequota", quota, "-o", "json"]),
	);
	const hard = Number(resource.status?.hard?.[secretsCount]);
	const used = Number(resource.status?.used?.[secretsCount]);
	check(
		Number.isSafeInteger(hard) &&
			Number.isSafeInteger(used) &&
			hard >= used &&
			hard === Number(resource.spec?.hard?.[secretsCount]),
		"ACK_4438_INSTALLER_QUOTA_UNKNOWN",
	);
	return {
		quota,
		hard,
		used,
		requestedHard: Math.max(hard, used + needed),
		resourceVersion: resource.metadata.resourceVersion,
	};
}

type MaterialReceipt = {
	kind: "Secret";
	name: string;
	namespaceUid: string;
	uid: string;
};

export function stageMaterials(
	namespaceUid: string,
	paths: string[],
	previous: MaterialReceipt[] = [],
	kube = kubectl,
	emit = (record: MaterialReceipt) => console.log(JSON.stringify(record)),
) {
	verifyNamespace(namespaceUid, kube);
	const secrets = pairedInputs(paths).map(({ side, raw }) => ({
		apiVersion: "v1",
		kind: "Secret",
		immutable: true,
		type: "Opaque",
		metadata: {
			namespace,
			name: materialName(side),
			labels: { "agent-infra.agora.io/acceptance-receiver": receiverName },
		},
		stringData: { "material.json": JSON.stringify(raw) },
	}));
	check(
		previous.length <= sides.length &&
			new Set(previous.map(({ name }) => name)).size === previous.length &&
			previous.every(
				(record) =>
					record.kind === "Secret" &&
					record.namespaceUid === namespaceUid &&
					namespaceUidPattern.test(record.uid) &&
					secrets.some(({ metadata }) => metadata.name === record.name),
			),
		"ACK_4438_MATERIAL_RECEIPT_INVALID",
	);
	const missing = [];
	for (const object of secrets) {
		const { name, labels } = object.metadata;
		const known = previous.find((record) => record.name === name);
		const raw = kube([
			"get",
			"secret",
			name,
			"--ignore-not-found",
			"-o",
			"json",
		]);
		const live = raw ? JSON.parse(raw) : null;
		check(
			known
				? live?.metadata?.uid === known.uid &&
						live.immutable === true &&
						live.type === object.type &&
						Object.entries(labels).every(
							([key, value]) => live.metadata.labels?.[key] === value,
						) &&
						live.data?.["material.json"] ===
							Buffer.from(object.stringData["material.json"]).toString("base64")
				: !live,
			"ACK_4438_MATERIAL_OWNERSHIP_MISMATCH",
		);
		if (known) emit({ kind: "Secret", name, namespaceUid, uid: known.uid });
		else missing.push(object);
	}
	const plan = pullQuota(namespaceUid, kube);
	check(
		plan.hard === plan.requestedHard,
		"ACK_4438_INSTALLER_SECRET_QUOTA_REQUIRED",
	);
	for (const object of missing) {
		kube(["create", "--dry-run=server", "-f", "-", "-o", "name"], object);
	}
	for (const object of missing) {
		verifyNamespace(namespaceUid, kube);
		const uid = kube(
			["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"],
			object,
		);
		check(
			namespaceUidPattern.test(uid),
			"ACK_4438_INSTALLER_SECRET_UID_MISSING",
		);
		emit({ kind: "Secret", name: object.metadata.name, namespaceUid, uid });
	}
}

const read = (args: string[]) => JSON.parse(kubectl(["get", ...args, "-o", "json"]));

function verifyPullNamespace() {
	const live = read(["namespace", namespace]);
	check(live.metadata?.name === namespace && live.metadata.uid === installedNamespaceUid &&
		live.metadata.labels?.[namespaceBindingLabel] === installedNamespaceUid &&
		live.status?.phase === "Active" && !live.metadata.deletionTimestamp,
		"ACK_4438_INSTALLER_NAMESPACE_MISMATCH");
}

function verifyGuardObjects(objects: ReturnType<typeof pullAdmissionObjects>) {
	return digest(objects.map((declaration) => {
		const live = read([declaration.kind.toLowerCase() + "." + declaration.apiVersion.split("/")[0], declaration.metadata.name]);
		check(live.kind === declaration.kind && live.apiVersion === declaration.apiVersion &&
			live.metadata?.name === declaration.metadata.name && namespaceUidPattern.test(live.metadata.uid ?? "") &&
			positiveInteger.test(live.metadata.resourceVersion ?? "") && !live.metadata.deletionTimestamp &&
			digest(live.spec) === digest(declaration.spec) &&
			(declaration.kind !== "ValidatingAdmissionPolicy" ||
				(live.status?.observedGeneration === live.metadata.generation && !live.status?.typeChecking?.expressionWarnings?.length)),
			"ACK_4438_PULL_GUARD_DRIFT");
		return { name: live.metadata.name, kind: live.kind, uid: live.metadata.uid,
			resourceVersion: live.metadata.resourceVersion, spec: digest(live.spec) };
	}));
}

function authorizationState() {
	return digest(["clusterroles", "clusterrolebindings", "roles", "rolebindings"].map((resource) => {
		const response = read([resource]);
		check(Array.isArray(response.items) && !response.metadata?.continue, "ACK_4438_PULL_AUTHORIZATION_UNVERIFIED");
		return response.items;
	}));
}

export function pullQuota(namespaceUid: string, kube = kubectl) {
	verifyNamespace(namespaceUid, kube);
	const names = [...sides.map(materialName), tlsName, runtimePullSecret];
	const missing = names.filter((name) => !kube(["get", "secret", name, "--ignore-not-found", "-o", "name"]));
	const raw = kube(["get", "certificate.cert-manager.io", tlsName, "--ignore-not-found", "-o", "json"]);
	const certificate = raw ? JSON.parse(raw) : undefined;
	const temporary = certificate?.status?.nextPrivateKeySecretName;
	let reserve = 1;
	if (certificate) {
		check(certificate.apiVersion === "cert-manager.io/v1" && certificate.kind === "Certificate" &&
			certificate.metadata?.name === tlsName && certificate.metadata.namespace === namespace &&
			namespaceUidPattern.test(certificate.metadata.uid ?? "") && !certificate.metadata.deletionTimestamp &&
			certificate.spec?.secretName === tlsName, "ACK_4438_INSTALLER_TLS_OWNERSHIP_MISMATCH");
	}
	if (temporary !== undefined) {
		check(typeof temporary === "string" && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(temporary) && !names.includes(temporary),
			"ACK_4438_INSTALLER_TLS_OWNERSHIP_MISMATCH");
		const output = kube(["get", "secret", temporary, "--ignore-not-found",
			"-o", "jsonpath={.metadata}"]);
		if (output) {
			const metadata = JSON.parse(output);
			check(metadata.name === temporary && metadata.namespace === namespace && !metadata.deletionTimestamp &&
				namespaceUidPattern.test(metadata.uid ?? "") &&
				metadata.labels?.["cert-manager.io/next-private-key"] === "true" &&
				metadata.ownerReferences?.some((owner: Record<string, unknown>) =>
					owner.apiVersion === certificate.apiVersion && owner.kind === certificate.kind &&
					owner.name === tlsName && owner.uid === certificate.metadata.uid && owner.controller === true),
				"ACK_4438_INSTALLER_TLS_OWNERSHIP_MISMATCH");
			reserve = 0;
		}
	}
	return quotaPlan(namespaceUid, missing.length + reserve, kube);
}

export function existingPullConsumer(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(existingPullConsumer);
	if (value && typeof value === "object") return Object.values(value).some(existingPullConsumer);
	return value === runtimePullSecret;
}

function verifyNoExistingPullConsumer() {
	for (const resource of ["pods", "deployments.apps", "replicasets.apps", "daemonsets.apps",
		"statefulsets.apps", "jobs.batch", "cronjobs.batch", "replicationcontrollers", "serviceaccounts"]) {
		const list = read([resource]);
		check(Array.isArray(list.items) && !list.metadata?.continue && list.items.every((object: { spec?: unknown; imagePullSecrets?: unknown; secrets?: unknown }) =>
			!existingPullConsumer([object.spec, object.imagePullSecrets, object.secrets])),
			"ACK_4438_EXISTING_PULL_CONSUMER");
	}
}

async function pullOperation(operation: string, args: string[]) {
	const [callerPath, nodesPath, ownerId, repositoryId, output, proofPath, sourcePath, previousPath] = args;
	check(callerPath && nodesPath && ownerId && repositoryId && output, "ACK_4438_PULL_INPUT_REQUIRED");
	check(!lstatSync(output, { throwIfNoEntry: false }), "ACK_4438_PULL_RECEIPT_ALREADY_EXISTS");
	const writer = writerIdentity(ownerId, repositoryId);
	const callerFingerprint = readCaller(callerPath);
	const confirmCaller = () => {
		const caller = JSON.parse(kubectl(["auth", "whoami", "-o", "json"])).status?.userInfo?.username;
		check(typeof caller === "string" && caller !== writer && sha256(caller) === callerFingerprint,
			"ACK_4438_PULL_INSTALLER_MISMATCH");
		verifyPullNamespace();
		return caller;
	};
	const caller = confirmCaller();
	const nodes = reviewedProbeNodes(JSON.parse(readPrivate(nodesPath)));
	const controller = (kind: string) => read([kind, controllerDeployment, "--namespace", controllerNamespace]);
	const service = controller("service");
	const controllerDigest = ingressControllerDigest(controller("deployment"), controller("configmap"), service);
	const https = service.spec?.ports?.filter((port: { name?: string }) => port.name === "https") ?? [];
	check(controllerDigest && https.length === 1, "ACK_4438_NETWORK_EVIDENCE_DRIFT");
	const egress = { ip: service.spec.clusterIP, port: https[0].port };
	const runtime = receiverRuntime(process.env, process.env.ACK_4438_REVIEWED_SHA ?? "");
	const guard = pullAdmissionObjects(runtime.image, caller, writer, nodes, egress);
	const deployments = declaredObjects(undefined, runtime.image, true).objects.filter(({ kind }) => kind === "Deployment");
	const pods = runtimeColdStartPods(deployments, nodes, egress);
	const save = (result: unknown) => writeExclusiveOutput(output, JSON.stringify(result) + "\n");

	if (operation === "plan-pull-guard") {
		save({ apiVersion: "v1", kind: "List", items: guard });
		return;
	}
	const absentProbe = () => check(!kubectl(["get", "pod", runtimeProbeName, "--ignore-not-found", "-o", "name"]), "ACK_4438_PULL_PROBE_PRESENT");
	const ledger = () => {
		confirmCaller();
		check(ingressControllerDigest(controller("deployment"), controller("configmap"), controller("service")) === controllerDigest,
			"ACK_4438_NETWORK_EVIDENCE_DRIFT");
		return { guardSha256: verifyGuardObjects(guard), authorizationSha256: authorizationState() };
	};
	const dryRun = (object: object) => kubectl(["create", "--dry-run=server", "-f", "-", "-o", "name"], object);
	const readPullMetadata = () => {
		const raw = kubectl(["get", "secret", runtimePullSecret, "--ignore-not-found",
			"-o", 'jsonpath={.apiVersion}|{.kind}|{.immutable}|{.type}|{.metadata}']);
		if (!raw) return undefined;
		const [apiVersion, kind, immutable, type, ...metadata] = raw.split("|");
		return { apiVersion, kind, immutable: immutable === "true", type, metadata: JSON.parse(metadata.join("|")) };
	};
	const verifyExisting = (known: Parameters<typeof verifyPullSecretMetadata>[1], version?: string) => {
		const revision = verifyPullSecretMetadata(readPullMetadata(), known);
		check(version && BigInt(revision.resourceVersion) >= BigInt(version), "ACK_4438_PULL_SECRET_READBACK_MISMATCH");
		return revision;
	};
	const verifyGuards = (material?: import("./pull-material.ts").PullMaterialReceipt) => {
		verifyNoExistingPullConsumer();
		const denied = (object: object, policy: string, args = ["create", "--dry-run=server", "-f", "-", "-o", "name"]) => {
			const result = kubectlResult(args, object);
			check(result.status === 1 && result.stderr.includes(`ValidatingAdmissionPolicy '${policy}' with binding '${policy}'`) &&
				result.stderr.includes("Receiver pull material is restricted to the reviewed installation"),
				"ACK_4438_PULL_PROBE_DENIAL_UNVERIFIED");
		};
		for (const pod of pods) dryRun(pod);
		const wrongPod = (change: (pod: (typeof pods)[number]) => void) => {
			const pod = structuredClone(pods[0]);
			change(pod);
			denied(pod, pullGuardName);
		};
		wrongPod((pod) => { pod.spec.containers[0].command = ["node"]; });
		wrongPod((pod) => { Object.assign(pod.spec.containers[0], { image: "registry.invalid/wrong@sha256:" + "1".repeat(64) }); });
		wrongPod((pod) => { Object.assign(pod.spec, { imagePullSecrets: [{ name: "unexpected" }] }); });
		wrongPod((pod) => { pod.spec.nodeSelector["kubernetes.io/hostname"] = "unreviewed-eci"; });
		wrongPod((pod) => { Object.assign(pod.spec, { volumes: [{ name: "extra", emptyDir: {} }] }); });
		wrongPod((pod) => { Object.assign(pod.spec, { automountServiceAccountToken: true }); });
		wrongPod((pod) => { pod.metadata.name = "unrelated-workload"; });
		const account = { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: runtimeProbeName, namespace } };
		dryRun(account);
		denied({ ...account, imagePullSecrets: [{ name: runtimePullSecret }] }, pullGuardName + "-accounts");
		denied({ ...account, secrets: [{ name: runtimePullSecret }] }, pullGuardName + "-accounts");
		const secret = {
			apiVersion: "v1", kind: "Secret", type: "kubernetes.io/dockerconfigjson", immutable: true,
			metadata: { name: runtimePullSecret, namespace,
				labels: { [managedKey]: receiverName, [pullOwnerLabel]: installedNamespaceUid } },
			stringData: { ".dockerconfigjson": JSON.stringify({ auths: {} }) },
		};
		if (material) {
			const before = verifyExisting(material.uid, material.resourceVersion);
			const target = `/api/v1/namespaces/${namespace}/secrets/${runtimePullSecret}?dryRun=All`;
			const args = ["delete", "--raw", target, "-f", "-"];
			const deletion = { apiVersion: "v1", kind: "DeleteOptions", dryRun: ["All"] };
			denied(deletion, pullGuardName + "-secret", args);
			kubectl(args, { ...deletion, preconditions: { uid: material.uid } });
			check(verifyExisting(material.uid, material.resourceVersion).resourceVersion === before.resourceVersion,
				"ACK_4438_PULL_SECRET_READBACK_MISMATCH");
		} else {
			check(!readPullMetadata(), "ACK_4438_PULL_SECRET_OWNERSHIP_MISMATCH");
			denied({ ...secret, immutable: false }, pullGuardName + "-secret");
			dryRun(secret);
		}
		for (const deployment of deployments) {
			const foreign = structuredClone(deployment);
			foreign.metadata.name += "-synthetic";
			denied(foreign, pullGuardName + "-controllers");
		}
	};
	if (operation === "pull-isolation-inputs") {
		absentProbe();
		const snapshot = ledger();
		const previous = proofPath ? JSON.parse(readPrivate(proofPath)) : undefined;
		if (proofPath) check(verifyPullMaterialReceipt(previous, runtime.image, runtime.mirrorReceiptSha256),
			"ACK_4438_PULL_MATERIAL_RECEIPT_REQUIRED");
		verifyGuards(previous);
		check(digest(ledger()) === digest(snapshot), "ACK_4438_PULL_ISOLATION_DRIFT");
		save({ namespaceUid: installedNamespaceUid, ...snapshot,
			checkpoint: pullIsolationCheckpoint(snapshot.guardSha256, snapshot.authorizationSha256),
			reviews: pullReviewDeclarations(), quota: pullQuota(installedNamespaceUid) });
		return;
	}

	const currentProduction = writer.replace(":environment:ack-4438-receivers", ":environment:production");
	const actors = { restore: writer, production: currentProduction, productionDelegate: productionDeployServiceAccount,
		ordinary: "system:serviceaccount:" + namespace + ":default" };
	const verifyIsolation = (proof: Parameters<typeof verifyPullIsolation>[0]) => {
		const snapshot = ledger();
		return verifyPullIsolation(proof, snapshot.guardSha256, snapshot.authorizationSha256, actors);
	};
	if (operation === "plan-pull-probes") {
		check(proofPath, "ACK_4438_PULL_MATERIAL_RECEIPT_REQUIRED");
		const material = JSON.parse(readPrivate(proofPath));
		check(verifyPullMaterialReceipt(material, runtime.image, runtime.mirrorReceiptSha256), "ACK_4438_PULL_MATERIAL_RECEIPT_REQUIRED");
		absentProbe();
		check(sourcePath && verifyIsolation(JSON.parse(readPrivate(sourcePath))) === material.isolation,
			"ACK_4438_PULL_ISOLATION_DRIFT");
		verifyNoExistingPullConsumer();
		verifyExisting(material.uid, material.resourceVersion);
		for (const pod of pods) dryRun(pod);
		save({ namespaceUid: installedNamespaceUid, controllerDigest, image: runtime.publicImage, pullUid: material.uid, pods });
		return;
	}

	check(operation === "stage-pull" && proofPath && sourcePath &&
		sourcePath.endsWith("/agent-infra/.secrets/prod/external/harbor-dockerconfig.json"), "ACK_4438_PULL_INPUT_REQUIRED");
	const proof = JSON.parse(readPrivate(proofPath));
	const previous = previousPath ? JSON.parse(readPrivate(previousPath)) : undefined;
	if (previousPath) check(verifyPullMaterialReceipt(previous, runtime.image, runtime.mirrorReceiptSha256),
		"ACK_4438_PULL_MATERIAL_RECEIPT_REQUIRED");
	const receipt = await stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, {
		protect() {
			absentProbe();
			const isolation = verifyIsolation(proof);
			verifyGuards(previous);
			check(verifyIsolation(proof) === isolation, "ACK_4438_PULL_ISOLATION_DRIFT");
			return isolation;
		},
		quota() {
			const plan = pullQuota(installedNamespaceUid);
			check(plan.hard === plan.requestedHard, "ACK_4438_INSTALLER_SECRET_QUOTA_REQUIRED");
			check(!kubectl(["get", "pod", runtimeProbeName, "--ignore-not-found", "-o", "name"]),
				"ACK_4438_PULL_PROBE_PRESENT");
		},
		source: () => readHarborSource(sourcePath),
		registry: verifyRegistryPull,
		read() {
			const raw = kubectl(["get", "secret", runtimePullSecret, "--ignore-not-found", "-o", "json"]);
			return raw ? JSON.parse(raw) : undefined;
		},
		create(secret, dryRun) {
			return JSON.parse(kubectl(["create", ...(dryRun ? ["--dry-run=server"] : []), "-f", "-", "-o", "json"], secret));
		},
	}, previous);
	save(receipt);
}

async function verifiedSans(host: string) {
	await new Promise<void>((resolve, reject) => {
		const socket = connect({
			host,
			port: 443,
			servername: host,
			rejectUnauthorized: true,
		});
		socket.setTimeout(10_000, () =>
			socket.destroy(new Error("ACK_4438_TLS_TIMEOUT")),
		);
		socket.on("error", reject);
		socket.once("secureConnect", () => {
			const sans = socket
				.getPeerX509Certificate()
				?.subjectAltName?.split(", ")
				.sort();
			const expected = sides.map((side) => `DNS:${hostFor(side)}`).sort();
			socket.end();
			if (JSON.stringify(sans) === JSON.stringify(expected)) resolve();
			else reject(new Error("ACK_4438_TLS_SAN_MISMATCH"));
		});
	});
}

async function checkField(paths: string[]) {
	const pair = pairedInputs(paths);
	for (const [index, material] of pair.entries()) {
		const { side, credential, subjects } = material;
		const host = hostFor(side);
		await verifiedSans(host);
		const request = (
			path: string,
			token: string,
			body?: { schemaVersion: 1; subjectId: string },
		) =>
			fetch(`https://${host}${path}`, {
				method: body ? "POST" : "GET",
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
					...(body && { "content-type": "application/json" }),
				},
				...(body && { body: JSON.stringify(body) }),
				redirect: "error",
				signal: AbortSignal.timeout(12_000),
			});
		const manifest = await request(manifestPath, credential);
		check(manifest.ok, "ACK_4438_FIELD_MANIFEST_FAILED");
		const manifestValue = await manifest.json();
		check(
			manifestValue.schemaVersion === 1 &&
				manifestValue.instanceId === instanceId &&
				JSON.stringify(manifestValue.capabilities) ===
					JSON.stringify(["model-authorization"]),
			"ACK_4438_FIELD_MANIFEST_MISMATCH",
		);
		const denied = await request(manifestPath, pair[1 - index]!.credential);
		check(denied.status === 403, "ACK_4438_FIELD_CROSS_SIDE_NOT_DENIED");
		await denied.body?.cancel();
		for (const approved of subjects.values()) {
			const { subjectId, ref, displayName, version } = approved;
			const response = await request(authorizationsPath, credential, {
				schemaVersion: 1,
				subjectId,
			});
			check(response.ok, "ACK_4438_FIELD_AUTHORIZATION_FAILED");
			const data = await response.json();
			check(
				data.schemaVersion === 1 &&
					data.instanceId === instanceId &&
					data.subjectId === subjectId &&
					data.items?.length === 1 &&
					data.items[0]?.ref === ref &&
					data.items[0]?.displayName === displayName,
				"ACK_4438_FIELD_AUTHORIZATION_MISMATCH",
			);
			const receipt = response.headers.get("x-agent-infra-receipt-id");
			check(
				receipt && namespaceUidPattern.test(receipt),
				"ACK_4438_FIELD_RECEIPT_MISSING",
			);
			console.log(
				JSON.stringify({
					side,
					host,
					instanceId,
					query: "model-authorization",
					receipt,
					authorizationVersion: version,
					tls: "verified",
				}),
			);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const [operation, ...args] = process.argv.slice(2);
		switch (operation) {
			case "plan-pull-guard":
			case "pull-isolation-inputs":
			case "stage-pull":
			case "plan-pull-probes":
				await pullOperation(operation, args);
				break;
			case "quota-plan":
				console.log(JSON.stringify(pullQuota(args[0] ?? "")));
				break;
			case "stage": {
				check(
					args.length === 3 || args.length === 4,
					"ACK_4438_MATERIAL_FILES_REQUIRED",
				);
				const previous = args[3] ? readFileSync(args[3], "utf8").trim() : "";
				stageMaterials(
					args[0] ?? "",
					args.slice(1, 3),
					previous ? previous.split("\n").map((line) => JSON.parse(line)) : [],
				);
				break;
			}
			case "network-controller": {
				const read = (kind: string) =>
					JSON.parse(
						kubectl([
							"get",
							kind,
							controllerDeployment,
							"--namespace",
							controllerNamespace,
							"-o",
							"json",
						]),
					);
				const digest = ingressControllerDigest(
					read("deployment"),
					read("configmap"),
					read("service"),
				);
				check(digest, "ACK_4438_NETWORK_EVIDENCE_DRIFT");
				console.log(digest);
				break;
			}
			case "audit-create": {
				const [eventPath, receiptPath, ownerId, repositoryId] = args;
				check(
					eventPath && receiptPath && ownerId && repositoryId,
					"ACK_4438_AUDIT_INPUT_REQUIRED",
				);
				const original = JSON.parse(readFileSync(receiptPath, "utf8"));
				console.log(
					JSON.stringify(
						auditedCreationFromEvent(
							JSON.parse(readFileSync(eventPath, "utf8")),
							original,
							writerIdentity(ownerId, repositoryId),
							(target) => {
								verifyNamespace(original.namespaceUid);
								return JSON.parse(
									kubectl(["get", qualified(target), "-o", "json"]),
								);
							},
						),
					),
				);
				break;
			}
			case "verify":
				await checkField(args);
				break;
			default:
				throw new Error("ACK_4438_INSTALLER_OPERATION_INVALID");
		}
	} catch (error) {
		console.error(
			error instanceof Error && /^ACK_4438_[A-Z_]+$/u.test(error.message)
				? error.message
				: "ACK_4438_MATERIAL_OPERATION_FAILED",
		);
		process.exitCode = 1;
	}
}
