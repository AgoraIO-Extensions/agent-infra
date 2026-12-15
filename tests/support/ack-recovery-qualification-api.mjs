import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { compileFunction } from "node:vm";
import { createDeflate, constants as zlibConstants } from "node:zlib";
import { WebSocketServer } from "ws";
import {
	candidateReceiptName,
	recoveryNamespace,
	recoveryPublication,
} from "../../deploy/ack/isolated-recovery-candidate.ts";
import {
	qualificationResources,
	qualificationWindow,
	readQualificationScope,
} from "../../deploy/ack/isolated-recovery-qualification.ts";

export function fixtureAdmits(scope, object, dryRun) {
	if (
		object.metadata.name !== scope.name ||
		object.metadata.labels?.["agent-infra.validation-owner"] !==
			scope.approved.owner
	)
		return false;
	if (object.kind === "Secret") return object.type === "Opaque";
	const mirror = scope.approved.imageTransport;
	if (object.kind === "ServiceAccount" && mirror)
		return object.imagePullSecrets === undefined;
	if (object.kind !== "Pod") return true;
	const { spec } = object;
	const env = (container, key) =>
		spec.containers
			.find((value) => value.name === container)
			?.env.find((value) => value.name === key)?.value;
	return (
		spec.containers.length === 2 &&
		spec.containers.every(
			(container) =>
				container.image ===
				(mirror
					? "hub.agoralab.co/server/eep/agent-infra/agent-runtime-codex@" +
						scope.approved.imageDigest
					: scope.imageReference),
		) &&
		(!mirror ||
			isDeepStrictEqual(spec.imagePullSecrets, [
				{ name: "fixture-installation-pull" },
			])) &&
		spec.nodeSelector.type === "virtual-kubelet" &&
		spec.nodeSelector["kubernetes.io/arch"] === "amd64" &&
		env("runtime", "AGENT_INFRA_RUNTIME_TRANSPORT") === "paseo-sdk-pod" &&
		env("runtime", "AGENT_INFRA_RUNTIME_TEXT_ONLY") === "true" &&
		env("pi-paseo", "AGENT_INFRA_PASEO_PROVIDER") === "codex" &&
		spec.automountServiceAccountToken === false &&
		(spec.serviceAccountName === scope.name ||
			(dryRun && spec.serviceAccountName === "default")) &&
		spec.volumes.find((volume) => volume.name === "data")?.persistentVolumeClaim
			?.claimName === scope.name &&
		spec.containers.every((container) =>
			container.env.every(
				(entry) =>
					!entry.valueFrom?.secretKeyRef ||
					entry.valueFrom.secretKeyRef.name === scope.name,
			),
		)
	);
}

function loadRecoveryRuntimeValidator() {
	// The deployed Host follows the frozen release, even when main changes.
	const source = execFileSync(
		"git",
		[
			"show",
			recoveryPublication.source + ":apps/agent-runtime-host/src/index.ts",
		],
		{
			encoding: "utf8",
			cwd: new URL("../..", import.meta.url),
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
		},
	);
	const check =
		/^\tconst validationPod =.*?(?=^\tconst candidateValidation =)/msu.exec(
			source,
		)?.[0];
	assert.ok(check);
	return compileFunction(check + "return templateValidation;", [
		"environment",
		"binding",
		"transport",
		"sessionScope",
		"readinessBinding",
		"runtimeWorkerId",
		"expectedIssuer",
		"runtimeConfigurationInvalid",
	]);
}

function recoveryRuntimeStartup(pod, validate) {
	const entries = pod.spec.containers.find(
		(entry) => entry.name === "runtime",
	).env;
	const environment = Object.fromEntries(
		entries.map((entry) => [
			entry.name,
			entry.valueFrom?.fieldRef
				? pod.metadata[entry.valueFrom.fieldRef.fieldPath.split(".")[1]]
				: entry.value,
		]),
	);
	const verdict = (environment) => {
		try {
			assert.equal(
				validate(
					environment,
					environment.AGENT_INFRA_RUNTIME_DRIVER,
					environment.AGENT_INFRA_RUNTIME_TRANSPORT,
					environment.AGENT_INFRA_RUNTIME_SESSION_SCOPE,
					environment.AGENT_INFRA_RUNTIME_READINESS_BINDING,
					environment.AGENT_INFRA_RUNTIME_WORKER_ID,
					environment.AGENT_INFRA_RUNTIME_GRANT_ISSUER,
					() => {
						throw new Error("RUNTIME_CONFIGURATION_INVALID");
					},
				),
				true,
			);
			return "accepted";
		} catch (error) {
			if (error.message !== "RUNTIME_CONFIGURATION_INVALID") throw error;
			return error.message;
		}
	};
	return {
		rendered: verdict(environment),
		fullUuid: verdict({
			...environment,
			AGENT_INFRA_RUNTIME_TEMPLATE_VALIDATION_POD:
				"ack-preflight-codex-" +
				pod.metadata.labels["agent-infra.validation-owner"],
		}),
		wrongAgent: verdict({
			...environment,
			AGENT_INFRA_RUNTIME_AGENT_ID: "template-validation-agent-codex-00000000",
		}),
	};
}

