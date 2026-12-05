import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	createPreflightAttemptStore,
	measurementTupleKey,
} from "../deploy/ack/preflight-attempts.ts";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { recordProtectedLegacyCutover } from "../deploy/ack/production-preflight-cutover.ts";
import {
	bindProtectedPreflightChild,
	createProtectedPreflightSubmit,
	requireProtectedRuntimeV4,
} from "../deploy/ack/template-preflight-submit.ts";

const tuple = {
	schemaVersion: 1,
	clusterUid: "cluster-1",
	namespaceUid: "namespace-1",
	installationId: "installation-1",
	templateId: "codex",
	purpose: "capacity-and-model",
	appSource: "a".repeat(40),
	imageDigest: `sha256:${"b".repeat(64)}`,
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	agentCompute: "eci",
	sessionCompute: "acs",
	resourceHash: "c".repeat(64),
	budgetHash: "d".repeat(64),
	configurationHash: "e".repeat(64),
};

const origin = {
	run: "123",
	attempt: "1",
	planSha256: "1".repeat(64),
	approvalRef: "application-approval-1",
	principalRef: "production-deployer",
	authorizationRevision: "production-auth-1",
	validationId: "validation-1",
	evidenceRef: "run-123-attempt-1",
};

const cutover = {
	boundaryRef: "preflight-authority-1",
	evidenceSha256: "f".repeat(64),
};

// This adapter simulates a single Secret and Kubernetes optimistic concurrency.
// The command is run independently for both executor instances in each case.
function secret() {
	const name = "production-preflight-results";
	const object = {
		metadata: { name, uid: "secret-1", resourceVersion: "13" },
		data: {},
	};
	let dropNextPatchResponse = false;
	const request = async (args, input) => {
		assert.equal(args[2], name);
		if (args[0] === "get") return JSON.stringify(object);
		assert.equal(args[0], "patch");
		await new Promise((resolve) => setImmediate(resolve));
		const patch = JSON.parse(input);
		for (const part of patch) {
			if (part.op === "test") {
				const key = part.path.split("/").at(-1);
				if (object.metadata[key] !== part.value) throw new Error("409");
			} else {
				assert.equal(part.path, "/data");
				object.data = part.value;
			}
		}
		object.metadata.resourceVersion = String(
			Number(object.metadata.resourceVersion) + 1,
		);
		if (dropNextPatchResponse) {
			dropNextPatchResponse = false;
			throw new Error("response dropped after commit");
		}
		return JSON.stringify(object);
	};
	return {
		request,
		archive() {
			return unpack(object.data["results.gz"]);
		},
		loseNextPatchResponse() {
			dropNextPatchResponse = true;
		},
	};
}

test("an empty Secret needs legacy reconciliation before either workflow can prepare a measurement", async () => {
	const { request } = secret();
	const workspace = createPreflightAttemptStore(request);
	assert.equal((await workspace.read(tuple)).status, "legacy-unverified");
	assert.equal(
		(await workspace.prepare(tuple, origin)).status,
		"legacy-unverified",
	);
	await workspace.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const next = createPreflightAttemptStore(request);
	const results = await Promise.all([
		workspace.prepare(tuple, origin),
		next.prepare(tuple, {
			...origin,
			run: "124",
			validationId: "validation-2",
		}),
	]);
	assert.deepEqual(results.map(({ status }) => status).sort(), [
		"existing",
		"prepared",
	]);
	const original = results.find(({ status }) => status === "prepared");
	assert.equal(
		(await next.read(tuple)).attempt.reservationRef,
		original.attempt.reservationRef,
	);
});

test("a CAS response loss recovers the committed intent within the same attempt", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	fixture.loseNextPatchResponse();
	const prepared = await first.prepare(tuple, origin);
	assert.equal(prepared.status, "prepared");
	const second = createPreflightAttemptStore(fixture.request);
	assert.equal((await second.prepare(tuple, origin)).status, "existing");
	assert.equal(
		(await second.read(tuple)).attempt.reservationRef,
		prepared.attempt.reservationRef,
	);
});

