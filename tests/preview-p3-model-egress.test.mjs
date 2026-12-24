import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initialMeasurement } from "../deploy/ack/preview-initial-measurement.ts";
import {
	checkInitialModelEgress,
	checkInitialReadback,
	checkInitialRelayBinding,
	initialAcceptance,
	initialEgressLog,
} from "../deploy/ack/template-model-egress.ts";
import { observeRelay } from "../deploy/ack/template-model-egress-pod.mts";
import {
	addresses,
	initialTarget,
	mockPodNetwork,
	origin,
	p3Run,
	resolvers,
} from "./support/p3-model-egress.mjs";

const start = Date.parse("2026-12-23T23:59:59Z");
const deadline = start + 20_000;
const hash = (text) => createHash("sha256").update(text).digest("hex");
const drift = /PREFLIGHT_NETWORK_DRIFT/;
const input = {
	origin,
	addresses,
	resolvers,
	pendingAt: start - 1,
	deadline,
	bindingSha256: hash("scope"),
};

function pod(t, mode, advance) {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	t.mock.method(performance, "now", () => Date.now());
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return mockPodNetwork(t.mock, mode, advance);
}

test("a fresh Pod lookup after expiry checks direct names, both families on every approved resolver and each reviewed TLS peer", async (t) => {
	const { questions, aliases, sockets } = pod(t);
	const first = await observeRelay(input);
	assert.equal(first.dnsExpiresAt, start + 1000);
	t.mock.timers.tick(1000);
	const fresh = await observeRelay(input);
	assert.equal(fresh.startedAt, first.dnsExpiresAt);
	assert.equal(fresh.dnsExpiresAt, start + 2000);
	assert.equal(fresh.bindingSha256, first.bindingSha256);
	assert.equal(fresh.originSha256, hash(origin));
	assert.equal(fresh.port, 443);
	assert.deepEqual(
		fresh.peers,
		addresses.map((ip) => ({
			addressSha256: hash(ip),
			certificateSha256: hash("fixture"),
		})),
	);
	const each = resolvers.flatMap((server) => [
		[server, 4],
		[server, 6],
	]);
	assert.deepEqual(questions, [...each, ...each]);
	for (const server of resolvers)
		assert.deepEqual(
			aliases.filter(([id]) => id === server).map(([, after]) => after),
			[false, true, false, true],
		);
	assert.equal(sockets.length, addresses.length * 2);
	assert(sockets.every((s) => s.destroyed));
});

for (const mode of [
	"cname-short",
	"cname-added",
	"cname-timeout",
	"cname-nxdomain",
	"cname-late",
]) {
	test(`an unproven direct name stops before TLS on one resolver: ${mode}`, async (t) => {
		const { questions, aliases, sockets } = pod(t, mode, () =>
			t.mock.timers.tick(1000),
		);
		await assert.rejects(observeRelay(input));
		const after = mode === "cname-added" || mode === "cname-late";
		assert.deepEqual(
			aliases.filter(([id]) => id === resolvers[1]).map(([, late]) => late),
			after ? [false, true] : [false],
		);
		assert.equal(
			questions.filter(([id]) => id === resolvers[1]).length,
			after ? 2 : 0,
		);
		assert.equal(sockets.length, 0);
	});
}

for (const mode of [
	"resolver",
	"resolver-after",
	"missing",
	"extra",
	"family",
	"empty",
	"zero",
	"no-ttl",
	"dns-timeout",
	"late-answer",
]) {
	test(`no TLS until complete answers agree: ${mode}`, async (t) => {
		const { sockets } = pod(t, mode, () => t.mock.timers.tick(1000));
		await assert.rejects(observeRelay(input));
		assert.equal(sockets.length, 0);
	});
}

for (const mode of [
	"untrusted",
	"peer",
	"port",
	"host",
	"sni",
	"certificate",
	"expired",
	"tls-timeout",
	"ttl-equality",
	"policy-equality",
]) {
	test(`the Pod closes all sockets without writing a request: ${mode}`, async (t) => {
		const { sockets } = pod(t, mode, () =>
			t.mock.timers.tick(mode === "ttl-equality" ? 1000 : 1),
		);
		await assert.rejects(
			observeRelay({
				...input,
				deadline: mode === "policy-equality" ? start + 1 : deadline,
			}),
		);
		assert.equal(sockets.length, addresses.length);
		assert(sockets.every((s) => s.destroyed));
	});
}

