import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import {
	client,
	fixture,
	history,
	namespace,
	ok,
	options,
	settings,
	workspace,
	write,
} from "./support/ack-runner-production-entry-fixture.mjs";

const entry = new URL("../deploy/ack/runners/install.ts", import.meta.url);
const server = "https://production-fixture.invalid";
const context = "verified-installer";
const helm = (() => {
	try {
		return execFileSync("/bin/sh", ["-c", "command -v helm"], options).trim();
	} catch {
		return undefined;
	}
})();

const tool = `#!${process.execPath}\n${String.raw`
const { readFileSync } = require("node:fs");
const { createConnection } = require("node:net");
const socket = createConnection(process.env.FIXTURE_SOCKET);
const invocation = {
	tool: process.argv[1].split("/").at(-1),
	args: process.argv.slice(2), body: readFileSync(0, "utf8"),
	driver: process.env.HELM_DRIVER,
};
socket.on("connect", () => socket.write(JSON.stringify(invocation) + "\n"));
let output = "";
socket.setEncoding("utf8");
socket.on("data", chunk => { output += chunk; });
socket.on("end", () => {
	const result = JSON.parse(output);
	if (result.unknown) process.kill(process.pid, "SIGKILL");
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.status;
});
`}`;

function replace(path) {
	const next = path + ".replacement";
	write(next, readFileSync(path, "utf8"));
	renameSync(next, path);
}

