import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";
import { namespaceUidPattern, writerIdentity } from "./bootstrap.ts";
import {
	controllerDeployment,
	controllerNamespace,
	ingressControllerDigest,
	materialName,
	namespace,
	qualified,
	receiverName,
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

function kubectl(args: string[], data?: object) {
	check(installerConfig, "ACK_4438_INSTALLER_KUBECONFIG_REQUIRED");
	const result = spawnSync(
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
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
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

function quotaPlan(namespaceUid: string, needed = 4, kube = kubectl) {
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
	const plan = quotaPlan(namespaceUid, missing.length + 2, kube);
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
			case "quota-plan":
				console.log(JSON.stringify(quotaPlan(args[0] ?? "")));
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
