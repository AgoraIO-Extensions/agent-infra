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
const sdk = "paseo-sdk-pod";
const threeSdk = { codex: sdk, opencode: sdk, pi: sdk };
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

async function fixture(
	t,
	fault,
	{ id = "codex", pages, transports = threeSdk } = {},
) {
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
	};
	job.initialRelay.pendingAt = Date.now() - 1000;
	const input = await initialPreviewInputs(root, job, transports);
	const installation = join(root, ".secrets/p3/material/installation.json");
	const installed = readFileSync(installation);
	const stage = join(root, "preview-template-preflight-p3");
	let activations = 0;
	writeFileSync(join(root, "scene"), JSON.stringify({ fault, id, pages }), {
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

function checkChannel({
	own,
	turn,
	original,
	projected,
	log,
	pages,
	transport,
}) {
	const bytes = original("template-model-preflight.receipt.json");
	const raw = JSON.parse(bytes);
	const [first, second] = pages;
	const visible = first + second;
	const phases = turn.operations.flatMap(({ operationSha256, attemptSha256 }) =>
		["intent", "started", "completed"].map((phase) => [
			operationSha256,
			attemptSha256,
			phase,
		]),
	);
	const prefix = `initial-preflight executionSha256=${hash(turn.executionId)} runtime `;
	const observed = log
		.split("\n")
		.filter((line) => line.startsWith(prefix))
		.map((line) => JSON.parse(line.slice(prefix.length)))
		.filter((row) => row.source);
	for (const step of ["outer", "inner"])
		assert.equal(steps(own, step)[0].transport, transport);
	const mode = transport === sdk ? "model-facts" : "native";
	const reads = transport === sdk || visible < phases.length ? [mode] : [];
	assert.deepEqual(
		steps(own, "proof").map((row) => row.mode),
		reads,
	);
	assert.deepEqual(
		steps(own, "page").map((row) => row.phases),
		[phases.slice(0, first), phases.slice(first, visible)].map((page) =>
			page.map((row) => row[2]),
		),
	);
	assert.deepEqual(
		steps(own, "journal").map((row) => row.count),
		reads.map(() => phases.length),
	);
	assert.deepEqual(
		observed.map((row) => [
			row.operationSha256,
			row.attemptSha256,
			row.phase,
			row.source,
		]),
		phases.map((row, i) => [...row, i < visible ? "events" : "journal"]),
	);
	assert.equal(hash(bytes), turn.rawSha256);
	assert.equal(raw.cursorSha256, hash("end"));
	assert.equal(raw.terminalStatus, "completed");
	assert.equal(raw.modelFactsInV4EventStream, visible > 0);
	assert.deepEqual(
		raw.modelOperationRefs,
		turn.operations.map((op) => op.operationSha256),
	);
	for (const receipt of [raw, projected]) {
		assert.equal(receipt.transport, transport);
		assert.equal(receipt.modelFactSource, "protected-driver-journal");
		assert.equal(receipt.modelOperationCount, turn.operations.length);
	}
	assert.equal(projected.schemaVersion, transport === sdk ? 3 : 2);
	assert(!("modelFactsInV4EventStream" in projected));
}

async function checkCompletedBatch(t, pages, transports = threeSdk) {
	const state = await fixture(t, undefined, { pages, transports });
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
		for (const name of ["host", "terminal", "inner-result", "outer-result"])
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
		const projected = JSON.parse(evidence("preflight"));
		assert.equal(projected.executionId, executionId);
		if (pages)
			checkChannel({
				own,
				turn,
				original,
				projected,
				log: state.logs(),
				pages: pages[id],
				transport: transports[id],
			});
		else assert.equal(steps(own, "journal").length, 1);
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
}

test("p3 initial IPC carries four ordered results through both live child processes", (t) =>
	checkCompletedBatch(t));

// These are per-page model frame counts. A sum below the full set simulates
// a sealed older stream. A normal new Turn publishes all phases.
for (const [name, pages] of Object.entries({
	"sealed after first Codex operation": {
		codex: [2, 1],
		claude: [1, 0],
		opencode: [2, 1],
		pi: [0, 3],
	},
	"across pages": {
		codex: [5, 1],
		claude: [0, 3],
		opencode: [3, 0],
		pi: [1, 2],
	},
	"overlapping journal": {
		codex: [1, 1],
		claude: [0, 0],
		opencode: [2, 1],
		pi: [0, 0],
	},
	"mixed drivers": {
		codex: [0, 0],
		claude: [1, 1],
		opencode: [0, 1],
		pi: [3, 0],
	},
}))
	test(`p3 initial IPC model channel ${name}`, (t) =>
		checkCompletedBatch(t, pages));

for (const [name, codex] of Object.entries({
	"split across pages": [3, 3],
	"second operation unfinished on page": [3, 2],
	"journal only": [0, 0],
}))
	test(`p3 initial IPC model channel three Native and Codex SDK ${name}`, (t) =>
		checkCompletedBatch(
			t,
			{ codex, claude: [2, 1], opencode: [1, 2], pi: [0, 3] },
			{ codex: sdk },
		));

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

function faultPages(fault) {
	if (!fault.startsWith("v4-")) return;
	if (fault.startsWith("v4-native-"))
		return {
			codex: [3, 3],
			claude: fault === "v4-native-no-intent" ? [2, 1] : [1, 1],
		};
	if (fault.startsWith("v4-journal-")) return { codex: [1, 1] };
	if (
		[
			"v4-suffix-attempt",
			"v4-second-unsettled",
			"v4-conflicting-usage",
		].includes(fault)
	)
		return { codex: [2, 1] };
	return { codex: [5, 1] };
}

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
	"v4-wrong-attempt",
	"v4-duplicate",
	"v4-incomplete",
	"v4-journal-changed",
	"v4-journal-attempt",
	"v4-journal-order",
	"v4-journal-repeat",
	"v4-journal-missing",
	"v4-short-journal",
	"v4-conflicting-usage",
	"v4-suffix-attempt",
	"v4-duplicate-session",
	"v4-duplicate-turn",
	"v4-wrong-turn",
	"v4-cancelled",
	"v4-missing-facts",
	"v4-unreadable",
	"v4-second-unsettled",
	"v4-native-no-intent",
	"v4-native-wrong-turn",
	"v4-no-account",
]) {
	test("p3 initial IPC stops without reissuing on " + fault, async (t) => {
		const native = fault.startsWith("v4-native-");
		const id =
			fault === "rotate"
				? "pi"
				: fault === "unsettled" || native
					? "claude"
					: "codex";
		const pages = faultPages(fault);
		const state = await fixture(t, fault, { id, pages });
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
		if (pages) {
			assert.deepEqual(
				steps(own, "read").map((row) => row.afterCursor),
				[null, "reply"],
			);
			const checkpoint = readFileSync(join(directory, "in-flight.json"));
			const observed = JSON.parse(checkpoint).accepted;
			assert.equal(observed.operationId, executionId);
			assert.equal(observed.result.outcome, "accepted");
			assert(log.includes(hash(checkpoint)));
			assert(log.includes(hash(observed.hostSessionRef)));
			const noRead = [
				"v4-wrong-attempt",
				"v4-duplicate",
				"v4-native-no-intent",
			].includes(fault);
			const readFailed = [
				"v4-cancelled",
				"v4-missing-facts",
				"v4-unreadable",
				"v4-native-wrong-turn",
			].includes(fault);
			const mismatched = [
				"v4-duplicate-session",
				"v4-duplicate-turn",
				"v4-wrong-turn",
			].includes(fault);
			assert.deepEqual(
				steps(own, "proof").map((row) => row.mode),
				noRead ? [] : [native ? "native" : "model-facts"],
			);
			assert.equal(
				steps(own, "journal").length,
				noRead || readFailed || mismatched ? 0 : 1,
			);
			if (native) {
				assert.deepEqual(
					steps(rows, "inner-result").map((row) => row.id),
					["codex"],
				);
				assert.equal(steps(rows, "retired").length, 10);
				assert.equal(steps(rows, "account").length, 2);
			}
			const returned =
				fault === "v4-no-account" || fault === "v4-second-unsettled";
			for (const step of ["inner-result", "outer-result"])
				assert.equal(steps(own, step).length, returned ? 1 : 0);
			const raw = join(directory, "template-model-preflight.receipt.json");
			if (returned) assert.equal(readFile(raw).modelFactsInV4EventStream, true);
			else {
				assert(!existsSync(raw));
				assert(
					log.includes(
						readFailed
							? "TEMPLATE_PREFLIGHT_MODEL_FACT_READ_FAILED"
							: fault === "v4-journal-missing"
								? "TEMPLATE_PREFLIGHT_MODEL_FACT_MISSING"
								: "TEMPLATE_PREFLIGHT_BINDING_INVALID",
					),
				);
			}
		}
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
			"v4-no-account",
			"rotate",
		];
		const expected =
			fault === "prior-ledger" || fault === "v4-second-unsettled"
				? 2
				: accountChecks.includes(fault)
					? 1
					: 0;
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
			[
				"no-account",
				"v4-no-account",
				"attempt",
				"swap-attempts",
				"billing-usage",
			].includes(fault)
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
		if (fault === "v4-second-unsettled") {
			assert.deepEqual(
				records.map((record) => record.settled),
				[true, false],
			);
			assert.deepEqual(
				records.map(({ operationSha256, attemptSha256, usage }) => [
					operationSha256,
					attemptSha256,
					usage,
				]),
				steps(own, "model").map(({ operationSha256, attemptSha256, usage }) => [
					operationSha256,
					attemptSha256,
					usage,
				]),
			);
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