test("only the original process gets the persisted send transition for its exact Pod and operation", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const actual = {
		podUid: "pod-1",
		validationSessionId: "session-1",
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
	};
	const another = createPreflightAttemptStore(fixture.request);
	assert.equal(
		(await another.registerSubmission(tuple, attempt.reservationRef, actual))
			.status,
		"existing",
	);
	fixture.loseNextPatchResponse();
	const send = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		actual,
	);
	assert.equal(send.status, "send");
	assert.deepEqual(
		(await another.read(tuple)).attempt.submission.actual,
		actual,
	);
	assert.equal(
		(await another.registerSubmission(tuple, attempt.reservationRef, actual))
			.status,
		"existing",
	);
	assert.equal(
		(
			await another.registerSubmission(tuple, attempt.reservationRef, {
				...actual,
				podUid: "replacement-pod",
			})
		).status,
		"existing",
	);
});

test("a confirmed failed model attempt retains the original acceptance across workflows", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const actual = {
		podUid: "pod-1",
		validationSessionId: "session-1",
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
	};
	const { submission } = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		actual,
	);
	const accepted = {
		hostSessionRef: "original-host-session",
		evidenceSha256: "3".repeat(64),
	};
	await first.recordAcceptance(tuple, submission.ref, accepted);
	const failure = Buffer.from(
		JSON.stringify({
			podUid: "pod-1",
			executionId: "operation-1",
			submitStatus: "failed",
		}),
	);
	const terminal = {
		outcome: "failed",
		evidenceRef: "terminal-failure",
		evidenceSha256: createHash("sha256").update(failure).digest("hex"),
	};
	await first.recordFailureEvidence(
		tuple,
		submission.ref,
		failure.toString("base64"),
	);
	const restarted = createPreflightAttemptStore(request);
	assert.equal(
		(await restarted.prepare(tuple, { ...origin, run: "124" })).status,
		"existing",
	);
	const retained = (await restarted.read(tuple)).attempt.submission;
	assert.deepEqual(retained.accepted, accepted);
	assert.deepEqual(retained.terminal, terminal);
	assert.equal(retained.failure, failure.toString("base64"));
	await assert.rejects(
		restarted.recordAcceptance(tuple, submission.ref, {
			...accepted,
			hostSessionRef: "other",
		}),
		/PREFLIGHT_ATTEMPT_EVIDENCE_MOVED/u,
	);
});

test("a persisted legacy unknown range also blocks a different, overlapping tuple", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyUnknownRange(
		{
			clusterUid: tuple.clusterUid,
			namespaceUid: tuple.namespaceUid,
			installationId: tuple.installationId,
			appSource: tuple.appSource,
		},
		cutover,
	);
	const overlap = { ...tuple, imageDigest: `sha256:${"9".repeat(64)}` };
	const restarted = createPreflightAttemptStore(request);
	assert.equal((await restarted.read(overlap)).status, "legacy-unknown");
	assert.equal(
		(await restarted.prepare(overlap, origin)).status,
		"legacy-unknown",
	);
	assert.equal(
		(await restarted.read({ ...overlap, appSource: "9".repeat(40) })).status,
		"legacy-unverified",
	);
});

test("a legacy attempt with a known origin keeps its pointer for read-only reconciliation", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "unknown",
		original: origin,
	});
	const second = createPreflightAttemptStore(request);
	assert.deepEqual(await second.read(tuple), {
		status: "legacy-unknown",
		original: origin,
	});
	assert.deepEqual(await second.prepare(tuple, { ...origin, run: "124" }), {
		status: "legacy-unknown",
		original: origin,
	});
});

