import assert from "node:assert/strict";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	acceptanceCommandFixture,
	fixtureOwner,
} from "./support/ack-acceptance-command-fixture.mjs";

test("p3 preparation fixes four application identities across command processes without business writes", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
	});
	const first = await f.run(["--prepare-p3-applications"]);
	assert.equal(first.status, 0, first.stderr);
	const receipt = JSON.parse(first.stdout);
	assert.match(receipt.planSha256, /^[a-f0-9]{64}$/u);
	assert.equal(receipt.applicationCount, 4);
	assert.doesNotMatch(first.stdout, new RegExp(fixtureOwner, "u"));
	const planFile = join(f.state, "p3-applications", "plan.json");
	assert.equal(statSync(planFile).mode & 0o777, 0o600);
	const original = readFileSync(planFile, "utf8");
	const plan = JSON.parse(original);
	assert.equal(plan.ownerId, fixtureOwner);
	assert.deepEqual(
		plan.applications.map((row) => row.templateId),
		["codex", "claude", "opencode", "pi"],
	);
	assert.equal(new Set(plan.applications.map((row) => row.agentId)).size, 4);
	assert.equal(
		new Set(plan.applications.map((row) => row.applicationId)).size,
		4,
	);
	assert.equal(
		new Set(plan.applications.map((row) => row.idempotencyKey)).size,
		4,
	);
	const second = await f.run(["--prepare-p3-applications"]);
	assert.deepEqual(second, first);
	assert.equal(readFileSync(planFile, "utf8"), original);
	assert.deepEqual(f.requests, []);
	assert.deepEqual(f.browserTrace(), [
		"launch",
		"navigation",
		"/api/v1/session",
		"closed",
		"launch",
		"navigation",
		"/api/v1/session",
		"closed",
	]);
});

async function prepare(f, options = []) {
	const result = await f.run(["--prepare-p3-applications", ...options]);
	assert.equal(result.status, 0, result.stderr);
	const { planSha256 } = JSON.parse(result.stdout);
	const plan = JSON.parse(
		readFileSync(join(f.state, "p3-applications", "plan.json"), "utf8"),
	);
	return { plan, adopt: ["--use-p3-applications", planSha256, ...options] };
}
const writes = (f, path) =>
	f.requests.filter((request) => request === `POST ${path}`).length;
const conversations = (f) =>
	f.requests.filter((request) => request.startsWith("POST /api/v1/agents/"))
		.length;

test("p3 rejects values on the preparation flag before any login or business operation", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
	});
	for (const args of [
		["--prepare-p3-applications=true"],
		["--prepare-p3-applications=false"],
		["--prepare-p3-applications="],
		["--prepare-p3-applications=true", "--use-p3-applications", "a".repeat(64)],
		["--prepare-p3-applications", "--use-p3-applications", "a".repeat(64)],
	]) {
		const result = await f.run(args);
		assert.equal(result.status, 2, result.stdout || result.stderr);
		assert.match(result.stderr, /ACCEPTANCE_SELECTION_INVALID/u);
	}
	assert.deepEqual(f.requests, []);
	assert.deepEqual(f.browserTrace(), []);
	const wrong = await acceptanceCommandFixture(t, {
		environment: "p2",
		oidc: true,
	});
	assert.equal((await wrong.run(["--prepare-p3-applications=true"])).status, 2);
	assert.deepEqual(wrong.requests, []);
	assert.deepEqual(wrong.browserTrace(), []);
});

test("p3 uses the deployed IDs after a configuration update and resumes the original lost response", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	appendFileSync(f.values, "\n# adopted four exact subjects\n");
	f.setDrop("claude");
	const first = await f.run(adopt);
	assert.equal(first.status, 1, first.stderr);
	const incomplete = f.receipt(first);
	assert.equal(
		incomplete.templates.claude.error,
		"ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN",
	);
	assert.equal(incomplete.apiCredentialRevoked, true);
	assert.deepEqual(
		f.submissions.map((row) => row.agentId),
		plan.applications.map((row) => row.agentId),
	);
	assert.equal(conversations(f), 3);
	assert.equal(writes(f, "/api/v2/agents"), 0);
	const second = await f.run(adopt);
	assert.equal(second.status, 0, second.stderr || second.stdout);
	const resumed = f.receipt(second);
	assert.notEqual(resumed.startedAt, incomplete.startedAt);
	assert.equal(resumed.apiCredentialRevoked, true);
	assert.ok(Object.values(resumed.templates).every((row) => row.passed));
	assert.equal(resumed.templates.codex.resumed, true);
	assert.equal(resumed.templates.claude.resumed, undefined);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 4);
	assert.equal(f.purposes.filter((row) => row.stage === "submit").length, 4);
	assert.deepEqual(
		f.purposes
			.filter((row) => row.stage === "message")
			.map((row) => [row.purpose, row.subjectId]),
		Array(4).fill(["personal", fixtureOwner]),
	);
	assert.equal(
		f.requests.filter((request) =>
			request.startsWith("DELETE /api/v2/me/api-credentials/"),
		).length,
		2,
	);
	assert.equal(
		f.requests.filter((request) => request.endsWith("/lifecycle")).length,
		0,
	);
});

