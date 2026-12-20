import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installProductionImageCacheAccess } from "../deploy/ack/runners/install-production-caches.ts";
import { installProductionReleaseSecrets } from "../deploy/ack/runners/install-production-release-secrets.ts";
import {
	installCiRunners,
	installRunnerScaleSets,
} from "../deploy/ack/runners/install-scale-sets.ts";
import { installationHelm } from "../deploy/ack/runners/installation-helm.ts";
import { scaleSetOciDigest } from "../deploy/ack/runners/scale-set-contract.ts";

test("cache adapter rejects Helm status without dispatching a process", async () => {
	const helm = installationHelm(
		{ action: "production-caches", historyNamespace: "agent-infra" },
		{
			signal: new AbortController().signal,
			requireUnchanged() {},
			runHelm: () => assert.fail("unexpected command"),
		},
	);
	await assert.rejects(
		helm(["status", "agent-infra"], { HELM_DRIVER: "secret" }),
		{
			message: "RUNNER_INSTALL_HELM_COMMAND_INVALID",
		},
	);
});

const release = "agent-infra";
const dedicated = "agent-infra-helm-history";
const runners = "agent-infra-runners";
const chartRepository = "oci://registry.fixture.invalid/approved/charts";
const scale = chartRepository + "/gha-runner-scale-set@" + scaleSetOciDigest;
const controller =
	chartRepository +
	"/gha-runner-scale-set-controller@sha256:c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae";
const driver = { HELM_DRIVER: "secret" };
const readyFlags = [
	"--atomic",
	"--wait",
	"--timeout",
	"5m",
	"--history-max",
	"5",
];
const privateValue = "synthetic-private-helm-material";
const generated = JSON.stringify({ fixture: privateValue });
const ok = (stdout = "") => ({
	status: 0,
	stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
	stderr: "",
});
const failed = { status: 1, stdout: privateValue, stderr: privateValue };
const invalid = { message: "RUNNER_INSTALL_HELM_COMMAND_INVALID" };