test("cutover requires native history and waits for the original sender Pod to retire", async () => {
	const { request } = secret();
	const store = createPreflightAttemptStore(request);
	const oldSha = "7".repeat(40);
	const executorSha = "8".repeat(40);
	const proof = {
		schemaVersion: 1,
		kind: "agent-infra-production-preflight-cutover",
		executorSha,
		...cutover,
		legacyRuns: [
			{
				run: 120,
				attempt: 1,
				executorSha: oldSha,
				receipt: { phase: "apply", id: 12, digest: `sha256:${"a".repeat(64)}` },
			},
		],
		measurements: { [measurementTupleKey(tuple)]: "no-prior-attempt" },
		unknownRanges: [],
	};
	let status = "in_progress";
	let hasSender = true;
	const native = {
		readVerified(run, name, file) {
			assert.deepEqual(
				[run, name, file],
				[120, "deploy-apply-receipt-1", "deploy-receipt.json"],
			);
			return {
				id: 12,
				digest: `sha256:${"a".repeat(64)}`,
				run: { id: 120, head_sha: oldSha, head_branch: "main" },
				text: JSON.stringify({
					schemaVersion: 1,
					kind: "agent-infra-production-deploy",
					phase: "apply",
					run: { id: "120", attempt: "1" },
				}),
			};
		},
		json(path) {
			if (path.startsWith("actions/workflows/"))
				return { id: 10, path: ".github/workflows/deploy-production.yml" };
			if (path === "actions/runs/120/attempts/1/jobs")
				return { jobs: [{ status }], total_count: 1 };
			assert.equal(path, "actions/runs/120/attempts/1");
			return {
				id: 120,
				run_attempt: 1,
				head_sha: oldSha,
				workflow_id: 10,
				head_branch: "main",
				event: "workflow_dispatch",
				status: "completed",
			};
		},
	};
	const listResources = () =>
		JSON.stringify({
			kind: "List",
			items: hasSender
				? [
						{
							kind: "Pod",
							metadata: {
								name: "ack-preflight-codex-original",
								namespace: "agent-infra",
								uid: "original",
							},
						},
					]
				: [],
		});
	const reconcile = () =>
		recordProtectedLegacyCutover(
			proof,
			executorSha,
			[tuple],
			native,
			store,
			listResources,
		);
	await assert.rejects(
		reconcile(),
		/PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED/u,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	status = "completed";
	await assert.rejects(reconcile(), /PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE/u);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	hasSender = false;
	await reconcile();
	assert.equal((await store.read(tuple)).status, "available");
});

const kubeconfig = process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG;
const context = "kind-agent-infra-5192";
test("independent workflows contend on one persisted Kubernetes Secret", {
	skip: !kubeconfig && "requires the isolated agent-infra-5192 kind cluster",
}, async (t) => {
	const namespace = `preflight-cas-${randomUUID().slice(0, 8)}`;
	const kubeArgs = [
		"--kubeconfig",
		kubeconfig,
		"--context",
		context,
		"-n",
		namespace,
	];
	const kubectl = (args, input) =>
		execFileSync("kubectl", [...kubeArgs, ...args], {
			encoding: "utf8",
			input,
		});
	assert.equal(kubectl(["config", "current-context"]).trim(), context);
	kubectl(["create", "namespace", namespace]);
	t.after(() =>
		kubectl([
			"delete",
			"namespace",
			namespace,
			"--ignore-not-found",
			"--wait=false",
		]),
	);
	const archive = Buffer.from("existing-cache").toString("base64");
	kubectl(
		["create", "-f", "-"],
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "production-preflight-results", namespace },
			data: { "results.gz": archive },
		}),
	);
	const first = createPreflightAttemptStore(kubectl);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const run = promisify(execFile);
	const module = new URL("../deploy/ack/preflight-attempts.ts", import.meta.url)
		.href;
	const child = async (runId) =>
		JSON.parse(
			(
				await run(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
		import { execFileSync } from "node:child_process";
		import { createPreflightAttemptStore } from ${JSON.stringify(module)};
		const [kubeArgs, tuple, origin] = JSON.parse(process.argv[1]);
		const kubectl = (args, input) => execFileSync("kubectl", [...kubeArgs, ...args], {encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"]});
		const store = createPreflightAttemptStore(kubectl);
		process.stdout.write(JSON.stringify(await store.prepare(tuple, origin)));
	`,
						JSON.stringify([kubeArgs, tuple, { ...origin, run: runId }]),
					],
					{ timeout: 15_000 },
				)
			).stdout,
		);
	const results = await Promise.all([child("401"), child("402")]);
	assert.deepEqual(results.map(({ status }) => status).sort(), [
		"existing",
		"prepared",
	]);
	assert.equal(
		results[0].attempt.reservationRef,
		results[1].attempt.reservationRef,
	);
	const stored = JSON.parse(
		kubectl(["get", "secret", "production-preflight-results", "-o", "json"]),
	);
	assert.equal(stored.data["results.gz"], archive);
});

test("a verified failure before sending allows one new attempt and preserves the original", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const initial = await first.prepare(tuple, origin);
	const failure = {
		authorityRef: "original-writer-retired",
		evidenceSha256: "5".repeat(64),
	};
	await first.recordPreSubmitFailure(
		tuple,
		initial.attempt.reservationRef,
		failure,
	);
	const next = createPreflightAttemptStore(request);
	const second = await next.prepare(tuple, {
		...origin,
		run: "124",
		validationId: "validation-2",
	});
	assert.equal(second.status, "prepared");
	assert.equal(
		(await next.read(tuple)).priorAttempt.reservationRef,
		initial.attempt.reservationRef,
	);
	assert.deepEqual(
		(await next.read(tuple)).priorAttempt.preSubmitFailure,
		failure,
	);
	await next.recordPreSubmitFailure(
		tuple,
		second.attempt.reservationRef,
		failure,
	);
	assert.equal(
		(await first.prepare(tuple, { ...origin, run: "125" })).status,
		"existing",
	);
	assert.equal(
		(await next.read(tuple)).attempt.reservationRef,
		second.attempt.reservationRef,
	);
});

test("the semantic key is canonical and distinguishes an ECI measurement from ACS", () => {
	const reordered = Object.fromEntries(Object.entries(tuple).reverse());
	assert.equal(measurementTupleKey(tuple), measurementTupleKey(reordered));
	assert.notEqual(
		measurementTupleKey(tuple),
		measurementTupleKey({ ...tuple, sessionCompute: "eci" }),
	);
	assert.throws(
		() => measurementTupleKey({ ...tuple, workflowAttempt: 2 }),
		/PREFLIGHT_MEASUREMENT_TUPLE_INVALID/u,
	);
});

test("a full or unreadable Secret yields no new intent or send authority", async () => {
	let patchCount = 0;
	const full = createPreflightAttemptStore(async (args) => {
		if (args[0] === "patch") patchCount++;
		return JSON.stringify({
			metadata: {
				name: "production-preflight-results",
				uid: "secret-1",
				resourceVersion: "13",
			},
			data: { "results.gz": Buffer.alloc(1024 * 1024).toString("base64") },
		});
	});
	await assert.rejects(
		full.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		}),
		/PREFLIGHT_ATTEMPT_STORE_FULL/u,
	);
	assert.equal(patchCount, 0);
	const unreadable = createPreflightAttemptStore(() => {
		throw new Error("credentials unavailable");
	});
	await assert.rejects(
		unreadable.prepare(tuple, origin),
		/credentials unavailable/u,
	);
});

test("an eligible target reserves final evidence space before starting its worker", async () => {
	const fixture = secret();
	const current = createPreflightAttemptStore(fixture.request);
	await current.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const large = createPreflightAttemptStore(async (args, input) => {
		assert.equal(
			args[0],
			"get",
			"an unreservable measurement must not mutate Kubernetes",
		);
		const object = JSON.parse(await fixture.request(args, input));
		object.data["other-data"] = Buffer.alloc(960 * 1024).toString("base64");
		return JSON.stringify(object);
	});
	await assert.rejects(
		large.prepare(tuple, origin),
		/PREFLIGHT_ATTEMPT_STORE_FULL/u,
	);
	assert.equal((await current.read(tuple)).status, "available");
});

test("success and the actual adoption files survive a lost terminal CAS response together", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const { submission } = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		{
			podUid: "pod-1",
			validationSessionId: "session-1",
			operationId: "operation-1",
			requestDigest: "2".repeat(64),
		},
	);
	await first.recordAcceptance(tuple, submission.ref, {
		hostSessionRef: "original-host-session",
		evidenceSha256: "3".repeat(64),
	});
	const capacity = Buffer.from("{}").toString("base64");
	const capacityDigest = createHash("sha256").update("{}").digest("hex");
	const capacityPath = `evidence/capacity/${capacityDigest}.json`;
	const candidate = Buffer.from(
		JSON.stringify({ executionId: "operation-1", validUntil: Date.now() - 1 }),
	).toString("base64");
	await first.recordEvidence(tuple, submission.ref, {
		candidate,
		model: capacity,
		validation: capacity,
		capacity,
		ownership: capacity,
	});
	await first.recordCleanupEvidence(tuple, submission.ref, capacity);
	const files = [
		"api/template-validation-codex.json",
		"worker/execution-capacity-profiles.json",
		"evidence/template-validation/codex/preflight.json",
		"evidence/template-validation/codex/candidate.json",
	];
	const snapshot = {
		source: tuple.appSource,
		capacity: "2".repeat(64),
		codexOnly: true,
		files: {
			...Object.fromEntries(
				files.map((file) => [file, Buffer.from(file).toString("base64")]),
			),
			[capacityPath]: capacity,
		},
	};
	fixture.loseNextPatchResponse();
	await first.recordCompleted(
		tuple,
		submission.ref,
		{ evidenceRef: "original-completion", evidenceSha256: capacityDigest },
		snapshot,
	);
	const restarted = createPreflightAttemptStore(fixture.request);
	assert.deepEqual(fixture.archive(), [snapshot]);
	assert.equal(
		(await restarted.read(tuple)).attempt.submission.terminal.outcome,
		"completed",
	);
	assert.equal(
		(await restarted.prepare(tuple, { ...origin, run: "124" })).status,
		"existing",
	);
	const newOrigin = {
		...origin,
		run: "124",
		validationId: "renewed-validation",
	};
	const renewed = await restarted.renewCompleted(
		tuple,
		newOrigin,
		submission.ref,
	);
	assert.equal(renewed.status, "prepared");
	assert.notEqual(renewed.attempt.reservationRef, attempt.reservationRef);
	assert.equal(
		(await first.renewCompleted(tuple, newOrigin, submission.ref)).status,
		"existing",
	);
});

test("a protected runner child receives the Apply phase without the parent's submission materials", async () => {
	const { protectedPreflightChildEnvironment } = await import(
		"../deploy/ack/template-preflight-submit.ts"
	);
	const env = protectedPreflightChildEnvironment({
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_RELAY_KEY_FILE: "/fixture/relay",
		AGENT_INFRA_TASK_ACCEPTANCE_FILE: "/fixture/acceptance",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: "/fixture/protection",
		GH_TOKEN: "synthetic-only",
	});
	const stdout = execFileSync(
		process.execPath,
		[
			"-e",
			`
		const assert = require("node:assert/strict");
		assert.equal(process.env.AGENT_INFRA_PRODUCTION_PHASE, "apply");
		for (const name of ["AGENT_INFRA_RELAY_KEY_FILE", "AGENT_INFRA_TASK_ACCEPTANCE_FILE",
			"AGENT_INFRA_PREFLIGHT_PROTECTION_FILE", "GH_TOKEN"]) assert.equal(process.env[name], undefined);
		console.log("protected-child");
	`,
		],
		{ env, encoding: "utf8" },
	);
	assert.equal(stdout.trim(), "protected-child");
});

test("the bound Runtime recognizes V4 submit and original-result reads without acquiring a send slot", async (t) => {
	const routes = [];
	let routeFailure = false;
	const runtime = createServer(async (request, response) => {
		assert.equal(request.method, "POST");
		let body = "";
		for await (const data of request) body += data;
		assert.equal(body, "null");
		routes.push(request.url);
		const supported = !(routeFailure && request.url.endsWith("/events/read"));
		response.writeHead(supported ? 400 : 404, {
			"content-type": "application/json",
		});
		response.end(
			JSON.stringify({
				schemaVersion: 1,
				code: supported ? "RUNTIME_REQUEST_INVALID" : "NOT_FOUND",
			}),
		);
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const origin = `http://127.0.0.1:${runtime.address().port}`;
	await requireProtectedRuntimeV4(origin, "synthetic-runtime-probe");
	assert.deepEqual(routes, [
		"/internal/runtime/v4/turns",
		"/internal/runtime/v4/events/read",
	]);
	routeFailure = true;
	await assert.rejects(
		requireProtectedRuntimeV4(origin, "synthetic-runtime-probe"),
		/PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/u,
	);
});

test("a lost Runtime response leaves the original submission and forbids a second model POST", async (t) => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	await store.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await store.prepare(tuple, origin);
	let posts = 0;
	const runtime = createServer((request, response) => {
		assert.equal(request.method, "POST");
		assert.equal(request.url, "/internal/runtime/v4/turns");
		posts++;
		request.socket.destroy();
		response.destroy();
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const send = (body) =>
		fetch(
			`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
			{
				method: "POST",
				body: JSON.stringify(body),
			},
		);
	const bind = (store) =>
		createProtectedPreflightSubmit({
			store,
			tuple,
			reservationRef: attempt.reservationRef,
			podUid: "original-pod",
			validationSessionId: "original-session",
			send,
			readAcceptance: () =>
				assert.fail("a lost response cannot prove acceptance"),
		});
	const request = {
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
		body: { operationId: "operation-1" },
	};
	const childCall = async (owner) => {
		const module = new URL(
			"../deploy/ack/template-preflight-submit.ts",
			import.meta.url,
		).href;
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import { requestProtectedPreflightSubmit } from ${JSON.stringify(module)};
			try { await requestProtectedPreflightSubmit(${JSON.stringify(request)}); } catch (error) {
				process.stderr.write(error.message);
				process.exitCode = 1;
			} finally { process.disconnect(); }
		`,
			],
			{ stdio: ["ignore", "ignore", "pipe", "ipc"] },
		);
		t.after(() => child.kill());
		const stop = bindProtectedPreflightChild(child, bind(owner));
		let diagnostics = "";
		child.stderr.on("data", (data) => {
			diagnostics += data;
		});
		const code = await new Promise((resolve) => child.once("close", resolve));
		stop();
		assert.equal(code, 1);
		assert.match(diagnostics, /PREFLIGHT_PROTECTED_PARENT_UNAVAILABLE/u);
	};
	await childCall(store);
	await childCall(createPreflightAttemptStore(fixture.request));
	assert.equal(posts, 1);
	assert.equal(
		(await store.read(tuple)).attempt.submission.actual.podUid,
		"original-pod",
	);
});

test("the real child receives Host acceptance only after the parent has stored it", async (t) => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	await store.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await store.prepare(tuple, origin);
	const accepted = {
		operationId: "operation-1",
		hostSessionRef: "original-host-session",
	};
	let posts = 0;
	const runtime = createServer(async (request, response) => {
		assert.equal(request.url, "/internal/runtime/v4/turns");
		posts++;
		const submitted = (await store.read(tuple)).attempt.submission;
		assert.equal(submitted.actual.operationId, accepted.operationId);
		assert.equal(submitted.accepted, undefined);
		response.setHeader("Content-Type", "application/json");
		response.end(JSON.stringify(accepted));
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const submit = createProtectedPreflightSubmit({
		store,
		tuple,
		reservationRef: attempt.reservationRef,
		podUid: "original-pod",
		validationSessionId: "original-session",
		send: async (body) => {
			const response = await fetch(
				`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
				{
					method: "POST",
					body: JSON.stringify(body),
				},
			);
			return response.json();
		},
		readAcceptance: (value, operationId) => {
			assert.equal(value.operationId, operationId);
			return {
				hostSessionRef: value.hostSessionRef,
				evidence: JSON.stringify(value),
			};
		},
	});
	const module = new URL(
		"../deploy/ack/template-preflight-submit.ts",
		import.meta.url,
	).href;
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { requestProtectedPreflightSubmit } from ${JSON.stringify(module)};
		const accepted = await requestProtectedPreflightSubmit({ operationId: "operation-1", requestDigest: "2".repeat(64), body: { operationId: "operation-1" } });
		process.send({ observed: accepted }, () => process.disconnect());
	`,
		],
		{ stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	t.after(() => child.kill());
	const stop = bindProtectedPreflightChild(child, submit);
	let seen;
	child.on("message", ({ observed }) => {
		if (observed) seen = observed;
	});
	assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0);
	stop();
	assert.equal(posts, 1);
	assert.deepEqual(seen, accepted);
	assert.equal(
		(await store.read(tuple)).attempt.submission.accepted.hostSessionRef,
		accepted.hostSessionRef,
	);
});
