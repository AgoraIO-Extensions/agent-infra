import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const githubRepository = "AgoraIO-Extensions/agent-infra";
const namespace = "agent-infra-preview-p1";
const sourceSha = "1".repeat(40);

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "manual-reconcile-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const chart = join(app, "deploy/ack/chart");
	const deployment = join(root, "deployment");
	const bin = join(root, "bin");
	const home = join(root, "home");
	const log = join(root, "calls");
	const marker = join(root, "marker");
	const event = join(root, "event.json");
	const kubeconfig = join(root, "kubeconfig");
	const put = (file: string, content: string, mode = 0o600) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content, { mode });
	};
	mkdirSync(app);
	mkdirSync(home);
	cpSync(join(repository, "deploy"), join(app, "deploy"), { recursive: true });
	cpSync(
		join(
			repository,
			"packages/model-catalog/src/preview-candidate-adoption.ts",
		),
		join(app, "packages/model-catalog/src/preview-candidate-adoption.ts"),
	);
	symlinkSync(join(repository, "node_modules"), join(app, "node_modules"));
	const shellEnv = {
		PATH: `${bin}:/usr/bin:/bin`,
		HOME: home,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: app,
			env: shellEnv,
			encoding: "utf8",
		}).trim();
	git("init", "-q");
	put(join(app, ".git/info/exclude"), "/node_modules\n");
	git("add", "deploy", "packages");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"fixture",
	);
	const sha = git("rev-parse", "HEAD");

	put(join(deployment, "values-p1.yaml"), "{}\n");
	put(
		join(deployment, "environments/p1/lane.json"),
		JSON.stringify({
			namespace,
			release: "agent-infra",
			cluster: { kubeSystemUid: "cluster-1" },
		}),
	);
	put(
		join(deployment, ".secrets/p1/material/installation.json"),
		JSON.stringify({
			installationId: "p1-id",
			namespaceUid: "slot-1",
		}),
	);
	put(
		event,
		JSON.stringify({
			inputs: {
				slot: "p1",
				command: "deploy",
				branch: "topic/fixture",
				source_sha: sourceSha,
			},
		}),
	);
	const stub = `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { basename } = require("node:path");
const tool = basename(process.argv[1]), args = process.argv.slice(2), e = process.env;
const ns = "${namespace}", repo = "${githubRepository}", sha = "${sourceSha}";
const encode = value => Buffer.from(value).toString("base64");
const write = value => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
assert.equal(e.ACTIONS_RUNTIME_TOKEN, undefined);
const [flag, config] = args;
const rest = args.slice(args[2] === "--request-timeout=30s" ? 3 : 2);
const observed = fs.existsSync(e.LOG) ? fs.readFileSync(e.LOG, "utf8") : "";
fs.appendFileSync(e.LOG, JSON.stringify([tool, ...rest]) + "\\n");
if (tool === "gh") {
 assert.deepEqual(args.slice(0, 3), ["api", "--hostname", "github.com"]);
 const id = [23, 22].find(id => args[3] === "repos/" + repo + "/actions/runs/" + id + "/attempts/1");
 assert.ok(id);
 write({id, run_attempt: 1, status: id === 23 ? (e.ORIGINAL_ATTEMPT ?? "completed") : "completed",
  conclusion: id === 23 ? "failure" : (e.PRIOR_RESULT ?? "success"), display_title: "deploy-preview | p1 | deploy",
  repository:{full_name:repo}, head_repository:{full_name:repo},
  event:"workflow_dispatch", head_branch:"main", path:".github/workflows/deploy-preview.yml"});
} else {
 assert.equal(flag, "--kubeconfig"); assert.equal(config, e.AGENT_INFRA_KUBECONFIG);
 if (tool === "helm") {
  if (rest[0] === "history") {
   assert.deepEqual(rest, ["history", "agent-infra", "-n", ns, "--max", "10", "-o", "json"]);
   write([{ revision:1,status:"superseded" }, { revision:2,status:"deployed" }]);
  } else {
   assert.deepEqual(rest, ["get", "values", "agent-infra", "-n", ns, "--revision", "2", "-o", "json"]);
   write({ previewSlot:{ branch:"topic/fixture", sourceSha:e.SOURCE_DRIFT ? "2".repeat(40) : sha, runId:"22", attempt:"1" } });
  }
 } else if (rest[0] === "get" && rest[1] === "namespace") {
  if (rest[2] === "kube-system") {
   assert.deepEqual(rest.slice(3), ["-o", "jsonpath={.metadata.uid}"]);
   write(e.WRONG_CLUSTER ? "foreign" : "cluster-1");
  } else {
   assert.deepEqual(rest.slice(2), [ns, "-o", "json"]);
   write({metadata:{name:ns, uid:e.REPLACED && observed.includes("preview-slot-status") ? "slot-2" : "slot-1",
    labels:{"agent-infra.agora.io/environment":"p1", "agent-infra.agora.io/bootstrap-id":e.WRONG_INSTALLATION ? "foreign" : "p1-id",
     "agent-infra.agora.io/preview-status":"ready"}}});
  }
 } else if (rest[0] === "get") {
  assert.deepEqual(rest, ["get", "secret", "preview-slot-status", "-n", ns, "-o", "json"]);
  write({metadata:{name:"preview-slot-status",namespace:ns,uid:"slot-marker",resourceVersion:"16"},
   data:{state:encode("changing"),runId:encode("23"),attempt:encode("1"),namespaceUid:encode("slot-1"),
    previousDeployment:encode(JSON.stringify({branch:"topic/fixture",sourceSha:sha,runId:"22",attempt:"1",revision:2}))}});
 } else {
  assert.deepEqual(rest.slice(0, 7), ["patch", "secret", "preview-slot-status", "-n", ns, "--type=merge", "--patch-file"]);
  assert.deepEqual(rest.slice(8), ["-o", "jsonpath={.metadata.resourceVersion}"]);
  const patch = JSON.parse(fs.readFileSync(rest[7], "utf8"));
  fs.writeFileSync(e.MARKER, JSON.stringify(patch), { flag: "wx" });
  write("17");
 }
}
`;
	for (const tool of ["kubectl", "helm", "gh"])
		put(join(bin, tool), stub, 0o700);
	const entry = join(app, "deploy/ack/manual-deploy-ops.ts");
	const run = (
		overrides: Record<string, string> = {},
		target = "p1",
		args: string[] = [],
	) =>
		spawnSync(
			process.execPath,
			[
				entry,
				"reconcile-status",
				"--deployment-root",
				deployment,
				"--env",
				target,
				...args,
			],
			{
				encoding: "utf8",
				timeout: 15_000,
				env: {
					...shellEnv,
					LOG: log,
					MARKER: marker,
					ACTIONS_RUNTIME_TOKEN: "fixture-token",
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					AGENT_INFRA_CHART_DIR: chart,
					AGENT_INFRA_PREVIEW_NAMESPACE_UID: "foreign-override",
					GITHUB_WORKSPACE: app,
					GITHUB_SHA: sha,
					GITHUB_REPOSITORY: githubRepository,
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_WORKFLOW_REF:
						githubRepository +
						"/.github/workflows/deploy-preview.yml@refs/heads/main",
					GITHUB_EVENT_PATH: event,
					GITHUB_RUN_ID: "24",
					GITHUB_RUN_ATTEMPT: "1",
					...overrides,
				},
			},
		);
	const calls = (): string[][] =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	const attempts = () =>
		calls()
			.filter((call) => call[0] === "gh")
			.map((call) => call.at(-1)?.split("/")[5]);
	return { app, git, marker, event, run, calls, attempts };
}

