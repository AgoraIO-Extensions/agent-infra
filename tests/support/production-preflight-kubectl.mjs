import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const { directory, target, job, measured, failure } = JSON.parse(
	process.env.PROTECTED_PREFLIGHT_FIXTURE,
);
const args = process.argv.slice(2);
const offset = args[4]?.startsWith("--request-timeout=") ? 5 : 4;
const [command, ...operands] = args.slice(offset);
const [kind, name] = operands;
const stateFile = join(directory, "kube.json");
const get = () => JSON.parse(readFileSync(stateFile, "utf8"));
const save = (state) => writeFileSync(stateFile, JSON.stringify(state));
const reply = (value) =>
	process.stdout.write(
		typeof value === "string" ? value : JSON.stringify(value),
	);
const input = () => JSON.parse(readFileSync(0, "utf8"));
const plural = {
	Pod: "pods",
	Secret: "secrets",
	NetworkPolicy: "networkpolicies",
	ServiceAccount: "serviceaccounts",
	PersistentVolumeClaim: "persistentvolumeclaims",
};
const singular = {
	pod: "pods",
	pvc: "persistentvolumeclaims",
	networkpolicy: "networkpolicies",
	secret: "secrets",
	serviceaccount: "serviceaccounts",
};
const state = get();

if (command === "get" && kind === "namespace") {
	reply({
		metadata: {
			name,
			uid: name === "kube-system" ? target.clusterUid : target.namespaceUid,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
	});
} else if (command === "get" && kind === "node") {
	reply({
		metadata: {
			name,
			uid: "fixture-node",
			labels: {
				"kubernetes.io/arch": "amd64",
				"kubernetes.io/os": "linux",
				type: "virtual-kubelet",
			},
		},
	});
} else if (command === "get" && kind === "events") {
	reply({ items: [] });
} else if (command === "get" && name === "production-preflight-results") {
	reply(state.store);
} else if (command === "patch") {
	const [uid, version, data] = JSON.parse(
		readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
	);
	assert.equal(uid.value, state.store.metadata.uid);
	assert.equal(version.value, state.store.metadata.resourceVersion);
	state.store.data = data.value;
	state.store.metadata.resourceVersion = String(Number(version.value) + 1);
	save(state);
	reply("secret/production-preflight-results");
} else if (
	command === "create" &&
	kind === "secret" &&
	failure === "retry-budget"
) {
	// The reserved retry stops at its first Pod input, before any resource or model request.
	process.stderr.write("SYNTHETIC_PRIVATE_SECRET_STDERR\n");
	process.exitCode = 7;
} else if (command === "create" && kind === "secret") {
	const file = args
		.find((value) => value.startsWith("--from-file=service-token="))
		.slice("--from-file=service-token=".length);
	reply({
		kind: "Secret",
		data: { "service-token": readFileSync(file).toString("base64") },
	});
} else if (command === "create" && kind === "-f") {
	const object = input();
	const meta = object.metadata;
	meta.uid = randomUUID();
	meta.resourceVersion = "12";
	meta.creationTimestamp = new Date().toISOString();
	if (object.kind === "Pod") {
		object.spec.nodeName = "virtual-kubelet-fixture";
		object.metadata.annotations["k8s.aliyun.com/eci-instance-id"] =
			"eci-fixture";
		object.status = {
			phase: "Running",
			containerStatuses: object.spec.containers.map(({ name }) => ({
				name,
				state: { running: { startedAt: meta.creationTimestamp } },
				imageID: job.imageDigest,
				ready: true,
				restartCount: 0,
				containerID: `${name}-fixture`,
			})),
			conditions: [
				{
					type: "Ready",
					status: "True",
					lastTransitionTime: meta.creationTimestamp,
				},
			],
		};
	}
	if (object.kind === "PersistentVolumeClaim") {
		object.spec.volumeName = "fixture-volume";
		object.status = { phase: "Bound", capacity: { storage: job.storageSize } };
	}
	state.resources[`${plural[object.kind]}/${meta.name}`] = object;
	save(state);
	reply(object);
} else if (command === "get") {
	if (
		state.failPodReadback &&
		kind === "pod" &&
		!args.includes("--ignore-not-found")
	) {
		reply("synthetic private Pod payload");
		process.exit(0);
	}
	if (kind === "networkpolicy" || kind === "networkpolicies") {
		state.networkPolicyReads = (state.networkPolicyReads ?? 0) + 1;
		save(state);
	}
	const object = state.resources[`${singular[kind] ?? kind}/${name}`];
	if (object) reply(object);
	else
		assert(
			args.includes("--ignore-not-found"),
			"fixture lookup fell outside a known resource",
		);
} else if (command === "delete" && kind === "--raw") {
	const key = name.split("/").slice(-2).join("/");
	const original = state.resources[key];
	assert.equal(input().preconditions.uid, original.metadata.uid);
	delete state.resources[key];
	save(state);
} else if (command === "wait") {
	// The in-process registry reports ready immediately.
	if (failure === "cleanup" && kind === "--for=condition=Ready") {
		const path = join(job.outputDirectory, "owned-resource-identities.json");
		unlinkSync(path);
		mkdirSync(path);
		state.failPodReadback = true;
		save(state);
	}
} else if (command === "exec") {
	const script = args[args.indexOf("-e") + 1];
	if (script.includes("createHash")) {
		// The parent reads the hash before the runner independently rechecks it.
		if (failure === "kubectl-stderr") {
			if (state.moduleHashRead) {
				process.stderr.write("SYNTHETIC_PRIVATE_CHILD_STDERR\n");
				process.exitCode = 7;
			} else {
				state.moduleHashRead = true;
				save(state);
			}
		}
		if (process.exitCode !== 7)
			reply(
				createHash("sha256").update("isolated-runtime-module").digest("hex"),
			);
	} else if (script.includes("Date.now()")) reply(String(Date.now()));
	else if (failure === "journal" && args.at(-1) === "model-facts")
		reply("synthetic private model facts payload");
	else {
		const parts = args.slice(args.indexOf("-e") + 2);
		parts[0] = join(directory, parts[0].split("/").at(-1));
		reply(
			execFileSync(process.execPath, ["-e", script, ...parts], {
				encoding: "utf8",
			}),
		);
	}
} else if (command === "port-forward") {
	const [addressFlag, address, podRef, mapping] = operands;
	assert.equal(addressFlag, "--address");
	assert.equal(address, "127.0.0.1");
	const [localPort, remotePort] = mapping.split(":");
	assert.equal(remotePort, "3003");
	const { createPreflightAttemptStore } = await import(
		"../../deploy/ack/preflight-attempts.ts"
	);
	const { createRuntimeExecutionKeyDeliveryValidatorV4 } = await import(
		"../../packages/agent-runtime/dist/index.mjs"
	);
	const pod = state.resources[podRef.replace(/^pod\//u, "pods/")];
	const publicKey = pod.spec.containers[0].env.find(
		(row) => row.name === "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
	).value;
	const validate = createRuntimeExecutionKeyDeliveryValidatorV4(
		new Map([["ack-validation-v1", createPublicKey(publicKey)]]),
		{
			expectedIssuer: "ack-template-validation",
			expectedWorkerId: "ack-template-validator",
		},
	);
	const token = Buffer.from(
		state.resources[`secrets/${pod.metadata.name}`].data["service-token"],
		"base64",
	).toString("utf8");
	const hostSessionRef = "fixture-runtime-session";
	const witness = join(directory, "requests.json");
	const counters = { accepted: 0, rejected: 0 };
	createServer(async (request, response) => {
		const send = (status, body) =>
			response
				.writeHead(status, { "content-type": "application/json" })
				.end(JSON.stringify(body));
		if (request.url === "/healthz") return send(200, {});
		if (request.headers.authorization !== `Bearer ${token}`)
			return send(401, {});
		let raw = "";
		for await (const part of request) raw += part;
		const body = JSON.parse(raw);
		if (body === null)
			return send(400, { schemaVersion: 1, code: "RUNTIME_REQUEST_INVALID" });
		if (request.url === "/internal/runtime/v4/turns") {
			let original;
			try {
				original = (await validate(body)).request;
			} catch {
				const { attempt } = await createPreflightAttemptStore(() =>
					JSON.stringify(get().store),
				).read(measured);
				assert.equal(
					attempt.receiverProbe.actual.operationId,
					body.businessRequest.executionId,
				);
				assert.equal(attempt.receiverProbe.actual.podUid, pod.metadata.uid);
				assert.equal(attempt.receiverProbe.denialSha256, undefined);
				assert.equal(attempt.submission, undefined);
				assert.equal(get().networkPolicyReads, 1);
				counters.rejected++;
				writeFileSync(witness, JSON.stringify(counters));
				if (failure === "probe") {
					response.destroy();
					return;
				}
				return send(403, { schemaVersion: 1, code: "RUNTIME_GRANT_INVALID" });
			}
			const ref = randomUUID();
			const binding = {
				ref,
				agentId: original.agentId,
				conversationId: original.conversationId,
				sessionGeneration: 1,
			};
			const journal = join(directory, "codex-paseo-driver");
			mkdirSync(join(journal, ref), { recursive: true });
			writeFileSync(
				join(journal, "index.json"),
				JSON.stringify({ sessions: [binding] }),
			);
			writeFileSync(
				join(journal, ref, "state.json"),
				JSON.stringify({
					nativeId: `paseo:${ref}`,
					binding,
					turns: [
						{
							executionId: original.executionId,
							turnId: original.turnId,
							status: "completed",
							configVersion: job.runtimeConfigVersion,
							operationFacts: [
								{
									kind: "model",
									phase: "completed",
									operationRef: "fixture-model-operation",
									attemptRef: "fixture-model-attempt",
									model: {
										configVersion: job.runtimeConfigVersion,
										modelOptionId: job.modelOptionId,
										modelId: job.modelId,
										reasoningLevel: job.reasoningLevel,
									},
								},
							],
						},
					],
				}),
			);
			counters.accepted++;
			writeFileSync(witness, JSON.stringify(counters));
			return send(200, {
				schemaVersion: 4,
				hostSessionRef,
				operationId: original.executionId,
				result: { outcome: "accepted", status: "completed" },
			});
		}
		assert(
			request.url === "/internal/runtime/v4/events/read" && existsSync(witness),
		);
		if (failure === "events") {
			return response
				.writeHead(200, { "content-type": "application/json" })
				.end("synthetic private Runtime event payload");
		}
		const event = {
			schemaVersion: 1,
			executionId: body.executionId,
			occurredAt: new Date().toISOString(),
		};
		return send(200, {
			schemaVersion: 4,
			executionId: body.executionId,
			hostSessionRef,
			events: [
				{
					...event,
					adapterEventKey: "text",
					type: "text",
					cursor: "cursor-1",
					payload: { delta: "READY" },
				},
				{
					...event,
					adapterEventKey: "completed",
					type: "completed",
					cursor: "cursor-2",
					payload: { status: "completed" },
				},
			],
		});
	}).listen(Number(localPort), address, () => {
		reply(`Forwarding from ${address}:${localPort} -> ${remotePort}\n`);
	});
} else {
	throw new Error(`Unsupported isolated fixture command ${command} ${kind}`);
}
