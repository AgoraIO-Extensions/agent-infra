import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpack } from "../deploy/ack/preflight-results.ts";
import {
	isolate,
	trialKeySha256,
	trialScope,
} from "./support/p3-initial-results.mjs";
import { fixedP3App, p3AppSource } from "./support/p3-model-egress.mjs";
import { reviewedInstall } from "./support/p3-reviewed-preflight.mjs";
import { at, reviewedP3Fixture } from "./support/p3-reviewed-scope.mjs";

const preload = new URL("./support/p3-apply-budget-child.mjs", import.meta.url);
const ids = ["codex", "claude", "opencode", "pi"];
const roles = ["writer", "outer", "runner"];
const rounds = [
	"writer",
	"writer",
	"writer",
	...ids.flatMap(() => roles),
	"writer",
];
const { executorSha, reviewedHead } = reviewedP3Fixture();
const routes = [
	"commits/" + executorSha + "/pulls?per_page=2",
	"commits/" +
		reviewedHead +
		"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
	"branches/main",
];
const lines = (file) =>
	fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
const rows = (file) => lines(file).map((row) => JSON.parse(row));

function checkTransport(root, reads) {
	const actual = lines(join(root, "scope-reads"));
	const expected = rounds.flatMap((role) =>
		routes.map((route) => role + " " + route),
	);
	assert.deepEqual(actual, expected.slice(0, reads));
	const git = rows(join(root, "scope-git"));
	const checks = git.filter((row) => !row.supply);
	// The bootstrap reads its PR before supply. Executor rounds verify M
	// before their PR and H only after the PR response is usable.
	const commands = rounds
		.slice(0, Math.ceil(reads / 3))
		.flatMap((role, i) =>
			Array(reads === 3 * i + 1 ? (i ? 14 : 0) : 19).fill(role),
		);
	assert.deepEqual(
		checks.map((row) => row.role),
		commands,
	);
	assert(checks.every((row, i) => row.archive === (i < 19 ? "A" : "B")));
	assert.equal(git.filter((row) => row.supply).length, reads === 1 ? 0 : 14);
	assert.equal(git.filter((row) => row.fetch).length, reads === 1 ? 0 : 1);
	return roles.map(
		(role) => actual.filter((line) => line.startsWith(role + " ")).length,
	);
}

function checkPrefix(root, outer, inner, complete, archiveWritten) {
	const stage = join(root, "preview-template-preflight-p3");
	const archive = join(stage, "preflight-results");
	assert.equal(fs.existsSync(archive), archiveWritten);
	const snapshot =
		archiveWritten && unpack(fs.readFileSync(archive, "utf8"))[0];
	const trace = rows(join(root, "trace"));
	const events = (step) => trace.filter((row) => row.step === step);
	for (const [step, count] of Object.entries({
		outer,
		inner,
		forward: complete,
		intent: complete,
		host: complete,
		terminal: complete,
	})) {
		assert.deepEqual(
			events(step).map((row) => row.id),
			ids.slice(0, count),
			step,
		);
	}
	const intents = events("intent");
	assert.equal(new Set(intents.map((row) => row.executionId)).size, complete);
	const models = events("model");
	assert.deepEqual(
		events("account").map((row) => [
			row.executionId,
			row.operation,
			row.attempt,
		]),
		models.map((row) => [
			row.executionId,
			row.operationSha256,
			row.attemptSha256,
		]),
	);
	return ids.map((id, i) => {
		const own = trace.filter((row) => row.id === id);
		const count = (step) => own.filter((row) => row.step === step).length;
		const run = join(stage, id + "-r1.json");
		assert.equal(fs.existsSync(run), i < outer);
		if (i < outer) {
			const { outputDirectory } = JSON.parse(fs.readFileSync(run));
			const intent = join(outputDirectory, "submit-intent.json");
			assert.equal(fs.existsSync(intent), i < complete);
			if (i < complete) {
				const { executionId } = intents[i];
				assert.equal(
					JSON.parse(fs.readFileSync(intent)).frozen.executionId,
					executionId,
				);
				for (const row of own)
					if (row.executionId) assert.equal(row.executionId, executionId);
				if (snapshot) {
					const bytes =
						snapshot.files[
							"evidence/template-validation/" + id + "/candidate.json"
						];
					assert.equal(
						JSON.parse(Buffer.from(bytes, "base64")).executionId,
						executionId,
					);
				}
			}
		}
		assert.equal(count("model"), i < complete ? (i === 0 ? 2 : 1) : 0);
		for (const step of ["create", "delete", "retired"])
			assert.equal(count(step), i < inner ? 5 : 0);
		return [
			id,
			...["outer", "inner", "forward", "intent", "host", "model"].map(count),
			events("account").filter(
				(row) => row.executionId === intents[i]?.executionId,
			).length,
			count("retired"),
		];
	});
}

// Reach a later writer with one real, independently confirmed predecessor.
// The clock moves only at the next original reader's transport boundary.
const late = {
	codex: at(26, 9),
	claude: at(26, 29),
	opencode: at(26, 49),
	pi: at(27, 1),
};

