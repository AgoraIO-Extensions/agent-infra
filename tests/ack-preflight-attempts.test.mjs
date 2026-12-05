import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	createPreflightAttemptStore,
	measurementTupleKey,
} from "../deploy/ack/preflight-attempts.ts";
import { unpack } from "../deploy/ack/preflight-results.ts";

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
	const terminal = {
		outcome: "failed",
		evidenceRef: "original-failure-receipt",
		evidenceSha256: "4".repeat(64),
	};
	await first.recordTerminal(tuple, submission.ref, terminal);
	const restarted = createPreflightAttemptStore(request);
	assert.equal(
		(await restarted.prepare(tuple, { ...origin, run: "124" })).status,
		"existing",
	);
	const retained = (await restarted.read(tuple)).attempt.submission;
	assert.deepEqual(retained.accepted, accepted);
	assert.deepEqual(retained.terminal, terminal);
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
	const files = [
		"api/template-validation-codex.json",
		"worker/execution-capacity-profiles.json",
		"evidence/template-validation/codex/preflight.json",
		"evidence/template-validation/codex/candidate.json",
		`evidence/capacity/${"1".repeat(64)}.json`,
	];
	const snapshot = {
		source: tuple.appSource,
		capacity: "2".repeat(64),
		codexOnly: true,
		files: Object.fromEntries(
			files.map((file) => [file, Buffer.from(file).toString("base64")]),
		),
	};
	fixture.loseNextPatchResponse();
	await first.recordCompleted(
		tuple,
		submission.ref,
		{ evidenceRef: "original-completion", evidenceSha256: "3".repeat(64) },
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
});
