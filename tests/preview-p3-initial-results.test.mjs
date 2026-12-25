import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { isolate } from "./support/p3-initial-results.mjs";
import {
	fixedP3App,
	initialPreviewInputs,
	initialTarget,
	p3AppSource,
	p3Run,
} from "./support/p3-model-egress.mjs";

const ids = ["codex", "claude", "opencode", "pi"];
const kinds = [
	"Pod",
	"Secret",
	"PersistentVolumeClaim",
	"NetworkPolicy",
	"ServiceAccount",
];
const preload = new URL("./support/p3-initial-results.mjs", import.meta.url);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const readFile = (path) => JSON.parse(readFileSync(path));

async function fixture(t, fault, id = "codex") {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "initial-ipc-"));
	const log = join(root, "command.log");
	const trace = join(root, "trace");
	const fd = openSync(log, "ax", 0o600);
	const originalNow = Date.now;
	const originalUmask = process.umask(0o077);
	const hooks = isolate(root);
	t.after(() => {
		hooks.deregister();
		Date.now = originalNow;
		process.umask(originalUmask);
		closeSync(fd);
		rmSync(root, { recursive: true, force: true });
	});
	const app = await fixedP3App(root);
	if (!app) return t.skip("fixed p3 App source absent from shallow checkout");
	const { measurePreviewTemplatePreflight } = await import(
		"../deploy/ack/preview-template-preflight.ts"
	);
	const job = {
		...initialTarget(),
		kubeconfig: join(root, "synthetic-cluster"),
		imageDigest: "sha256:" + "b".repeat(64),
		modelId: "test-model",
		modelOptionId: "test:model",
		reasoningLevel: "high",
		configurationRevision: "rev-1",
		runtimeConfigVersion: "v1",
		expectedResourceLimits: { cpu: "1", memory: "2Gi" },
		resourceProfileRef: "small",
		storageSize: "20Gi",
		storageClassName: "test-essd",
		placement: { nodeSelector: { type: "virtual-kubelet" } },
		transport: "paseo-sdk-pod",
	};
	job.initialRelay.pendingAt = Date.now() - 1000;
	const input = await initialPreviewInputs(root, job);
	const installation = join(root, ".secrets/p3/material/installation.json");
	const installed = readFileSync(installation);
	const stage = join(root, "preview-template-preflight-p3");
	let activations = 0;
	writeFileSync(join(root, "scene"), JSON.stringify({ fault, id }), {
		mode: 0o600,
	});
	const read = () =>
		existsSync(trace)
			? readFileSync(trace, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	const deploy = () =>
		measurePreviewTemplatePreflight({
			...input,
			log: fd,
			assertMaterialsCurrent() {
				assert(readFileSync(installation).equals(installed));
				if (++activations === 2 && fault === "prior-ledger") {
					const first = readFile(join(stage, "codex-r1.json"));
					appendFileSync(
						join(first.outputDirectory, "owned-resource-identities.json"),
						"\n",
					);
				}
			},
			env: {
				...p3Run,
				GITHUB_WORKSPACE: p3AppSource,
				AGENT_INFRA_SOURCE_WORKTREE: app,
				AGENT_INFRA_PREVIEW_LOG_FILE: log,
				AGENT_INFRA_PREFLIGHT_PORT: "35009",
				NODE_OPTIONS: "--import=" + preload.href,
				TMPDIR: root,
				PATH: root,
			},
		});
	const logs = () => readFileSync(log, "utf8");
	return {
		deploy,
		read,
		logs,
		stage,
	};
}

function steps(rows, name) {
	return rows.filter((row) => row.step === name);
}

function checkOrder(rows, templates) {
	assert.deepEqual(
		steps(rows, "outer").map((x) => x.id),
		templates,
	);
	const executions = new Set();
	for (const id of templates) {
		const own = rows.filter((row) => row.id === id);
		const intent = steps(own, "intent")[0];
		assert(!executions.has(intent.executionId));
		executions.add(intent.executionId);
		assert.notEqual(steps(own, "outer")[0].pid, process.pid);
		assert.notEqual(steps(own, "inner")[0].pid, steps(own, "outer")[0].pid);
		for (const step of ["outer", "inner", "forward", "intent"])
			assert.equal(steps(own, step).length, 1);
		for (const row of own)
			if (row.executionId) assert.equal(row.executionId, intent.executionId);
		assert.equal(steps(own, "create").length, 5);
	}
}

