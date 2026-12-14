import assert from "node:assert/strict";
import test from "node:test";
import {
	loggedStepErrorCodes,
	stepErrorCodes,
	stepErrorCodesText,
	stepFailureText,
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

test("#5475 the exact template-preflight prefix opens a code; other word prefixes still do not", () => {
	assert.deepEqual(
		stepErrorCodes(
			[
				"template-preflight: RETAINED_CAPACITY_INCOMPLETE: 1 of 2 retained digests have no profile; see .secrets/prod/evidence/retained-capacity/",
				"codex 6dc73b3d1497 attempt 1: failed (EXECUTOR_LAYOUT_DRIFT) in 217s",
			].join("\n"),
		),
		["RETAINED_CAPACITY_INCOMPLETE"],
	);
	const helm = [
		"codex 6dc73b3d1497 session=acs attempt 1: failed (EXECUTOR_LAYOUT_DRIFT_TOLERATIONS) in 217s",
		"template-preflight: EXECUTOR_LAYOUT_DRIFT_TOLERATIONS: codex 6dc73b3d1497 session=acs",
		"template-preflight: TEMPLATE_VALIDATION_REJECTED: codex VALIDATION_EXPIRED_OR_CLOCK_INVALID",
		"template-preflight: TEMPLATE_VALIDATION_REJECTED: upstream template validation rejected the receipts; see /private/run/evidence/template-validation.json",
		"template-preflight: RETAINED_CAPACITY_INCOMPLETE: 1 of 2 retained digests have no profile; see .secrets/prod/evidence/retained-capacity/",
	].join("\n");
	const text = stepErrorCodesText(stepErrorCodes(helm));
	assert.equal(
		text,
		"error codes: EXECUTOR_LAYOUT_DRIFT_TOLERATIONS, TEMPLATE_VALIDATION_REJECTED, RETAINED_CAPACITY_INCOMPLETE",
	);
	for (const fragment of [
		"6dc73b3d1497",
		"session=",
		"VALIDATION_EXPIRED",
		"/private/",
	])
		assert.ok(!text.includes(fragment), fragment);
	assert.deepEqual(
		stepErrorCodes(
			"template-preflight: Error: RETAINED_BINDING_INVALID\n    at file:///private/x.mjs:1:1",
		),
		["RETAINED_BINDING_INVALID"],
	);
	assert.deepEqual(
		stepErrorCodes(
			[
				"token: SECRET_VALUE_9",
				"preflight: SECRET_VALUE_9",
				"template: SECRET_VALUE_9",
				"x-template-preflight: SECRET_VALUE_9",
				"template-preflights: SECRET_VALUE_9",
				"template-preflight:SECRET_VALUE_9",
				"  template-preflight: SECRET_VALUE_9",
			].join("\n"),
		),
		[],
	);
});

test("#5510 stage codes follow the existing error codes without changing their parsing", () => {
	const failure = stepFailureText(
		["CACHE_GROUP_LIMIT_EXCEEDED", "P1_RETAINED_BINDING_UNEXPECTED"],
		"DEPLOY_STAGE_GATE",
	);
	assert.equal(
		failure,
		"error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED; stage code: DEPLOY_STAGE_GATE",
	);
	assert.deepEqual(loggedStepErrorCodes(failure), [
		"CACHE_GROUP_LIMIT_EXCEEDED",
		"P1_RETAINED_BINDING_UNEXPECTED",
	]);
	assert.deepEqual(
		loggedStepErrorCodes(stepFailureText([], "ACCEPT_STAGE_COMMAND")),
		[],
	);
});