async function run(t, action, laneHistory, mode, override) {
	const input = settings(t, laneHistory ?? namespace);
	const { directory, selection } = input;
	if (!laneHistory) {
		delete input.lane.helmHistoryNamespace;
		write(input.lanePath, input.lane);
	}
	if (override) input.historyNamespace = override;
	const scratch = join(directory, "scratch");
	mkdirSync(scratch, { mode: 0o700 });
	const shortDirectory = mkdtempSync("/tmp/runner-entry-");
	const socket = join(shortDirectory, "transport.sock");
	const bin = join(directory, "bin");
	for (const command of ["helm", "kubectl"]) {
		const path = join(bin, command);
		write(path, tool);
		chmodSync(path, 0o700);
	}
	const ca = join(directory, "ca");
	write(ca, "synthetic-ca");
	const target = client(input, action, mode);
	const events = [];
	const afterGrant = [];
	const protocolErrors = [];
	let boundHelm;
	async function respond({ tool, args, body, driver }) {
		if (tool === "helm" && args[0] === "template") {
			assert.equal(args[1], namespace);
			assert.equal(driver, "secret");
			assert.ok(args[2].startsWith(scratch + "/"));
			assert.notEqual(args[2], input.chart);
			events.push("native-template");
			return ok(
				execFileSync(helm, args, {
					...options,
					input: body,
					stdio: ["pipe", "pipe", "pipe"],
				}),
			);
		}
		assert.deepEqual(args.splice(0, 2), ["--kubeconfig", selection.kubeconfig]);
		if (tool === "helm") {
			assert.notEqual(action, "production-workloads");
			assert.equal(driver, "secret");
			assert.deepEqual(args.splice(0, 4), [
				"--kube-context",
				context,
				"--kube-apiserver",
				server,
			]);
			events.push("helm");
			boundHelm ??= target.io.bindHelm(
				Object.freeze(
					action === "production-caches"
						? { action, historyNamespace: input.historyNamespace }
						: {
								action,
								deploymentRoot: selection.deploymentRoot,
								selectedChart: () => args[2],
							},
				),
			);
			return boundHelm(args, { HELM_DRIVER: driver }, body || undefined);
		}
		assert.equal(tool, "kubectl");
		const cacheProbe =
			action === "production-caches" && args.includes("--dry-run=server");
		assert.equal(
			args.shift(),
			cacheProbe ? "--request-timeout=10s" : "--request-timeout=30s",
		);
		if (args[0] === "config") {
			events.push("config");
			assert.deepEqual(args, ["config", "view", "--minify", "-o", "json"]);
			if (mode === "view-lane") replace(input.lanePath);
			return ok({
				apiVersion: "v1",
				kind: "Config",
				"current-context": context,
				contexts: [
					{ name: context, context: { cluster: "test", user: "fixture" } },
				],
				clusters: [
					{ name: "test", cluster: { server, "certificate-authority": "ca" } },
				],
				users: [{ name: "fixture", user: {} }],
			});
		}
		assert.deepEqual(args.splice(0, 4), [
			"--context",
			context,
			"--server",
			server,
		]);
		if (args[0] === "auth") {
			events.push("auth");
			assert.deepEqual(args, ["auth", "whoami", "-o", "json"]);
			if (mode === "auth-lane") replace(input.lanePath);
			return ok({
				kind: "SelfSubjectReview",
				apiVersion: "authentication.k8s.io/v1",
				status: {
					userInfo: {
						username:
							mode === "bad-identity" ? "system:anonymous" : "installer",
					},
				},
			});
		}
		events.push("kubectl");
		if (mode === "uid-lane" && events.length === 2) replace(input.lanePath);
		if (mode === "bad-uid" && events.length === 2)
			return ok("another-cluster\n");
		if (mode === "before-policy" && events.length === 4)
			replace(input.valuesPath);
		if (target.writes.includes("grant")) {
			afterGrant.push({
				args: [...args],
				preconditions:
					args[0] === "delete" ? JSON.parse(body).preconditions : undefined,
			});
		}
		const writes = target.writes.length;
		let result;
		try {
			result = await target.io.kubectl(args, body || undefined);
		} catch (error) {
			if (mode === "unknown" && error.message === fixture)
				return { unknown: true };
			throw error;
		}
		if (target.writes.length > writes && target.writes.at(-1) === "grant") {
			if (mode === "lost-target") replace(ca);
			if (mode === "granted-config") replace(selection.kubeconfig);
			if (mode === "granted-lane") replace(input.lanePath);
			if (
				mode === "different-uid" ||
				mode === "different-version" ||
				mode === "incomplete-different-uid" ||
				mode === "incomplete-different-version"
			) {
				assert.equal(result.status, 0);
				const response = JSON.parse(result.stdout);
				const receipt = response.metadata;
				assert.equal(receipt.uid, "object-uid");
				assert.equal(receipt.resourceVersion, "42");
				replace(
					join(
						selection.deploymentRoot,
						".secrets/prod/material/installation.json",
					),
				);
				const live = target.fresh().metadata;
				if (mode.endsWith("-uid")) live.uid = "different-grant-uid";
				live.resourceVersion = "43";
				assert.deepEqual(live.annotations, receipt.annotations);
				if (mode.startsWith("incomplete-")) {
					if (mode.endsWith("-uid")) delete receipt.resourceVersion;
					else delete receipt.uid;
					result = { ...result, stdout: JSON.stringify(response) };
				}
			}
			if (mode === "replaced-grant") {
				const binding = target.fresh();
				binding.metadata.uid = "different-grant-uid";
				binding.metadata.annotations = {};
				return { status: 1, stdout: "", stderr: "" };
			}
		}
		return result;
	}
	const listener = createServer((connection) => {
		let request = "";
		connection.setEncoding("utf8");
		connection.on("data", (chunk) => {
			request += chunk;
			if (!request.endsWith("\n")) return;
			respond(JSON.parse(request))
				.catch((error) => {
					protocolErrors.push(error);
					return {
						status: 93,
						stdout: "",
						stderr: "private-fixture-protocol-error",
					};
				})
				.then((reply) => connection.end(JSON.stringify(reply)));
		});
	});
	listener.listen(socket);
	await once(listener, "listening");
	t.after(async () => {
		await new Promise((resolve) => listener.close(resolve));
		rmSync(shortDirectory, { recursive: true, force: true });
	});
	const child = spawn(
		process.execPath,
		[entry.pathname, action, "--deployment-root", selection.deploymentRoot],
		{
			cwd: workspace,
			env: {
				...selection.env,
				HOME: directory,
				TMPDIR: scratch,
				PATH: bin + ":/usr/bin:/bin",
				FIXTURE_SOCKET: socket,
				AGENT_INFRA_KUBECONFIG: selection.kubeconfig,
				KUBECTL_KUBERC: "false",
				...(override && { AGENT_INFRA_HELM_HISTORY_NAMESPACE: override }),
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const [status, signal] = await once(child, "close");
	assert.deepEqual(protocolErrors, []);
	assert.equal(signal, null);
	assert.equal(stdout, "");
	assert.doesNotMatch(
		stderr,
		/production-fixture\.invalid|synthetic-|private-fixture|production-install-fixture-/u,
	);
	assert.deepEqual(readdirSync(scratch), []);
	return {
		status,
		stderr,
		events,
		writes: target.writes,
		binding: target.fresh(),
		afterGrant,
	};
}

const writes = {
	"production-caches": [
		"ConfigMap",
		"ValidatingAdmissionPolicy",
		"ValidatingAdmissionPolicyBinding",
		"ClusterRole",
		"grant",
	],
	"production-workloads": ["policies", "Role", "grant"],
	"production-secrets": [
		"ValidatingAdmissionPolicy",
		"ValidatingAdmissionPolicyBinding",
		"Role",
		"grant",
	],
};
const helmCalls = {
	"production-caches": 6,
	"production-workloads": 0,
	"production-secrets": 11,
};
const failure = {
	"production-caches": "RUNNER_CACHE_KUBECTL_FAILED",
	"production-workloads": "RUNNER_WORKLOAD_KUBECTL_FAILED",
	"production-secrets": "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
};

for (const [action, label, lane, override] of [
	["production-caches", "default", undefined],
	["production-caches", "dedicated history", history],
	["production-caches", "dedicated override", namespace, history],
	["production-caches", "same namespace override", history, namespace],
	["production-workloads", "dedicated history", history],
	["production-secrets", "dedicated history", history],
]) {
	test(`${action} ${label} uses the selected installer target`, {
		skip: !helm,
	}, async (t) => {
		const result = await run(t, action, lane, undefined, override);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.deepEqual(result.events.slice(0, 3), ["config", "kubectl", "auth"]);
		assert.equal(
			result.events.filter((event) => event === "helm").length,
			helmCalls[action],
		);
		assert.deepEqual(result.writes, writes[action]);
	});
}

for (const action of Object.keys(writes)) {
	for (const [mode, code, eventCount] of [
		["view-lane", "RUNNER_INSTALL_SOURCE_CHANGED", 1],
		["uid-lane", "RUNNER_INSTALL_SOURCE_CHANGED", 2],
		["bad-uid", "RUNNER_INSTALL_CLUSTER_UNVERIFIED", 2],
		["auth-lane", "RUNNER_INSTALL_SOURCE_CHANGED", 3],
		["bad-identity", "RUNNER_INSTALL_IDENTITY_UNVERIFIED", 3],
		["before-policy", "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED", 4],
		["after-grant-drift", "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED"],
		["granted-lane", "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED"],
		["granted-config", "RUNNER_PRODUCTION_INSTALLATION_TARGET_CHANGED"],
		["lost-target", failure[action]],
		["unknown", failure[action]],
		["replaced-grant", failure[action]],
	]) {
		test(`${action} ${mode} preserves the original refusal`, {
			skip: !helm,
		}, async (t) => {
			const result = await run(t, action, history, mode);
			assert.equal(result.status, 1, result.stderr);
			assert.equal(result.stderr, code + "\n");
			if (eventCount !== undefined) {
				assert.deepEqual(
					result.events,
					["config", "kubectl", "auth", "kubectl"].slice(0, eventCount),
				);
				assert.deepEqual(result.writes, []);
				return;
			}
			const withdraw = [
				"after-grant-drift",
				"granted-lane",
				"unknown",
			].includes(mode);
			assert.deepEqual(result.writes, [
				...writes[action],
				...(withdraw ? ["retract"] : []),
			]);
			assert.equal(result.binding === undefined, withdraw);
			assert.deepEqual(
				result.afterGrant
					.filter(({ args }) => args[0] === "delete")
					.map(({ preconditions }) => preconditions),
				withdraw ? [{ uid: "object-uid", resourceVersion: "42" }] : [],
			);
		});
	}
	for (const mode of [
		"different-uid",
		"different-version",
		"incomplete-different-uid",
		"incomplete-different-version",
	]) {
		test(`${action} refuses to delete the later ${mode.endsWith("-uid") ? "grant UID" : "grant version"} after ${mode.startsWith("incomplete-") ? "an incomplete" : "a full"} receipt`, {
			skip: !helm,
		}, async (t) => {
			const result = await run(t, action, history, mode);
			assert.equal(result.status, 1);
			assert.equal(
				result.stderr,
				"RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED\n",
			);
			assert.deepEqual(result.writes, writes[action]);
			assert.deepEqual(
				result.afterGrant.map(({ args }) => args),
				[
					action === "production-caches"
						? [
								"get",
								"ClusterRoleBinding",
								"agent-infra-production-release-caches",
								"--ignore-not-found",
								"-o",
								"json",
							]
						: [
								"-n",
								namespace,
								"get",
								"rolebinding",
								action === "production-workloads"
									? "production-deployer-release-workloads"
									: "agent-infra-production-release-secrets",
								"--ignore-not-found",
								"-o",
								"json",
							],
				],
			);
			assert.equal(
				result.binding.metadata.uid,
				mode.endsWith("-uid") ? "different-grant-uid" : "object-uid",
			);
			assert.equal(result.binding.metadata.resourceVersion, "43");
		});
	}
}
