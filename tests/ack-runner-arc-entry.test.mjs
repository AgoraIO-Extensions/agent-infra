import assert from "node:assert/strict";
import test from "node:test";
import {
	files,
	repository,
	runArcEntry,
} from "./support/ack-runner-arc-entry-fixture.mjs";

// biome-ignore lint/suspicious/noUndeclaredEnvVars: The offline ARC suite accepts the pinned local chart.
const archive = process.env.ARC_SCALE_SET_CHART;
const startup = ["view", "uid", "auth"];
const cluster = [...startup, "recheck", "slices", "apply"];
const ci = [
	"arc-github-app",
	"ci-runner-egress",
	"template",
	"parse-AutoscalingRunnerSet",
	"parse-ImageCache",
	"apply-ImageCache",
	"upgrade-ack-eci",
];
const logs = [
	"logs",
	"apply-List",
	"log-denial",
	"log-inventory",
	"apply-List",
	"log-ready",
];
const invalid = "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID";
const changed = "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED";

for (const action of ["ci-runners", "apply"]) {
	test(`${action} passes the same bytes to its bound installer and retains the first command failure`, (t) => {
		const full = action === "apply";
		assert.deepEqual(runArcEntry(t, action), {
			status: 1,
			error: full
				? "RUNNER_ARC_LOG_STORAGE_FAILED"
				: "RUNNER_ARC_CHART_PULL_FAILED",
			calls: [...cluster, full ? "logs" : "pull"],
		});
	});
	test(`${action} runs the original ARC sequence using the pinned chart and native Helm`, {
		skip: !archive,
	}, (t) => {
		assert.deepEqual(runArcEntry(t, action, { archive }), {
			status: 0,
			error: "",
			calls:
				action === "apply"
					? [
							...cluster,
							...logs,
							"pull",
							"controller",
							"upgrade-arc",
							"arc-github-app",
							"upgrade-agent-infra-deploy",
							"upgrade-agent-infra-mirror",
							...ci,
						]
					: [...cluster, "pull", ...ci],
		});
	});
	for (const [mode, file, code, calls] of [
		["missing-repository", undefined, invalid, []],
		["linked-repository", undefined, invalid, []],
		["view", files.repository, changed, ["view"]],
		["uid", files.repository, changed, ["view", "uid"]],
		["uid", "ca", "RUNNER_INSTALL_SOURCE_CHANGED", ["view", "uid"]],
		["auth", files.lane, changed, startup],
		["auth", "config", changed, startup],
		[
			"bad-uid",
			undefined,
			"RUNNER_INSTALL_CLUSTER_UNVERIFIED",
			["view", "uid"],
		],
		["bad-identity", undefined, "RUNNER_INSTALL_IDENTITY_UNVERIFIED", startup],
		["recheck", files.values, changed, [...startup, "recheck"]],
		["slices", files.cluster, changed, [...startup, "recheck", "slices"]],
		[
			"wrong-slices",
			undefined,
			"RUNNER_ARC_API_ENDPOINTS_INVALID",
			[...startup, "recheck", "slices"],
		],
		["apply", files.repository, changed, cluster],
		["unknown-apply", undefined, "RUNNER_ARC_CLUSTER_APPLY_FAILED", cluster],
		["cancel-apply", undefined, "RUNNER_INSTALL_INTERRUPTED", cluster],
	]) {
		test(`${action} stops at ${mode}${file ? ` when ${file} is replaced` : ""}`, (t) => {
			assert.deepEqual(runArcEntry(t, action, { mode, changedFile: file }), {
				status: 1,
				error: code,
				calls,
			});
		});
	}
	for (const [label, repositoryText] of [
		...["-foo", "foo..bar", "bad_", "a___b"].map((segment) => [
			segment,
			`${repository}/${segment}\n`,
		]),
		["extra LF", repository + "\n\n"],
	]) {
		test(`${action} rejects the OCI declaration with ${label} before contacting the target`, (t) => {
			assert.deepEqual(runArcEntry(t, action, { repositoryText }), {
				status: 1,
				error: invalid,
				calls: [],
			});
		});
	}
}
