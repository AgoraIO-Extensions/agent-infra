import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const apiDigest = `sha256:${digest}`;
const publishedIndex = `sha256:${"d".repeat(64)}`;
const namespace = "agent-infra";
const deployment = "agent-infra-api";
const replica = `${deployment}-abc123`;
const pod = `${replica}-xyz23`;
const fixtureSecret = "sensitive-test-material";
const repository = "AgoraIO-Extensions/agent-infra";
const nativeRepo = { full_name: repository, id: 1316991471 };
const protectedHead = "e".repeat(40);
const source = "a".repeat(40);
const version = "v0.1.22";
const helmRevision = 170;
const statusRun = 42;
const publicationRun = 41;

const pins = () => ({
	agentId: "agent_approved",
	ownerId: "approved_owner",
	templateId: "codex",
	configurationSha256: digest,
	verifiedAt: new Date().toISOString(),
	sourceSha: source,
	version,
	helmRevision,
	statusRun,
	statusAttempt: 1,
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

function githubFixture(root, kubectlLog, behavior) {
	const started = new Date(
		Date.now() - (behavior === "stale-status" ? 60 * 60_000 : 2_000),
	).toISOString();
	const native = {
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		repository: nativeRepo,
		head_repository: nativeRepo,
	};
	const status = {
		...native,
		id: statusRun,
		workflow_id: 55,
		head_branch: "main",
		head_sha: protectedHead,
		path: ".github/workflows/deploy-production.yml",
		event: "workflow_dispatch",
		display_title: "workflow_dispatch | deploy-production | status",
		run_started_at: started,
		created_at: started,
		updated_at: new Date().toISOString(),
	};
	const publish = {
		...native,
		id: publicationRun,
		head_branch: version,
		head_sha: source,
		path: ".github/workflows/publish-images.yml",
		event: "push",
		display_title: `push | publish-images | ${version} | ${source}`,
	};
	const pack = (id, run, name, member, document) => {
		const file = join(root, member);
		const archive = join(root, `${id}.zip`);
		writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
		const zip = spawnSync("zip", ["-q", "-j", archive, file], {
			encoding: "utf8",
		});
		assert.equal(zip.status, 0, zip.stderr);
		const bytes = readFileSync(archive);
		return {
			id,
			name,
			size_in_bytes: bytes.length,
			expired: false,
			digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			workflow_run: {
				id: run.id,
				repository_id: nativeRepo.id,
				head_repository_id: nativeRepo.id,
				head_sha: run.head_sha,
				head_branch: run.head_branch,
			},
		};
	};
	const archives = [
		pack(11, status, "deploy-plan-receipt-1", "deploy-receipt.json", {
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			command: "status",
			phase: "plan",
			passed: true,
			run: { id: String(statusRun), attempt: "1" },
			sourceSha: source,
			version,
			revisionBefore: helmRevision,
			history: [{ revision: helmRevision, status: "deployed" }],
			publication: { runId: publicationRun, attempt: 1 },
		}),
		pack(
			12,
			publish,
			`published-platform-indexes-${source}-1`,
			"published-platform-indexes.jsonl",
			{
				reference: `ghcr.io/agoraio-extensions/agent-infra/platform-api:${version}`,
				commitSha: source,
				digest: publishedIndex,
				indexDigest: publishedIndex,
				platformDigests: { "linux/amd64": apiDigest },
			},
		),
	];
	const responses = {
		[`actions/runs/${statusRun}/attempts/1`]: status,
		[`actions/runs/${publicationRun}/attempts/1`]: publish,
		...Object.fromEntries(
			archives.map((row) => [
				`actions/runs/${row.workflow_run.id}/artifacts?name=${row.name}&per_page=2`,
				{ artifacts: [row], total_count: 1 },
			]),
		),
	};
	writeFileSync(
		join(root, "gh"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const path = args.at(-1).slice(${JSON.stringify(`repos/${repository}/`)}.length);
const responses = ${JSON.stringify(responses)};
const archive = {"actions/artifacts/11/zip":"11", "actions/artifacts/12/zip":"12"}[path];
if (args[0] !== "api" || !args.at(-1).startsWith(${JSON.stringify(`repos/${repository}/`)})) process.exit(1);
if (archive) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(root)} + "/" + archive + ".zip"));
} else if (path === "actions/workflows/deploy-production.yml/runs?branch=main&event=workflow_dispatch&per_page=100") {
  const status = ${JSON.stringify(status)};
  const behavior = ${JSON.stringify(behavior)};
  const afterExec = fs.readFileSync(${JSON.stringify(kubectlLog)}, "utf8").includes('"exec"');
  const oldTime = "2000-01-01T00:00:00Z";
  const older = { ...status, created_at:oldTime, updated_at:oldTime, run_started_at:oldTime };
  const oldWriter = {
    ...older, id: 4, display_title: "workflow_dispatch | deploy-production | deploy",
    status: "completed", conclusion: "failure",
  };
  if (behavior === "later-page-waiting") oldWriter.status = "waiting";
  if (behavior === "later-page-retried" && afterExec) {
    oldWriter.run_attempt = 2;
    oldWriter.updated_at = new Date().toISOString();
  }
  const history = [
    status,
    ...Array.from({length: 99}, (_, offset) => ({...older, id: 105 + offset})),
    oldWriter
  ];
  if (behavior === "release-raced" && afterExec)
    history.unshift({...status, id:300, display_title:"workflow_dispatch | deploy-production | rollback", status:"in_progress"});
  if (behavior === "history-drift" && afterExec) history[1].id = 1999;
  const pages = [history.slice(0, 100), history.slice(100)].map(workflow_runs =>
    ({workflow_runs, total_count: history.length}));
  if (behavior === "inconsistent-pages") pages[1].total_count++;
  if (behavior === "duplicate-page-entry") pages[1].workflow_runs[0] = pages[0].workflow_runs[99];
  if (behavior === "truncated-history") pages.pop();
  process.stdout.write(JSON.stringify(args.includes("--paginate") && args.includes("--slurp") ? pages : pages[0]));
} else if (Object.hasOwn(responses, path)) {
  process.stdout.write(JSON.stringify(responses[path]));
} else {
  process.exitCode = 1;
}
`,
		{ mode: 0o700 },
	);
}

function harness(t, input, behavior) {
	const root = mkdtempSync(join(tmpdir(), "managed-runtime-readback-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const log = join(root, "commands.jsonl");
	const script = join(root, "kubectl");
	writeFileSync(log, "", { mode: 0o600 });
	githubFixture(root, log, behavior);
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
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map(JSON.parse);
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
	assert.notEqual(snapshot.source.sourceSha, protectedHead);
	assert.equal(snapshot.source.version, input.version);
	assert.equal(snapshot.source.helmRevision, input.helmRevision);
	assert.equal(snapshot.source.apiIndexDigest, publishedIndex);
	assert.equal(snapshot.source.apiImageDigest, apiDigest);
	assert.match(snapshot.source.statusReceiptDigest, /^sha256:[a-f0-9]{64}$/u);
	assert.match(
		snapshot.source.publicationReceiptDigest,
		/^sha256:[a-f0-9]{64}$/u,
	);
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
	["release-raced", "RELEASE_CHANGED", true],
	["later-page-waiting", "RELEASE_CHANGED", false],
	["later-page-retried", "RELEASE_CHANGED", true],
	["truncated-history", "RELEASE_HISTORY_UNAVAILABLE", false],
	["inconsistent-pages", "RELEASE_HISTORY_UNAVAILABLE", false],
	["duplicate-page-entry", "RELEASE_HISTORY_UNAVAILABLE", false],
	["history-drift", "RELEASE_CHANGED", true],
	["stale-status", "SOURCE_MISMATCH", false],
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

for (const [field, value] of [
	["sourceSha", "c".repeat(40)],
	["version", "v0.1.21"],
	["helmRevision", 169],
]) {
	test(`rejects altered ${field} with the same deployed replica, image and configuration`, (t) => {
		const { result } = harness(t, { ...pins(), [field]: value }, "verified");
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "MANAGED_RUNTIME_SOURCE_MISMATCH\n");
	});
}

test("rejects a coherent live replica whose API digest differs from the published amd64 manifest", (t) => {
	const input = pins();
	input.apiImage = `registry.invalid/platform-api@${publishedIndex}`;
	const { result } = harness(t, input, "verified");
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "MANAGED_RUNTIME_SOURCE_MISMATCH\n");
});

test("rejects a published Pod spec when both the running imageID and the caller pin are stale", (t) => {
	const input = pins();
	input.apiImageId = `containerd://${publishedIndex}`;
	const { result, commands } = harness(t, input, "verified");
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "MANAGED_RUNTIME_SOURCE_MISMATCH\n");
	assert.equal(
		commands().some(([operation]) => operation === "exec"),
		false,
	);
});
