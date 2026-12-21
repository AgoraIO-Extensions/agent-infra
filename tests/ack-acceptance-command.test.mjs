import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/acceptance-command.ts", import.meta.url),
);

test("the interactive command requires an explicit deployment root and rejects the separate Task flag", () => {
	for (const args of [
		["--env", "prod"],
		["--env", "prod", "--deployment-root", "relative"],
		["--env", "prod", "--deployment-root", "/unused", "--task-api"],
		["--env", "p2", "--env", "prod", "--deployment-root", "/unused"],
	]) {
		const result = spawnSync(process.execPath, [entry, ...args], {
			encoding: "utf8",
			env: { PATH: process.env.PATH },
		});
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "ACCEPTANCE_SELECTION_INVALID\n");
	}
});

import { existsSync, readFileSync, statSync } from "node:fs";
import {
	acceptanceCommandFixture,
	fixtureOwner,
} from "./support/ack-acceptance-command-fixture.mjs";

for (const [variant, code, expected] of [
	["wrong-cluster", "ACCEPTANCE_CLUSTER_MISMATCH", ["cluster"]],
	[
		"wrong-installation",
		"ACCEPTANCE_INSTALLATION_MISMATCH",
		["cluster", "history", "installation"],
	],
]) {
	test(`the actual command refuses ${variant} before login or evidence allocation`, async (t) => {
		const f = await acceptanceCommandFixture(t, { variant });
		assert.deepEqual(await f.run(), {
			status: 2,
			signal: null,
			stdout: "",
			stderr: code + "\n",
		});
		assert.deepEqual(f.targetTrace(), expected);
		assert.deepEqual(f.requests, []);
		assert.equal(existsSync(f.state), false);
	});
}

test("the first target check rejects a kubeconfig replaced with identical bytes during verification", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		variant: "kubeconfig-first-target",
	});
	const original = statSync(f.kubeconfig);
	assert.deepEqual(await f.run(["--templates", "none", "--stop-agents"]), {
		status: 2,
		signal: null,
		stdout: "",
		stderr: "ACCEPTANCE_TARGET_INVALID\n",
	});
	assert.notEqual(statSync(f.kubeconfig).ino, original.ino);
	assert.equal(readFileSync(f.kubeconfig, "utf8"), "synthetic");
	assert.deepEqual(f.targetTrace(), ["cluster", "history", "installation"]);
	assert.deepEqual(f.requests, []);
	assert.equal(existsSync(f.state), false);
});

for (const variant of ["", "kubeconfig-alias"]) {
	test(`unchanged ${variant ? "linked " : ""}kubeconfig retains a valid stop-only receipt`, async (t) => {
		const f = await acceptanceCommandFixture(t, { variant });
		const original = statSync(f.kubeconfig);
		const result = await f.run(["--templates", "none", "--stop-agents"]);
		assert.equal(result.status, 0, result.stderr);
		const receipt = f.receipt(result);
		assert.equal(receipt.passed, true);
		assert.equal(receipt.subjectCount, 1);
		assert.equal(receipt.primarySubjectVerified, true);
		assert.deepEqual(receipt.stoppedAgents, []);
		assert.deepEqual(f.requests, [
			"POST /auth/login",
			"GET /api/v1/session",
			"GET /api/v2/agents?scope=owner",
		]);
		assert.equal(statSync(f.kubeconfig).ino, original.ino);
	});
}

test("the actual command exercises four default templates and revokes before stopping this run's agents", async (t) => {
	const f = await acceptanceCommandFixture(t);
	const result = await f.run();
	assert.equal(result.status, 0, result.stderr);
	const receipt = f.receipt(result);
	assert.equal(receipt.subjectCount, 1);
	assert.equal(receipt.primarySubjectVerified, true);
	assert.equal(receipt.humanOwnerVerified, false);
	assert.equal(receipt.apiCredentialRevoked, true);
	assert.equal(receipt.passed, true);
	assert.deepEqual(Object.keys(receipt.templates), [
		"codex",
		"claude",
		"opencode",
		"pi",
	]);
	for (const row of Object.values(receipt.templates))
		assert.equal(row.passed, true);
	const revoke = f.requests.indexOf(
		"DELETE /api/v2/me/api-credentials/fixture-credential",
	);
	assert.ok(revoke >= 0);
	assert.equal(
		f.requests.filter((path) => path === "POST /auth/login").length,
		1,
	);
	assert.equal(
		f.requests.filter((path) => path === "POST /api/v2/me/api-credentials")
			.length,
		1,
	);
	assert.equal(
		f.requests.slice(revoke + 1).filter((path) => path.endsWith("/lifecycle"))
			.length,
		4,
	);
});