test("p3 initial IPC carries four ordered results through both live child processes", async (t) => {
	const state = await fixture(t);
	if (!state) return;
	const file = await state.deploy().catch((error) => {
		t.diagnostic(
			state
				.read()
				.map((x) => x.step)
				.join(" "),
		);
		t.diagnostic(state.logs().split("\n").at(-2));
		throw error;
	});
	const rows = state.read();
	checkOrder(rows, ids);
	const snapshot = unpack(readFileSync(file, "utf8"))[0];
	const timeline = [];
	for (const id of ids) {
		const own = rows.filter((row) => row.id === id);
		const count = id === "codex" ? 2 : 1;
		const { executionId, intentSha256 } = steps(own, "intent")[0];
		const accounting = steps(rows, "account").filter(
			(row) => row.executionId === executionId,
		);
		assert.equal(accounting.length, count);
		for (const name of [
			"host",
			"terminal",
			"journal",
			"inner-result",
			"outer-result",
		])
			assert.equal(steps(own, name).length, 1);
		assert.deepEqual(
			steps(own, "read").map((x) => x.afterCursor),
			[null, "reply"],
		);
		assert.deepEqual(
			own.filter((x) => x.step === "retired").map((x) => x.kind),
			kinds,
		);
		const turn = steps(own, "inner-result")[0].value;
		const returned = steps(own, "outer-result")[0].value;
		assert.equal(turn.executionId, executionId);
		assert.equal(turn.intentSha256, intentSha256);
		assert.equal(steps(own, "model").length, count);
		assert.deepEqual(
			turn.operations,
			steps(own, "model").map(({ operationSha256, attemptSha256, usage }) => ({
				operationSha256,
				attemptSha256,
				usage,
			})),
		);
		assert.deepEqual(
			turn.operations.map((x) => [x.operationSha256, x.attemptSha256]),
			accounting.map((x) => [x.operation, x.attempt]),
		);
		assert.deepEqual(returned.turn, turn);
		assert.deepEqual(
			returned.cleanup.states,
			Object.fromEntries(kinds.map((kind) => [kind, "deleted"])),
		);
		const job = readFile(join(state.stage, id + "-r1.json"));
		const original = (name) => readFileSync(join(job.outputDirectory, name));
		assert.equal(hash(original("submit-intent.json")), intentSha256);
		assert.equal(hash(original("in-flight.json")), turn.checkpointSha256);
		assert.equal(
			hash(original("owned-resource-identities.json")),
			returned.cleanup.sha256,
		);
		const evidence = (name) =>
			Buffer.from(
				snapshot.files[
					"evidence/template-validation/" + id + "/" + name + ".json"
				],
				"base64",
			);
		assert.equal(hash(evidence("candidate")), turn.candidateSha256);
		assert.equal(hash(evidence("preflight")), returned.preflightSha256);
		assert.equal(
			hash(original("runtime-capacity.receipt.json")),
			returned.capacitySha256,
		);
		assert.equal(JSON.parse(evidence("candidate")).executionId, executionId);
		assert.equal(JSON.parse(evidence("preflight")).executionId, executionId);
		if (id === "codex")
			assert.deepEqual(turn.operations[1].usage, { outputTokens: 0 });
		if (id === "opencode")
			assert.deepEqual(turn.operations[0].usage, {
				inputTokens: 0,
				outputTokens: 0,
				cachedInputTokens: 0,
			});
		timeline.push(
			"outer",
			"inner-result",
			...kinds.map(() => "retired"),
			"outer-result",
			...Array(count).fill("account"),
		);
	}
	assert.deepEqual(
		rows.filter((row) => timeline.includes(row.step)).map((row) => row.step),
		timeline,
	);
	assert.doesNotMatch(
		state.logs(),
		/privateKeyField|model-credential|synthetic-relay|hostSessionRef"|operationRef"|attemptRef"/,
	);
	assert.equal(state.logs().match(/^initial-account /gm)?.length, 5);
});

test("p3 initial IPC rejects a result before the runner handshake", async (t) => {
	const state = await fixture(t, "order");
	if (!state) return;
	await assert.rejects(state.deploy(), /PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/);
	const rows = state.read();
	assert.deepEqual(
		rows.map((x) => x.step),
		[
			"outer",
			...Array(5).fill("create"),
			"inner",
			...kinds.flatMap(() => ["delete", "retired"]),
		],
	);
	assert(!existsSync(join(state.stage, "preflight-results")));
});

