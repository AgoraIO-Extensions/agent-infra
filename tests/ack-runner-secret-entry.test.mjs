import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	acceptance,
	bound,
	file,
	logNamespace,
	privateText,
	record,
	repository,
	settings,
} from "./support/ack-runner-secret-installation-fixture.mjs";

const entry = fileURLToPath(
	new URL("../deploy/ack/runners/install.ts", import.meta.url),
);
const context = "fixture-selected";
const server = "https://api.fixture.invalid";
const metadata = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const table = "application/json;as=Table;g=meta.k8s.io;v=v1";
const secretPath = "/api/v1/namespaces/" + logNamespace + "/secrets";
const listPath = secretPath + "?includeObject=None";
const probePath =
	secretPath +
	"/" +
	record +
	"?dryRun=All&fieldManager=deploy-log-install-probe";
const prefix = [
	"view",
	"uid",
	"whoami",
	"uid",
	"uid",
	"endpoints",
	"cluster",
	"log-namespace",
	"log-admission",
	"log-denial",
	"open",
];
const inventory = [...prefix, "GET"];
const validated = [...inventory, "PATCH"];
const cleanup = ["log-withdraw-readiness", "log-withdraw-binding", "closed"];

function replace(path) {
	const backup = path + ".original";
	renameSync(path, backup);
	file(path, readFileSync(backup));
}

function startProxy(args, env, trace) {
	const [, flag, socket, upstream, paths, hosts, methods] = args;
	assert.equal(flag, "--unix-socket");
	assert.equal(upstream, "--append-server-path");
	assert.equal(hosts, "--accept-hosts=^localhost$");
	assert.equal(
		methods,
		"--reject-methods=^(CONNECT|DELETE|HEAD|OPTIONS|POST|PUT|TRACE)$",
	);
	const allows = new RegExp(paths.slice("--accept-paths=".length), "u");
	assert.ok(allows.test(secretPath));
	assert.ok(allows.test(secretPath + "/" + record));
	assert.ok(
		!allows.test("/api/v1/namespaces/agent-infra-helm-history/secrets"),
	);
	assert.ok(
		!allows.test(
			"/api/v1/namespaces/agent-infra-runners/secrets/arc-github-app",
		),
	);
	trace({ step: "open", socket });
	const proxy = createServer(async (request, response) => {
		try {
			const parts = [];
			for await (const part of request) parts.push(part);
			const body = Buffer.concat(parts).toString();
			assert.equal(request.headers.host, "localhost");
			const isGet = request.method === "GET";
			assert.deepEqual(
				[request.method, request.url, request.headers.accept],
				isGet ? ["GET", listPath, table] : ["PATCH", probePath, metadata],
			);
			if (isGet) assert.equal(body, "");
			else {
				assert.equal(
					request.headers["content-type"],
					"application/apply-patch+yaml",
				);
				assert.deepEqual(JSON.parse(body), {
					apiVersion: "v1",
					kind: "Secret",
					metadata: {
						name: record,
						namespace: logNamespace,
						annotations: {
							"agent-infra.agora.io/deploy-log-install-probe": "validated",
						},
					},
				});
			}
			trace({ step: request.method });
			if (env.SCENARIO === "origin-drift" && isGet) replace(env.ORIGIN);
			if (env.SCENARIO === "nested-git-drift" && !isGet) mkdirSync(env.NESTED);
			if (env.SCENARIO === "proxy-cancel" && !isGet) {
				assert.ok(process.ppid > 1);
				process.kill(process.ppid, "SIGTERM");
				return;
			}
			const payload = isGet
				? {
						apiVersion: "meta.k8s.io/v1",
						kind: "Table",
						metadata: {},
						columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({
							name,
						})),
						rows: [
							{
								cells: [record, "Opaque", 1, "1m"],
								...(env.SCENARIO === "embedded-object" && {
									object: { data: { private: privateText } },
								}),
							},
						],
					}
				: {
						apiVersion: "meta.k8s.io/v1",
						kind: "PartialObjectMetadata",
						metadata: { name: record, namespace: logNamespace },
						...(env.SCENARIO === "full-object" && {
							data: { private: privateText },
						}),
					};
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(payload));
		} catch (error) {
			trace({ step: "fixture-failure" });
			response.writeHead(500);
			response.end(String(error));
		}
	});
	proxy.listen(socket);
	process.on("SIGTERM", () => {
		proxy.closeAllConnections();
		proxy.close(() => {
			trace({ step: "closed", socket });
		});
	});
}