test("reconcile-status verifies attempts 23 and 22, then restores the prior deployed marker", (t) => {
	const { run, marker, calls, attempts } = fixture(t);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, "");
	assert.deepEqual(attempts(), ["23", "22"]);
	const trace = calls();
	assert.deepEqual(
		trace.map((call) => call[0]),
		[
			"kubectl",
			"kubectl",
			"kubectl",
			"kubectl",
			"gh",
			"helm",
			"helm",
			"gh",
			"kubectl",
		],
	);
	assert.equal(trace.at(-1)?.[1], "patch");
	assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), {
		data: null,
		metadata: { uid: "slot-marker", resourceVersion: "16" },
		stringData: {
			state: "deployed",
			branch: "topic/fixture",
			sourceSha,
			runId: "22",
			attempt: "1",
			revision: "2",
			slot: "p1",
			namespaceUid: "slot-1",
		},
	});
});

for (const [name, env, status, error, read] of [
	[
		"the original writer is still running",
		{ ORIGINAL_ATTEMPT: "in_progress" },
		1,
		"PREVIEW_STATE_UNAVAILABLE\n",
		["23"],
	],
	["the installed source drifted", { SOURCE_DRIFT: "yes" }, 0, "", ["23"]],
	[
		"the previous deployment failed",
		{ PRIOR_RESULT: "failure" },
		0,
		"",
		["23", "22"],
	],
] as const) {
	test(`reconcile-status leaves the marker untouched when ${name}`, (t) => {
		const { run, marker, attempts } = fixture(t);
		const result = run(env);
		assert.equal(result.status, status, result.stderr);
		assert.equal(result.stderr, error);
		assert.deepEqual(attempts(), read);
		assert.equal(existsSync(marker), false);
	});
}