test("the sealed job cannot be moved to another target, installation, policy, run or window", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const job = initialTarget(deadline);
	const check = (change = {}, env = {}, binding = {}, end = deadline) =>
		checkInitialRelayBinding(
			{ ...job, ...change },
			{ ...p3Run, ...env },
			{ ...job.initialRelay, ...binding },
			end,
		);
	check();
	for (const change of [
		{ approvedRelayOrigin: "https://other.example.test" },
		{ approvedRelayOrigin: `${origin}:8443` },
		{ modelEgress: job.modelEgress.slice(1) },
		{ dnsEgress: job.dnsEgress.slice(1) },
		...Object.keys(job.validationContext).map((key) => ({
			validationContext: { ...job.validationContext, [key]: "other" },
		})),
	])
		assert.throws(() => check(change), drift);
	for (const change of [
		{ GITHUB_SHA: "b".repeat(40) },
		{ GITHUB_RUN_ID: "422" },
		{ GITHUB_RUN_ATTEMPT: "2" },
	])
		assert.throws(() => check({}, change), drift);
	for (const change of [
		{ configurationSha256: hash("other") },
		{ networkSha256: hash("other") },
		{ pendingAt: start + 1 },
		{ pendingAt: undefined },
	])
		assert.throws(() => check({}, {}, change), drift);
	assert.throws(() => check({}, {}, {}, deadline + 1), drift);
	t.mock.timers.tick(deadline - start);
	assert.throws(() => check(), drift);
});

