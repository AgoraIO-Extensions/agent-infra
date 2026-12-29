import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { validateWorkflowDocuments } from "../.github/scripts/verify-workflow-policy.mjs";
import { evaluate } from "../scripts/checks/guard.mjs";

const name = "renew-ack-4405-directory-tls.yml";
const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = Object.fromEntries(
	readdirSync(directory)
		.filter((file) => file.endsWith(".yml"))
		.map((file) => [
			file,
			YAML.parse(readFileSync(new URL(file, directory), "utf8")),
		]),
);

const renewalJob = workflows[name].jobs.renew;

function runToolSetup(t, { profile, failure = "" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "directory-tls-tools-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "bin");
	const artifact = join(dir, "artifact");
	for (const path of [
		bin,
		artifact,
		join(artifact, "usr/bin"),
		join(artifact, "package/bin"),
		join(artifact, "gh_2.103.3_linux_amd64/bin"),
		join(artifact, "linux-amd64"),
		join(artifact, "diff/bin"),
	])
		mkdirSync(path, { recursive: true });
	for (const path of [
		"usr/bin/kubectl",
		"package/bin/pnpm.mjs",
		"gh_2.103.3_linux_amd64/bin/gh",
		"linux-amd64/helm",
		"diff/plugin.yaml",
		"diff/bin/diff",
	])
		writeFileSync(join(artifact, path), "fixture");
	execFileSync("tar", [
		"-cf",
		join(dir, "kubectl.tar"),
		"-C",
		artifact,
		"./usr/bin/kubectl",
	]);
	execFileSync("tar", [
		"-czf",
		join(dir, "artifact.tgz"),
		"-C",
		artifact,
		"package",
		"gh_2.103.3_linux_amd64",
		"linux-amd64",
		"diff",
	]);

	const stub = (command, script) =>
		writeFileSync(
			join(bin, command),
			`#!/usr/bin/env bash\nset -eu\n${script}\n`,
			{ mode: 0o755 },
		);
	stub(
		"curl",
		`printf '%s\\n' "$*" >> "$FIXTURE/curl"
quiet=false
if [[ "$1" == --disable && " $* " == *" --no-show-error "* ]]; then quiet=true; fi
while [[ "$1" != --output ]]; do shift; done
output=$2
case "\${2##*/}" in
  pnpm.tgz.part.*)
    if [[ "$FAILURE" == transport ]]; then
      if [[ $quiet == false ]]; then echo "https://example.invalid/?signature=private-fixture" >&2; fi
      printf 000
      exit 28
    fi
    ;;
esac
cp "$FIXTURE/artifact.tgz" "$output"
printf 200`,
	);
	stub("sleep", 'printf "%s\\n" "$1" >> "$FIXTURE/sleep"');
	stub("dpkg-deb", 'cat "$FIXTURE/kubectl.tar"');
	stub(
		"sha256sum",
		`case "\${1##*/}" in
  kubectl.deb.part.*) hash=0588c400146c5287c40deaa007bdff8aecdf8a93d5ae0e374a99c61b76b8d83a ;;
  kubectl)
    if [[ "$FAILURE" == kubectl-binary ]]; then exec shasum -a 256 "$1"; fi
    hash=29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634 ;;
  pnpm.tgz.part.*)
    if [[ "$FAILURE" == checksum ]]; then exec shasum -a 256 "$1"; fi
    hash=34e198cb1e43237517ecedfd31f9ae26a6c0a3e5366ce58a2d05f4b21fb5f19a ;;
  gh.tgz.part.*) hash=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d ;;
  helm.tgz.part.*) hash=9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5 ;;
  helm-diff.tgz.part.*) hash=504e99410611daa70702362e1b10dc74929df8a912cb3f6b5d21d1ee9d0cb7d9 ;;
  *) exit 1 ;;
esac
printf '%s  %s\\n' "$hash" "$1"`,
	);
	stub(
		"node",
		`case "$1" in
  */pnpm.mjs) printf '%s\\n' "dependencies: $*" >> "$FIXTURE/steps" ;;
  deploy/ack/isolated-directory-tls.ts) echo certificate >> "$FIXTURE/steps" ;;
  *) exit 1 ;;
esac`,
	);

	const [install, dependencies, certificate] = renewalJob.steps.slice(1);
	const run =
		profile === undefined
			? `${install.run}\nexport PATH="$(cat "$GITHUB_PATH"):$PATH"\n${dependencies.run}\n${certificate.run}`
			: `bash deploy/ack/install-deploy-tools.sh ${profile}`;
	const result = spawnSync("bash", ["-euo", "pipefail", "-c", run], {
		cwd: new URL("../", import.meta.url),
		encoding: "utf8",
		timeout: 30_000,
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			BASH_ENV: "",
			RUNNER_TEMP: dir,
			GITHUB_ENV: join(dir, "github-env"),
			GITHUB_PATH: join(dir, "github-path"),
			FIXTURE: dir,
			FAILURE: failure,
		},
	});
	assert.ifError(result.error);
	const trace = (file) => {
		const path = join(dir, file);
		return existsSync(path)
			? readFileSync(path, "utf8").trim().split("\n")
			: [];
	};
	const downloads = trace("curl");
	const tools = downloads.map(
		(call) => call.match(/\/download\/([\w.-]+)\.part\./u)?.[1],
	);
	return { dir, downloads, result, tools, trace };
}