test("p3 keeps a sent application unknown on 404 and leaves other completed business alone", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	f.setDrop("pi", true);
	assert.equal(
		f.receipt(await f.run(adopt)).templates.pi.error,
		"ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN",
	);
	const result = f.receipt(await f.run(adopt));
	assert.equal(
		result.templates.pi.error,
		"ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN",
	);
	assert.equal(result.apiCredentialRevoked, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 3);
});

test("p3 refuses a copied plan and a missing durable submission record across processes", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	f.setDrop("pi", true);
	assert.equal(
		f.receipt(await f.run(adopt)).templates.pi.error,
		"ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN",
	);
	f.setDrop(undefined);
	const copied = mkdtempSync(join(f.state, "copied-"));
	t.after(() => rmSync(copied, { recursive: true, force: true }));
	const original = join(f.state, "p3-applications");
	const elsewhere = join(copied, "p3-applications");
	mkdirSync(elsewhere, { mode: 0o700 });
	copyFileSync(join(original, "plan.json"), join(elsewhere, "plan.json"));
	const attempt = await f.run(adopt, { AGENT_INFRA_STATE_DIR: copied });
	assert.equal(attempt.status, 1, attempt.stdout || attempt.stderr);
	assert.match(
		attempt.stdout,
		/ACCEPTANCE_P3_PLAN_(?:MISMATCH|STORAGE_FAILED)/u,
	);
	unlinkSync(join(original, "pi.submitted"));
	const missing = await f.run(adopt);
	assert.equal(missing.status, 1, missing.stdout || missing.stderr);
	assert.equal(f.receipt(missing).error, "ACCEPTANCE_P3_PLAN_STORAGE_FAILED");
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 3);
});

test("p3 refuses a completion record moved from a different template", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	f.setDrop("claude");
	assert.equal(f.receipt(await f.run(adopt)).templates.codex.passed, true);
	const directory = join(f.state, "p3-applications");
	copyFileSync(
		join(directory, "codex.business-completed"),
		join(directory, "claude.business-completed"),
	);
	const result = await f.run(adopt);
	assert.equal(result.status, 1, result.stdout || result.stderr);
	assert.equal(f.receipt(result).error, "ACCEPTANCE_P3_PLAN_STORAGE_FAILED");
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 3);
});

test("p3 verifies the original approved model and reasoning level before accepting resumed business", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	f.setDrop("pi");
	assert.equal(
		f.receipt(await f.run(adopt)).templates.pi.error,
		"ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN",
	);
	const [codex, claude, , pi] = plan.applications;
	const binding = (modelId, level) => ({
		modelOptions: [
			{
				optionId: `fixture:${modelId}`,
				endpointId: "fixture",
				modelId,
				reasoningLevels: [level],
			},
		],
		defaultModelOptionId: `fixture:${modelId}`,
		defaultReasoningLevel: level,
	});
	Object.assign(
		f.applications.get(pi.applicationId).configuration,
		binding("original", "low"),
	);
	Object.assign(
		f.agents.get(codex.agentId).configuration,
		binding("chosen", "low"),
	);
	Object.assign(
		f.applications.get(claude.applicationId).configuration,
		binding("chosen", "low"),
	);
	const result = f.receipt(await f.run(adopt));
	assert.equal(result.passed, false);
	assert.equal(
		result.templates.pi.error,
		"ACCEPTANCE_APPLICATION_MODEL_UNAVAILABLE",
	);
	assert.equal(
		result.templates.claude.error,
		"ACCEPTANCE_APPLICATION_MODEL_UNAVAILABLE",
	);
	assert.equal(result.templates.codex.error, "ACCEPTANCE_AGENT_MODEL_MISMATCH");
	assert.equal(result.templates.opencode.resumed, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 3);
});

test("p3 denies unbound payers and refuses a substituted plan before credential or application writes", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { adopt } = await prepare(f);
	const wrong = f.receipt(
		await f.run(["--use-p3-applications", "a".repeat(64)]),
	);
	assert.equal(wrong.error, "ACCEPTANCE_P3_PLAN_MISMATCH");
	assert.equal(writes(f, "/api/v2/me/api-credentials"), 0);
	const denied = f.receipt(await f.run(adopt));
	assert.equal(denied.passed, false);
	assert.equal(denied.apiCredentialRevoked, true);
	assert.ok(
		Object.values(denied.templates).every((row) => row.stage === "candidates"),
	);
	assert.equal(writes(f, "/api/v2/agent-applications"), 0);
	assert.equal(conversations(f), 0);
});

