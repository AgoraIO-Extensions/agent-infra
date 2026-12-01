import assert from "node:assert/strict";
import {
	randomBytes,
	randomUUID,
	generateKeyPairSync,
	createHash,
} from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";

export function reportAuthority(owner) {
	const key = generateKeyPairSync("ed25519");
	return {
		issuer: `sdk-report-${owner}`,
		key,
		transportToken: randomBytes(36).toString("base64url"),
		fileToken: randomBytes(36).toString("base64url"),
		keySha256: createHash("sha256")
			.update(key.publicKey.export({ type: "spki", format: "der" }))
			.digest("hex"),
	};
}

export async function renderReportResources(job, rendered, profile, auth) {
	const { pod, networkPolicy } = rendered,
		owner = pod.metadata.labels["agent-infra.validation-owner"];
	const host = pod.spec.containers[0];
	const readEnv = (name) => host.env.find((entry) => entry.name === name);
	assert(
		job.originalModelConfiguration &&
			["claude", "opencode"].includes(job.templateId) &&
			job.transport === "paseo-sdk-pod" &&
			pod.spec.containers.length === 2 &&
			networkPolicy &&
			rendered.pvc &&
			job.validationContext &&
			job.namespace !== "agent-infra",
	);
	assert(
		profile.subjectId === undefined &&
			profile.modelBinding?.imageDigest === job.imageDigest &&
			profile.modelBinding?.templateId === job.templateId,
		"REPORT_APPLICATION_SCOPE_REQUIRED",
	);
	const files = `report-files-${owner}`;
	const scope = {
		owner,
		issuer: auth.issuer,
		executionId: randomUUID(),
		marker: `report-${randomUUID()}`,
		agentId: readEnv("AGENT_INFRA_RUNTIME_AGENT_ID").value,
		conversationId: pod.metadata.name,
		hostHeader: `${files}.${job.namespace}.svc:3000`,
	};
	const metadata = {
		name: files,
		namespace: job.namespace,
		labels: {
			"agent-infra.validation-owner": owner,
			"agent-infra.validation-source": job.sourceCommit,
			"agent-infra.report-file-receiver": owner,
		},
	};
	const peer = {
		podSelector: { matchLabels: { "agent-infra.report-file-receiver": owner } },
	};
	const port = { protocol: "TCP", port: 3000 };
	pod.spec.restartPolicy = "Always";
	readEnv("AGENT_INFRA_RUNTIME_GRANT_ISSUER").value = auth.issuer;
	host.env.push(
		{
			name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
			value: `http://${scope.hostHeader}`,
		},
		{
			name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
			valueFrom: { secretKeyRef: { name: files, key: "file-token" } },
		},
		{
			name: "AGENT_INFRA_RUNTIME_READINESS_BINDING",
			value: JSON.stringify({
				workerId: "ack-template-validator",
				agentId: scope.agentId,
				fence: 1,
				workloadRevision: 1,
				imageDigest: job.imageDigest,
			}),
		},
		{
			name: "AGENT_INFRA_RUNTIME_PROVIDER_IMAGE_DIGEST",
			value: job.imageDigest,
		},
	);
	networkPolicy.spec.egress.push({ to: [peer], ports: [port] });
	const code = {
		"receiver.mjs": await readFile(
			new URL("./template-report-file-receiver.mjs", import.meta.url),
			"utf8",
		),
		"fixture.mjs": await readFile(
			new URL(
				"../../tests/support/runtime-file-bridge-probe.mjs",
				import.meta.url,
			),
			"utf8",
		),
		"diagnostics.mjs": await readFile(
			new URL(
				"../../tests/support/runtime-probe-diagnostics.mjs",
				import.meta.url,
			),
			"utf8",
		),
		"scope.json": JSON.stringify(scope),
	};
	const objects = [
		{
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata,
			spec: {
				podSelector: peer.podSelector,
				policyTypes: ["Ingress", "Egress"],
				egress: [],
				ingress: [
					{
						from: [{ podSelector: { matchLabels: pod.metadata.labels } }],
						ports: [port],
					},
				],
			},
		},
		{
			apiVersion: "v1",
			kind: "Secret",
			metadata,
			type: "Opaque",
			immutable: true,
			data: { "file-token": Buffer.from(auth.fileToken).toString("base64") },
		},
		{
			apiVersion: "v1",
			kind: "ConfigMap",
			metadata,
			immutable: true,
			data: code,
		},
		{
			apiVersion: "v1",
			kind: "Service",
			metadata,
			spec: {
				type: "ClusterIP",
				selector: peer.podSelector.matchLabels,
				ports: [{ ...port, targetPort: 3000 }],
			},
		},
		{
			apiVersion: "v1",
			kind: "Pod",
			metadata,
			spec: {
				...Object.fromEntries(
					Object.entries(pod.spec).filter(([key]) =>
						[
							"nodeSelector",
							"tolerations",
							"imagePullSecrets",
							"securityContext",
						].includes(key),
					),
				),
				automountServiceAccountToken: false,
				enableServiceLinks: false,
				restartPolicy: "Never",
				containers: [
					{
						name: "files",
						image: job.imageReference,
						command: ["node", "/suite/deploy/ack/receiver.mjs"],
						ports: [{ containerPort: 3000 }],
						securityContext: host.securityContext,
						resources: {
							requests: { cpu: "100m", memory: "128Mi" },
							limits: { cpu: "250m", memory: "256Mi" },
						},
						volumeMounts: [
							{ name: "code", mountPath: "/suite", readOnly: true },
							{ name: "configuration", mountPath: "/report", readOnly: true },
							{ name: "result", mountPath: "/result" },
						],
					},
				],
				volumes: [
					{
						name: "code",
						configMap: {
							name: files,
							items: [
								{ key: "receiver.mjs", path: "deploy/ack/receiver.mjs" },
								{
									key: "fixture.mjs",
									path: "tests/support/runtime-file-bridge-probe.mjs",
								},
								{
									key: "diagnostics.mjs",
									path: "tests/support/runtime-probe-diagnostics.mjs",
								},
							],
						},
					},
					{
						name: "configuration",
						projected: {
							sources: [
								{
									configMap: {
										name: files,
										items: [{ key: "scope.json", path: "scope.json" }],
									},
								},
								{
									secret: {
										name: files,
										items: [{ key: "file-token", path: "file-token" }],
									},
								},
							],
						},
					},
					{ name: "result", emptyDir: { sizeLimit: "1Mi" } },
				],
			},
		},
	];
	// The Host policy originally selects all its labels. The extra role selection keeps the receiver's egress closed.
	pod.metadata.labels["agent-infra.report-role"] = "runtime";
	networkPolicy.spec.podSelector.matchLabels["agent-infra.report-role"] =
		"runtime";
	return {
		scope: { ...profile, ...scope, testSigningKeySha256: auth.keySha256 },
		objects,
	};
}