// Balance at the first Apply request, independent of any upstream job.
// Columns after the fault are requests, creators, runners and settled jobs.
for (const [name, fault, reads, outer, inner, complete] of [
	["exact", {}, 48, 4, 4, 4],
	[
		"projected material",
		{
			materials: true,
			timeline: {
				codex: at(26, 5),
				claude: at(26, 6),
				opencode: at(26, 7),
				pi: at(26, 8),
			},
		},
		48,
		4,
		4,
		4,
	],
	["confirmed prefix", { timeline: late }, 48, 4, 4, 4],
	[
		"group still expires",
		{ timeline: { ...late, pi: at(27, 9) }, expiredGroup: true },
		45,
		4,
		4,
		4,
	],
	["missing prior original", { timeline: late, changeAt: 21 }, 21, 1, 1, 1],
	["changed at outer", { timeline: late, changeAt: 24 }, 24, 2, 1, 1],
	["changed at runner", { timeline: late, changeAt: 27 }, 27, 2, 2, 1],
	[
		"independent model deadline",
		{ timeline: { ...late, claude: at(26, 45) } },
		21,
		1,
		1,
		1,
	],
	[
		"past model deadline",
		{ timeline: { ...late, claude: at(26, 45) + 1 } },
		21,
		1,
		1,
		1,
	],
	["during third review", { timeline: late, dropAt: 30 }, 30, 2, 2, 2],
	[
		"pending to final",
		{
			timeline: {
				codex: at(26, 12),
				claude: at(26, 13),
				opencode: at(26, 14),
				pi: at(26, 15),
			},
		},
		48,
		4,
		4,
		4,
	],
	["one short", { balance: 47 }, 1, 0, 0, 0],
	["missing at batch Gate", { missingAt: 8 }, 8, 0, 0, 0],
	["debit at first writer main", { dropAt: 12 }, 12, 0, 0, 0],
	["debit at first creator Gate", { dropAt: 14 }, 14, 1, 0, 0],
	["debit at second runner main", { dropAt: 27 }, 27, 2, 2, 1],
	["debit at final PR", { dropAt: 46 }, 46, 4, 4, 4],
]) {
	test("reviewed P3 Apply remaining reads: " + name, async (t) => {
		const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "p3-budget-"));
		const log = join(root, "command.log");
		const fd = fs.openSync(log, "ax", 0o600);
		const now = Date.now;
		const mask = process.umask(0o077);
		const fetch = globalThis.fetch;
		let unexpected = 0;
		globalThis.fetch = () => {
			unexpected++;
			assert.fail("unexpected request before registry fixture");
		};
		const hooks = isolate(root);
		t.after(() => {
			hooks.deregister();
			t.mock.restoreAll();
			globalThis.fetch = fetch;
			Date.now = now;
			process.umask(mask);
			fs.closeSync(fd);
			fs.rmSync(root, { recursive: true, force: true });
		});
		const app = await fixedP3App(root);
		if (!app) return t.skip("fixed p3 App source absent from shallow checkout");
		const { measurePreviewTemplatePreflight } = await import(
			"../deploy/ack/preview-template-preflight.ts"
		);
		const scene = { budget: { balance: 48, ...fault } };
		if (fault.timeline) {
			scene.timeline = fault.timeline;
			scene.issues = trialScope().map((issue) => ({
				...issue,
				validFrom: at(10, 35),
				expiresAt: at(27, 45),
			}));
		}
		fs.writeFileSync(join(root, "scene"), JSON.stringify(scene), {
			mode: 0o600,
		});
		let state;
		let activations = 0;
		const apply = async () => {
			state = await reviewedInstall(t, root, app, scene);
			await state.apply((input) =>
				measurePreviewTemplatePreflight({
					...input,
					log: fd,
					assertMaterialsCurrent() {
						if (fault.materials) input.assertMaterialsCurrent();
						activations++;
						return { keySha256: trialKeySha256 };
					},
					env: {
						...input.env,
						GITHUB_WORKSPACE: p3AppSource,
						AGENT_INFRA_SOURCE_WORKTREE: app,
						AGENT_INFRA_PREVIEW_LOG_FILE: log,
						AGENT_INFRA_PREFLIGHT_PORT: "35009",
						GH_TOKEN: "synthetic-not-for-child",
						GITHUB_TOKEN: "synthetic-not-for-child",
						NODE_OPTIONS: "--import=" + preload.href,
						TMPDIR: root,
						PATH: join(root, "bin") + ":" + process.env.PATH,
					},
				}),
			);
		};
		await assert.rejects(apply(), (error) => {
			if (fault.timeline)
				t.diagnostic(
					JSON.stringify({
						error: error.message,
						phases: state?.phases,
						reads: lines(join(root, "scope-reads")).length,
					}),
				);
			if (fault.expiredGroup)
				return error.message === "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
			if (reads === 48) return error === state?.stop;
			return (
				error.message ===
				(outer > complete
					? "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED"
					: "PREVIEW_P3_SCOPE_UNVERIFIED")
			);
		});
		if (fault.materials) {
			assert.equal(state.materialReads[0], 0);
			assert.equal(state.materialReads.at(-1), 42);
		}
		assert.equal(activations, outer);
		assert.equal(unexpected, 0);
		const registry = state?.requests.length ?? 0;
		assert.equal(registry, reads === 1 ? 0 : reads === 48 ? 42 : 21);
		const byRole = checkTransport(root, reads);
		const archive = complete === ids.length && !fault.expiredGroup;
		const templates = checkPrefix(root, outer, inner, complete, archive);
		t.diagnostic(
			JSON.stringify({
				byRole,
				registry,
				templates,
				archive,
			}),
		);
	});
}
