import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { productionPreflightFixture } from "./support/production-template-preflight-fixture.mjs";

function succeeded(result) {
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	return result.stdout ? JSON.parse(result.stdout) : undefined;
}

function refused(result, code) {
	assert.ifError(result.error);
	assert.equal(result.status, 2, result.stdout || result.stderr);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, code + "\n");
}

const cache = (f, env) =>
	f.runReadOnly("template-preflight-cache-status.ts", ["--cache-status"], env);
const ready = (f) => {
	assert.equal(succeeded(f.run()).status, "adopted");
	assert.equal(f.jobs().length, 4);
};

test("the verified unborn dispatch decides current measurement and cache reuse in both directions", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		releaseScoped: true,
	});
	assert.equal(
		succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })).status,
		"adopted",
	);
	const jobs = f.jobs();
	assert.equal(jobs.length, 4);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
	rmSync(join(f.dispatch, "node_modules"));
	assert.equal(existsSync(join(f.dispatch, "node_modules")), false);
	const allowed = succeeded(cache(f, { FIXTURE_REJECT_CAPACITY: "app" }));
	assert.equal(allowed.current, true);
	assert.equal(allowed.retained, true);
	const denied = succeeded(cache(f, { FIXTURE_REJECT_CAPACITY: "dispatch" }));
	assert.equal(denied.current, false);
	assert.equal(denied.sameInstallation, true);
	assert.equal(denied.measurementTuples.length, 4);
	assert.deepEqual(f.jobs(), jobs);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
});

for (const retained of [false, true]) {
	test(`a protected ${retained ? "retained" : "current"} rejection cannot be overridden by the App`, (t) => {
		const f = productionPreflightFixture(t, {
			capacityDecisions: true,
			retained,
		});
		const result = f.run({ FIXTURE_REJECT_CAPACITY: "dispatch" });
		refused(
			result,
			retained
				? "RETAINED_CAPACITY_INCOMPLETE"
				: "TEMPLATE_CAPACITY_RECEIPT_MISMATCH",
		);
		assert.equal(f.jobs().length, 1);
		assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
		assert.equal(
			existsSync(join(f.archive, "worker/execution-capacity-profiles.json")),
			false,
		);
	});
}

test("the dispatch approves retained measurements and reuses their result without invoking the App validator", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		retained: true,
		headed: true,
	});
	assert.deepEqual(succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })), {
		status: "completed",
		receipts: 1,
	});
	const jobs = f.jobs();
	assert.equal(jobs.length, 2);
	assert.deepEqual(succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })), {
		status: "completed",
		receipts: 0,
	});
	assert.deepEqual(f.jobs(), jobs);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
});

test("missing protected workflow facts or changed tracked dependencies stop before measurement", (t) => {
	const f = productionPreflightFixture(t, { capacityDecisions: true });
	for (const override of [
		{ GITHUB_WORKFLOW_SHA: undefined },
		{ GITHUB_REF_PROTECTED: "false" },
		{ RUNNER_TEMP: undefined },
	])
		refused(f.run(override), "PREFLIGHT_PROTECTED_TOOL_DRIFT");
	refused(
		f.run({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "1".repeat(40) }),
		"PREFLIGHT_PROTECTED_PLAN_DRIFT",
	);
	refused(
		cache(f, {
			GITHUB_WORKFLOW_REF: undefined,
			GITHUB_WORKFLOW_SHA: undefined,
			RUNNER_TEMP: undefined,
		}),
		"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE",
	);
	appendFileSync(
		join(
			f.dispatch,
			"packages/platform-core/src/workload-resource-configuration.ts",
		),
		"\n// fixture drift\n",
	);
	refused(cache(f), "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE");
	assert.deepEqual(f.jobs(), []);
	assert.deepEqual(f.capacityDecisions(), []);
});

test("a clean protected archive missing its validator dependency has no fallback", (t) => {
	const f = productionPreflightFixture(t, { capacityDecisions: true });
	rmSync(join(f.dispatch, "deploy/ack/template-capacity-policy.ts"));
	const git = (...args) =>
		execFileSync("git", ["-C", f.dispatch, ...args], {
			encoding: "utf8",
		}).trim();
	git("add", "--all");
	const tree = git("write-tree");
	writeFileSync(
		f.metadataFile,
		JSON.stringify({ sha: f.proof.tool.sourceSha, tree: { sha: tree } }),
	);
	refused(
		cache(f, { AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree }),
		"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE",
	);
	f.save(f.proofFile, { ...f.proof, tool: { ...f.proof.tool, treeSha: tree } });
	refused(
		f.run({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree }),
		"PREFLIGHT_PROTECTED_TOOL_DRIFT",
	);
	refused(
		f.runReadOnly("template-preflight-verify.ts", ["--verify-capacity-mount"], {
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree,
		}),
		"template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT",
	);
	assert.deepEqual(f.jobs(), []);
	assert.deepEqual(f.capacityDecisions(), []);
});

test("live verification keeps the original readback criteria and rechecks dispatch dependencies", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		releaseScoped: true,
	});
	ready(f);
	const decisions = f.capacityDecisions();
	const output = join(f.root, "capacity-readback.json");
	const verify = () =>
		f.runReadOnly(
			"template-preflight-verify.ts",
			["--verify-live", "--ordinary-readback-input", output],
			{
				AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(
					f.root,
					"later-readback.ts",
				),
				FIXTURE_REJECT_CAPACITY: "dispatch",
			},
		);
	const result = verify();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(readFileSync(output, "utf8")).profiles.length, 4);
	assert.deepEqual(f.capacityDecisions(), decisions);
	rmSync(output);
	appendFileSync(
		join(f.dispatch, "deploy/ack/template-capacity-policy.ts"),
		"\n// fixture drift\n",
	);
	refused(verify(), "template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT");
	assert.equal(existsSync(output), false);
	assert.equal(f.jobs().length, 4);
});