test("files and Skills run without templates and keep the feature Agent when requested", async (t) => {
	const f = await acceptanceCommandFixture(t, { environment: "p4" });
	const result = await f.run([
		"--templates",
		"none",
		"--features",
		"files,skills",
		"--keep-agents",
	]);
	assert.equal(result.status, 0, result.stdout || result.stderr);
	const receipt = f.receipt(result);
	assert.deepEqual(receipt.templates, {});
	assert.deepEqual(Object.keys(receipt.readiness), ["codex"]);
	assert.equal(receipt.features.files.passed, true);
	assert.equal(receipt.features.skills.passed, true);
	assert.equal(receipt.apiCredentialRevoked, true);
	assert.equal(receipt.passed, true);
	assert.equal(
		f.requests.filter((path) => path.endsWith("/lifecycle")).length,
		0,
	);
	assert.deepEqual(JSON.parse(readFileSync(f.fileDeployment, "utf8")), {
		services: [{ agentIds: ["fixture-agent-features"] }],
	});
});

test("the file journey updates its private allowlist and stops before uploading", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p5",
		fileAllowlisted: false,
	});
	const result = await f.run(["--templates", "none", "--features", "files"]);
	assert.equal(result.status, 1, result.stderr);
	const receipt = f.receipt(result);
	assert.equal(receipt.features.files.stage, "allowlist");
	assert.match(
		receipt.features.files.error,
		/commit it, run deploy, then accept again/u,
	);
	assert.equal(receipt.apiCredentialRevoked, true);
	assert.ok(
		!f.requests.some(
			(path) => path.endsWith("/conversations") || path.endsWith("/files"),
		),
	);
	assert.deepEqual(JSON.parse(readFileSync(f.fileDeployment, "utf8")), {
		services: [{ agentIds: ["fixture-agent-features"] }],
	});
});

test("a pinned browser checkout repeats the template journey and writes evidence before revocation", {
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: Shares the existing Chromium test opt-in.
	skip: process.env.AGENT_INFRA_TEST_REAL_OIDC_BROWSER !== "1",
}, async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p2",
		browser: true,
	});
	const result = await f.run([
		"--templates",
		"pi",
		"--browser",
		"--keep-agents",
	]);
	assert.equal(result.status, 0, result.stdout || result.stderr);
	const receipt = f.receipt(result);
	assert.equal(receipt.templates.pi.browser.passed, true);
	const directory = result.stdout
		.split("\nreceipt: ")[1]
		.trim()
		.replace(/\/receipt\.json$/u, "");
	assert.ok(existsSync(directory + "/pi-owner.png"));
	const browser = f.requests.indexOf(
		"GET /agents/fixture-agent-pi/conversations",
	);
	assert.ok(
		browser >
			f.requests.indexOf("POST /api/v1/agents/fixture-agent-pi/conversations"),
	);
	assert.equal(
		f.requests
			.slice(browser + 1)
			.filter((path) => path.endsWith("/conversations")).length,
		1,
	);
	assert.equal(
		f.requests.at(-1),
		"DELETE /api/v2/me/api-credentials/fixture-credential",
	);
});

for (const environment of ["p1", "p2", "p3", "p5"]) {
	test(`${environment} stop-only keeps the old receipt and skips unrelated sources and writes`, async (t) => {
		const f = await acceptanceCommandFixture(t, { environment });
		const agentId = "fixture-agent-eligible";
		f.agents.set(agentId, {
			agentId,
			name: `acceptance-${environment}-old`,
			managementStatus: "available",
			configuration: { owners: [{ userId: fixtureOwner }] },
		});
		f.agents.set("shared", {
			agentId: "shared",
			name: `acceptance-${environment}-shared`,
			managementStatus: "available",
			configuration: {
				owners: [{ userId: fixtureOwner }, { userId: "another" }],
			},
		});
		const original = readFileSync(f.identities);
		const result = await f.run(
			["--templates", "none", "--stop-agents", "--bind-identities"],
			{
				AGENT_INFRA_SOURCE_WORKTREE: "/unverified",
				AGENT_INFRA_SOURCE_SHA: "bad",
				AGENT_INFRA_RELEASE_FILE: "/unused",
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(f.receipt(result).stoppedAgents.length, 1);
		assert.deepEqual(f.requests, [
			"POST /auth/login",
			"GET /api/v1/session",
			"GET /api/v2/agents?scope=owner",
			"POST /api/v2/agents/fixture-agent-eligible/lifecycle",
		]);
		assert.deepEqual(readFileSync(f.identities), original);
	});
}

for (const variant of ["cancel-issue", "unknown-create"]) {
	test(`the command handles ${variant} without another issuance or creation`, async (t) => {
		const f = await acceptanceCommandFixture(t, { variant });
		const result = await f.run(["--templates", "pi"]);
		assert.equal(result.status, 1, result.stderr);
		const receipt = f.receipt(result);
		assert.equal(receipt.passed, false);
		assert.equal(receipt.apiCredentialRevoked, true);
		assert.equal(
			f.requests.filter((path) => path === "POST /api/v2/me/api-credentials")
				.length,
			1,
		);
		assert.equal(
			f.requests.filter((path) => path === "POST /api/v2/agents").length,
			variant === "cancel-issue" ? 0 : 1,
		);
		assert.equal(
			f.requests.filter(
				(path) =>
					path === "DELETE /api/v2/me/api-credentials/fixture-credential",
			).length,
			1,
		);
		if (variant === "cancel-issue")
			assert.equal(receipt.error, "ACCEPTANCE_CANCELLED");
	});
}
