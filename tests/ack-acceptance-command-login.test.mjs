import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";
import {
	acceptanceCommandFixture,
	fixtureOwner,
	fixtureRelease,
} from "./support/ack-acceptance-command-fixture.mjs";

const bindingReminder =
	"bound the Owner in deployment-identities.json; commit it, run deploy, then accept again";
for (const oidc of [false, true]) {
	for (const [name, previous] of [
		["first Owner", null],
		["different Owner", "older-synthetic-employee"],
	]) {
		test(`${oidc ? "OIDC" : "compatibility"} explicit binding of a ${name} only records the verified short digest`, async (t) => {
			const f = await acceptanceCommandFixture(t, {
				environment: oidc ? "p1" : "prod",
				previous,
				oidc,
			});
			const result = await f.run(["--templates", "pi", "--bind-identities"]);
			assert.equal(result.status, 1, result.stderr);
			const receipt = f.receipt(result);
			assert.equal(receipt.error, bindingReminder);
			assert.equal(receipt.subjectCount, 0);
			assert.equal(receipt.primarySubjectVerified, false);
			assert.equal(receipt.humanOwnerVerified, oidc);
			assert.deepEqual(receipt.users, {
				owner: createHash("sha256")
					.update(fixtureOwner)
					.digest("hex")
					.slice(0, 16),
				boundInDeploymentIdentities: false,
			});
			const updated = JSON.parse(readFileSync(f.identities, "utf8"));
			assert.equal(updated.subjects.owner.userId, fixtureOwner);
			assert.equal(updated.sourceSha, fixtureRelease);
			assert.equal(statSync(f.identities).mode & 0o777, 0o600);
			assert.deepEqual(
				f.requests,
				oidc ? [] : ["POST /auth/login", "GET /api/v1/session"],
			);
			assert.deepEqual(
				f.browserTrace(),
				oidc ? ["launch", "navigation", "/api/v1/session", "closed"] : [],
			);
		});
	}
}

test("an already bound compatibility Owner logs in once then uses the same channel", async (t) => {
	const f = await acceptanceCommandFixture(t);
	const original = readFileSync(f.identities);
	const result = await f.run([
		"--templates",
		"pi",
		"--bind-identities",
		"--keep-agents",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(Object.keys(f.receipt(result).templates), ["pi"]);
	assert.deepEqual(f.requests.slice(0, 3), [
		"POST /auth/login",
		"GET /api/v1/session",
		"GET /api/v2/deployment/configuration",
	]);
	assert.equal(
		f.requests.filter((path) => path === "POST /auth/login").length,
		1,
	);
	assert.deepEqual(readFileSync(f.identities), original);
});

for (const [oidc, explicit, variant] of [
	[false, false, "session-drift"],
	[false, true, "session-drift"],
	[true, true, "session-drift"],
	[false, true, "session-cancel"],
]) {
	test(`${oidc ? "OIDC" : "compatibility"} ${explicit ? "explicit binding" : "ordinary login"} rejects ${variant} before Owner delivery`, async (t) => {
		const f = await acceptanceCommandFixture(t, {
			environment: oidc ? "p3" : "prod",
			oidc,
			variant,
			previous: explicit ? "old-synthetic-owner" : fixtureOwner,
		});
		const original = readFileSync(f.identities);
		const result = await f.run([
			"--templates",
			"pi",
			...(explicit ? ["--bind-identities"] : []),
		]);
		assert.equal(result.status, 1, result.stderr);
		const receipt = f.receipt(result);
		assert.equal(receipt.passed, false);
		assert.equal(receipt.subjectCount, 0);
		assert.equal(receipt.primarySubjectVerified, false);
		assert.equal(receipt.users, undefined);
		assert.equal(
			receipt.error,
			variant === "session-cancel"
				? "ACCEPTANCE_CANCELLED"
				: explicit && !oidc
					? "ACCEPTANCE_IDENTITY_BINDING_TARGET_INVALID"
					: "ACCEPTANCE_LOGIN_SOURCE_CHANGED",
		);
		assert.deepEqual(
			f.requests,
			oidc ? [] : ["POST /auth/login", "GET /api/v1/session"],
		);
		assert.deepEqual(
			f.browserTrace(),
			oidc ? ["launch", "navigation", "/api/v1/session", "closed"] : [],
		);
		assert.deepEqual(readFileSync(f.identities), original);
	});
}

test("an already bound OIDC Owner continues once and leaves the explicit binding bytes intact", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p3",
		oidc: true,
	});
	const original = readFileSync(f.identities);
	const result = await f.run(["--templates", "pi", "--bind-identities"]);
	assert.equal(result.status, 1, result.stderr);
	const receipt = f.receipt(result);
	assert.equal(receipt.humanOwnerVerified, true);
	assert.equal(receipt.primarySubjectVerified, true);
	assert.equal(receipt.users.boundInDeploymentIdentities, true);
	assert.deepEqual(receipt.readiness, { pi: "disabled" });
	assert.deepEqual(f.browserTrace(), [
		"launch",
		"navigation",
		"/api/v1/session",
		"/api/v2/deployment/configuration",
		"closed",
	]);
	assert.deepEqual(f.requests, []);
	assert.deepEqual(readFileSync(f.identities), original);
});

