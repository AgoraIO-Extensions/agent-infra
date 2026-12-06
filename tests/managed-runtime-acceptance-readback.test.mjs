import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(
	new URL(
		"../deploy/ack/managed-runtime-acceptance-readback.ts",
		import.meta.url,
	),
);
const digest = "b".repeat(64);
const namespace = "agent-infra";
const deployment = "agent-infra-api";
const replica = `${deployment}-abc123`;
const pod = `${replica}-xyz23`;
const fixtureSecret = "sensitive-test-material";

const pins = () => ({
	agentId: "agent_approved",
	ownerId: "approved_owner",
	templateId: "codex",
	configurationSha256: digest,
	verifiedAt: new Date().toISOString(),
	sourceSha: "a".repeat(40),
	version: "v0.1.22",
	helmRevision: 170,
	namespaceUid: "00000000-0000-4000-8000-000000000001",
	deploymentUid: "00000000-0000-4000-8000-000000000002",
	deploymentGeneration: 8,
	podName: pod,
	podUid: "00000000-0000-4000-8000-000000000003",
	apiImage: `registry.invalid/platform-api@sha256:${digest}`,
	apiImageId: `containerd://sha256:${digest}`,
	configurationName: "agent-infra-api-configuration-0123456789",
});
const replicaUid = "00000000-0000-4000-8000-000000000004";
const countRows = () =>
	Object.fromEntries(
		[
			"web",
			"api_user",
			"api_application",
			"wecom_legacy",
			"wecom_bot",
			"wecom_app",
			"eval",
			"unknown",
		].map((key) => [
			key,
			{ waiting: 0, active: 0, unknown: 0, content: fixtureSecret },
		]),
	);