function status(code, message) {
	return {
		apiVersion: "v1",
		kind: "Status",
		status: "Failure",
		code,
		reason: { 403: "Forbidden", 404: "NotFound", 409: "Conflict" }[code],
		message,
	};
}

const discovery = [
	...qualificationResources.map(({ resource, kind, group }) => [
		resource,
		kind,
		group,
		true,
	]),
	["pods/exec", "PodExecOptions", "", true],
	["pods/portforward", "PodPortForwardOptions", "", true],
	["namespaces", "Namespace", "", false],
	["deployments", "Deployment", "apps", true],
	["replicasets", "ReplicaSet", "apps", true],
	[
		"validatingadmissionpolicies",
		"ValidatingAdmissionPolicy",
		"admissionregistration.k8s.io",
		false,
	],
	[
		"validatingadmissionpolicybindings",
		"ValidatingAdmissionPolicyBinding",
		"admissionregistration.k8s.io",
		false,
	],
];
export const modelToken = "synthetic-probe-auth-token-never-published";
export const relayKey = "synthetic-probe-relay-key-never-published";
export const fixtureAdmissionDenial =
	"ValidatingAdmissionPolicy 'ack4405-recovery-qualification' with binding 'ack4405-recovery-qualification' denied request: ACK_4405_QUALIFICATION_CREATE_OUTSIDE_SCOPE";

async function listen(t, server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return server.address().port;
}

const firstPreflightPort = 35_000;
const preflightPortCount = 1_000;

export async function reserveFixtureForwardPort(
	preferred = randomInt(
		firstPreflightPort,
		firstPreflightPort + preflightPortCount,
	),
) {
	for (let offset = 0; offset < preflightPortCount; offset++) {
		const port =
			firstPreflightPort +
			((preferred - firstPreflightPort + offset) % preflightPortCount);
		const reservation = createTcpServer((socket) => socket.destroy());
		reservation.listen(port, "127.0.0.1");
		try {
			await once(reservation, "listening");
			return reservation;
		} catch (error) {
			if (error.code !== "EADDRINUSE") throw error;
		}
	}
	throw new Error("FIXTURE_NO_AVAILABLE_FORWARD_PORT");
}

async function readJson(request) {
	let data = "";
	for await (const chunk of request) data += chunk;
	return data.length ? JSON.parse(data) : undefined;
}

function kubeSpdyForward(websocket, targetPort) {
	// Kubectl uses one error stream followed by one data stream for each local
	// connection. Proxy only the data stream to the fixture's HTTP RuntimeHost.
	const sockets = new Map();
	const deflate = createDeflate();
	let input = Buffer.alloc(0);
	let pending = Promise.resolve();
	let nextIsData = false;
	let compressed = [];
	deflate.on("data", (data) => compressed.push(data));
	const send = (line, flags, payload = Buffer.alloc(0)) => {
		const header = Buffer.alloc(8);
		header.writeUInt32BE(line, 0);
		header.writeUInt32BE((flags << 24) | payload.length, 4);
		websocket.send(Buffer.concat([header, payload]));
	};
	websocket.on("close", () => {
		for (const socket of sockets.values()) socket.destroy();
		deflate.destroy();
	});
	websocket.on("message", (bytes) => {
		input = Buffer.concat([input, bytes]);
		while (input.length >= 8) {
			const size = input.readUIntBE(5, 3);
			if (input.length < size + 8) break;
			const word = input.readUInt32BE(0);
			const flags = input[4];
			const body = input.subarray(8, 8 + size);
			input = input.subarray(8 + size);
			if (word === 0x80030001) {
				const stream = body.readUInt32BE(0);
				const data = nextIsData;
				nextIsData = !nextIsData;
				pending = pending.then(async () => {
					deflate.write(Buffer.alloc(4));
					await new Promise((resolve) =>
						deflate.flush(zlibConstants.Z_SYNC_FLUSH, resolve),
					);
					const id = Buffer.alloc(4);
					id.writeUInt32BE(stream);
					send(0x80030002, data ? 0 : 1, Buffer.concat([id, ...compressed]));
					compressed = [];
					if (data) {
						const socket = createConnection(targetPort, "127.0.0.1");
						sockets.set(stream, socket);
						socket.on("data", (data) => send(stream, 0, data));
						socket.on("end", () => send(stream, 1));
						socket.on("error", () => socket.destroy());
					}
				});
			} else if (word < 0x80000000) {
				const socket = sockets.get(word);
				if (socket && body.length) socket.write(body);
				if (flags & 1) socket?.end();
			} else if (word === 0x80030006 && body.readUInt32BE(0) % 2 === 1) {
				send(word, 0, body);
			} else if (word === 0x80030003) {
				sockets.get(body.readUInt32BE(0))?.destroy();
			}
		}
	});
}