for (const mode of [
	"observed",
	"selector-only",
	"dns-override",
	"pod",
	"labels",
	"container",
	"policy",
	"grant",
	"issuer",
	"key-id",
	"timeout",
	"redirect",
	"missing",
	"foreign",
	"late",
	"cutoff",
]) {
	test(`a private observation cannot authorize or repeat the model turn: ${mode}`, (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: start });
		const env = process.env;
		process.env = { ...env, ...p3Run };
		t.after(() => {
			process.env = env;
		});
		const outputDirectory = mkdtempSync(join(tmpdir(), "p3-egress-"));
		t.after(() => rmSync(outputDirectory, { recursive: true, force: true }));
		const target = initialTarget(
			deadline,
			mode === "selector-only"
				? [{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } }]
				: undefined,
		);
		const meta = {
			namespace: target.namespace,
			name: "ack-preflight-fixture",
		};
		const labels = { owner: "original" };
		const runtime = {
			name: "runtime",
			ready: true,
			restartCount: 0,
			containerID: "test-runtime",
		};
		const { publicKey } = generateKeyPairSync("ed25519");
		const grantEnv = [
			["GRANT_PUBLIC_KEY", publicKey.export({ type: "spki", format: "pem" })],
			["GRANT_ISSUER", "ack-template-validation"],
			["GRANT_KEY_ID", "ack-validation-v1"],
			["WORKER_ID", "ack-template-validator"],
		].map(([name, value]) => ({ name: "AGENT_INFRA_RUNTIME_" + name, value }));
		const running = {
			metadata: { ...meta, uid: "test-pod", labels: { ...labels } },
			spec: {
				dnsPolicy: "ClusterFirst",
				containers: [{ name: "runtime", env: grantEnv }],
			},
			status: { containerStatuses: [runtime] },
		};
		if (mode === "dns-override")
			running.spec.dnsConfig = { nameservers: ["192.0.2.9"] };
		const policy = {
			metadata: { ...meta, uid: "test-policy" },
			spec: { podSelector: { matchLabels: labels }, ingress: [] },
		};
		const job = {
			...target,
			initialMeasurement: initialMeasurement(publicKey),
			configurationRevision: "fixture-revision",
			outputDirectory,
			templateId: "codex",
			imageDigest: `sha256:${hash("image")}`,
			containerName: meta.name,
			initialPodUid: running.metadata.uid,
			initialContainerId: runtime.containerID,
			networkPolicyUidSha256: hash(policy.metadata.uid),
			networkPolicySpecSha256: hash(JSON.stringify(policy.spec)),
		};
		const intentFile = join(outputDirectory, "submit-intent.json");
		const intent = {
			frozen: { executionId: "test-execution" },
			templateId: job.templateId,
			containerSha256: hash(job.initialContainerId),
			networkPolicyUidSha256: job.networkPolicyUidSha256,
			networkPolicySpecSha256: job.networkPolicySpecSha256,
			sourceCommit: job.sourceCommit,
			podUid: job.initialPodUid,
			imageDigest: job.imageDigest,
			namespace: job.namespace,
			configurationRevision: job.configurationRevision,
			initialRelay: job.initialRelay,
			initialMeasurement: job.initialMeasurement,
			requestDigest: hash("original request"),
			grantId: "test-grant",
			authorizationRecordId: "test-authorization",
			submittedAt: start,
		};
		const intentBytes = JSON.stringify(intent) + "\n";
		writeFileSync(intentFile, intentBytes, { mode: 0o600, flag: "wx" });
		let calls = 0;
		const verify = () =>
			checkInitialModelEgress(
				job,
				hash(intentBytes),
				deadline,
				(args, timeout, stdin) => {
					assert(timeout > 0 && timeout <= 10000);
					if (args[0] === "get")
						return JSON.stringify(args[1] === "pod" ? running : policy);
					calls++;
					assert.deepEqual(args.slice(0, 9), [
						"exec",
						meta.name,
						"-c",
						"runtime",
						"-i",
						"--",
						"node",
						"--input-type=module-typescript",
						"-e",
					]);
					const { bindingSha256, ...body } = JSON.parse(stdin);
					assert.deepEqual(body, {
						origin,
						addresses,
						resolvers,
						pendingAt: job.initialRelay.pendingAt,
						deadline,
					});
					if (mode === "timeout")
						throw Error("native error should stay private");
					if (mode === "pod") running.metadata.uid = "other";
					if (mode === "labels") running.metadata.labels.owner = "other";
					if (mode === "container") runtime.containerID = "other";
					if (mode === "policy") policy.spec.egress = [{}];
					if (mode === "grant") grantEnv[0].value = "swapped";
					if (mode === "issuer") grantEnv[1].value = "swapped";
					if (mode === "key-id") grantEnv[2].value = "swapped";
					if (mode === "late") t.mock.timers.tick(1000);
					if (mode === "cutoff") t.mock.timers.tick(deadline - start);
					return JSON.stringify({
						bindingSha256: mode === "foreign" ? hash("other") : bindingSha256,
						originSha256: hash(origin),
						port: 443,
						startedAt: start,
						checkedAt: start,
						dnsExpiresAt: start + 1000,
						peers:
							mode === "missing"
								? []
								: addresses.map((ip) => ({
										addressSha256: hash(ip),
										certificateSha256: hash("cert"),
									})),
						...(mode === "redirect" && {
							redirect: "https://other.example.test",
						}),
					});
				},
			);
		assert.throws(
			verify,
			mode === "observed" ? /PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/ : drift,
		);
		const file = join(outputDirectory, "initial-model-egress.receipt.json");
		const before = readFileSync(file, "utf8");
		const receipt = JSON.parse(before);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.doesNotMatch(
			before,
			/example\.test|192\.0\.2|test-(pod|runtime|execution|policy)|native error/,
		);
		assert.equal(receipt.modelConnection, "unproven");
		assert.equal(receipt.submitted, false);
		assert.equal(receipt.scope.executionSha256, hash("test-execution"));
		assert.equal(receipt.scope.targetSha256, job.initialRelay.targetSha256);
		assert.equal(Boolean(receipt.observation), mode === "observed");
		assert.throws(verify, drift);
		assert.equal(
			calls,
			["selector-only", "dns-override"].includes(mode) ? 0 : 1,
		);
		assert.equal(readFileSync(file, "utf8"), before);
		if (mode === "observed") {
			const {
				sourceCommit,
				imageDigest,
				frozen,
				authorizationRecordId,
				submittedAt,
				requestDigest,
			} = intent;
			const accepted = {
				schemaVersion: 4,
				hostSessionRef: "original-session",
				operationId: frozen.executionId,
				result: { outcome: "accepted", status: "running" },
			};
			const original = initialAcceptance(hash(intentBytes), accepted);
			const checkpoint = {
				accepted,
				sourceCommit,
				imageDigest,
				frozen,
				authorizationRecordId,
				submittedAt,
				intentSha256: hash(intentBytes),
			};
			assert.deepEqual(
				checkInitialReadback(job, checkpoint, requestDigest, original),
				accepted,
			);
			assert.throws(
				() => checkInitialReadback(job, checkpoint, requestDigest),
				drift,
			);
			const other = { ...accepted, operationId: "other" };
			assert.throws(
				() =>
					checkInitialReadback(
						job,
						{ ...checkpoint, accepted: other },
						requestDigest,
						initialAcceptance(hash(intentBytes), other),
					),
				drift,
			);
			for (const change of [
				{ accepted: undefined },
				{ accepted: { ...accepted, hostSessionRef: "attacker-session" } },
				{ accepted: { ...accepted, operationId: "wrong-execution" } },
				{ accepted: { ...accepted, extra: true } },
				{ acceptedSha256: original.acceptedSha256 },
				{ frozen: { executionId: "other" } },
				{ intentSha256: hash("other") },
				{ intentSha256: undefined },
				{ authorizationRecordId: "other" },
				{ submittedAt: start + 1 },
			]) {
				assert.throws(
					() =>
						checkInitialReadback(
							job,
							{ ...checkpoint, ...change },
							requestDigest,
							original,
						),
					drift,
				);
			}
			assert.throws(
				() => checkInitialReadback(job, checkpoint, hash("other"), original),
				drift,
			);
			for (const change of [
				{ initialMeasurement: initialMeasurement(publicKey) },
				{ initialRelay: { ...job.initialRelay, runId: "422" } },
				{ initialRelay: { ...job.initialRelay, attempt: "2" } },
				{ initialPodUid: "other" },
				{ initialContainerId: "other" },
				{ networkPolicyUidSha256: hash("other") },
				{ networkPolicySpecSha256: hash("other") },
			]) {
				assert.throws(
					() =>
						checkInitialReadback(
							{ ...job, ...change },
							checkpoint,
							requestDigest,
							original,
						),
					drift,
				);
			}
			const line = () =>
				initialEgressLog(job, job.initialRelay, outputDirectory);
			const absent = "initial-model-egress unavailable\n";
			rmSync(file);
			const inFlight = join(outputDirectory, "in-flight.json");
			writeFileSync(inFlight, JSON.stringify(checkpoint), { mode: 0o600 });
			assert.equal(line(), absent);
			rmSync(inFlight);
			assert.deepEqual(
				JSON.parse(line().slice("initial-model-egress ".length)),
				{
					scope: receipt.scope,
					modelConnection: "unproven",
					submitted: "unknown",
				},
			);
			writeFileSync(file, before, { mode: 0o600 });
			for (const change of [
				{ frozen: { executionId: "another-execution" } },
				{ grantId: "another-grant" },
				{ requestDigest: hash("other request") },
				{ authorizationRecordId: "another-authorization" },
				{ initialMeasurement: initialMeasurement(publicKey) },
				{ initialMeasurement: undefined },
				{ accepted: true },
				{ operationRef: "invented" },
				{ submittedAt: start + 1 },
			]) {
				writeFileSync(
					intentFile,
					JSON.stringify({ ...intent, ...change }) + "\n",
				);
				assert.equal(line(), absent);
			}
			rmSync(intentFile);
			assert.equal(line(), absent);
			writeFileSync(intentFile, intentBytes, { mode: 0o600 });
			// Expiry prevents new writes but cannot erase a historical observation.
			t.mock.timers.tick(deadline - start);
			assert.equal(line(), `initial-model-egress ${before}`);
			for (const changed of [
				{ ...receipt, submitted: true },
				{ ...receipt, unexpected: "private fixture text" },
				{ ...receipt, observation: { ...receipt.observation, peers: [] } },
				{ ...receipt, scope: { ...receipt.scope, runId: "422" } },
			]) {
				writeFileSync(file, `${JSON.stringify(changed)}\n`);
				assert.equal(line(), absent);
			}
		}
	});
}