function harness(t, input, behavior) {
	const root = mkdtempSync(join(tmpdir(), "managed-runtime-readback-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const log = join(root, "commands.jsonl");
	const script = join(root, "kubectl");
	const snapshot = {
		sampledAt: input.verifiedAt,
		scopeCheckedAt: input.verifiedAt,
		management: {
			status: "available",
			availability: "ready",
			desiredState: "running",
			revision: 25,
			workloadRevision: 10,
			fence: 7,
			content: fixtureSecret,
		},
		workload: null,
		registration: null,
		inFlight: {
			complete: true,
			executions: countRows(),
			supplements: countRows(),
		},
		content: fixtureSecret,
	};
	if (behavior === "unknown") {
		snapshot.inFlight.complete = false;
		snapshot.inFlight.executions.web.unknown = 1;
	}
	const resultRows = {
		namespace: [input.namespaceUid, "Active", ""],
		deployment: [
			input.deploymentUid,
			"8",
			"8",
			namespace,
			"",
			input.apiImage,
			input.configurationName,
			"12",
		],
		pod: [
			input.podUid,
			namespace,
			"",
			"True",
			replica,
			replicaUid,
			input.apiImage,
			input.apiImageId,
			input.configurationName,
			"/app/deployment",
			"true",
		],
		replicaset: [
			replicaUid,
			namespace,
			"",
			"Deployment",
			deployment,
			input.deploymentUid,
			input.apiImage,
			input.configurationName,
			"12",
		],
	};
	writeFileSync(
		script,
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const command = args.slice(5, 8);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(command) + "\\n");
const [operation, kind] = command;
const behavior = ${JSON.stringify(behavior)};
if (operation === "auth" && kind === "can-i") {
  process.stdout.write(behavior === "no-exec" ? "no" : "yes");
} else if (operation === "auth") {
  const username = behavior === "legacy-identity"
    ? "system:serviceaccount:agent-infra-deployer:production-deployer"
    : "approved-reader-fixture";
  process.stdout.write(JSON.stringify({status:{userInfo:{username}}}));
} else if (operation === "get") {
  const rows = ${JSON.stringify(resultRows)}[kind];
  if (kind === "pod" && behavior === "drift" &&
      fs.readFileSync(${JSON.stringify(log)}, "utf8").includes('"exec"')) rows[0] = "replaced";
  if (kind === "pod" && behavior === "stale-image") rows[7] = "wrong-digest";
  process.stdout.write(rows.join("\\n"));
} else if (operation === "exec") {
  fs.readFileSync(0, "utf8");
  if (behavior === "forbidden") {
    process.stderr.write(${JSON.stringify(fixtureSecret)});
    process.exitCode = 1;
  } else {
    process.stdout.write(${JSON.stringify(JSON.stringify(snapshot))});
  }
} else {
  process.exitCode = 1;
}
`,
		{ mode: 0o700 },
	);
	const result = spawnSync(
		process.execPath,
		[cli, "--kubeconfig", "/existing/reader"],
		{
			encoding: "utf8",
			input: JSON.stringify(input),
			env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
		},
	);
	const commands = () =>
		readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
	return { result, commands };
}

test("rejects stale pins or input that does not identify one approved target", () => {
	for (const input of [
		{ agentIds: ["unsafe-first", "unsafe-second"] },
		{ ...pins(), verifiedAt: "2000-01-01T00:00:00.000Z" },
	]) {
		const result = spawnSync(
			process.execPath,
			[cli, "--kubeconfig", "/existing/reader"],
			{
				encoding: "utf8",
				input: JSON.stringify(input),
			},
		);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "MANAGED_RUNTIME_INPUT_INVALID\n");
	}
});

test("reads only source metadata and one verified replica, emitting a field allowlist", (t) => {
	const input = pins();
	const { result, commands } = harness(t, input, "verified");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	assert.ok(!result.stdout.includes(fixtureSecret));
	assert.ok(!result.stdout.includes(input.ownerId));
	assert.deepEqual(commands(), [
		["auth", "whoami", "-o"],
		["get", "namespace", namespace],
		["get", "deployment", deployment],
		["get", "pod", pod],
		["get", "replicaset", replica],
		["auth", "can-i", "create"],
		["exec", "-i", pod],
		["get", "namespace", namespace],
		["get", "deployment", deployment],
		["get", "pod", pod],
		["get", "replicaset", replica],
		["auth", "whoami", "-o"],
	]);
	const snapshot = JSON.parse(result.stdout);
	assert.equal(snapshot.agentId, input.agentId);
	assert.equal(snapshot.source.apiPodUid, input.podUid);
	assert.match(snapshot.source.readerIdentitySha256, /^[a-f0-9]{64}$/u);
	assert.ok(!result.stdout.includes("approved-reader-fixture"));
	assert.equal(snapshot.source.sourceSha, input.sourceSha);
	assert.equal(snapshot.source.configurationSha256, input.configurationSha256);
	assert.equal(snapshot.registration, null);
	assert.equal(snapshot.inFlight.complete, true);
});

test("unknown in-flight work is reported with a failing exit status", (t) => {
	const { result } = harness(t, pins(), "unknown");
	assert.equal(result.status, 1);
	assert.equal(result.stderr, "MANAGED_RUNTIME_LEDGER_INCOMPLETE\n");
	const snapshot = JSON.parse(result.stdout);
	assert.equal(snapshot.inFlight.complete, false);
	assert.equal(snapshot.inFlight.executions.web.unknown, 1);
});

for (const [behavior, code, exec] of [
	["stale-image", "SOURCE_MISMATCH", false],
	["drift", "SOURCE_MISMATCH", true],
	["legacy-identity", "READER_IDENTITY_MISMATCH", false],
	["no-exec", "REPLICA_EXEC_DENIED", false],
	["forbidden", "REPLICA_READ_FAILED", true],
]) {
	test(`fails closed on ${behavior}`, (t) => {
		const { result, commands } = harness(t, pins(), behavior);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, `MANAGED_RUNTIME_${code}\n`);
		assert.equal(
			commands().some(([operation]) => operation === "exec"),
			exec,
		);
	});
}
