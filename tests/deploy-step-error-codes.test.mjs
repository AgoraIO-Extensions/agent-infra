import assert from "node:assert/strict";
import test from "node:test";
import {
	loggedStepErrorCodes,
	stepErrorCodes,
	stepErrorCodesText,
} from "../deploy/ack/step-error-codes.ts";

const output = [
	"file:///runner/_work/helm/agent-infra/scripts/render-values.mjs:185",
	"if (groups > limit) throw new Error(`CACHE_GROUP_LIMIT_EXCEEDED: ${groups} > ${limit}`);",
	"                    ^",
	"",
	"Error: CACHE_GROUP_LIMIT_EXCEEDED: 106 > 102 while rendering RENDER_DETAIL_TOKEN for api.internal.example:6443",
	"    at file:///runner/_work/helm/agent-infra/scripts/render-values.mjs:185:28",
	"password=SECRET_VALUE_1 token=ghp_FAKETOKEN user:PASS_WORD@db.internal.example",
	'password="SECRET_VALUE_2" token= SECRET_VALUE_3',
	'{"apiKey": "SECRET_VALUE_4", "credentials": {"token": "SECRET_VALUE_5"}}',
	"token: SECRET_VALUE_6",
	"  clientSecret: SECRET_VALUE_7",
	"AGENT_INFRA_CHART_DIR=/tmp/chart CACHE_GROUP_LIMIT_EXCEEDED 10.0.0.12",
	"SECRET_VALUE_8 10.0.0.12",
	"deploy.sh: P1_RETAINED_BINDING_UNEXPECTED: binding RETAINED_DETAIL_TOKEN on 10.0.0.13",
	"AssertionError [ERR_ASSERTION]: WORKER_NETWORK_CAPACITY_INVALID",
	"FOURTH_CODE_IS_DROPPED",
].join("\n");
const sensitive = [
	"106",
	"api.internal",
	"RENDER_DETAIL_TOKEN",
	"RETAINED_DETAIL_TOKEN",
	"SECRET_VALUE",
	"ghp_",
	"PASS_WORD",
	"db.internal",
	"10.0.0.1",
	"AGENT_INFRA_CHART_DIR",
	"ERR_ASSERTION",
	"FOURTH",
];

test("a failed step keeps only the error codes that open its output lines", () => {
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
	assert.deepEqual(
		stepErrorCodes(
			[
				'export DB_URL="SECRET_VALUE_1"',
				"credentials:",
				"  password: SECRET_VALUE_2",
				"Error: connect ECONNREFUSED 10.0.0.12:5432 (SECRET_VALUE_3)",
			].join("\n"),
		),
		[],
	);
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