for (const fault of [
	"denied",
	"lost",
	"disconnect",
	"inner-duplicate",
	"wrong-session",
	"cleanup",
	"missing",
	"bad-ack",
	"malformed-result",
	"unconfirmed",
	"duplicate",
	"late-duplicate",
	"wrong-id",
	"cleanup-frame",
	"changed",
	"attempt",
	"swap-attempts",
	"unreported",
	"empty",
	"payer",
	"revoked",
	"model",
	"unsettled",
	"billing-usage",
	"no-account",
	"prior-ledger",
	"rotate",
]) {
	test("p3 initial IPC stops without reissuing on " + fault, async (t) => {
		const id =
			fault === "rotate" ? "pi" : fault === "unsettled" ? "claude" : "codex";
		const state = await fixture(t, fault, id);
		if (!state) return;
		await assert.rejects(
			state.deploy(),
			/PREVIEW_PREFLIGHT_MEASUREMENT_FAILED/,
		);
		const rows = state.read();
		checkOrder(rows, ids.slice(0, ids.indexOf(id) + 1));
		const own = rows.filter((row) => row.id === id);
		const { executionId, intentSha256 } = steps(own, "intent")[0];
		const log = state.logs();
		const directory = readFile(
			join(state.stage, id + "-r1.json"),
		).outputDirectory;
		assert.equal(
			hash(readFileSync(join(directory, "submit-intent.json"))),
			intentSha256,
		);
		assert(log.includes(intentSha256));
		assert.equal(steps(own, "host").length, fault === "denied" ? 0 : 1);
		assert.equal(
			steps(own, "model").length,
			fault === "denied" ? 0 : id === "codex" ? 2 : 1,
		);
		assert.equal(
			steps(own, "terminal").length,
			["denied", "lost"].includes(fault) ? 0 : 1,
		);
		assert.deepEqual(
			steps(own, "retired").map((row) => row.kind),
			fault === "cleanup" ? [] : kinds,
		);
		if (fault === "denied")
			assert(log.includes("PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE"));
		if (fault === "lost")
			assert.deepEqual(
				steps(own, "read").map((x) => x.afterCursor),
				[null, "reply"],
			);
		if (fault === "cleanup") assert(log.includes("Pod=cleanup-unverified"));
		if (fault === "rotate") {
			assert.equal(steps(rows, "rotated").length, 1);
			assert.equal(steps(rows, "account").length, 5);
			assert.equal(rows.at(-1).step, "rotated");
		}
		const accounts = steps(rows, "account").filter(
			(x) => x.executionId === executionId,
		);
		const statement = log
			.split("\n")
			.find(
				(line) =>
					line.startsWith("initial-model-egress ") &&
					line.includes(intentSha256),
			);
		const accountChecks = [
			"attempt",
			"swap-attempts",
			"unreported",
			"empty",
			"payer",
			"revoked",
			"model",
			"unsettled",
			"billing-usage",
			"no-account",
			"rotate",
		];
		const expected =
			fault === "prior-ledger" ? 2 : accountChecks.includes(fault) ? 1 : 0;
		assert.equal(accounts.length, expected);
		assert.equal(
			JSON.parse(statement.slice("initial-model-egress ".length)).submitted,
			expected ? "accepted" : "unknown",
		);
		const records = log
			.split("\n")
			.filter(
				(line) =>
					line.startsWith("initial-account ") && line.includes(intentSha256),
			)
			.map((line) => JSON.parse(line.slice("initial-account ".length)));
		assert.equal(records.length, expected);
		if (
			["no-account", "attempt", "swap-attempts", "billing-usage"].includes(
				fault,
			)
		) {
			assert.equal(records[0].account, "unknown");
			assert(!("settled" in records[0]));
		}
		if (fault === "revoked") assert.equal(records[0].authorized, false);
		if (fault === "payer") assert.equal(records[0].payerConfirmed, false);
		if (fault === "model") assert.equal(records[0].modelAccepted, false);
		if (fault === "unsettled") {
			assert.equal(log.match(/^initial-account /gm)?.length, 3);
			assert(log.includes('"settled":false'));
		}
		if (fault === "bad-ack") assert.equal(steps(own, "outer-result").length, 1);
		if (fault === "unconfirmed")
			assert.equal(steps(own, "ack-dropped").length, 1);
		if (fault === "missing" || fault === "unconfirmed")
			assert(
				log.includes(
					"initial-local executionSha256=" + hash(executionId) + " {",
				),
			);
		if (["unreported", "empty"].includes(fault))
			assert.deepEqual(
				steps(own, "inner-result")[0].value.operations[0].usage,
				fault === "empty" ? {} : "unreported",
			);
		assert(!existsSync(join(state.stage, "preflight-results")));
		await assert.rejects(state.deploy(), { code: "EEXIST" });
		assert.deepEqual(state.read(), rows);
		assert.equal(state.logs(), log);
	});
}
