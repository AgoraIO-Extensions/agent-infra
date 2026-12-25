import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
	submitInitialTurn as denied,
	sendInitialResult as sendResult,
	readInitialAccount as unavailable,
} from "../../deploy/ack/preview-initial-measurement.ts";
import { p3Deadline } from "../../deploy/ack/preview-p3-sequence.ts";
import {
	createRuntimeExecutionGrantVerifierV2,
	createRuntimeExecutionGrantVerifierV4,
} from "../../packages/agent-runtime/dist/index.mjs";
import { validateRuntimeEventAccessV4 } from "../../packages/contracts/src/runtime/index.ts";

// Keep the real handshake, sender and receiver. Stub the business endpoints
// and Kubernetes here, and alter selected messages only in negative cases.
export * from "../../deploy/ack/preview-initial-measurement.ts";

const read = (path) => JSON.parse(readFileSync(path));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const write = (path, value) =>
	writeFileSync(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
const ack = new URL("../../deploy/ack/", import.meta.url).href;
const runtime = new URL("../../packages/agent-runtime/src/", import.meta.url)
	.href;
const execute = child.execFileSync;
const runner = process.argv[1]?.endsWith(
	"/template-model-preflight-runner.mts",
);
const outer = process.argv[1]?.endsWith("/template-model-preflight.mjs");
let root;
let job;
let fault;
let accepted;
let original;
let facts;
let verify;
let pageCounts;
let pages;
let journal;
const path = (name) => join(root, name);
const trace = (step, data = {}) =>
	appendFileSync(
		path("trace"),
		JSON.stringify({
			step,
			id: job?.templateId,
			pid: process.pid,
			...data,
		}) + "\n",
		{ mode: 0o600 },
	);

export function isolate(directory) {
	root = directory;
	Date.now = () => p3Deadline - 60000;
	return registerHooks({
		resolve(specifier, context, next) {
			// Load the Driver publisher from source under Node's TS loader.
			if (
				pageCounts &&
				context.parentURL?.startsWith(runtime) &&
				specifier.startsWith("./") &&
				specifier.endsWith(".js")
			)
				return next(`${specifier.slice(0, -3)}.ts`, context);
			if (
				specifier === "./preview-initial-measurement.ts" &&
				context.parentURL?.startsWith(ack)
			)
				return { shortCircuit: true, url: import.meta.url };
			return next(specifier, context);
		},
	});
}

export function readInitialAccount(executionId, operation, attempt) {
	const account = read(path(operation));
	trace("account", { executionId, attempt, operation });
	const scene = read(path("scene"));
	if (scene.fault === "no-account" || scene.fault === "v4-no-account")
		return unavailable(executionId, operation, attempt);
	if (scene.fault === "rotate" && existsSync(runFile("pi"))) rotateOriginals();
	return account;
}

export function submitInitialTurn(
	measurement,
	grantFile,
	intentSha256,
	modelConfig,
	request,
) {
	const intent = readFileSync(join(job.outputDirectory, "submit-intent.json"));
	assert.equal(hash(intent), intentSha256);
	original = JSON.parse(intent);
	const { executionId } = request;
	assert.equal(original.frozen.executionId, executionId);
	assert.equal(executionId, "template-validation-" + measurement.measureId);
	trace("intent", { executionId, intentSha256 });
	if (fault === "denied")
		return denied(measurement, grantFile, intentSha256, modelConfig, request);
	const key = read(path("Pod")).spec.containers[0].env.find(
		(item) => item.name === "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
	);
	const keys = new Map([[job.grantKeyId, createPublicKey(key.value)]]);
	verify = createRuntimeExecutionGrantVerifierV2(keys);
	const { claims } = createRuntimeExecutionGrantVerifierV4(keys)(request.grant);
	assert.equal(claims.authorizationRecordId, original.authorizationRecordId);
	assert.equal(claims.requestDigest, original.requestDigest);
	accepted = {
		schemaVersion: 4,
		operationId: executionId,
		hostSessionRef: randomUUID(),
		result: { outcome: "accepted", status: "running" },
	};
	trace("host", { executionId, intentSha256 });
	const usages = {
		codex: [
			{ inputTokens: 2, outputTokens: 1, cachedInputTokens: 0 },
			{ outputTokens: 0 },
		],
		claude: [{ inputTokens: 1, outputTokens: 0, cachedInputTokens: 0 }],
		opencode: [{ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }],
		pi: [{ outputTokens: 3 }],
	};
	facts = usages[job.templateId].map((reported, index) => {
		const usage =
			index === 0 && fault === "unreported"
				? undefined
				: index === 0 && fault === "empty"
					? {}
					: reported;
		const operationRef = randomUUID();
		const attemptRef = randomUUID();
		const operationSha256 = hash(operationRef);
		const attemptSha256 = hash(attemptRef);
		trace("model", {
			executionId,
			operationSha256,
			attemptSha256,
			usage: usage ?? "unreported",
		});
		write(path(operationSha256), {
			executionId,
			intentSha256,
			hostSessionRefSha256: hash(accepted.hostSessionRef),
			operationSha256,
			attemptSha256: fault === "attempt" ? hash("different") : attemptSha256,
			usage:
				fault === "billing-usage"
					? { outputTokens: 4 }
					: (usage ?? "unreported"),
			authorized: fault !== "revoked",
			payerConfirmed: fault !== "payer",
			modelAccepted: fault !== "model",
			settled:
				fault !== "unsettled" &&
				!(fault === "v4-second-unsettled" && index === 1),
		});
		return {
			kind: "model",
			operationRef,
			attemptRef,
			phase: "completed",
			usage,
			model: {
				modelId: job.modelId,
				modelOptionId: job.modelOptionId,
				configVersion: job.runtimeConfigVersion,
				reasoningLevel: job.reasoningLevel,
			},
		};
	});
	return accepted;
}

function modelPhases() {
	return facts.flatMap(({ usage, ...item }) => [
		{ ...item, phase: "intent" },
		{ ...item, phase: "started" },
		{ ...item, usage },
	]);
}

// Place the two existing page boundaries among the Driver facts. Once the
// Turn is sealed the same publisher still journals the unpublished suffix.
async function publish(executionId, reply, terminal) {
	const { appendTurnOperationFactV1 } = await import(
		"../../packages/agent-runtime/src/turn-result-publication.ts"
	);
	const turn = { executionId, events: [] };
	const sequence = { sequence: 0 };
	const append = (fact, local = false) =>
		appendTurnOperationFactV1(turn, fact, sequence, "fixture", local);
	const [first, second] = pageCounts;
	const phases = modelPhases();
	if (!first && !second)
		append(
			{
				kind: "tool",
				toolId: "Read",
				executionBoundary: "sandbox-local",
				operationRef: randomUUID(),
				attemptRef: randomUUID(),
				phase: "completed",
			},
			true,
		);
	for (let i = 0; i <= phases.length; i++) {
		if (i === first) turn.events.push(reply);
		if (i === first + second) turn.events.push(terminal);
		if (i === phases.length) break;
		append(phases[i]);
		// An identical completion notification does not create another operation.
		if (phases[i].phase === "completed") append(phases[i]);
	}
	journal = turn.operationFacts.filter((fact) => fact.kind === "model");
	assert.equal(journal.length, phases.length);
	const split = turn.events.indexOf(reply) + 1;
	pages = [turn.events.slice(0, split), turn.events.slice(split)];
	const last = pages[1].at(-2);
	if (fault === "v4-native-no-intent") pages[0] = [reply];
	if (fault === "v4-wrong-attempt") last.payload.attemptRef = randomUUID();
	if (fault === "v4-incomplete") {
		pages[1].splice(-2, 1);
		journal.pop();
	}
	if (fault === "v4-duplicate")
		pages[1].splice(-1, 0, {
			...last,
			cursor: "duplicate",
			adapterEventKey: randomUUID(),
		});
	if (fault === "v4-journal-changed")
		journal[1] = { ...journal[1], durationMs: 1 };
	if (fault === "v4-journal-attempt")
		journal[1] = { ...journal[1], attemptRef: randomUUID() };
	if (fault === "v4-journal-order")
		[journal[0], journal[1]] = [journal[1], journal[0]];
	if (fault === "v4-journal-repeat") journal.splice(2, 0, journal[1]);
	if (fault === "v4-journal-missing") journal = journal.slice(0, 2);
	if (fault === "v4-short-journal") journal = journal.slice(0, 3);
	if (fault === "v4-conflicting-usage")
		journal[2] = { ...journal[2], usage: { outputTokens: 4 } };
	if (fault === "v4-suffix-attempt")
		journal[5] = { ...journal[5], attemptRef: randomUUID() };
}

async function endpoint(url, options) {
	const target = new URL(url);
	assert.equal(target.origin, "http://127.0.0.1:35009");
	if (target.pathname === "/healthz")
		return new Response(null, {
			headers: { date: new Date(Date.now()).toUTCString() },
		});
	assert.equal(target.pathname, "/internal/runtime/v4/events/read");
	const request = JSON.parse(options.body);
	const verified = verify(request.grant);
	assert.equal(
		verified.claims.authorizationRecordId,
		original.authorizationRecordId,
	);
	await validateRuntimeEventAccessV4(
		request,
		verified,
		original.frozen,
		accepted.hostSessionRef,
		{
			expectedIssuer: job.grantIssuer,
			expectedWorkerId: job.workerId,
			now: Date.now(),
			trustedOperation: original.frozen.operation,
		},
	);
	const { executionId, afterCursor } = request;
	trace("read", { executionId, afterCursor });
	const event = (cursor, type, payload) => ({
		schemaVersion: 1,
		executionId,
		cursor,
		type,
		payload,
		occurredAt: new Date(Date.now()).toISOString(),
		adapterEventKey: randomUUID(),
	});
	if (afterCursor === "reply" && fault === "lost") throw Error("lost response");
	assert(afterCursor === null || afterCursor === "reply");
	const reply = event("reply", "text", { delta: "READY" });
	const terminal = event("end", "completed", { status: "completed" });
	if (pageCounts && afterCursor === null)
		await publish(executionId, reply, terminal);
	const events = (pages ?? [[reply], [terminal]])[afterCursor === null ? 0 : 1];
	if (pageCounts)
		trace("page", {
			executionId,
			phases: events
				.filter((e) => e.payload.kind === "model")
				.map((e) => e.payload.phase),
		});
	if (afterCursor === "reply") trace("terminal", { executionId });
	return Response.json({
		schemaVersion: 4,
		executionId,
		hostSessionRef: accepted.hostSessionRef,
		events,
	});
}

const kinds = {
	pod: "Pod",
	pods: "Pod",
	secrets: "Secret",
	pvc: "PersistentVolumeClaim",
	persistentvolumeclaims: "PersistentVolumeClaim",
	networkpolicy: "NetworkPolicy",
	networkpolicies: "NetworkPolicy",
	serviceaccounts: "ServiceAccount",
	serviceaccount: "ServiceAccount",
};

// Run the exact reader supplied to kubectl against a private synthetic
// journal. Only the Pod filesystem root is redirected to this fixture.
function readTurn(args) {
	const { agentId, conversationId, sessionGeneration, executionId, turnId } =
		original.frozen;
	const ref = randomUUID();
	const binding = { ref, agentId, conversationId, sessionGeneration };
	const turn = {
		executionId,
		turnId,
		configVersion: job.runtimeConfigVersion,
		status: "completed",
		operationFacts: journal,
	};
	const state = {
		binding,
		nativeId: job.transport ? "paseo:" + ref : randomUUID(),
		turns: [turn],
	};
	const index = { sessions: [binding] };
	if (fault === "v4-duplicate-session") index.sessions.push(binding);
	if (fault === "v4-duplicate-turn") state.turns.push(turn);
	if (fault === "v4-wrong-turn" || fault === "v4-native-wrong-turn")
		turn.turnId = randomUUID();
	if (fault === "v4-cancelled") turn.status = "cancelled";
	if (fault === "v4-missing-facts") delete turn.operationFacts;
	const directory = join(job.outputDirectory, "driver");
	mkdirSync(join(directory, ref), { recursive: true, mode: 0o700 });
	write(join(directory, "index.json"), index);
	write(join(directory, ref, "state.json"), state);
	const [script, ...parameters] = args.slice(args.indexOf("-e") + 1);
	const base = "/var/lib/agent-runtime";
	let source = script;
	if (job.transport) {
		assert.equal(
			script,
			readFileSync(new URL("pi-session-proof.cjs", ack), "utf8"),
		);
		assert.equal(
			parameters[0],
			join(
				base,
				job.driver === "codex" ? "codex-paseo-driver" : job.driver + "-driver",
			),
		);
		assert.deepEqual(parameters.slice(7), [
			"model-facts",
			"",
			"preview-binding",
		]);
		parameters[0] = directory;
	} else {
		assert.deepEqual(parameters, [
			executionId,
			agentId,
			conversationId,
			String(sessionGeneration),
			turnId,
			job.runtimeConfigVersion,
		]);
		source = script.replace("'/var/lib/agent-runtime'", () =>
			JSON.stringify(directory),
		);
		assert.notEqual(source, script);
	}
	trace("proof", {
		executionId,
		mode: job.transport ? "model-facts" : "native",
	});
	if (fault === "v4-unreadable") throw Error("reader unavailable");
	return execute(process.execPath, ["-e", source, ...parameters], {
		encoding: "utf8",
		env: {},
		stdio: "pipe",
	});
}

function kubectl(cmd, args, { input } = {}) {
	assert.equal(cmd, "kubectl");
	assert.equal(args[1], job.kubeconfig);
	const [method, kind, name] = args.slice(4);
	if (method === "create" && kind === "secret") {
		assert(!args.some((arg) => arg.startsWith("--from-file=model-credential")));
		return JSON.stringify({ kind: "Secret", apiVersion: "v1", data: {} });
	}
	if (method === "create") {
		const object = JSON.parse(input);
		const time = (offset) => new Date(Date.now() + offset).toISOString();
		Object.assign(object.metadata, {
			uid: randomUUID(),
			resourceVersion: "1",
			creationTimestamp: time(-15000),
		});
		if (object.kind === "Pod") {
			object.spec.nodeName = "virtual-kubelet-test";
			object.spec.dnsPolicy = "ClusterFirst";
			object.metadata.annotations = {
				...object.metadata.annotations,
				"k8s.aliyun.com/eci-instance-id": "eci-fixture",
			};
			object.status = {
				phase: "Running",
				conditions: [
					{ type: "Ready", status: "True", lastTransitionTime: time(-3000) },
				],
				containerStatuses: object.spec.containers.map(({ name, image }) => ({
					name,
					ready: true,
					restartCount: 0,
					containerID: "containerd://" + name,
					imageID: image,
					state: { running: { startedAt: time(-5000) } },
				})),
			};
		}
		if (object.kind === "PersistentVolumeClaim")
			object.status = {
				phase: "Bound",
				capacity: { storage: object.spec.resources.requests.storage },
			};
		write(path(object.kind), object);
		trace("create", { kind: object.kind });
		return JSON.stringify(object);
	}
	if (method === "get" && kind === "namespace") {
		const target = job.validationContext;
		return JSON.stringify({
			metadata: {
				name,
				uid: name === "kube-system" ? target.clusterUid : target.namespaceUid,
				labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
			},
		});
	}
	if (method === "get" && kind === "events") return '{"items":[]}';
	if (method === "get") return JSON.stringify(read(path(kinds[kind])));
	if (method === "delete") {
		const resource = kinds[name.split("/").at(-2)];
		const { uid, resourceVersion } = read(path(resource)).metadata;
		assert.deepEqual(JSON.parse(input).preconditions, { uid, resourceVersion });
		trace("delete", { kind: resource });
		if (fault === "cleanup" && resource === "Pod")
			throw Error("delete unconfirmed");
		unlinkSync(path(resource));
		return "";
	}
	if (method === "wait") {
		if (kind === "--for=delete") {
			const resource = kinds[name.split("/")[0]];
			assert(!existsSync(path(resource)));
			trace("retired", { kind: resource });
		}
		return "";
	}
	assert.equal(method, "exec");
	if (args.some((arg) => arg.includes("createHash('sha256')")))
		return "a".repeat(64);
	assert(args.includes(original.frozen.executionId));
	if (job.transport) {
		const { agentId, conversationId, sessionGeneration, executionId, turnId } =
			original.frozen;
		assert.deepEqual(
			args.slice(args.indexOf("-e") + 3, args.indexOf("-e") + 9),
			[
				agentId,
				conversationId,
				String(sessionGeneration),
				executionId,
				turnId,
				job.runtimeConfigVersion,
			],
		);
		assert(args.includes("model-facts"));
	}
	const entries = pageCounts ? readTurn(args) : JSON.stringify(modelPhases());
	trace("journal", {
		executionId: original.frozen.executionId,
		count: JSON.parse(entries).length,
	});
	return entries;
}

const runFile = (id) =>
	path("preview-template-preflight-p3/" + id + "-r1.json");

function rotateOriginals() {
	const files = ["codex", "claude", "opencode", "pi"].map((id) => {
		const directory = read(runFile(id)).outputDirectory;
		return [
			join(directory, `template-validation-${id}.candidate.json`),
			join(directory, "template-model-validation.receipt.json"),
		];
	});
	const ids = files.map((pair) => read(pair[0]).executionId);
	assert.equal(new Set(ids).size, 4);
	for (const [i, pair] of files.entries()) {
		for (const file of pair) {
			const item = read(file);
			assert.equal(item.executionId, ids[i]);
			writeFileSync(
				file,
				readFileSync(file, "utf8").replace(ids[i], ids[(i + 1) % ids.length]),
			);
		}
	}
	trace("rotated");
}

export async function sendInitialResult(value) {
	if (runner) {
		assert(
			!existsSync(
				join(job.outputDirectory, "template-model-preflight.receipt.json"),
			),
		);
		if (fault === "disconnect") {
			process.disconnect();
			return;
		}
		if (fault === "inner-duplicate") process.send(value);
		if (fault === "wrong-session") value.hostSessionRefSha256 = hash("other");
		if (fault === "swap-attempts") {
			const [a, b] = value.operations;
			[a.attemptSha256, b.attemptSha256] = [b.attemptSha256, a.attemptSha256];
		}
	} else {
		if (fault === "missing") return;
		if (fault === "duplicate") process.send(value);
		if (fault === "wrong-id") value.turn.executionId = "other";
		if (fault === "cleanup-frame") value.cleanup.states.Pod = "created";
	}
	trace(runner ? "inner-result" : "outer-result", { value });
	if (outer && fault === "unconfirmed") {
		await new Promise((resolve) => {
			process.once("message", () => {
				trace("ack-dropped");
				resolve();
			});
			process.send(value);
		});
		return;
	}
	const acknowledged = sendResult(
		outer && fault === "malformed-result" ? "invalid" : value,
	);
	if (outer && fault === "bad-ack") process.emit("message", hash("wrong"));
	await acknowledged;
	if (outer && fault === "late-duplicate") process.send(value);
	if (outer && fault === "changed")
		appendFileSync(
			join(job.outputDirectory, "runtime-capacity.receipt.json"),
			"\n",
		);
}

if (outer || runner) {
	job = read(process.argv[2]);
	isolate(dirname(dirname(job.grantPrivateKeyFile)));
	const scene = read(path("scene"));
	fault = scene.id === job.templateId ? scene.fault : undefined;
	pageCounts = scene.pages?.[job.templateId];
	trace(
		runner ? "inner" : "outer",
		pageCounts ? { transport: job.transport } : {},
	);
	if (runner && fault === "order") process.send({ operations: [] });
	globalThis.fetch = endpoint;
	child.execFileSync = kubectl;
	const spawn = child.spawn;
	child.spawn = (cmd, args, options) => {
		if (cmd === process.execPath) {
			assert(args[1].endsWith("/template-model-preflight-runner.mts"));
			return spawn(cmd, args, options);
		}
		assert.equal(cmd, "kubectl");
		assert(args.includes("port-forward"));
		trace("forward");
		const stream = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			exitCode: null,
			signalCode: null,
			kill() {
				this.stdout.end();
				this.stderr.end();
			},
		});
		stream.stdout.write("Forwarding from 127.0.0.1:35009 -> 3003\n");
		return stream;
	};
	syncBuiltinESMExports();
}