test("Directory TLS installs only pinned kubectl and pnpm before running the executor", (t) => {
	const { dir, result, tools, trace } = runToolSetup(t);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(tools, ["kubectl.deb", "pnpm.tgz"]);
	assert.deepEqual(readdirSync(join(dir, "deploy-tools/bin")).sort(), [
		"kubectl",
		"pnpm",
	]);
	assert.deepEqual(trace("github-env"), []);
	assert.match(
		trace("steps")[0],
		/install --frozen-lockfile --ignore-scripts/u,
	);
	assert.equal(trace("steps")[1], "certificate");
});

test("Directory TLS enforces per-tool download limits and stops on retry exhaustion", (t) => {
	const { downloads, result, tools, trace } = runToolSetup(t, {
		failure: "transport",
	});
	assert.equal(result.status, 28, result.stderr);
	assert.deepEqual(tools, ["kubectl.deb", "pnpm.tgz", "pnpm.tgz"]);
	assert.deepEqual(trace("sleep"), ["1"]);
	for (const call of downloads) {
		assert.match(call, /^--disable /u);
		assert.match(call, /--proto =https --tlsv1\.2/u);
		assert.match(call, /--connect-timeout 10 --max-time 40/u);
		assert.match(call, /--speed-limit 65536 --speed-time 10/u);
	}
	const bootstrapMinutes = renewalJob.steps
		.slice(0, 3)
		.map((step) => step["timeout-minutes"]);
	assert.deepEqual(bootstrapMinutes, [2, 3, 5]);
	assert.equal(
		renewalJob["timeout-minutes"] -
			bootstrapMinutes.reduce((sum, minutes) => sum + minutes, 0),
		5,
	);
	assert.match(
		result.stderr,
		/pnpm: download failed after 2 attempts \(curl exit 28\)/u,
	);
	assert.doesNotMatch(result.stderr, /https:|private-fixture/u);
	assert.deepEqual(trace("github-path"), []);
	assert.deepEqual(trace("steps"), []);
});

test("Directory TLS rejects corrupted pnpm and kubectl binary before entering the certificate module", (t) => {
	for (const [failure, expectedTools, message] of [
		["checksum", ["kubectl.deb", "pnpm.tgz"], /checksum mismatch for pnpm/u],
		[
			"kubectl-binary",
			["kubectl.deb"],
			/kubectl differs from the official v1.36.6 binary/u,
		],
	]) {
		const { result, tools, trace } = runToolSetup(t, { failure });
		assert.equal(result.status, 1, result.stderr);
		assert.deepEqual(tools, expectedTools);
		assert.deepEqual(trace("sleep"), []);
		assert.match(result.stderr, message);
		assert.doesNotMatch(result.stderr, /https:/u);
		assert.deepEqual(trace("github-path"), []);
		assert.deepEqual(trace("steps"), []);
	}
});