test("reconcile-status rejects other environments and extra arguments before calling any tool", (t) => {
	const { run, calls } = fixture(t);
	for (const env of ["p2", "p3", "p4", "p5", "prod"]) {
		const result = run({}, env);
		assert.equal(result.status, 2, env);
		assert.equal(result.stderr, "MANUAL_RECONCILE_USAGE\n");
	}
	for (const args of [["16"], ["--"], ["--env", "p1"], ["--unknown"]]) {
		const result = run({}, "p1", args);
		assert.equal(result.status, 2, args.join(" "));
		assert.equal(result.stderr, "MANUAL_RECONCILE_USAGE\n");
	}
	assert.deepEqual(calls(), []);
});

test("reconcile-status binds the chart and writer to the protected App checkout", (t) => {
	const { app, git, run, calls } = fixture(t);
	for (const overrides of [
		{ AGENT_INFRA_CHART_DIR: join(app, "..", "foreign-chart") },
		{ GITHUB_SHA: "2".repeat(40) },
		{ GITHUB_WORKSPACE: join(app, "..") },
		{ GITHUB_REF_PROTECTED: "false" },
	]) {
		const result = run(overrides as Record<string, string>);
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stderr, "MANUAL_RECONCILE_SOURCE_INVALID\n");
	}
	const writer = "deploy/ack/preview-slot-writer.ts";
	git("update-index", "--skip-worktree", writer);
	const path = join(app, writer);
	writeFileSync(path, readFileSync(path, "utf8") + "\n// altered fixture\n");
	assert.equal(git("status", "--porcelain"), "");
	const hidden = run();
	assert.equal(hidden.status, 2);
	assert.equal(hidden.stderr, "MANUAL_RECONCILE_SOURCE_INVALID\n");
	assert.deepEqual(calls(), []);
});

for (const [name, overrides, eventSlot, status, error, resources] of [
	[
		"another GitHub workflow",
		{
			GITHUB_WORKFLOW_REF: `${githubRepository}/.github/workflows/other.yml@refs/heads/main`,
		},
		"p1",
		1,
		"PREVIEW_STATE_UNAVAILABLE",
		["namespace", "namespace"],
	],
	[
		"a cross-slot workflow event",
		{},
		"p2",
		1,
		"PREVIEW_STATE_UNAVAILABLE",
		["namespace", "namespace"],
	],
	[
		"a different cluster",
		{ WRONG_CLUSTER: "yes" },
		"p1",
		2,
		"MANUAL_DEPLOY_CLUSTER_MISMATCH",
		["namespace"],
	],
	[
		"a different installation",
		{ WRONG_INSTALLATION: "yes" },
		"p1",
		2,
		"MANUAL_DEPLOY_INSTALLATION_MISMATCH",
		["namespace", "namespace"],
	],
	[
		"namespace replacement after the installation check",
		{ REPLACED: "yes" },
		"p1",
		1,
		"PREVIEW_STATE_UNAVAILABLE",
		["namespace", "namespace", "secret", "namespace"],
	],
] as const) {
	test(`reconcile-status stops on ${name}`, (t) => {
		const { event, run, calls, marker } = fixture(t);
		writeFileSync(
			event,
			JSON.stringify({ inputs: { slot: eventSlot, command: "deploy" } }),
		);
		const result = run(overrides);
		assert.equal(result.status, status, result.stderr);
		assert.equal(result.stderr, `${error}\n`);
		assert.deepEqual(
			calls().map(([tool, verb, resource]) => {
				assert.equal(tool, "kubectl");
				assert.equal(verb, "get");
				return resource;
			}),
			resources,
		);
		assert.equal(existsSync(marker), false);
	});
}