function directory(t, prefix = "helm-install-test-") {
	const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

function bind(selection, runHelm = async () => ok(), overrides = {}) {
	const calls = [];
	const abort = new AbortController();
	const helm = installationHelm(selection, {
		signal: abort.signal,
		requireUnchanged() {},
		...overrides,
		async runHelm(args, input, requireUnchanged) {
			calls.push([args, input]);
			return runHelm(args, input, requireUnchanged);
		},
	});
	return { helm, calls, abort };
}

for (const historyNamespace of [release, dedicated]) {
	test(
		"real cache step sends history and the selected manifest only to " +
			historyNamespace,
		async (t) => {
			const chart = directory(t);
			writeFileSync(
				join(chart, "values.schema.json"),
				JSON.stringify({
					properties: { workloadNamespace: { type: "string" } },
				}),
			);
			const lane = {
				release,
				namespace: release,
				helmHistoryNamespace: historyNamespace,
				cluster: { kubeSystemUid: "fixture-cluster" },
			};
			const { helm, calls } = bind(
				{ action: "production-caches", historyNamespace },
				async (args) =>
					args.includes("history")
						? ok([{ status: "deployed", revision: 5 }])
						: failed,
			);
			await assert.rejects(
				installProductionImageCacheAccess(lane, {
					helm,
					async prepare() {
						return {
							installer: { chart, requireUnchanged() {} },
							workload: {},
						};
					},
					async kubectl(args) {
						assert.equal(args[0], "get");
						return ok(
							args[2] === dedicated
								? "production-helm-history"
								: args[2] === "kube-system"
									? "fixture-cluster"
									: "fixture-namespace",
						);
					},
				}),
				{ message: "RUNNER_CACHE_HELM_FAILED" },
			);
			assert.deepEqual(calls, [
				[
					[
						"-n",
						historyNamespace,
						"history",
						release,
						"--max",
						"256",
						"-o",
						"json",
					],
					undefined,
				],
				[
					[
						"-n",
						historyNamespace,
						"get",
						"manifest",
						release,
						"--revision",
						"5",
					],
					undefined,
				],
			]);
		},
	);
}

function secretPaths(t) {
	const app = directory(t);
	const chart = join(app, "selected-chart");
	mkdirSync(chart);
	writeFileSync(
		join(chart, "values.schema.json"),
		JSON.stringify({ properties: { workloadNamespace: { type: "string" } } }),
	);
	const layers = ["values-prod.yaml", "values-generic-chart-prod.yaml"].map(
		(file) => join(app, file),
	);
	for (const path of layers) writeFileSync(path, "{}\n");
	const selection = {
		action: "production-secrets",
		deploymentRoot: app,
		selectedChart: () => chart,
	};
	const template = [
		"template",
		release,
		chart,
		"-n",
		dedicated,
		"--kube-version",
		"v1.33.4",
		"-f",
		layers[0],
		"-f",
		layers[1],
		"-f",
		"-",
		"--set-string",
		"workloadNamespace=" + release,
	];
	return { app, chart, selection, template };
}

test("real release Secret step forwards selected render stdin then the fixed release history reads", async (t) => {
	const { app, chart, selection, template } = secretPaths(t);
	const candidate = ["api", "worker", "operations"].map((part) => ({
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		immutable: true,
		metadata: {
			name: "agent-infra-" + part + "-configuration-0123456789",
			namespace: release,
			labels: {
				"app.kubernetes.io/component":
					part === "operations" ? part : "platform-" + part,
			},
		},
	}));
	const manifest = candidate
		.map((object) => JSON.stringify(object))
		.join("\n---\n");
	const { helm, calls } = bind(selection, async (args) => {
		if (args[0] === "template" || args[1] === "manifest") return ok(manifest);
		if (args[0] === "list")
			return ok([{ name: release, namespace: dedicated, revision: 5 }]);
		if (args[0] === "history") return ok([{ status: "deployed", revision: 5 }]);
		return failed;
	});
	await assert.rejects(
		installProductionReleaseSecrets(
			{
				release,
				namespace: release,
				cluster: { kubeSystemUid: "fixture-cluster" },
			},
			{
				helm,
				async prepare() {
					return {
						app,
						selection: { publishedPrefix: "published.fixture.invalid/app" },
						approvedManifest: { items: {} },
						registryRead: "fixture-registry",
						requireEnvironmentUnchanged() {},
						installer: {
							chart,
							requireUnchanged() {},
							async renderSelectedValues() {
								return { json: generated };
							},
						},
					};
				},
				async kubectl(args) {
					if (args[1] === "version")
						return ok({ serverVersion: { gitVersion: "v1.33.4" } });
					assert.equal(args[1], "get");
					const name = args[3];
					return ok({
						kind: "Namespace",
						metadata: {
							name,
							uid: name === "kube-system" ? "fixture-cluster" : "uid-" + name,
							labels: {
								"agent-infra.agora.io/role": "production-helm-history",
							},
						},
					});
				},
			},
		),
		{ message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED" },
	);
	assert.deepEqual(calls, [
		[template, generated],
		[
			[
				"list",
				"--all",
				"-n",
				dedicated,
				"--filter",
				"^agent-infra$",
				"-o",
				"json",
			],
			undefined,
		],
		[
			["history", release, "-n", dedicated, "--max", "5", "-o", "json"],
			undefined,
		],
		[
			["get", "manifest", release, "-n", dedicated, "--revision", "5"],
			undefined,
		],
		[
			[
				"get",
				"values",
				release,
				"-n",
				dedicated,
				"--revision",
				"5",
				"-o",
				"json",
			],
			undefined,
		],
	]);
});

test("release Secret adapter rejects alternate paths, flags, environments and wrongly shaped stdin", async (t) => {
	const { selection, template } = secretPaths(t);
	const { helm, calls } = bind(selection);
	for (const [args, options, input] of [
		[
			[...template, "--kube-apiserver", "https://other.invalid"],
			driver,
			generated,
		],
		[template.with(2, join(template[2], "not-selected")), driver, generated],
		[template.with(8, "/another/values.yaml"), driver, generated],
		[template.with(6, "malformed"), driver, generated],
		[template, { ...driver, KUBECONFIG: "/different" }, generated],
		[template, driver, undefined],
		[template, driver, "[]"],
		[["list", "-n", dedicated], driver, undefined],
		[
			[
				"get",
				"metadata",
				release,
				"-n",
				dedicated,
				"--revision",
				"5",
				"-o",
				"json",
			],
			driver,
			undefined,
		],
		[
			[
				"get",
				"values",
				release,
				"-n",
				dedicated,
				"--revision",
				"+5",
				"-o",
				"json",
			],
			driver,
			undefined,
		],
		[
			["get", "manifest", "other-release", "-n", dedicated, "--revision", "5"],
			driver,
			undefined,
		],
		[
			["get", "manifest", release, "-n", release, "--revision", "5"],
			driver,
			undefined,
		],
	])
		await assert.rejects(helm(args, options, input), invalid);
	assert.deepEqual(calls, []);
});

const ci = { action: "ci-runners", chartRepository, ciValues: "{}\r\n" };
const full = {
	...ci,
	action: "apply",
	runnerValues: "# runners\n{}",
	controllerValues: "# controller\n{}",
	deployRunnerImage: "images.fixture.invalid/deploy@sha256:" + "1".repeat(64),
};

function arcPaths(t) {
	const path = mkdtempSync(join(tmpdir(), "agent-infra-runners-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	const destinations = {
		"scale-set": join(path, "scale-set"),
		controller: join(path, "controller"),
	};
	for (const target of Object.values(destinations))
		mkdirSync(target, { mode: 0o700 });
	return destinations;
}
const pull = (source, dir) => ["pull", source, "-d", dir];
const upgrade = (name, archive, namespace, flags = [], create = false) => [
	"upgrade",
	"--install",
	name,
	archive,
	"-n",
	namespace,
	...(create ? ["--create-namespace"] : []),
	"-f",
	"-",
	...flags,
	...readyFlags,
];
const scaleName = (name) => ["--set", "runnerScaleSetName=" + name];

test("full ARC accepts the selected archives, order, namespaces and unchanged stdin", async (t) => {
	const dirs = arcPaths(t);
	const { helm, calls } = bind(full, async (args) => {
		if (args[0] === "pull")
			writeFileSync(join(args[3], "picked.tgz"), "synthetic-archive");
		return ok();
	});
	await helm(pull(scale, dirs["scale-set"]));
	await helm(pull(controller, dirs.controller));
	const scaleFile = join(dirs["scale-set"], "picked.tgz");
	const controlFile = join(dirs.controller, "picked.tgz");
	await helm(
		upgrade("arc", controlFile, "arc-systems", [], true),
		full.controllerValues,
	);
	await helm(
		upgrade("agent-infra-deploy", scaleFile, runners, [
			...scaleName("agent-infra-deploy"),
			"--set-string",
			"template.spec.containers[0].image=" + full.deployRunnerImage,
		]),
		full.runnerValues,
	);
	await helm(
		upgrade(
			"agent-infra-mirror",
			scaleFile,
			runners,
			scaleName("agent-infra-mirror"),
		),
		full.runnerValues,
	);
	await helm(
		[
			"template",
			"ack-eci",
			scaleFile,
			"-n",
			runners,
			"-f",
			"-",
			"--show-only",
			"templates/autoscalingrunnerset.yaml",
		],
		full.ciValues,
	);
	await helm(upgrade("ack-eci", scaleFile, runners), full.ciValues);
	assert.deepEqual(
		calls.map(([args, input]) => [args.slice(0, 3), input]),
		[
			[["pull", scale, "-d"], undefined],
			[["pull", controller, "-d"], undefined],
			[["upgrade", "--install", "arc"], full.controllerValues],
			[["upgrade", "--install", "agent-infra-deploy"], full.runnerValues],
			[["upgrade", "--install", "agent-infra-mirror"], full.runnerValues],
			[["template", "ack-eci", scaleFile], full.ciValues],
			[["upgrade", "--install", "ack-eci"], full.ciValues],
		],
	);
});

test("CI ARC refuses full-action features, foreign directories, releases, payloads and duplicate timeout", async (t) => {
	const dirs = arcPaths(t);
	const foreign = directory(t);
	const { helm, calls } = bind(ci, async (args) => {
		writeFileSync(join(args[3], "chosen.tgz"), "synthetic-scale");
		return ok();
	});
	for (const args of [
		pull(controller, dirs.controller),
		pull(scale, foreign),
		pull(scale.replace("approved", "other"), dirs["scale-set"]),
		["pull", scale, "-d", dirs["scale-set"], "--insecure-skip-tls-verify"],
	])
		await assert.rejects(helm(args), invalid);
	await helm(pull(scale, dirs["scale-set"]));
	const path = join(dirs["scale-set"], "chosen.tgz");
	for (const [args, value] of [
		[upgrade("ack-eci", path, runners), ci.ciValues],
		[
			upgrade(
				"agent-infra-mirror",
				path,
				runners,
				scaleName("agent-infra-mirror"),
			),
			ci.ciValues,
		],
		[upgrade("ack-eci", path, "default"), ci.ciValues],
		[upgrade("ack-eci", join(foreign, "chosen.tgz"), runners), ci.ciValues],
		[upgrade("ack-eci", path, runners), undefined],
		[upgrade("ack-eci", path, runners), "{}"],
		[[...upgrade("ack-eci", path, runners), "--timeout", "20m"], ci.ciValues],
		[
			[...upgrade("ack-eci", path, runners), "--request-timeout=30s"],
			ci.ciValues,
		],
	])
		await assert.rejects(helm(args, value), invalid);
	assert.equal(calls.length, 1);
});

test("ARC archive identity cannot change between its selected OCI pull and use", async (t) => {
	const dirs = arcPaths(t);
	const path = join(dirs["scale-set"], "chosen.tgz");
	const { helm, calls } = bind(ci, async () => {
		writeFileSync(path, "first archive");
		return ok();
	});
	await helm(pull(scale, dirs["scale-set"]));
	writeFileSync(path, "replacement");
	await assert.rejects(helm(upgrade("ack-eci", path, runners), ci.ciValues), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	assert.equal(calls.length, 1);
});

test("ARC refuses an archive symlink on the selected pull destination", async (t) => {
	const dirs = arcPaths(t);
	const outside = join(directory(t), "alias.tgz");
	writeFileSync(outside, "unapproved bytes");
	const { helm, calls } = bind(ci, async () => {
		symlinkSync(outside, join(dirs["scale-set"], "chosen.tgz"));
		return ok();
	});
	await assert.rejects(helm(pull(scale, dirs["scale-set"])), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	assert.equal(calls.length, 1);
});

for (const selected of [ci, full]) {
	test(
		"real ARC " +
			selected.action +
			" reaches its pinned pull after cluster preparation",
		async () => {
			const { helm, calls } = bind(selected, async () => failed);
			const address = "192.0.2.11";
			const clusterManifest = JSON.stringify({
				apiVersion: "networking.k8s.io/v1",
				kind: "NetworkPolicy",
				metadata: { name: "runner-egress" },
				spec: { egress: [{ to: [{ ipBlock: { cidr: address + "/32" } }] }] },
			});
			const trace = [];
			const install =
				selected.action === "apply" ? installRunnerScaleSets : installCiRunners;
			await assert.rejects(
				install(
					{
						...selected,
						kubeSystemUid: "fixture-cluster",
						ciCacheManifest: "fixture",
						clusterManifest,
					},
					{
						helm,
						async kubectl(args, input) {
							const command = args.slice(1);
							if (command.includes("kube-system")) {
								trace.push("uid");
								return ok("fixture-cluster");
							}
							if (command.includes("endpointslices")) {
								trace.push("endpoints");
								return ok({
									apiVersion: "discovery.k8s.io/v1",
									kind: "EndpointSliceList",
									metadata: {},
									items: [
										{
											apiVersion: "discovery.k8s.io/v1",
											kind: "EndpointSlice",
											addressType: "IPv4",
											metadata: {
												name: "api",
												namespace: "default",
												labels: { "kubernetes.io/service-name": "kubernetes" },
											},
											endpoints: [{ addresses: [address] }],
										},
									],
								});
							}
							if (input === clusterManifest) {
								trace.push("cluster");
								return ok();
							}
							assert.equal(selected.action, "apply");
							if (command[0] === "get")
								return ok("agent-infra-deploy-logs/production-deployer");
							if (command.includes("--dry-run=server"))
								return {
									status: 1,
									stdout: "",
									stderr:
										"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
								};
							if (command[0] === "label") trace.push("log-ready");
							return ok();
						},
						async request() {
							return {
								status: 200,
								body: {
									apiVersion: "meta.k8s.io/v1",
									kind: "Table",
									columnDefinitions: ["Name", "Type", "Data", "Age"].map(
										(name) => ({ name }),
									),
									rows: [],
								},
							};
						},
					},
				),
				{ message: "RUNNER_ARC_CHART_PULL_FAILED" },
			);
			assert.deepEqual(
				trace,
				selected.action === "apply"
					? ["uid", "endpoints", "cluster", "log-ready"]
					: ["uid", "endpoints", "cluster"],
			);
			assert.equal(calls.length, 1);
			assert.deepEqual(calls[0][0].slice(0, 3), ["pull", scale, "-d"]);
			assert.match(
				calls[0][0][3],
				/\/agent-infra-runners-[A-Za-z0-9]+\/scale-set$/u,
			);
		},
	);
}

test("nonzero, unknown, cancellation and source drift suppress raw results and do not replay", async () => {
	const selection = { action: "production-caches", historyNamespace: release };
	const args = [
		"-n",
		release,
		"history",
		release,
		"--max",
		"256",
		"-o",
		"json",
	];
	const nonzero = bind(selection, async () => failed);
	assert.deepEqual(await nonzero.helm(args, driver), {
		status: 1,
		stdout: "",
		stderr: "",
	});
	await assert.rejects(nonzero.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	const unknown = bind(selection, async () => {
		throw new Error(privateValue);
	});
	await assert.rejects(unknown.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	await assert.rejects(unknown.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	const canceled = bind(selection, async () => {
		canceled.abort.abort(Error(privateValue));
		return ok(privateValue);
	});
	await assert.rejects(canceled.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_INTERRUPTED",
	});
	await assert.rejects(canceled.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_INTERRUPTED",
	});
	let sourceChanged = false;
	const drift = bind(
		selection,
		async () => {
			sourceChanged = true;
			return ok(privateValue);
		},
		{
			requireUnchanged() {
				if (sourceChanged) throw Error(privateValue);
			},
		},
	);
	await assert.rejects(drift.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	await assert.rejects(drift.helm(args, driver), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	for (const result of [nonzero, unknown, canceled, drift])
		assert.equal(result.calls.length, 1);
});

test("the process channel retains bound flags, secret driver, working directory and exact stdin", async (t) => {
	const { selection, template } = secretPaths(t);
	const cwd = directory(t, "bound-working-");
	const prefix = [
		"--kubeconfig",
		join(cwd, "selected.config"),
		"--kube-context",
		"synthetic",
		"--kube-apiserver",
		"https://selected.invalid",
	];
	const source =
		'let input = ""; for await (const chunk of process.stdin) input += chunk;' +
		"process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1), driver: process.env.HELM_DRIVER, input }));";
	const { helm } = bind(
		selection,
		(args, input) =>
			new Promise((resolve, reject) => {
				const child = execFile(
					process.execPath,
					["--input-type=module", "-e", source, "--", ...prefix, ...args],
					{ cwd, env: { HELM_DRIVER: "secret" } },
					(error, stdout, stderr) =>
						error ? reject(error) : resolve({ status: 0, stdout, stderr }),
				);
				child.stdin.end(input);
			}),
	);
	assert.deepEqual(
		JSON.parse((await helm(template, driver, generated)).stdout),
		{
			cwd,
			args: [...prefix, ...template],
			driver: "secret",
			input: generated,
		},
	);
});

test("staged chart substitution in the process handoff is rejected before spawning", async (t) => {
	const { chart, selection, template } = secretPaths(t);
	let current = chart;
	const foreign = directory(t);
	let spawns = 0;
	const { helm } = bind(
		{ ...selection, selectedChart: () => current },
		async (_args, _stdin, verify) => {
			current = foreign;
			verify();
			spawns++;
			return ok();
		},
	);
	await assert.rejects(helm(template, driver, generated), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	await assert.rejects(helm(template, driver, generated), {
		message: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
	});
	assert.equal(spawns, 0);
});
