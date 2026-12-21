import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	historyInstallClient,
	protectedSource,
} from "../deploy/ack/runners/history-install-client.ts";
import { installProductionImageCacheAccess } from "../deploy/ack/runners/install-production-caches.ts";
import { installCiRunners } from "../deploy/ack/runners/install-scale-sets.ts";
import {
	accessObjects,
	cacheContract,
} from "../deploy/ack/runners/production-cache-access.ts";
import {
	scaleSetOciDigest,
	scaleSetOptions,
} from "../deploy/ack/runners/scale-set-contract.ts";

const context = "fixture-selected";
const server = "https://api.fixture.invalid";
const history = "agent-infra-helm-history";
const production = "agent-infra";
const cache = { action: "production-caches", historyNamespace: history };
const historyOwner =
	'go-template={{index .metadata.labels "agent-infra.agora.io/role"}}';
const cacheImage = `registry.fixture.invalid/cache@sha256:${"1".repeat(64)}`;
const manifest = [
	"-n",
	history,
	"get",
	"manifest",
	production,
	"--revision",
	"2",
];
const driver = { HELM_DRIVER: "secret" };
const digest = (input) => createHash("sha256").update(input).digest("hex");
const cacheName = `agent-infra-cache-${digest(cacheImage).slice(0, 20)}`;
const cacheManifest = {
	apiVersion: "eci.alibabacloud.com/v1",
	kind: "ImageCache",
	metadata: {
		name: cacheName,
		labels: {
			"app.kubernetes.io/name": production,
			"app.kubernetes.io/managed-by": "Helm",
			"agent-infra.agora.io/cache-owner": production,
		},
		annotations: {
			"k8s.aliyun.com/imc-enable-reuse": "true",
			"k8s.aliyun.com/imc-enable-flash": "true",
		},
	},
	spec: {
		images: [cacheImage],
		imageCacheSize: 20,
		imagePullSecrets: ["agent-infra:synthetic"],
	},
};
const grantName = "production-deployer-release-workloads";
const grantRead = [
	"-n",
	production,
	"get",
	"rolebinding",
	grantName,
	"--ignore-not-found",
	"-o",
	"json",
];
const grantCreate = ["create", "-f", "-", "-o", "json"];
const grantDelete = [
	"delete",
	"--raw",
	"/apis/rbac.authorization.k8s.io/v1/namespaces/agent-infra/rolebindings/" +
		grantName,
	"-f",
	"-",
];
const binding = {
	apiVersion: "rbac.authorization.k8s.io/v1",
	kind: "RoleBinding",
	metadata: {
		name: grantName,
		namespace: production,
		annotations: {
			"agent-infra.agora.io/workload-grant-attempt": "fixture-attempt",
		},
	},
};
const probe = {
	apiVersion: "eci.alibabacloud.com/v1",
	kind: "ImageCache",
	metadata: {
		generateName: "production-cache-probe-",
		labels: { "agent-infra.agora.io/cache-access-probe": "true" },
	},
	spec: {
		images: ["registry.invalid/probe@sha256:" + "0".repeat(64)],
		imagePullSecrets: ["agent-infra:probe"],
		imageCacheSize: 20,
	},
};
const diagnostic =
	"The imagecaches \"production-cache-probe-abcde\" is invalid: : ValidatingAdmissionPolicy 'agent-infra-production-release-caches' with binding 'agent-infra-production-release-caches' denied request: PRODUCTION_CACHE_NAME_" +
	"0".repeat(64);
const inventoryPath =
	"/api/v1/namespaces/agent-infra-deploy-logs/secrets?includeObject=None";
const appPath = "/api/v1/namespaces/agent-infra-runners/secrets/arc-github-app";

