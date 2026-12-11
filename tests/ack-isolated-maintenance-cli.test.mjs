import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repository = "AgoraIO-Extensions/agent-infra";
const root = fileURLToPath(new URL("..", import.meta.url));
const preload = fileURLToPath(
	new URL("./support/ack-isolated-maintenance-cli.mjs", import.meta.url),
);

function runCli(t, entry, args, env = {}) {
	const directory = mkdtempSync(join(tmpdir(), "ack-maintenance-cli-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const result = spawnSync(
		process.execPath,
		["--import", preload, `deploy/ack/${entry}`, ...args],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 15_000,
			env: {
				GITHUB_REPOSITORY: repository,
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_SHA: "a".repeat(40),
				GITHUB_WORKFLOW_REF:
					repository +
					"/.github/workflows/maintain-ack-4405.yml@refs/heads/main",
				GITHUB_RUN_ID: "9003",
				GITHUB_RUN_ATTEMPT: "1",
				KUBERNETES_OIDC_AUDIENCE: "fixture",
				RUNNER_TEMP: directory,
				...env,
			},
		},
	);
	assert.ifError(result.error);
	return {
		...result,
		calls: () => {
			assert.deepEqual(readdirSync(directory), ["calls"]);
			return readFileSync(join(directory, "calls"), "utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
		},
	};
}

test("the direct Node 24 maintenance CLI reaches recovery planning and fails closed without candidate evidence", (t) => {
	const result = runCli(t, "isolated-maintenance.ts", [], {
		ACK_4405_COMMAND: "plan-codex-recovery",
	});
	assert.equal(result.status, 1, result.stderr);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_4405_MAINTENANCE_FAILED\n");
	const calls = result.calls();
	assert.deepEqual(calls.at(-1), [
		"kubectl",
		"get",
		"secret",
		"ack4405-codex-candidate-receipt",
		"-o",
		"json",
	]);
	assert.ok(
		calls.every(
			([command, verb]) =>
				(command === "kubectl" && verb === "get") ||
				(command === "gh" && verb === "api"),
		),
	);
});

test("the recovery plan requires named history GET and an absent immediate successor", (t) => {
	for (const [history, revision, error] of [
		["denied", 30, "MAINTENANCE_FAILED"],
		["successor-denied", 31, "HELM_SUCCESSOR_UNAVAILABLE"],
		["successor-present", 31, "HELM_SUCCESSOR_PRESENT"],
	]) {
		const result = runCli(t, "isolated-maintenance.ts", [], {
			ACK_4405_COMMAND: "plan-codex-recovery",
			FIXTURE_HISTORY: history,
		});
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, `ACK_4405_${error}\n`);
		const calls = result.calls();
		assert.deepEqual(calls.at(-1), [
			"kubectl",
			"get",
			"secret",
			`sh.helm.release.v1.ack4519-d215.v${revision}`,
			"-o",
			revision === 30 ? "json" : "name",
		]);
		assert.ok(
			calls.every(([command, verb]) =>
				command === "kubectl"
					? verb === "get"
					: command === "gh" && verb === "api",
			),
		);
	}
});

test("the direct recovery qualification CLI redacts malformed input at the preparing boundary", (t) => {
	const result = runCli(t, "isolated-maintenance.ts", [], {
		ACK_4405_COMMAND: "qualify-codex-recovery",
		FIXTURE_QUALIFICATION_INPUT: "malformed",
	});
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(
		result.stderr,
		"ACK_4405_QUALIFICATION_FAILED stage=input-preparation code=SYNTAX_ERROR\n",
	);
	assert.deepEqual(result.calls(), [
		["kubectl", "get", "namespace", "kube-system", "-o", "json"],
	]);
});

test("the direct Node 24 maintenance CLI reaches core-drain and rejects malformed supply", (t) => {
	const result = runCli(t, "isolated-maintenance.ts", [], {
		ACK_4405_COMMAND: "plan-core-drain",
	});
	assert.equal(result.status, 1, result.stderr);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_4405_DRAIN_SUPPLY_INVALID\n");
	const calls = result.calls();
	assert.ok(
		calls.some(
			([command, , , verb]) => command === "git" && verb === "write-tree",
		),
	);
	assert.ok(
		calls.every(
			([command, verb]) =>
				command === "git" || (command === "kubectl" && verb === "get"),
		),
	);
});

test("the first assembly authority read still rejects a mismatched target before fetching publication supply", (t) => {
	for (const [target, code] of [
		["mismatch", "ACK_4405_PUBLICATION_TARGET_MISMATCH"],
		["match", "ACK_4405_PUBLICATION_SUPPLY_MISSING"],
	]) {
		const result = runCli(
			t,
			"isolated-publication-assembly.ts",
			["status", "/fixture/kubeconfig"],
			{
				ASSEMBLY_TARGET: target,
			},
		);
		assert.equal(result.status, 1, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, `${code}\n`);
		assert.equal(
			result
				.calls()
				.some((call) => call.includes("ack4405-publication-authority")),
			target === "match",
		);
	}
});