export async function apiFixture(
	t,
	scope,
	mode,
	activeImage,
	originalReceipt,
	previousIntent,
	additionalHistory = {},
) {
	const qualificationKey = Object.hasOwn(
		additionalHistory,
		"recovery-intent.4.json",
	)
		? "recovery-intent.5.json"
		: Object.hasOwn(additionalHistory, "recovery-follow-up.json")
			? "recovery-intent.4.json"
			: previousIntent
				? "recovery-follow-up.json"
				: "recovery-intent.json";
	const receiptPatches = [];
	let validateRuntimeStartup;
	if (mode === "named-success" || mode === "intent-success") {
		try {
			validateRuntimeStartup = loadRecoveryRuntimeValidator();
		} catch {
			throw new Error("FIXTURE_FROZEN_RUNTIME_SOURCE_UNAVAILABLE");
		}
	}
	const namespace = recoveryNamespace;
	const { approved } = scope;
	const { target, actor } = approved;
	const collidingScope = ["name-collision", "wrong-guard-owner"].includes(mode)
		? readQualificationScope({
				...approved,
				owner: "93a7edb2-ef1a-4854-b13f-effc57f82731",
			})
		: undefined;
	const objects = new Map();
	const calls = [];
	let podDeleteAttempted = false;
	let podRemovalReads = 0;
	let deniedInitialRead = false;
	const writes = [];
	let runtimeStartup;
	let portForwardRejection;
	let portForwardHandoff;
	let portForwardHandedOff = false;
	let portForwardFallbackProbe;
	let unavailableReadback = false;
	let submitCount = 0;
	let claimReadbacks = 0;
	let version = 20;
	const runtime = createServer(async (request, response) => {
		response.setHeader("content-type", "application/json");
		if (request.method === "GET") {
			response.end("{}");
			return;
		}
		assert.equal(request.headers.authorization, `Bearer ${modelToken}`);
		const body = await readJson(request);
		const hostSessionRef = "fixture-host-session";
		if (request.url.endsWith("/turns")) {
			submitCount++;
			response.end(
				JSON.stringify({
					schemaVersion: 4,
					hostSessionRef,
					operationId: body.businessRequest.executionId,
					result: { outcome: "accepted", status: "running" },
				}),
			);
			return;
		}
		if (mode === "malformed-runtime-events") {
			response.end("private fixture response " + modelToken);
			return;
		}
		const event = (index, type, payload, schemaVersion = 1) => ({
			schemaVersion,
			type,
			payload,
			executionId: body.executionId,
			occurredAt: new Date().toISOString(),
			adapterEventKey: `fixture-event-${index}`,
			cursor: `fixture-cursor-${index}`,
		});
		response.end(
			JSON.stringify({
				schemaVersion: 4,
				hostSessionRef,
				executionId: body.executionId,
				events: [
					event(1, "text", { delta: "READY" }),
					event(
						2,
						"operation",
						{
							kind: "model",
							phase: "completed",
							operationRef: "operation-1",
							attemptRef: "attempt-1",
							model: {
								modelOptionId: "fixture-option",
								modelId: "fixture-model",
								configVersion: "fixture-config",
								reasoningLevel: "high",
							},
						},
						2,
					),
					event(3, "completed", { status: "completed" }),
				],
			}),
		);
	});
	const runtimePort = await listen(t, runtime);
	const { items } = qualificationWindow(scope);
	const guards =
		mode === "wrong-guard-owner"
			? qualificationWindow(collidingScope).items
			: items;
	const roles = Object.fromEntries(
		items
			.filter((item) => ["Role", "ClusterRole"].includes(item.kind))
			.map((item) => [item.kind, item.rules]),
	);
	if (mode === "extra-permission" || mode === "intent-extra-permission")
		roles.Role.push({
			apiGroups: [""],
			resources: ["secrets"],
			verbs: ["delete"],
			resourceNames: [candidateReceiptName],
		});
	// Include the original maintenance inventory alongside the temporary Role.
	const originalRules = [
		{
			apiGroups: [""],
			resources: ["namespaces"],
			verbs: ["get"],
			resourceNames: ["kube-system", namespace],
		},
		{ apiGroups: [""], resources: ["nodes"], verbs: ["get"] },
		{ apiGroups: [""], resources: ["pods"], verbs: ["list"] },
		{
			apiGroups: [""],
			resources: ["secrets"],
			verbs: ["get"],
			resourceNames: [
				"ack4405-maintenance",
				"worker-config",
				"sh.helm.release.v1.ack4519-d215.v30",
				"sh.helm.release.v1.ack4519-d215.v31",
			],
		},
		{
			apiGroups: ["apps"],
			resources: ["deployments"],
			verbs: ["get"],
			resourceNames: [
				"agent-infra-api",
				"agent-infra-directory",
				"agent-infra-web",
				"agent-infra-worker",
			],
		},
		{
			apiGroups: ["apps"],
			resources: ["deployments"],
			verbs: ["get", "list", "watch", "patch"],
			resourceNames: ["agent-infra-worker"],
		},
		{
			apiGroups: ["apps"],
			resources: ["deployments", "statefulsets", "replicasets"],
			verbs: ["list"],
		},
		{ apiGroups: ["batch"], resources: ["jobs"], verbs: ["list"] },
		{
			apiGroups: ["agents.x-k8s.io"],
			resources: ["sandboxes"],
			verbs: ["list"],
		},
		{
			apiGroups: ["authentication.k8s.io"],
			resources: ["selfsubjectreviews"],
			verbs: ["create"],
		},
		{
			apiGroups: ["authorization.k8s.io"],
			resources: ["selfsubjectrulesreviews", "selfsubjectaccessreviews"],
			verbs: ["create"],
		},
	];

	const extraServiceAccount = {
		"extra-serviceaccount-get": {
			verbs: ["get"],
			resourceNames: ["ordinary-account"],
		},
		"extra-serviceaccount-list-watch": { verbs: ["list", "watch"] },
	}[mode];
	if (extraServiceAccount)
		roles.Role.push({
			apiGroups: [""],
			resources: ["serviceaccounts"],
			...extraServiceAccount,
		});
	const authorized = ({ resource, group, name, verb, namespace: ns }) =>
		(ns === namespace ? roles.Role : !ns ? roles.ClusterRole : []).some(
			(rule) =>
				rule.apiGroups.includes(group ?? "") &&
				rule.resources.includes(resource) &&
				rule.verbs.includes(verb) &&
				(!rule.resourceNames || rule.resourceNames.includes(name)),
		);
	const api = createServer(async (request, response) => {
		const { pathname, searchParams } = new URL(request.url, "http://localhost");
		const method = request.method;
		const reply = (code, value) => {
			response.writeHead(code, { "content-type": "application/json" });
			response.end(JSON.stringify(value));
		};
		if (pathname === "/_fixture")
			return reply(200, {
				writes,
				calls,
				submitCount,
				runtimeStartup,
				portForwardRejection,
				portForwardHandedOff,
				portForwardFallbackProbe,
				intentData: originalReceipt
					? objects.get(candidateReceiptName).data
					: undefined,
				receiptUid: objects.get(candidateReceiptName).metadata.uid,
				receiptPatches,
				deniedInitialRead,
				remainingKinds: [...objects.keys()].filter(
					(key) => key !== candidateReceiptName,
				),
				receiptVersion:
					objects.get(candidateReceiptName).metadata.resourceVersion,
				receiptStatus: objects.get(candidateReceiptName)?.data?.["receipt.json"]
					? JSON.parse(
							Buffer.from(
								objects.get(candidateReceiptName).data["receipt.json"],
								"base64",
							),
						).status
					: null,
			});
		if (pathname === "/api")
			return reply(200, { kind: "APIVersions", versions: ["v1"] });
		const groupVersion = (group) => ({
			groupVersion: group + "/v1",
			version: "v1",
		});
		if (pathname === "/apis")
			return reply(200, {
				kind: "APIGroupList",
				apiVersion: "v1",
				groups: [
					...new Set(discovery.map((row) => row[2]).filter(Boolean)),
				].map((group) => ({
					name: group,
					versions: [groupVersion(group)],
					preferredVersion: groupVersion(group),
				})),
			});
		if (pathname === "/version")
			return reply(200, { major: "1", minor: "36", gitVersion: "v1.36.6" });
		const raw = pathname.split("/").filter(Boolean);
		const group = raw[0] === "apis" ? raw[1] : "";
		const rest = raw.slice(group ? 3 : 2);
		const apiVersion = group ? group + "/v1" : "v1";
		if (!rest.length)
			return reply(200, {
				kind: "APIResourceList",
				apiVersion: "v1",
				groupVersion: apiVersion,
				resources: discovery
					.filter((entry) => entry[2] === group)
					.map(([name, kind, , namespaced]) => ({
						name,
						kind,
						singularName: kind.toLowerCase(),
						namespaced,
						shortNames: name === "persistentvolumeclaims" ? ["pvc"] : [],
						verbs: ["get", "list", "watch", "create", "delete", "patch"],
					})),
			});
		if (rest[0] === "selfsubjectreviews")
			return reply(201, {
				apiVersion,
				kind: "SelfSubjectReview",
				status: { userInfo: { username: actor } },
			});
		if (rest[0] === "selfsubjectrulesreviews") {
			const { spec } = await readJson(request);
			assert.equal(spec.namespace, namespace);
			return reply(201, {
				apiVersion,
				kind: "SelfSubjectRulesReview",
				status: {
					incomplete: false,
					resourceRules: [
						...originalRules,
						...roles.Role,
						...roles.ClusterRole,
					],
					nonResourceRules: [],
				},
			});
		}
		if (rest[0] === "selfsubjectaccessreviews") {
			const {
				spec: { resourceAttributes: row },
			} = await readJson(request);
			const allowed = authorized({
				...row,
				resource: row.subresource
					? `${row.resource}/${row.subresource}`
					: row.resource,
			});
			return reply(201, {
				apiVersion,
				kind: "SelfSubjectAccessReview",
				status: { allowed },
			});
		}
		const namespaced = rest.length >= 3 && rest[0] === "namespaces";
		const [resource, name] = rest.slice(namespaced ? 2 : 0);
		const ns = namespaced ? rest[1] : undefined;
		const selector = searchParams.get("fieldSelector");
		const verb =
			method === "GET"
				? name
					? "get"
					: searchParams.get("watch") === "true"
						? "watch"
						: "list"
				: { POST: "create", DELETE: "delete", PATCH: "patch" }[method];
		calls.push({ verb, resource, name, selector });
		if (resource === "namespaces" && ["kube-system", namespace].includes(name))
			return reply(200, {
				kind: "Namespace",
				apiVersion,
				metadata: {
					name,
					uid: name === namespace ? target.namespaceUid : target.clusterUid,
					labels: {
						"agent-infra.agora.io/bootstrap-id": target.installationId,
					},
				},
			});
		const kind = discovery.find((row) => row[0] === resource)?.[1];
		const list = (entries) => ({
			apiVersion,
			kind: kind + "List",
			metadata: { resourceVersion: String(version) },
			items: entries,
		});
		if (
			verb === "list" &&
			["pods", "deployments", "replicasets"].includes(resource) &&
			searchParams.get("labelSelector") ===
				"app.kubernetes.io/component=platform-worker"
		) {
			return reply(
				200,
				list(
					resource !== "deployments"
						? []
						: [
								{
									apiVersion: "apps/v1",
									kind: "Deployment",
									metadata: { name: "agent-infra-worker", namespace },
									spec: {
										template: {
											spec: {
												...(scope.approved.imageTransport && {
													imagePullSecrets: [
														{ name: "fixture-installation-pull" },
													],
												}),
												containers: [
													{
														name: "platform-worker",
														env: [
															{
																name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
																value: activeImage,
															},
														],
													},
												],
											},
										},
									},
								},
							],
				),
			);
		}
		const mentioned = name ?? /^metadata.name=(.+)$/u.exec(selector ?? "")?.[1];
		if (!authorized({ resource, group, name: mentioned, verb, namespace: ns }))
			return reply(403, status(403, "fixture denies outside the named grant"));
		if (group === "admissionregistration.k8s.io") {
			const guard = guards.find((item) => item.kind === kind);
			return reply(200, {
				...guard,
				metadata: {
					...guard.metadata,
					uid: kind,
					resourceVersion: "4",
					generation: 1,
				},
				status: { observedGeneration: 1, typeChecking: {} },
			});
		}
		if (verb === "create") {
			const object = await readJson(request);
			const dry = searchParams.get("dryRun") === "All";
			if (!fixtureAdmits(scope, object, dry))
				return reply(403, status(403, fixtureAdmissionDenial));
			if (dry) {
				if (mode === "dry-run-pod-drift" && object.kind === "Pod")
					object.spec.nodeSelector.type = "ordinary";
				if (mode === "mirror-dry-run-extra-pull" && object.kind === "Pod")
					object.spec.imagePullSecrets.push({ name: "fixture-foreign-pull" });
				return reply(201, object);
			}
			const uid = `fixture-${resource}`;
			Object.assign(object.metadata, {
				uid,
				resourceVersion: String(++version),
				creationTimestamp: new Date().toISOString(),
			});
			if (resource === "persistentvolumeclaims")
				object.status = {
					phase: "Bound",
					capacity: object.spec.resources.requests,
				};
			if (resource === "pods") {
				if (validateRuntimeStartup)
					runtimeStartup = recoveryRuntimeStartup(
						object,
						validateRuntimeStartup,
					);
				object.spec.nodeName = "virtual-kubelet-fixture";
				object.metadata.annotations = {
					"k8s.aliyun.com/eci-instance-id": "eci-fixture",
				};
				object.status = {
					phase:
						mode === "cleanup-readiness-owner-drift" ? "Pending" : "Running",
					conditions: [
						{
							type: "Ready",
							status:
								mode === "cleanup-readiness-owner-drift" ? "False" : "True",
							lastTransitionTime: new Date().toISOString(),
						},
					],
					containerStatuses: object.spec.containers.map((entry) => ({
						name: entry.name,
						image: entry.image,
						restartCount: 0,
						ready: true,
						imageID: scope.approved.imageTransport
							? scope.approved.imageDigest
							: "docker-pullable://" + entry.image,
						containerID: "containerd://" + entry.name,
						state: { running: { startedAt: new Date().toISOString() } },
					})),
				};
			}
			objects.set(resource, object);
			writes.push([verb, resource, object.metadata.name, uid]);
			if (resource === "pods" && mode === "cleanup-create-unknown")
				return reply(500, status(500, "synthetic private create response"));
			return reply(201, object);
		}
		if (name === candidateReceiptName) {
			const receipt = objects.get(candidateReceiptName);
			if (verb === "get") {
				if (unavailableReadback) {
					unavailableReadback = false;
					return reply(403, status(403, "receipt readback unavailable"));
				}
				if (
					mode === "claim-changed" &&
					receipt.data?.["receipt.json"] &&
					++claimReadbacks === 2
				)
					receipt.metadata.resourceVersion = String(++version);
				return reply(200, receipt);
			}
			const patch = await readJson(request);
			const write = patch.at(-1);
			if (previousIntent) {
				receiptPatches.push(patch);
				if (
					!isDeepStrictEqual(patch, [
						{ op: "test", path: "/metadata/uid", value: receipt.metadata.uid },
						{
							op: "test",
							path: "/metadata/resourceVersion",
							value: receipt.metadata.resourceVersion,
						},
						{ op: "test", path: "/data", value: receipt.data },
						{
							op: "add",
							path: `/data/${qualificationKey}`,
							value: write?.value,
						},
					])
				)
					return reply(422, status(422, "unexpected follow-up patch"));
			}
			const data =
				write.path === "/data"
					? write.value
					: { ...receipt.data, [qualificationKey]: write.value };
			if (originalReceipt && mode === "intent-original-drift") {
				receipt.data["receipt.json"] += "=";
				receipt.metadata.resourceVersion = String(++version);
			}
			if (originalReceipt && mode === "intent-cas-conflict") {
				receipt.data = data;
				receipt.metadata.resourceVersion = String(++version);
			}
			if (
				patch[0].value !== receipt.metadata.uid ||
				patch[1].value !== receipt.metadata.resourceVersion ||
				patch.some(
					(op) =>
						op.op === "test" &&
						op.path === "/data" &&
						!isDeepStrictEqual(op.value, receipt.data),
				)
			)
				return reply(409, status(409, "receipt conflict"));
			receipt.data = data;
			receipt.metadata.resourceVersion = String(++version);
			writes.push([verb, resource, name, receipt.metadata.uid]);
			if (
				mode === "intent-lost-response" ||
				(mode === "intent-pass-lost-response" &&
					JSON.parse(Buffer.from(data[qualificationKey], "base64")).status ===
						"passed")
			)
				return request.socket.destroy();
			if (mode === "intent-unconfirmed") unavailableReadback = true;
			if (mode === "intent-readback-mismatch")
				receipt.data[qualificationKey] += "=";
			return reply(200, receipt);
		}
		const stored = objects.get(resource);
		const object =
			!mentioned || stored?.metadata.name === mentioned ? stored : undefined;
		if (verb === "list") {
			if (
				object &&
				resource === "pods" &&
				mode === "cleanup-readiness-owner-drift"
			) {
				object.metadata.labels["agent-infra.validation-owner"] = "changed";
				return reply(403, status(403, "synthetic private readiness list"));
			}
			return reply(200, list(object ? [object] : []));
		}
		if (verb === "watch" && object) {
			response.writeHead(200, { "content-type": "application/json" });
			response.write(JSON.stringify({ type: "ADDED", object }) + "\n");
			response.write(
				JSON.stringify({
					type: "BOOKMARK",
					object: {
						apiVersion,
						kind,
						metadata: {
							resourceVersion: String(version),
							annotations: { "k8s.io/initial-events-end": "true" },
						},
					},
				}) + "\n",
			);
			return;
		}
		if (
			verb === "get" &&
			resource === "pods" &&
			podDeleteAttempted &&
			mode === "cleanup-readback-transient" &&
			++podRemovalReads === 1
		)
			return reply(403, status(403, "synthetic private transient readback"));
		if (!object)
			return reply(404, status(404, `${resource} "${name}" not found`));
		if (verb === "get") {
			if (
				resource === "pods" &&
				!podDeleteAttempted &&
				(mode === "mirror-startup-status-image-drift" ||
					(mode === "mirror-terminal-status-image-drift" && submitCount > 0))
			) {
				const drifted = structuredClone(object);
				drifted.status.containerStatuses[1].image = scope.imageReference;
				return reply(200, drifted);
			}
			if (
				resource === "pods" &&
				!podDeleteAttempted &&
				mode === "mirror-startup-image-drift"
			) {
				const drifted = structuredClone(object);
				drifted.status.containerStatuses[1].imageID =
					"docker-pullable://" + scope.imageReference;
				return reply(200, drifted);
			}
			if (
				resource === "pods" &&
				!podDeleteAttempted &&
				mode === "mirror-terminal-pull-drift" &&
				submitCount > 0
			) {
				const drifted = structuredClone(object);
				drifted.spec.imagePullSecrets.push({ name: "fixture-foreign-pull" });
				return reply(200, drifted);
			}
			if (
				resource === "pods" &&
				mode === "cleanup-initial-read-transient" &&
				portForwardRejection === 503 &&
				!deniedInitialRead
			) {
				deniedInitialRead = true;
				return reply(403, status(403, "synthetic private initial read"));
			}
			if (resource === "pods" && podDeleteAttempted) {
				if (mode === "cleanup-readback-denied")
					return reply(403, status(403, "synthetic private readback response"));
				if (mode === "cleanup-delayed" && ++podRemovalReads === 3) {
					objects.delete(resource);
					return reply(404, status(404, "synthetic delayed absence"));
				}
			}
			return reply(200, object);
		}
		if (verb === "delete") {
			if (resource === "pods") podDeleteAttempted = true;
			const { preconditions } = await readJson(request);
			if (
				["foreign-resource", "foreign-resource-forward-failed"].includes(
					mode,
				) &&
				resource === "pods"
			)
				object.metadata.uid = "foreign-fixture-pod";
			if (
				preconditions.uid !== object.metadata.uid ||
				preconditions.resourceVersion !== object.metadata.resourceVersion
			)
				return reply(409, status(409, "cleanup conflict"));
			writes.push([verb, resource, name, preconditions.uid]);
			if (
				resource === "pods" &&
				[
					"cleanup-delayed",
					"cleanup-still-present",
					"cleanup-readback-denied",
				].includes(mode)
			) {
				object.metadata.deletionTimestamp = new Date().toISOString();
				object.metadata.resourceVersion = String(++version);
				return reply(202, object);
			}
			objects.delete(resource);
			if (resource === "pods" && mode === "cleanup-delete-unknown")
				return reply(500, status(500, "synthetic private delete response"));
			return reply(200, {
				apiVersion: "v1",
				kind: "Status",
				status: "Success",
			});
		}
		return reply(403, status(403, "fixture denies request"));
	});
	const reservation = await reserveFixtureForwardPort();
	const forwardPort = reservation.address().port;
	t.after(() => {
		if (reservation.listening) reservation.close();
	});
	const forwardPath = `/api/v1/namespaces/${namespace}/pods/${scope.name}/portforward`;
	const handOffForwardPort = async (request) => {
		if (
			request.url.split("?")[0] !== forwardPath ||
			objects.get("pods")?.metadata.name !== scope.name ||
			!request.socket.readable ||
			!request.socket.writable
		)
			return;
		// A native client binds only after the server accepts the upgrade.
		portForwardHandoff ??= new Promise((resolve) => reservation.close(resolve));
		await portForwardHandoff;
		portForwardHandedOff = true;
	};
	const streaming = new WebSocketServer({
		noServer: true,
		// ws validates the entire handshake before calling verifyClient.
		verifyClient({ req }, accept) {
			void handOffForwardPort(req).then(
				() => accept(true),
				() => accept(false, 503),
			);
		},
	});
	t.after(() => {
		for (const ws of streaming.clients) ws.terminate();
		streaming.close();
	});
	if (mode === "named-success") {
		streaming.on("wsClientError", async (_error, socket, request) => {
			if (request.url.split("?")[0] === forwardPath) {
				// Check the reservation before the rejected GET can trigger the native POST fallback.
				const competitor = createTcpServer((connection) =>
					connection.destroy(),
				);
				const listening = once(competitor, "listening", {
					signal: AbortSignal.timeout(1_000),
				});
				competitor.listen(forwardPort, "127.0.0.1");
				try {
					await listening;
					portForwardFallbackProbe = "bound";
					t.after(() => competitor.close());
				} catch (error) {
					competitor.close();
					portForwardFallbackProbe =
						error.code === "EADDRINUSE" ? "EADDRINUSE" : "unknown";
				}
			}
			socket.once("finish", () => socket.destroy());
			socket.end(
				"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
			);
		});
	}
	api.on("upgrade", async (request, socket, head) => {
		const [, resourceName, channel] =
			/\/pods\/([^/]+)\/(exec|portforward)(?:\?|$)/u.exec(request.url) ?? [];
		if (channel === "portforward") {
			socket.on("error", (error) => {
				if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
				socket.destroy();
			});
		}
		const verb = request.method === "GET" ? "get" : "create";
		if (
			!authorized({
				verb,
				namespace,
				group: "",
				resource: "pods/" + channel,
				name: resourceName,
			})
		) {
			if (channel === "portforward") portForwardRejection ??= 403;
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		calls.push({ verb, resource: "pods/" + channel, name: resourceName });
		if (
			channel === "portforward" &&
			[
				"forward-failed",
				"foreign-resource-forward-failed",
				"cleanup-initial-read-transient",
			].includes(mode)
		) {
			portForwardRejection ??= 503;
			socket.end(
				"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
			);
			return;
		}
		if (channel === "portforward" && request.method === "POST") {
			if (
				request.headers.upgrade?.toLowerCase() !== "spdy/3.1" ||
				request.headers["x-stream-protocol-version"] !== "portforward.k8s.io"
			) {
				socket.end(
					"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
				);
				return;
			}
			await handOffForwardPort(request);
			socket.write(
				"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: SPDY/3.1\r\nX-Stream-Protocol-Version: portforward.k8s.io\r\n\r\n",
			);
			kubeSpdyForward(
				{
					send: (data) => socket.write(data),
					on: (event, callback) =>
						socket.on(event === "message" ? "data" : event, callback),
				},
				runtimePort,
			);
			if (head.length) socket.unshift(head);
			return;
		}
		streaming.handleUpgrade(request, socket, head, (websocket) => {
			if (channel === "portforward")
				return kubeSpdyForward(websocket, runtimePort);
			const command = new URL(
				request.url,
				"http://localhost",
			).searchParams.getAll("command");
			const output = command.some((arg) => arg.includes("createHash"))
				? "d".repeat(64)
				: "1";
			websocket.send(
				Buffer.concat([Buffer.from([1]), Buffer.from(output + "\n")]),
			);
			websocket.send(
				Buffer.concat([
					Buffer.from([3]),
					Buffer.from(JSON.stringify({ status: "Success" })),
				]),
			);
			websocket.close(1000);
		});
	});
	const port = await listen(t, api);
	objects.set(candidateReceiptName, {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		...(originalReceipt && {
			data: {
				"receipt.json": originalReceipt,
				...(previousIntent && { "recovery-intent.json": previousIntent }),
				...additionalHistory,
				...(mode === "intent-adoption-exists" && {
					"recovery-adoption.json": "fixture-marker",
				}),
			},
		}),
		metadata: {
			namespace,
			name: candidateReceiptName,
			uid:
				mode === "intent-wrong-uid"
					? "fixture-unapproved-slot-uid"
					: approved.receiptUid,
			resourceVersion: "4",
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
	});
	if (mode === "occupied" || mode === "name-collision") {
		objects.set("secrets", {
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: collidingScope?.name ?? scope.name,
				namespace,
				uid: "fixture-foreign-existing",
				resourceVersion: "5",
				...(collidingScope && {
					labels: {
						"agent-infra.validation-owner": collidingScope.approved.owner,
					},
				}),
			},
		});
	}
	return { port, forwardPort };
}