function cacheProcess(tool, args, timeout, body, config, wrongOwner) {
	const send = (value) => console.log(JSON.stringify(value));
	const objectPath = (kind) => join(config, "..", `cache-${kind}`);
	if (tool === "helm") {
		if (args[2] === "history")
			return send([{ status: "deployed", revision: 2 }]);
		assert.deepEqual(args.slice(2), [
			"get",
			"manifest",
			"agent-infra",
			"--revision",
			"2",
		]);
		return send(cacheManifest);
	}
	if (args[0] === "version")
		return send({ serverVersion: { gitVersion: "v1.33.4" } });
	if (args[0] === "get" && args[1] === "namespace") {
		if (args[2] === "kube-system") return console.log("fixture-cluster");
		if (args[2] === "agent-infra") return console.log("fixture-production-uid");
		assert.deepEqual(args.slice(2), [
			"agent-infra-helm-history",
			"-o",
			historyOwner,
		]);
		return console.log(wrongOwner ? "other-owner" : "production-helm-history");
	}
	if (timeout === "--request-timeout=10s") {
		const policy = JSON.parse(
			readFileSync(objectPath("ValidatingAdmissionPolicy"), "utf8"),
		);
		console.error(
			diagnostic.replace(
				/PRODUCTION_CACHE_NAME_[a-f0-9]{64}$/u,
				policy.spec.validations[1].message,
			),
		);
		process.exitCode = 1;
		return;
	}
	if (args[0] === "create") {
		const object = JSON.parse(body);
		object.metadata.uid = `fixture-${object.kind}`;
		object.metadata.resourceVersion = "1";
		writeFileSync(objectPath(object.kind), JSON.stringify(object), {
			mode: 0o600,
		});
		return send(object);
	}
	if (args[0] === "delete") {
		assert.deepEqual(args, [
			"delete",
			"--raw",
			"/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/agent-infra-production-release-caches",
			"-f",
			"-",
		]);
		assert.deepEqual(JSON.parse(body), {
			apiVersion: "v1",
			kind: "DeleteOptions",
			preconditions: { uid: "prior-fixture-grant", resourceVersion: "7" },
		});
		rmSync(objectPath("ClusterRoleBinding"));
		return send({});
	}
	const [operation, kind, name] = args[0] === "-n" ? args.slice(2) : args;
	assert.equal(operation, "get");
	assert.equal(name, "agent-infra-production-release-caches");
	if (kind === "ConfigMap")
		assert.deepEqual(args.slice(0, 2), ["-n", "agent-infra-deployer"]);
	try {
		process.stdout.write(readFileSync(objectPath(kind), "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

async function command() {
	const [configFlag, config, ...remaining] = process.argv.slice(2);
	assert.deepEqual(
		[configFlag, config],
		["--kubeconfig", process.env.FIXTURE_CONFIG],
	);
	for (const key of [
		"KUBECONFIG",
		"KUBE_TOKEN",
		"HELM_KUBEASUSER",
		"HTTPS_PROXY",
	])
		assert.equal(process.env[key], undefined);
	const log = (row) =>
		appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(row) + "\n");
	const [timeout, ...kubeArgs] = remaining;
	const tool = process.argv[1].endsWith("/helm") ? "helm" : "kubectl";
	if (tool === "kubectl" && kubeArgs[0] === "config") {
		assert.equal(timeout, "--request-timeout=30s");
		console.log(
			JSON.stringify({
				apiVersion: "v1",
				kind: "Config",
				"current-context": context,
				contexts: [
					{
						name: context,
						context: { cluster: "fixture", user: "fixture-installer" },
					},
				],
				clusters: [
					{
						name: "fixture",
						cluster: { server, "certificate-authority": "ca" },
					},
				],
				users: [{ name: "fixture-installer", user: {} }],
			}),
		);
		return;
	}
	const args = tool === "helm" ? remaining : kubeArgs;
	assert.deepEqual(
		args.splice(0, 4),
		tool === "helm"
			? ["--kube-context", context, "--kube-apiserver", server]
			: ["--context", context, "--server", server],
	);
	if (args[0] === "proxy") {
		const proxy = createServer((request, response) => {
			log({ method: request.method, path: request.url });
			const body =
				request.url === inventoryPath
					? {
							apiVersion: "meta.k8s.io/v1",
							kind: "Table",
							metadata: {},
							columnDefinitions: [{ name: "Name" }, { name: "Type" }],
							rows: [],
						}
					: {
							apiVersion: "meta.k8s.io/v1",
							kind: "PartialObjectMetadata",
							metadata: {
								name: "arc-github-app",
								namespace: "agent-infra-runners",
								annotations: { value: "SYNTHETIC_PRIVATE_DIAGNOSTIC" },
							},
						};
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		});
		proxy.listen(args[2]);
		return;
	}
	if (tool === "helm") assert.equal(process.env.HELM_DRIVER, "secret");
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	const body = Buffer.concat(chunks).toString("utf8");
	const scenario = process.env.FIXTURE_SCENARIO;
	if (
		["cancel-arc", "ignore-arc"].includes(scenario) &&
		tool === "helm" &&
		args[0] === "upgrade"
	) {
		process.once("SIGTERM", () => {
			if (scenario === "ignore-arc") return;
			setTimeout(() => {
				log({ rollback: true });
				process.exitCode = 1;
				clearInterval(alive);
			}, 50);
		});
		const alive = setInterval(() => {}, 1000);
	}
	log({
		tool,
		args,
		timeout: tool === "kubectl" ? timeout : undefined,
		digest: digest(body),
	});
	if (scenario === "cache-install" || scenario === "cache-wrong-owner")
		return cacheProcess(
			tool,
			args,
			timeout,
			body,
			config,
			scenario === "cache-wrong-owner",
		);
	if (tool === "helm") {
		if (scenario === "large")
			return void process.stdout.write("x".repeat(33 * 1024 * 1024));
		if (scenario === "failure" || scenario === "arc-entry") {
			console.error("SYNTHETIC_PRIVATE_DIAGNOSTIC");
			process.exitCode = 2;
			return;
		}
		if (scenario === "late-ca")
			writeFileSync(join(config, "..", "ca"), "changed");
		if (args[0] === "pull")
			writeFileSync(join(args[3], "fixture.tgz"), "fixture archive");
		if (scenario === "arc" && args[0] === "upgrade")
			await new Promise((resolve) => setTimeout(resolve, 30_200));
	} else if (scenario === "arc-entry" && args[0] === "get") {
		if (args[1] === "namespace") return void console.log("fixture-uid");
		return void console.log(
			JSON.stringify({
				apiVersion: "discovery.k8s.io/v1",
				kind: "EndpointSliceList",
				metadata: {},
				items: [
					{
						apiVersion: "discovery.k8s.io/v1",
						kind: "EndpointSlice",
						addressType: "IPv4",
						metadata: {
							name: "fixture",
							namespace: "default",
							labels: { "kubernetes.io/service-name": "kubernetes" },
						},
						endpoints: [{ addresses: ["192.0.2.11"] }],
					},
				],
			}),
		);
	} else if (scenario === "probe" && timeout === "--request-timeout=10s") {
		console.error("Warning: SYNTHETIC_PRIVATE_DIAGNOSTIC");
		console.error(diagnostic);
		process.exitCode = 1;
		return;
	} else if (scenario.startsWith("known-grant-")) {
		const creating = args[0] === "create";
		if (creating && scenario === "known-grant-source-changed")
			writeFileSync(join(config, "..", "source"), "drifted after create");
		if (creating && scenario === "known-grant-empty-receipt") return;
		if (creating || args[2] === "get")
			return void console.log(
				JSON.stringify({
					...binding,
					metadata: {
						...binding.metadata,
						uid: "fixture-uid",
						resourceVersion: creating ? "7" : "8",
						...(creating &&
							scenario === "known-grant-conflicting-receipt" && {
								annotations: {
									"agent-infra.agora.io/workload-grant-attempt":
										"different-attempt",
								},
							}),
					},
				}),
			);
	} else if (
		scenario === "recovery" ||
		scenario === "wrong-grant" ||
		scenario === "recover-ca"
	) {
		if (args[0] === "create") {
			writeFileSync(join(config, "..", "source"), "drifted");
			if (scenario === "recover-ca")
				writeFileSync(join(config, "..", "ca"), "drifted");
			process.kill(process.pid, "SIGKILL");
			return;
		}
		if (args[2] === "get")
			return void console.log(
				JSON.stringify({
					...binding,
					metadata: {
						...binding.metadata,
						uid: "fixture-uid",
						resourceVersion: "7",
						...(scenario === "wrong-grant" ? { annotations: {} } : {}),
					},
				}),
			);
	}
	console.log("done");
}

async function fixture(t, scenario = "") {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "instproc-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const config = join(root, "config");
	const trace = join(root, "trace");
	writeFileSync(config, "fixture config", { mode: 0o600 });
	writeFileSync(join(root, "ca"), "fixture ca", { mode: 0o600 });
	writeFileSync(join(root, "source"), "fixture source", { mode: 0o600 });
	writeFileSync(trace, "", { mode: 0o600 });
	const source = [
		`#!${process.execPath}`,
		"const assert = require('node:assert/strict');",
		"const { appendFileSync, readFileSync, rmSync, writeFileSync } = require('node:fs');",
		"const { join } = require('node:path');",
		"const { createHash } = require('node:crypto');",
		"const { createServer } = require('node:http');",
		`const context = ${JSON.stringify(context)}, server = ${JSON.stringify(server)};`,
		`const binding = ${JSON.stringify(binding)}, diagnostic = ${JSON.stringify(diagnostic)};`,
		`const inventoryPath = ${JSON.stringify(inventoryPath)};`,
		`const cacheManifest = ${JSON.stringify(cacheManifest)}, historyOwner = ${JSON.stringify(historyOwner)};`,
		`const cacheProcess = ${cacheProcess};`,
		`const digest = ${digest};`,
		`(${command})().catch(() => { process.exitCode = 90; });`,
	].join("\n");
	for (const tool of ["helm", "kubectl"])
		writeFileSync(join(root, tool), source, { mode: 0o700 });
	const abort = new AbortController();
	const client = await historyInstallClient(
		config,
		{
			PATH: root,
			FIXTURE_CONFIG: config,
			FIXTURE_TRACE: trace,
			FIXTURE_SCENARIO: scenario,
			KUBECONFIG: "foreign",
			KUBE_TOKEN: "foreign",
			HELM_KUBEASUSER: "foreign",
			HTTPS_PROXY: "foreign",
			HELM_DRIVER: "foreign",
		},
		abort.signal,
		protectedSource(config, "config").requireUnchanged,
	);
	t.after(() => client.close());
	return {
		client,
		root,
		abort,
		events: () =>
			readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
	};
}

test("the bound cache action cannot turn the historical metadata port into a Helm passthrough", async (t) => {
	const { client, events } = await fixture(t);
	assert.throws(() => client.helm(manifest, driver), {
		message: "RUNNER_INSTALL_HELM_METADATA_INVALID",
	});
	const install = client.installation(cache, () => {});
	await assert.rejects(install.helm(["list", "-A"], driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_INVALID",
	});
	assert.equal(events().length, 0);
	assert.equal((await install.helm(manifest, driver)).stdout, "done\n");
	assert.deepEqual(events(), [
		{ tool: "helm", args: manifest, digest: digest("") },
	]);
	assert.throws(
		() => client.installation({ action: "production-workloads" }, () => {}),
		{ message: "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID" },
	);
});

test("same-namespace cache history keeps its pinned scope", async (t) => {
	const { client, events } = await fixture(t);
	const install = client.installation(
		{ ...cache, historyNamespace: production },
		() => {},
	);
	await assert.rejects(install.helm(manifest, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_INVALID",
	});
	const colocated = ["-n", production, ...manifest.slice(2)];
	assert.equal((await install.helm(colocated, driver)).status, 0);
	assert.deepEqual(
		events().map((event) => event.args),
		[colocated],
	);
});

test("bound create commands accept only the selected action's objects and named probes", async (t) => {
	const namespace = {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name: "agent-infra-deploy-logs",
			labels: { "agent-infra.agora.io/log-owner": "production-deployer" },
		},
	};
	const arc = {
		chartRepository: "oci://registry.fixture.invalid/charts",
		ciValues: "{}",
	};
	const full = {
		...arc,
		action: "apply",
		controllerValues: "{}",
		runnerValues: "{}",
		deployRunnerImage: `registry.fixture.invalid/runner@sha256:${"0".repeat(64)}`,
	};
	const foreign = JSON.stringify({
		...namespace,
		metadata: { name: "foreign" },
	});
	const clientDryRun = ["create", "--dry-run=client", "-f", "-", "-o", "json"];
	const serverDryRun = ["create", "--dry-run=server", "-f", "-", "-o", "name"];
	for (const selection of [
		cache,
		{ action: "production-workloads" },
		full,
		{ ...arc, action: "ci-runners" },
	]) {
		const { client, events } = await fixture(t);
		const bound = client.installation(selection, () => {});
		for (const [args, body] of [
			[grantCreate, foreign],
			[["create", "-f", "-"], foreign],
			[clientDryRun, foreign],
			[serverDryRun, foreign],
			[
				[
					"-n",
					production,
					"create",
					"secret",
					"generic",
					"other",
					"--dry-run=server",
					"-o",
					"name",
				],
			],
		])
			await assert.rejects(bound.kubectl(args, body), {
				message: "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID",
			});
		assert.deepEqual(events(), []);
		if (selection.action === "apply" || selection.action === "ci-runners") {
			const runner =
				"apiVersion: actions.github.com/v1alpha1\nkind: AutoscalingRunnerSet\nmetadata:\n  name: ack-eci\n  namespace: agent-infra-runners\n";
			assert.equal((await bound.kubectl(clientDryRun, runner)).status, 0);
			await assert.rejects(
				bound.kubectl(clientDryRun, `${runner}---\n${foreign}\n`),
				{ message: "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID" },
			);
			if (selection.action === "apply")
				assert.equal(
					(
						await bound.kubectl(
							["create", "-f", "-"],
							JSON.stringify(namespace),
						)
					).status,
					0,
				);
			else
				await assert.rejects(
					bound.kubectl(["create", "-f", "-"], JSON.stringify(namespace)),
					{ message: "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID" },
				);
		}
	}
});

for (const [historyNamespace, wrongOwner] of [
	[production, false],
	[history, false],
	[history, true],
]) {
	test(`real cache installer with bound processes ${historyNamespace}${wrongOwner ? " wrong owner" : ""}`, async (t) => {
		const { client, root, events } = await fixture(
			t,
			wrongOwner ? "cache-wrong-owner" : "cache-install",
		);
		const selection = { ...cache, historyNamespace };
		const bound = client.installation(selection, () => {});
		selection.historyNamespace =
			historyNamespace === production ? history : production;
		const ownerRead = ["get", "namespace", history, "-o", historyOwner];
		for (const args of [
			["get", "namespace", history, "-o", "json"],
			["get", "namespace", history, "-o", "jsonpath={.metadata.uid}"],
			["get", "namespace", history, "-o", "go-template={{.metadata.labels}}"],
			["get", "namespace", "unselected", "-o", historyOwner],
			[
				"-n",
				"agent-infra-runners",
				"get",
				"ConfigMap",
				"agent-infra-production-release-caches",
				"--ignore-not-found",
				"-o",
				"json",
			],
			["--request-timeout=10s", ...ownerRead],
			...(historyNamespace === production ? [ownerRead] : []),
		])
			await assert.rejects(
				bound.kubectl(args),
				/RUNNER_INSTALL_(?:KUBECTL_COMMAND|REQUEST_TIMEOUT)_INVALID/u,
			);
		assert.deepEqual(events(), []);
		const chart = join(root, "chart");
		mkdirSync(chart, { mode: 0o700 });
		writeFileSync(
			join(chart, "values.schema.json"),
			'{"properties":{"workloadNamespace":{"type":"string"}}}',
		);
		const { grant } = accessObjects(
			cacheContract([[cacheManifest]]),
			"fixture-production-uid",
		);
		writeFileSync(
			join(root, "cache-ClusterRoleBinding"),
			JSON.stringify({
				...grant,
				metadata: {
					...grant.metadata,
					uid: "prior-fixture-grant",
					resourceVersion: "7",
				},
			}),
			{ mode: 0o600 },
		);
		const install = installProductionImageCacheAccess(
			{
				release: production,
				namespace: production,
				helmHistoryNamespace: historyNamespace,
				cluster: { kubeSystemUid: "fixture-cluster" },
			},
			{
				...bound,
				async prepare() {
					return {
						installer: { chart, requireUnchanged() {} },
						workload: {
							async renderSelectedProductionWorkloadCandidate() {
								return { objects: [], requireUnchanged() {} };
							},
						},
					};
				},
			},
		);
		if (wrongOwner) {
			await assert.rejects(install, {
				message: "RUNNER_CACHE_HISTORY_OWNER_INVALID",
			});
			assert.deepEqual(
				events().map(({ args }) => args[0]),
				["get", "get", "get"],
			);
		} else {
			assert.deepEqual(await install, {
				revisions: [2],
				caches: [cacheName],
				clusterReads: [],
			});
			assert.deepEqual(
				events()
					.filter(({ tool }) => tool === "helm")
					.map(({ args }) => args.slice(0, 3)),
				[
					["-n", historyNamespace, "history"],
					["-n", historyNamespace, "get"],
					...Array.from({ length: 3 }, () => [
						"-n",
						historyNamespace,
						"history",
					]),
				],
			);
			assert.equal(
				events().filter(({ timeout }) => timeout === "--request-timeout=10s")
					.length,
				1,
			);
			const withdraw = events().findIndex(({ args }) => args[0] === "delete");
			const configRead = events().findIndex(
				({ args }) =>
					args.slice(0, 4).join(" ") ===
					"-n agent-infra-deployer get ConfigMap",
			);
			const probeIndex = events().findIndex(
				({ timeout }) => timeout === "--request-timeout=10s",
			);
			const grantCreateIndex = events().findLastIndex(
				({ args }) => args[0] === "create",
			);
			assert.ok(
				withdraw >= 0 &&
					configRead > withdraw &&
					probeIndex > configRead &&
					grantCreateIndex > probeIndex,
			);
			assert.ok(
				JSON.parse(readFileSync(join(root, "cache-ClusterRoleBinding"), "utf8"))
					.metadata.annotations["agent-infra.agora.io/cache-grant-attempt"],
			);
		}
		const ownerEvents = events().filter(({ args }) => args[2] === history);
		assert.deepEqual(
			ownerEvents.map(({ args }) => args),
			historyNamespace === history ? [ownerRead] : [],
		);
	});
}

test("only the named cache admission probe gets the separate 10s timeout and its fixed diagnosis", async (t) => {
	const { client, events } = await fixture(t, "probe");
	const install = client.installation(cache, () => {});
	const dry = ["create", "--dry-run=server", "-f", "-", "-o", "name"];
	const read = [
		"get",
		"namespace",
		production,
		"-o",
		"jsonpath={.metadata.uid}",
	];
	assert.equal((await install.kubectl(read)).status, 0);
	assert.deepEqual(
		await install.kubectl(
			["--request-timeout=10s", ...dry],
			JSON.stringify(probe),
		),
		{ status: 1, stdout: "", stderr: diagnostic },
	);
	for (const [args, body] of [
		[["--request-timeout=10s", ...read]],
		[["--request-timeout=10s", ...dry], "{}"],
		[dry, JSON.stringify(probe)],
		[["--request-timeout=30s", ...read, "--request-timeout=30s"]],
	])
		await assert.rejects(install.kubectl(args, body), {
			message: "RUNNER_INSTALL_REQUEST_TIMEOUT_INVALID",
		});
	for (const override of [
		"--server=https://foreign.invalid",
		"-shttps://foreign.invalid",
		"--as=foreign",
		"--context=foreign",
		"--kubeconfig=foreign",
		"--certificate-authority=foreign",
		"--token=foreign",
	])
		await assert.rejects(install.kubectl([...read, override]), {
			message: "RUNNER_INSTALL_KUBECTL_COMMAND_INVALID",
		});
	assert.deepEqual(
		events().map((event) => event.timeout),
		["--request-timeout=30s", "--request-timeout=10s"],
	);
});

test("the same 33 MiB is readable as a Secret rendering but the cache process rejects it without replay", async (t) => {
	const secret = await fixture(t, "large");
	const chart = join(secret.root, "chart");
	mkdirSync(chart, { mode: 0o700 });
	const values = ["values-prod.yaml", "values-generic-chart-prod.yaml"].map(
		(path) => join(secret.root, path),
	);
	for (const path of values) writeFileSync(path, "{}", { mode: 0o600 });
	const install = secret.client.installation(
		{
			action: "production-secrets",
			deploymentRoot: secret.root,
			selectedChart: () => chart,
		},
		() => {},
	);
	const args = [
		"template",
		production,
		chart,
		"-n",
		history,
		"--kube-version",
		"v1.33.4",
		"-f",
		values[0],
		"-f",
		values[1],
		"-f",
		"-",
		"--set-string",
		"workloadNamespace=" + production,
	];
	const body = '{"private":"synthetic"}\n';
	const rendered = await install.helm(args, driver, body);
	assert.equal(rendered.stdout.length, 33 * 1024 * 1024);
	assert.equal(rendered.stderr, "");
	assert.equal(secret.events()[0].digest, digest(body));
	assert.equal(
		(
			await install.helm(
				[
					"get",
					"values",
					production,
					"-n",
					history,
					"--revision",
					"2",
					"-o",
					"json",
				],
				driver,
			)
		).stdout.length,
		33 * 1024 * 1024,
	);
	const retained = await fixture(t, "large");
	const read = retained.client.installation(cache, () => {});
	await assert.rejects(read.helm(manifest, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	await assert.rejects(read.helm(manifest, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	assert.equal(retained.events().length, 1);
});

test("actual CI runner preparation reaches its pinned Helm pull through bound kubectl and Helm", async (t) => {
	const { client, events } = await fixture(t, "arc-entry");
	const selection = {
		action: "ci-runners",
		chartRepository: "oci://registry.fixture.invalid/charts",
		ciValues: "{}",
	};
	const install = client.installation(selection, () => {});
	const manifest = JSON.stringify({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "runner-egress" },
		spec: { egress: [{ to: [{ ipBlock: { cidr: "192.0.2.11/32" } }] }] },
	});
	await assert.rejects(
		installCiRunners(
			{
				...selection,
				kubeSystemUid: "fixture-uid",
				clusterManifest: manifest,
				ciCacheManifest: "",
			},
			install,
		),
		{ message: "RUNNER_ARC_CHART_PULL_FAILED" },
	);
	assert.deepEqual(
		events().map((event) => event.args[0]),
		["get", "get", "apply", "pull"],
	);
	assert.equal(
		events().at(-1).args[1],
		selection.chartRepository + "/gha-runner-scale-set@" + scaleSetOciDigest,
	);
});

test("the full ARC action reuses the dedicated log and ARC metadata transports", async (t) => {
	const { client, events } = await fixture(t);
	const selection = {
		action: "apply",
		chartRepository: "oci://registry.fixture.invalid/charts",
		ciValues: "{}",
		controllerValues: "{}",
		runnerValues: "{}",
		deployRunnerImage:
			"registry.fixture.invalid/runner@sha256:" + "0".repeat(64),
	};
	const install = client.installation(selection, () => {});
	const app = await install.request({
		method: "GET",
		path: appPath,
		headers: {
			Accept: "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1",
		},
	});
	const logs = await install.request({
		method: "GET",
		path: inventoryPath,
		headers: { Accept: "application/json;as=Table;g=meta.k8s.io;v=v1" },
	});
	assert.equal(app.body.metadata.name, "arc-github-app");
	assert.equal(app.body.metadata.annotations, undefined);
	assert.deepEqual(logs.body.rows, []);
	assert.deepEqual(events(), [
		{ method: "GET", path: appPath },
		{ method: "GET", path: inventoryPath },
	]);
});

test("a known Helm failure suppresses its diagnostics and cannot be replayed", async (t) => {
	const { client, events } = await fixture(t, "failure");
	const install = client.installation(cache, () => {});
	assert.deepEqual(await install.helm(manifest, driver), {
		status: 2,
		stdout: "",
		stderr: "",
	});
	await assert.rejects(install.helm(manifest, driver), {
		message: "RUNNER_INSTALL_HELM_COMMAND_FAILED",
	});
	assert.equal(events().length, 1);
});

for (const scenario of ["early-source", "late-ca", "early-cancel"]) {
	test(
		"source rechecks and cancellation before accepting a Helm result " +
			scenario,
		async (t) => {
			const { client, root, abort, events } = await fixture(t, scenario);
			const install = client.installation(
				cache,
				protectedSource(join(root, "source"), "source").requireUnchanged,
			);
			const pending = install.helm(manifest, driver);
			if (scenario === "early-source")
				writeFileSync(join(root, "source"), "drifted");
			if (scenario === "early-cancel") abort.abort();
			await assert.rejects(pending, {
				message:
					scenario === "early-cancel"
						? "RUNNER_INSTALL_HELM_INTERRUPTED"
						: "RUNNER_INSTALL_HELM_SOURCE_CHANGED",
			});
			assert.equal(events().length, scenario === "late-ca" ? 1 : 0);
		},
	);
}

for (const scenario of ["recovery", "wrong-grant", "recover-ca"]) {
	test(
		"an unconfirmed grant can only be recovered at the same target " + scenario,
		async (t) => {
			const { client, root, events } = await fixture(t, scenario);
			const install = client.installation(
				{ action: "production-workloads" },
				protectedSource(join(root, "source"), "source").requireUnchanged,
			);
			assert.equal(install.helm, undefined);
			await assert.rejects(
				install.kubectl(grantCreate, JSON.stringify(binding)),
				{ message: "RUNNER_INSTALL_SOURCE_CHANGED" },
			);
			await assert.rejects(
				install.kubectl(grantCreate, JSON.stringify(binding)),
				{ message: "RUNNER_INSTALL_SOURCE_CHANGED" },
			);
			if (scenario === "recover-ca") {
				await assert.rejects(install.kubectl(grantRead), {
					message: "RUNNER_INSTALL_SOURCE_CHANGED",
				});
			} else {
				assert.equal((await install.kubectl(grantRead)).status, 0);
			}
			const preconditions = { uid: "fixture-uid", resourceVersion: "7" };
			const deletion = JSON.stringify({
				apiVersion: "v1",
				kind: "DeleteOptions",
				preconditions,
			});
			const foreign = JSON.stringify({
				apiVersion: "v1",
				kind: "DeleteOptions",
				preconditions: { ...preconditions, uid: "foreign" },
			});
			await assert.rejects(install.kubectl(grantDelete, foreign), {
				message: "RUNNER_INSTALL_SOURCE_CHANGED",
			});
			if (scenario === "recovery") {
				assert.equal((await install.kubectl(grantDelete, deletion)).status, 0);
				await assert.rejects(install.kubectl(grantDelete, deletion), {
					message: "RUNNER_INSTALL_SOURCE_CHANGED",
				});
			} else {
				await assert.rejects(install.kubectl(grantDelete, deletion), {
					message: "RUNNER_INSTALL_SOURCE_CHANGED",
				});
			}
			assert.deepEqual(
				events().map((event) => event.args),
				scenario === "recovery"
					? [grantCreate, grantRead, grantDelete]
					: scenario === "wrong-grant"
						? [grantCreate, grantRead]
						: [grantCreate],
			);
		},
	);
}

for (const scenario of [
	"known-grant-current",
	"known-grant-source-changed",
	"known-grant-empty-receipt",
	"known-grant-conflicting-receipt",
]) {
	test(`the bound client refuses to replace a success receipt for ${scenario}`, async (t) => {
		const { client, root, events } = await fixture(t, scenario);
		const install = client.installation(
			{ action: "production-workloads" },
			protectedSource(join(root, "source"), "source").requireUnchanged,
		);
		const creating = install.kubectl(grantCreate, JSON.stringify(binding));
		if (scenario === "known-grant-source-changed")
			await assert.rejects(creating, {
				message: "RUNNER_INSTALL_SOURCE_CHANGED",
			});
		else if (scenario === "known-grant-empty-receipt")
			assert.deepEqual(await creating, { status: 0, stdout: "", stderr: "" });
		else
			assert.equal(
				JSON.parse((await creating).stdout).metadata.resourceVersion,
				"7",
			);
		assert.deepEqual(await install.kubectl(grantRead), {
			status: 0,
			stdout: "",
			stderr: "",
		});
		for (const resourceVersion of ["7", "8"])
			await assert.rejects(
				install.kubectl(
					grantDelete,
					JSON.stringify({
						apiVersion: "v1",
						kind: "DeleteOptions",
						preconditions: { uid: "fixture-uid", resourceVersion },
					}),
				),
				{ message: "RUNNER_INSTALL_SOURCE_CHANGED" },
			);
		assert.deepEqual(
			events().map((event) => event.args),
			[grantCreate, grantRead],
		);
	});
}

for (const scenario of ["arc", "cancel-arc", "ignore-arc"]) {
	test("ARC preserves the upgrade wait and waits for cancellation cleanup " +
		scenario, { timeout: 60_000 }, async (t) => {
		const { client, events, abort } = await fixture(t, scenario);
		const repo = "oci://registry.fixture.invalid/charts";
		const values = "private-fixture: true\n";
		const install = client.installation(
			{ action: "ci-runners", chartRepository: repo, ciValues: values },
			() => {},
		);
		const work = mkdtempSync(join(tmpdir(), "agent-infra-runners-"));
		t.after(() => rmSync(work, { recursive: true, force: true }));
		const scale = join(work, "scale-set");
		mkdirSync(scale, { mode: 0o700 });
		const archive = join(scale, "fixture.tgz");
		const namespace = "agent-infra-runners";
		assert.equal(
			(
				await install.helm([
					"pull",
					repo + "/gha-runner-scale-set@" + scaleSetOciDigest,
					"-d",
					scale,
				])
			).status,
			0,
		);
		assert.equal(
			(
				await install.helm(
					[
						"template",
						"ack-eci",
						archive,
						"-n",
						namespace,
						"-f",
						"-",
						...scaleSetOptions("ci", "ack-eci", undefined, true),
					],
					values,
				)
			).status,
			0,
		);
		const upgrade = [
			"upgrade",
			"--install",
			"ack-eci",
			archive,
			"-n",
			namespace,
			"-f",
			"-",
			"--atomic",
			"--wait",
			"--timeout",
			"5m",
			"--history-max",
			"5",
		];
		if (scenario !== "arc") {
			const pending = install.helm(upgrade, values);
			for (let i = 0; i < 200 && events().length < 3; i++) await delay(25);
			assert.equal(events().length, 3);
			if (scenario === "ignore-arc") {
				t.mock.timers.enable({ apis: ["setTimeout"] });
				let finished = false;
				const rejected = assert
					.rejects(pending, { message: "RUNNER_INSTALL_HELM_INTERRUPTED" })
					.then(() => {
						finished = true;
					});
				abort.abort();
				t.mock.timers.tick(299_999);
				await new Promise((resolve) => setImmediate(resolve));
				assert.equal(finished, false);
				t.mock.timers.tick(1);
				await rejected;
				assert.ok(!events().some((event) => event.rollback));
				return;
			}
			abort.abort();
			await assert.rejects(pending, {
				message: "RUNNER_INSTALL_HELM_INTERRUPTED",
			});
			assert.deepEqual(events().at(-1), { rollback: true });
		} else {
			assert.equal((await install.helm(upgrade, values)).status, 0);
		}
		assert.deepEqual(
			events()
				.filter((event) => event.tool === "helm")
				.map((event) => event.args[0]),
			["pull", "template", "upgrade"],
		);
		assert.equal(events()[2].digest, digest(values));
	});
}
