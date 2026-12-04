import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import { pathToFileURL } from "node:url";
import { namespaceUidPattern } from "./bootstrap.ts";
import { materialName, namespace } from "./objects.ts";
import {
	authorizationsPath,
	hostFor,
	instanceId,
	manifestPath,
	readMaterial,
	sides,
} from "./receiver.ts";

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

function verifyNamespace(namespaceUid: string) {
	check(
		namespaceUidPattern.test(namespaceUid) &&
			kubectl([
				"get",
				"namespace",
				namespace,
				"-o",
				"jsonpath={.metadata.uid}",
			]) === namespaceUid,
		"ACK_4438_INSTALLER_NAMESPACE_MISMATCH",
	);
}

function quotaPlan(namespaceUid: string) {
	verifyNamespace(namespaceUid);
	const resource = JSON.parse(
		kubectl(["get", "resourcequota", quota, "-o", "json"]),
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
		requestedHard: Math.max(hard, used + 4),
		resourceVersion: resource.metadata.resourceVersion,
	};
}

function stage(namespaceUid: string, paths: string[]) {
	const materials = pairedInputs(paths);
	const plan = quotaPlan(namespaceUid);
	check(
		plan.hard === plan.requestedHard,
		"ACK_4438_INSTALLER_SECRET_QUOTA_REQUIRED",
	);
	const secrets = materials.map(({ side, raw }) => ({
		apiVersion: "v1",
		kind: "Secret",
		immutable: true,
		type: "Opaque",
		metadata: {
			namespace,
			name: materialName(side),
			labels: {
				"agent-infra.agora.io/acceptance-receiver": "aa4438-mock-receiver",
			},
		},
		stringData: { "material.json": JSON.stringify(raw) },
	}));
	for (const object of secrets) {
		kubectl(["create", "--dry-run=server", "-f", "-", "-o", "name"], object);
	}
	for (const object of secrets) {
		const uid = kubectl(
			["create", "-f", "-", "-o", "jsonpath={.metadata.uid}"],
			object,
		);
		check(
			namespaceUidPattern.test(uid),
			"ACK_4438_INSTALLER_SECRET_UID_MISSING",
		);
		console.log(
			JSON.stringify({
				kind: "Secret",
				name: object.metadata.name,
				namespaceUid,
				uid,
			}),
		);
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
			case "stage":
				stage(args[0] ?? "", args.slice(1));
				break;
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