export async function createReportReceiver(objects, runKube, outputDirectory) {
	const owned = [];
	const record = async () => {
		const target = join(outputDirectory, "report-receiver-identities.json");
		await writeFile(target + ".pending", JSON.stringify(owned), {
			mode: 0o600,
			flush: true,
		});
		await rename(target + ".pending", target);
	};
	const remove = async () => {
		for (const row of [...owned].reverse()) {
			const group =
				row.kind === "NetworkPolicy" ? "/apis/networking.k8s.io/v1" : "/api/v1";
			const plural = {
				NetworkPolicy: "networkpolicies",
				Secret: "secrets",
				ConfigMap: "configmaps",
				Service: "services",
				Pod: "pods",
			}[row.kind];
			const raw = runKube([
				"get",
				plural,
				row.name,
				"--ignore-not-found",
				"-o",
				"json",
			]);
			if (!raw.trim()) {
				if (!row.uid && row.state === "create-attempted")
					throw Error("REPORT_RECEIVER_CREATE_UNCONFIRMED");
				row.state = "absent";
				await record();
				continue;
			}
			const got = JSON.parse(raw);
			assert(
				got.metadata.name === row.name &&
					got.metadata.namespace === row.namespace &&
					got.metadata.labels?.["agent-infra.validation-owner"] === row.owner &&
					got.metadata.labels?.["agent-infra.validation-source"] ===
						row.source &&
					got.metadata.uid &&
					(!row.uid || row.uid === got.metadata.uid),
				"REPORT_RECEIVER_IDENTITY_DRIFT",
			);
			row.uid = got.metadata.uid;
			row.state = "deleting";
			await record();
			runKube(
				[
					"delete",
					"--raw",
					`${group}/namespaces/${row.namespace}/${plural}/${row.name}`,
					"-f",
					"-",
				],
				JSON.stringify({
					apiVersion: "v1",
					kind: "DeleteOptions",
					preconditions: {
						uid: row.uid,
						resourceVersion: got.metadata.resourceVersion,
					},
				}),
			);
			runKube([
				"wait",
				"--for=delete",
				`${plural}/${row.name}`,
				"--timeout=60s",
			]);
			row.state = "deleted";
			await record();
		}
	};
	try {
		for (const obj of objects) {
			const row = {
				kind: obj.kind,
				name: obj.metadata.name,
				namespace: obj.metadata.namespace,
				owner: obj.metadata.labels["agent-infra.validation-owner"],
				source: obj.metadata.labels["agent-infra.validation-source"],
				uid: null,
				state: "create-attempted",
			};
			owned.push(row);
			await record();
			const created = JSON.parse(
				runKube(["create", "-f", "-", "-o", "json"], JSON.stringify(obj)),
			);
			assert(
				created.metadata.uid &&
					created.metadata.name === row.name &&
					created.metadata.namespace === row.namespace &&
					created.metadata.labels["agent-infra.validation-owner"] ===
						row.owner &&
					created.metadata.labels["agent-infra.validation-source"] ===
						row.source,
			);
			row.uid = created.metadata.uid;
			row.state = "created";
			await record();
		}
		return {
			filePodUid: owned.find((r) => r.kind === "Pod").uid,
			fileServiceUid: owned.find((r) => r.kind === "Service").uid,
			remove,
		};
	} catch (error) {
		await remove();
		throw error;
	}
}