async function kubectl() {
	const env = process.env;
	const argv = process.argv.slice(3);
	const trace = (row) => appendFileSync(env.TRACE, JSON.stringify(row) + "\n");
	const traceStep = (step) => {
		trace({ step });
		if (
			env.SCENARIO === `early-origin-${step}` &&
			!existsSync(env.ORIGIN + ".original")
		)
			replace(env.ORIGIN);
	};
	try {
		assert.deepEqual(argv.slice(0, 3), [
			"--kubeconfig",
			env.CONFIG,
			"--request-timeout=30s",
		]);
		assert.deepEqual(
			argv.filter((arg) => arg.startsWith("--request-timeout")),
			["--request-timeout=30s"],
		);
		assert.equal(env.KUBECTL_KUBERC, "false");
		assert.equal(env.KUBE_CONTEXT, undefined);
		assert.equal(env.KUBECONFIG, undefined);
		assert.equal(env.HTTPS_PROXY, undefined);
		if (argv[3] === "config") {
			assert.deepEqual(argv.slice(3), [
				"config",
				"view",
				"--minify",
				"-o",
				"json",
			]);
			traceStep("view");
			process.stdout.write(
				JSON.stringify({
					apiVersion: "v1",
					kind: "Config",
					"current-context": context,
					contexts: [
						{
							name: context,
							context: { cluster: "selected", user: "installer" },
						},
					],
					clusters: [
						{
							name: "selected",
							cluster: { server, "certificate-authority": "authority" },
						},
					],
					users: [{ name: "installer", user: {} }],
				}),
			);
			return;
		}
		assert.deepEqual(argv.slice(3, 7), [
			"--context",
			context,
			"--server",
			server,
		]);
		const args = argv.slice(7);
		if (args[0] === "proxy") return startProxy(args, env, trace);
		if (args[0] === "auth") {
			assert.deepEqual(args, ["auth", "whoami", "-o", "json"]);
			traceStep("whoami");
			process.stdout.write(
				JSON.stringify({
					apiVersion: "authentication.k8s.io/v1",
					kind: "SelfSubjectReview",
					status: {
						userInfo: {
							username:
								env.SCENARIO === "anonymous"
									? "system:anonymous"
									: "fixture-installer",
						},
					},
				}),
			);
			return;
		}
		const fixture = JSON.parse(env.FIXTURE_SETTINGS);
		const probe = bound(
			null,
			{
				existing: true,
				wrongUid: env.SCENARIO === "wrong-cluster",
				wrongReceipt:
					env.SCENARIO === "unknown-write" ? "app-secret" : undefined,
			},
			fixture,
		);
		const result = await probe.io.kubectl(
			[argv[2], ...args],
			args.includes("-f") ? readFileSync(0, "utf8") : undefined,
		);
		const [step] = probe.trace;
		assert.equal(probe.trace.length, 1);
		if (step === "app-secret")
			assert.deepEqual(probe.writes.get(step), {
				github_app_id: "23",
				github_app_installation_id: "41",
				github_app_private_key: privateText + "-app\n",
			});
		if (step === "deployer-secret")
			assert.deepEqual(probe.writes.get(step), {
				"helm-repository": repository,
				"helm-deploy-key": privateText + "-deployer\n",
				"known-hosts": "deployment.fixture.invalid " + privateText + "\n",
				...(env.SCENARIO !== "no-optional" && env.SCENARIO !== "empty-optional"
					? { "acceptance.json": acceptance }
					: {}),
			});
		traceStep(step);
		if (step === "app-secret" && env.SCENARIO === "credentials-drift")
			replace(fixture.input.githubAppKey);
		if (step === "log-access" && env.SCENARIO === "ca-drift") replace(env.CA);
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		process.exitCode = result.status;
	} catch (error) {
		trace({ step: "fixture-failure" });
		process.stderr.write(String(error));
		process.exitCode = 31;
	}
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function run(t, scenario) {
	const selected = settings(t, "agent-infra");
	const { dir, input } = selected;
	const config = file(join(dir, "config"), "synthetic");
	const ca = file(join(dir, "authority"), "synthetic");
	const trace = file(join(dir, "trace"), "");
	const bin = join(dir, "bin");
	const scratch = mkdtempSync(join(tmpdir(), "r-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	mkdirSync(bin, { mode: 0o700 });
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], {
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			stdio: "ignore",
		});
	git("init", "-q");
	git(
		"config",
		"remote.origin.url",
		scenario === "wrong-origin" ? "file:///synthetic-unauthorized" : repository,
	);
	file(
		join(bin, "kubectl"),
		"#!/bin/sh\nexec " +
			quote(process.execPath) +
			" " +
			quote(fileURLToPath(import.meta.url)) +
			' --fixture-kubectl "$@"\n',
		0o700,
	);
	const result = spawnSync(
		process.execPath,
		[entry, "secrets", "--deployment-root", input.deploymentRoot],
		{
			env: {
				PATH: bin + ":" + process.env.PATH,
				HOME: dir,
				TMPDIR: scratch,
				KUBE_CONTEXT: "untrusted",
				KUBECONFIG: "/synthetic-decoy",
				HTTPS_PROXY: "https://ignored.fixture.invalid",
				CONFIG: config,
				CA: ca,
				TRACE: trace,
				SCENARIO: scenario,
				ORIGIN: join(dir, ".git/config"),
				NESTED: join(input.deploymentRoot, ".git"),
				FIXTURE_SETTINGS: JSON.stringify(selected),
				AGENT_INFRA_KUBECONFIG: config,
				ARC_GITHUB_APP_JSON: input.githubAppJson,
				ARC_GITHUB_APP_KEY: input.githubAppKey,
				DEPLOYER_DEPLOY_KEY: input.deployerKey,
				DEPLOYER_KNOWN_HOSTS: input.knownHosts,
				...(scenario !== "no-optional"
					? {
							DEPLOYER_ACCEPTANCE_JSON:
								scenario === "empty-optional" ? "" : input.acceptanceJson,
						}
					: {}),
			},
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/SYNTHETIC_PRIVATE|fixture\.invalid|runner-secret-install-/u,
	);
	const events = readFileSync(trace, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((row) => JSON.parse(row));
	const steps = events.map(({ step }) => step);
	assert.ok(!steps.includes("fixture-failure"));
	assert.equal(
		steps.filter((step) => step === "open").length,
		steps.filter((step) => step === "closed").length,
	);
	for (const { socket } of events.filter(({ step }) => step === "open"))
		assert.ok(!existsSync(socket));
	return { ...result, steps };
}

if (process.argv[2] === "--fixture-kubectl") {
	await kubectl();
} else {
	for (const scenario of ["normal", "no-optional", "empty-optional"]) {
		test(
			"secrets installs only the two configured objects after metadata validation " +
				scenario,
			(t) => {
				const result = run(t, scenario);
				assert.deepEqual(
					[result.status, result.stdout, result.stderr],
					[0, "", ""],
				);
				assert.deepEqual(result.steps, [
					...validated,
					"log-access",
					"log-ready",
					"app-secret",
					"deployer-secret",
					"closed",
				]);
			},
		);
	}
	for (const [scenario, error, steps] of [
		["wrong-origin", "RUNNER_INSTALL_REPOSITORY_INVALID", []],
		["wrong-cluster", "RUNNER_INSTALL_CLUSTER_UNVERIFIED", ["view", "uid"]],
		[
			"anonymous",
			"RUNNER_INSTALL_IDENTITY_UNVERIFIED",
			["view", "uid", "whoami"],
		],
		["early-origin-view", "RUNNER_INSTALL_SOURCE_CHANGED", ["view"]],
		["early-origin-uid", "RUNNER_INSTALL_SOURCE_CHANGED", ["view", "uid"]],
		[
			"early-origin-whoami",
			"RUNNER_INSTALL_SOURCE_CHANGED",
			["view", "uid", "whoami"],
		],
		[
			"embedded-object",
			"RUNNER_SECRET_LOG_PREPARE_FAILED",
			[...inventory, ...cleanup],
		],
		[
			"full-object",
			"RUNNER_SECRET_LOG_PREPARE_FAILED",
			[...validated, ...cleanup],
		],
		[
			"origin-drift",
			"RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
			[...inventory, "closed"],
		],
		[
			"nested-git-drift",
			"RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
			[...validated, "closed"],
		],
		[
			"ca-drift",
			"RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
			[...validated, "log-access", "closed"],
		],
		[
			"credentials-drift",
			"RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
			[...validated, "log-access", "log-ready", "app-secret", "closed"],
		],
		[
			"unknown-write",
			"RUNNER_SECRET_APP_APPLY_FAILED",
			[...validated, "log-access", "log-ready", "app-secret", "closed"],
		],
		["proxy-cancel", "RUNNER_INSTALL_INTERRUPTED", [...validated, "closed"]],
	]) {
		test("secrets stops without replay on " + scenario, (t) => {
			const result = run(t, scenario);
			assert.deepEqual(
				[result.status, result.stdout, result.stderr.trim(), result.steps],
				[1, "", error, steps],
			);
		});
	}
}