test("an unverified browser commit is refused before browser launch and receipt creation", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		environment: "p2",
		oidc: true,
	});
	const result = await f.run(["--templates", "pi", "--bind-identities"], {
		AGENT_INFRA_SOURCE_SHA: "f".repeat(40),
	});
	assert.deepEqual(result, {
		status: 2,
		signal: null,
		stdout: "",
		stderr: "ACCEPTANCE_TARGET_INVALID\n",
	});
	assert.deepEqual(f.requests, []);
	assert.deepEqual(f.browserTrace(), []);
	assert.equal(existsSync(f.state), false);
});

for (const [name, oidc, stop, explicit] of [
	["compatibility journeys", false, false, false],
	["compatibility stop-only", false, true, false],
	["OIDC journeys", true, false, false],
	["compatibility explicit binding", false, false, true],
	["OIDC explicit binding", true, false, true],
]) {
	test(`${name} refuse an identity file replaced before Owner delivery`, async (t) => {
		const environment = oidc ? "p3" : "prod";
		const f = await acceptanceCommandFixture(t, {
			environment,
			oidc,
			variant: "identity-session",
		});
		if (stop)
			f.agents.set("old-agent", {
				agentId: "old-agent",
				name: `acceptance-${environment}-old`,
				managementStatus: "available",
				configuration: { owners: [{ userId: fixtureOwner }] },
			});
		const result = await f.run([
			"--templates",
			"pi",
			...(stop ? ["--stop-agents"] : []),
			...(explicit ? ["--bind-identities"] : []),
		]);
		const receipt = f.receipt(result);
		assert.equal(result.status, 1);
		assert.equal(
			receipt.error,
			explicit
				? "ACCEPTANCE_IDENTITY_BINDING_CHANGED"
				: "ACCEPTANCE_LOGIN_SOURCE_CHANGED",
		);
		assert.equal(receipt.passed, false);
		assert.equal(receipt.subjectCount, 0);
		assert.equal(receipt.primarySubjectVerified, false);
		assert.equal(receipt.humanOwnerVerified, false);
		assert.equal(receipt.users, undefined);
		assert.deepEqual(receipt.templates, {});
		assert.deepEqual(
			f.requests,
			oidc ? [] : ["POST /auth/login", "GET /api/v1/session"],
		);
		assert.deepEqual(
			f.browserTrace(),
			oidc ? ["launch", "navigation", "/api/v1/session", "closed"] : [],
		);
		assert.equal(
			JSON.parse(readFileSync(f.identities, "utf8")).subjects.owner.userId,
			"fixture-replacement-owner",
		);
	});
}

test("changed identity bytes are refused before login even when the Owner ID is unchanged", async (t) => {
	const f = await acceptanceCommandFixture(t, {
		variant: "identity-before-login",
	});
	const original = readFileSync(f.identities, "utf8");
	const result = await f.run(["--templates", "pi"]);
	assert.deepEqual(result, {
		status: 1,
		signal: null,
		stdout: "",
		stderr: "ACCEPTANCE_IDENTITY_BINDING_CHANGED\n",
	});
	assert.deepEqual(f.requests, []);
	assert.equal(existsSync(f.state), false);
	assert.equal(readFileSync(f.identities, "utf8"), original + "\n");
});

for (const [variant, contents] of [
	["kubeconfig-session", "synthetic"],
	["kubeconfig-new-cluster", "fixture-other-cluster"],
]) {
	test(`Owner delivery rejects an atomically replaced kubeconfig with ${contents === "synthetic" ? "the same target" : "a new cluster"}`, async (t) => {
		const f = await acceptanceCommandFixture(t, { variant });
		const original = statSync(f.kubeconfig);
		const result = await f.run(["--templates", "pi"]);
		assert.equal(result.status, 1);
		const receipt = f.receipt(result);
		assert.equal(receipt.error, "ACCEPTANCE_LOGIN_SOURCE_CHANGED");
		assert.equal(receipt.passed, false);
		assert.equal(receipt.subjectCount, 0);
		assert.equal(receipt.primarySubjectVerified, false);
		assert.equal(receipt.users, undefined);
		assert.deepEqual(receipt.templates, {});
		assert.deepEqual(f.requests, ["POST /auth/login", "GET /api/v1/session"]);
		assert.notEqual(statSync(f.kubeconfig).ino, original.ino);
		assert.equal(readFileSync(f.kubeconfig, "utf8"), contents);
	});
}
