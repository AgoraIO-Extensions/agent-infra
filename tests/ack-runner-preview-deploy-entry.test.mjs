import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	kindNames,
	paths,
	previewDeployFixture,
	previewDeployKubectl,
	secret,
	uid,
	write,
} from "./support/ack-runner-preview-deploy-fixture.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const context = "fixture-installer-context";
const server = "https://preview-api.fixture.invalid:6443";
const initial = ["config", "uid", "identity"];
const admitted = [...initial, "uid", "admission"];
const empty = () => ({ trace: [], stored: [], rendered: [], applied: [] });
const shell = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function kubectl() {
	const {
		PREVIEW_SCENARIO: fault,
		PREVIEW_STATE: state,
		PREVIEW_ROOT: deploymentRoot,
		AGENT_INFRA_KUBECONFIG: config,
	} = process.env;
	const args = process.argv.slice(2);
	const { trace, applied, ...previous } = existsSync(state)
		? JSON.parse(readFileSync(state, "utf8"))
		: empty();
	const stored = new Map(previous.stored);
	const rendered = new Map(previous.rendered);
	const save = () =>
		write(state, {
			trace,
			applied,
			stored: [...stored],
			rendered: [...rendered],
		});
	const replace = (path) => {
		renameSync(path, path + ".original");
		write(path, readFileSync(path + ".original", "utf8"));
	};
	const put = (name, value) => write(join(deploymentRoot, name), value);
	let cancel = false;

	try {
		assert.deepEqual(args.slice(0, 3), [
			"--kubeconfig",
			config,
			"--request-timeout=30s",
		]);
		assert.deepEqual(
			args.filter((arg) => /^--request-timeout(?:=|$)/u.test(arg)),
			["--request-timeout=30s"],
		);
		assert.equal(process.env.KUBECTL_KUBERC, "false");
		for (const key of [
			"KUBECONFIG",
			"KUBE_CONTEXT",
			"HELM_KUBEAPISERVER",
			"HTTPS_PROXY",
		])
			assert.equal(process.env[key], undefined);
		if (trace.length === 0) {
			assert.deepEqual(args.slice(3), [
				"config",
				"view",
				"--minify",
				"-o",
				"json",
			]);
			trace.push("config");
			process.stdout.write(
				JSON.stringify({
					apiVersion: "v1",
					kind: "Config",
					"current-context": context,
					contexts: [
						{
							name: context,
							context: { cluster: "approved", user: "installer" },
						},
					],
					clusters: [
						{
							name: "approved",
							cluster: { server, "certificate-authority": "authority" },
						},
					],
					users: [
						{
							name: "installer",
							user:
								fault === "credential-replaced"
									? { tokenFile: "installer-token" }
									: {},
						},
					],
				}),
			);
			return;
		}
		assert.deepEqual(args.slice(3, 7), [
			"--context",
			context,
			"--server",
			server,
		]);
		const command = args.slice(7);
		if (command[0] === "auth") {
			assert.deepEqual(trace, ["config", "uid"]);
			assert.deepEqual(command, ["auth", "whoami", "-o", "json"]);
			trace.push("identity");
			process.stdout.write(
				JSON.stringify({
					apiVersion: "authentication.k8s.io/v1",
					kind: "SelfSubjectReview",
					status: {
						userInfo: {
							username:
								fault === "anonymous"
									? "system:anonymous"
									: "fixture-installer",
							groups: [
								fault === "unauthenticated"
									? "system:unauthenticated"
									: "system:authenticated",
							],
						},
					},
				}),
			);
			return;
		}
		const reply = await previewDeployKubectl(
			{
				fault,
				put,
				deploymentRoot,
				trace,
				applied,
				rendered,
				stored,
				cancel: () => {
					cancel = true;
				},
				loseTarget: () =>
					assert.fail("unexpected target drift in the command fixture"),
			},
			[args[2], ...command],
			readFileSync(0, "utf8"),
		);
		if (trace.at(-1) === "admission") {
			if (fault === "ca-replaced") replace(join(config, "../authority"));
			if (fault === "config-replaced") replace(config);
			if (fault === "credential-replaced")
				replace(join(config, "../installer-token"));
			if (fault === "values-replaced") replace(join(deploymentRoot, paths[4]));
			if (fault === "admission-failed") {
				process.stderr.write(secret);
				process.exitCode = 23;
				return;
			}
		}
		process.stdout.write(reply.stdout);
		process.stderr.write(reply.stderr);
		process.exitCode = reply.status;
	} catch (error) {
		if (
			fault === "unknown-platform" &&
			trace.at(-1)?.startsWith("create:") &&
			error.message === secret
		) {
			save();
			process.kill(process.pid, "SIGKILL");
		} else {
			trace.push("unexpected-command");
			process.stderr.write(secret);
			process.exitCode = 31;
		}
	} finally {
		save();
	}
	if (cancel) {
		assert.ok(process.ppid > 1);
		process.kill(process.ppid, "SIGTERM");
	}
}