test("The pinned tool profiles retain their artifact and download contracts", (t) => {
	for (const [profile, expectedTools] of [
		["", ["kubectl.deb", "gh.tgz", "helm.tgz", "helm-diff.tgz", "pnpm.tgz"]],
		["kubectl", ["kubectl.deb"]],
		["receiver", ["kubectl.deb", "gh.tgz"]],
		["kubectl-pnpm", ["kubectl.deb", "pnpm.tgz"]],
	]) {
		const { dir, downloads, result, tools, trace } = runToolSetup(t, {
			profile,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(tools, expectedTools);
		assert.deepEqual(trace("github-path"), [join(dir, "deploy-tools/bin")]);
		assert.deepEqual(
			trace("github-env"),
			profile ? [] : [`HELM_PLUGINS=${dir}/deploy-tools/helm-plugins`],
		);
		for (const call of downloads) {
			// GitHub release assets get a longer resumable budget (#5590).
			const budget = call.includes("https://api.github.com/") ? 600 : 300;
			assert.match(
				call,
				new RegExp(`--connect-timeout 10 --max-time ${budget} `, "u"),
			);
			assert.doesNotMatch(call, /--speed-(?:time|limit)/u);
		}
	}
});

test("Directory TLS uses one protected executor and cannot accept caller code or a different target", () => {
	assert.deepEqual(validateWorkflowDocuments(workflows), []);
	for (const change of [
		(workflow) => {
			workflow.on.workflow_dispatch.inputs = { namespace: { type: "string" } };
		},
		(workflow) => {
			workflow.concurrency.group = "some-other-queue";
		},
		(workflow) => {
			workflow.jobs.renew.if = "github.ref == 'refs/heads/main'";
		},
		(workflow) => {
			workflow.jobs.renew.environment = "preview";
		},
		(workflow) => {
			workflow.jobs.renew.permissions.contents = "write";
		},
		(workflow) => {
			workflow.jobs.renew.steps[0].run = "git checkout main";
		},
		(workflow) => {
			workflow.jobs.renew.steps[1].run =
				"bash deploy/ack/install-deploy-tools.sh";
		},
		(workflow) => {
			delete workflow.jobs.renew.steps[1]["timeout-minutes"];
		},
		(workflow) => {
			workflow.jobs.renew.steps[2]["timeout-minutes"] = 3;
		},
		(workflow) => {
			workflow.jobs.renew.steps.at(-1).if = "always()";
		},
		(workflow) => {
			workflow.jobs.renew.steps.at(-1).run = "kubectl apply -f user-input";
		},
	]) {
		const candidate = structuredClone(workflows);
		change(candidate[name]);
		assert.ok(
			validateWorkflowDocuments(candidate).some((message) =>
				message.includes("Directory TLS renewal"),
			),
		);
	}
});

test("repository hook reserves Directory TLS dispatch for the releaser", async () => {
	for (const command of [
		`gh workflow run ${name} --ref main`,
		'gh workflow run "Renew isolated ACK Directory TLS" --ref main',
		`gh api -X POST repos/AgoraIO-Extensions/agent-infra/actions/workflows/${name}/dispatches -f ref=main`,
	]) {
		const bash = (agent) => ({
			tool_name: "Bash",
			tool_input: { command },
			agent_type: agent,
		});
		assert.match(await evaluate(bash("implementer")), /releaser/);
		assert.match(await evaluate(bash("releaser")), /releaser/);
		assert.equal(
			await evaluate(bash(undefined), { deploymentRole: () => "releaser" }),
			null,
		);
	}
});