test("p3 retains the original application when cancellation arrives after its send", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
		variant: "cancel-p3-submit",
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	const cancelled = f.receipt(await f.run(adopt));
	assert.equal(cancelled.error, "ACCEPTANCE_CANCELLED");
	assert.equal(cancelled.apiCredentialRevoked, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 1);
	assert.equal(conversations(f), 0);
	const resumed = f.receipt(await f.run(adopt));
	assert.equal(resumed.passed, true);
	assert.equal(resumed.apiCredentialRevoked, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 4);
});

test("p3 refuses rejected, withdrawn and changed application projections and does not repeat previously started business", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	f.applicationStatuses({
		claude: "rejected",
		opencode: "withdrawn",
		pi: "mismatch",
	});
	f.denyMessages();
	const first = f.receipt(await f.run(adopt));
	const errors = [
		["claude", "ACCEPTANCE_APPLICATION_REJECTED"],
		["opencode", "ACCEPTANCE_APPLICATION_WITHDRAWN"],
		["pi", "ACCEPTANCE_APPLICATION_SUBJECT_MISMATCH"],
	];
	for (const [template, error] of errors)
		assert.equal(first.templates[template].error, error);
	assert.equal(first.templates.codex.passed, false);
	assert.equal(conversations(f), 1);
	const second = f.receipt(await f.run(adopt));
	for (const [template, error] of errors)
		assert.equal(second.templates[template].error, error);
	assert.equal(second.templates.codex.error, "ACCEPTANCE_P3_BUSINESS_UNKNOWN");
	assert.equal(second.apiCredentialRevoked, true);
	assert.equal(conversations(f), 1);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
});

test("p3 serializes each first submission and business step across two command processes", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	const hold = f.holdFirstSubmission();
	const first = f.run(adopt);
	try {
		await Promise.race([
			hold.reached.promise,
			delay(20_000, undefined, { ref: false }).then(() =>
				assert.fail("no submission arrived"),
			),
		]);
		await delay(1100);
		const second = f.receipt(await f.run(adopt));
		assert.equal(second.passed, true);
		assert.equal(second.apiCredentialRevoked, true);
	} finally {
		hold.resume.resolve();
	}
	assert.equal(f.receipt(await first).apiCredentialRevoked, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 4);
});

test("p3 refuses a wrong slot, a different signed-in employee, and unsafe or failed plan writes", async (t) => {
	const other = await acceptanceCommandFixture(t, {
		environment: "p2",
		oidc: true,
	});
	assert.equal((await other.run(["--prepare-p3-applications"])).status, 2);
	assert.deepEqual(other.requests, []);
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f);
	const directory = join(f.state, "p3-applications");
	const planFile = join(directory, "plan.json");
	chmodSync(planFile, 0o644);
	assert.equal(
		f.receipt(await f.run(adopt)).error,
		"ACCEPTANCE_P3_PLAN_STORAGE_FAILED",
	);
	chmodSync(planFile, 0o600);
	const old = readFileSync(f.identities, "utf8");
	const rebound = JSON.parse(old);
	rebound.subjects.owner.userId = "another-synthetic-employee";
	writeFileSync(f.identities, JSON.stringify(rebound));
	const mismatch = f.receipt(
		await f.run(adopt, { FIXTURE_USER: rebound.subjects.owner.userId }),
	);
	assert.equal(mismatch.error, "ACCEPTANCE_P3_PLAN_MISMATCH");
	writeFileSync(f.identities, old);
	assert.equal(writes(f, "/api/v2/me/api-credentials"), 0);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	chmodSync(directory, 0o500);
	try {
		const result = f.receipt(await f.run(adopt));
		assert.ok(
			Object.values(result.templates).every(
				(row) => row.error === "ACCEPTANCE_P3_PLAN_STORAGE_FAILED",
			),
		);
		assert.equal(result.apiCredentialRevoked, true);
		assert.equal(writes(f, "/api/v2/agent-applications"), 0);
	} finally {
		chmodSync(directory, 0o700);
	}
});

test("p3 plan file and Skill journeys reuse the exact approved Codex Agent and are not replayed", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
		p3Plan: true,
	});
	const { plan, adopt } = await prepare(f, ["--features", "files,skills"]);
	for (const row of plan.applications) f.approvedSubjects.add(row.agentId);
	const codex = plan.applications[0].agentId;
	f.selectFeatureAgent(codex);
	const first = f.receipt(await f.run(adopt));
	assert.equal(first.passed, true, JSON.stringify(first));
	assert.equal(first.features.files.passed, true);
	assert.equal(first.features.skills.passed, true);
	assert.equal(
		f.requests.filter(
			(request) => request === `POST /api/v1/agents/${codex}/conversations`,
		).length,
		3,
	);
	for (const row of plan.applications)
		assert.equal(f.agents.has(row.agentId), true);
	const second = f.receipt(await f.run(adopt));
	assert.equal(second.passed, true);
	assert.equal(second.apiCredentialRevoked, true);
	assert.equal(second.features.files.resumed, true);
	assert.equal(second.features.skills.resumed, true);
	assert.equal(writes(f, "/api/v2/agent-applications"), 4);
	assert.equal(conversations(f), 6);
});
