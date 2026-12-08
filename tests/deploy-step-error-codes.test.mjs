import assert from "node:assert/strict";
import test from "node:test";
import {
	loggedStepErrorCodes,
	stepErrorCodes,
	stepErrorCodesText,
} from "../deploy/ack/step-error-codes.ts";

const output = [
	"Error: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102 while rendering for api.internal.example:6443",
	"password=SECRET_VALUE_1 token=ghp_FAKETOKEN user:PASS_WORD@db.internal.example",
	"AGENT_INFRA_CHART_DIR=/tmp/chart CACHE_GROUP_LIMIT_EXCEEDED 10.0.0.12",
	'throw new Error("P1_RETAINED_BINDING_UNEXPECTED")',
	"WORKER_NETWORK_CAPACITY_INVALID at file:///runner/_work/render-values.mjs",
	"FOURTH_CODE_IS_DROPPED",
].join("\n");
const sensitive = [
	"106",
	"api.internal",
	"SECRET_VALUE_1",
	"ghp_",
	"PASS_WORD",
	"db.internal",
	"10.0.0.12",
	"AGENT_INFRA_CHART_DIR",
	"FOURTH",
];

test("a failed step keeps only its first three output error codes", () => {
	const codes = stepErrorCodes(output);
	assert.deepEqual(codes, [
		"CACHE_GROUP_LIMIT_EXCEEDED",
		"P1_RETAINED_BINDING_UNEXPECTED",
		"WORKER_NETWORK_CAPACITY_INVALID",
	]);
	const text = stepErrorCodesText(codes);
	assert.equal(
		text,
		"error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED, WORKER_NETWORK_CAPACITY_INVALID",
	);
	for (const fragment of sensitive)
		assert.ok(!text.includes(fragment), fragment);
});

test("output without an error code reads as none", () => {
	const codes = stepErrorCodes(
		"Error: connection refused to 10.0.0.12:6443\npassword=SECRET_VALUE_1 HOME_DIR=/root",
	);
	assert.deepEqual(codes, []);
	assert.equal(stepErrorCodesText(codes), "error codes: none");
	assert.deepEqual(stepErrorCodes(`${"A_".repeat(40)}B`), []);
});

test("the run log returns the last listed step error codes", () => {
	const log = [
		"2026-12-08T05:00:01.1Z verify: exit 1 after 2s; error codes: none",
		"2026-12-08T05:00:03.2Z gate: exit 1 after 3s; error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED",
		"2026-12-08T05:00:03.3Z DEPLOY_STEP_FAILED: gate failed; see the command output Secret",
	].join("\n");
	assert.deepEqual(loggedStepErrorCodes(log), [
		"CACHE_GROUP_LIMIT_EXCEEDED",
		"P1_RETAINED_BINDING_UNEXPECTED",
	]);
	assert.deepEqual(
		loggedStepErrorCodes(
			"2026-12-08T05:00:03.2Z gate: exit 1 after 3s; error codes: none",
		),
		[],
	);
	assert.equal(
		loggedStepErrorCodes(
			"2026-12-08T05:00:03.3Z DEPLOY_STEP_FAILED: gate failed; see the command output Secret",
		),
		undefined,
	);
});