function run(t, scenario, extra = []) {
	const { root, selection } = previewDeployFixture(t);
	const bin = join(root, "bin");
	const scratch = join(root, "tmp");
	const config = join(root, "kubeconfig");
	const state = join(root, "calls.json");
	mkdirSync(bin, { mode: 0o700 });
	mkdirSync(scratch, { mode: 0o700 });
	write(config, "synthetic configuration");
	write(join(root, "authority"), "synthetic authority");
	if (scenario === "credential-replaced")
		write(join(root, "installer-token"), "synthetic installer token");
	const tool = join(bin, "kubectl");
	writeFileSync(
		tool,
		"#!/bin/sh\nexec " +
			shell(process.execPath) +
			" " +
			shell(fileURLToPath(import.meta.url)) +
			' --fixture-kubectl "$@"\n',
	);
	chmodSync(tool, 0o700);
	const result = spawnSync(
		process.execPath,
		[
			entry,
			"preview-deploy",
			"--deployment-root",
			selection.deploymentRoot,
			...extra,
		],
		{
			env: {
				...process.env,
				...selection.env,
				AGENT_INFRA_KUBECONFIG: config,
				PATH: bin + ":" + process.env.PATH,
				TMPDIR: scratch,
				PREVIEW_SCENARIO: scenario,
				PREVIEW_ROOT: selection.deploymentRoot,
				PREVIEW_STATE: state,
				KUBE_CONTEXT: "untrusted-context",
				HTTPS_PROXY: "https://ignored.fixture.invalid",
			},
			encoding: "utf8",
			timeout: 120_000,
		},
	);
	assert.equal(result.error, undefined);
	assert.equal(result.signal, null);
	assert.equal(result.stdout, "");
	assert.ok(!result.stderr.includes(secret));
	assert.deepEqual(readdirSync(scratch), []);
	const calls = existsSync(state)
		? JSON.parse(readFileSync(state, "utf8"))
		: empty();
	assert.ok(
		!calls.trace.includes("unexpected-command"),
		calls.trace.join("\n"),
	);
	return { ...result, ...calls };
}

if (process.argv[2] === "--fixture-kubectl") {
	process.argv.splice(2, 1);
	await kubectl();
} else {
	test("p1 preview-deploy installs the approved platform objects before final grants", (t) => {
		const result = run(t, "normal");
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.deepEqual(result.trace.slice(0, 10), [
			...admitted,
			"namespace",
			"creator",
			"clusterIP",
			"nodePort",
			"receipt",
		]);
		assert.deepEqual(result.trace.slice(-2), ["roles", "binding"]);
		assert.deepEqual(
			result.applied.slice(1).map((items) => items.map(({ kind }) => kind)),
			[["ClusterRole", "ClusterRole"], ["ClusterRoleBinding"]],
		);
		assert.deepEqual(
			result.stored.map(([kind]) => kind).sort(),
			[...kindNames].sort(),
		);
		for (const kind of kindNames) {
			const action = "create:" + kind;
			assert.equal(result.trace.filter((step) => step === action).length, 1);
			const index = result.trace.indexOf(action);
			assert.equal(result.trace[index - 1], "get:" + kind);
			assert.equal(result.trace[index + 1], "get:" + kind);
		}
	});

	for (const [scenario, errorCode, trace] of [
		["wrong-live-uid", "RUNNER_INSTALL_CLUSTER_UNVERIFIED", ["config", "uid"]],
		["anonymous", "RUNNER_INSTALL_IDENTITY_UNVERIFIED", initial],
		["unauthenticated", "RUNNER_INSTALL_IDENTITY_UNVERIFIED", initial],
		["ca-replaced", "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID", admitted],
		["config-replaced", "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID", admitted],
		["credential-replaced", "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID", admitted],
		["values-replaced", "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID", admitted],
		["admission-failed", "RUNNER_PREVIEW_DEPLOY_ADMISSION_FAILED", admitted],
		["failed-platform", "RUNNER_PREVIEW_DEPLOY_PLATFORM_FAILED"],
		["unknown-platform", "RUNNER_PREVIEW_DEPLOY_PLATFORM_FAILED"],
		["cancel-platform", "RUNNER_INSTALL_INTERRUPTED"],
		["capacity-drift", "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID"],
	]) {
		test("p1 preview-deploy stops on " + scenario, (t) => {
			const result = run(t, scenario);
			assert.equal(result.status, 1, result.stderr);
			assert.equal(result.stderr, errorCode + "\n");
			if (trace) {
				assert.deepEqual(result.trace, trace);
				assert.deepEqual(result.stored, []);
			} else {
				const attempts = result.trace.filter((step) =>
					step.startsWith("create:"),
				);
				assert.equal(attempts.length, 1);
				assert.equal(result.trace.at(-1), attempts[0]);
				assert.equal(result.stored.length, 1);
			}
			assert.ok(!result.trace.includes("roles"));
			assert.ok(!result.trace.includes("binding"));
		});
	}

	test("p1 preview-deploy rejects a second root and an unrecognized flag before connecting", (t) => {
		for (const flags of [["--deployment-root=."], ["--request-timeout=5s"]]) {
			const result = run(t, "normal", flags);
			assert.equal(result.status, 1);
			assert.equal(result.stderr, "RUNNER_INSTALL_ARGUMENTS_INVALID\n");
			assert.deepEqual(result.trace, []);
		}
	});
}
