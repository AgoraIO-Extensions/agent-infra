import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { protectedSource } from "../deploy/ack/runners/history-install-client.ts";
import { installRunnerSecretsFromDeployment } from "../deploy/ack/runners/secret-installation.ts";

test("refuses an unselected deployment before reading source or calling the cluster", async () => {
	const unavailable = () => assert.fail("unexpected source or cluster access");
	await assert.rejects(
		installRunnerSecretsFromDeployment(
			{ deploymentRoot: "relative" },
			{
				signal: new AbortController().signal,
				protectedSource: unavailable,
				requireUnchanged: unavailable,
				kubectl: unavailable,
				request: unavailable,
			},
		),
		{ message: "RUNNER_SECRET_INSTALLATION_INPUT_INVALID" },
	);
});

const uid = "synthetic-kube-system";
const ip = "192.0.2.11";
const logNamespace = "agent-infra-deploy-logs";
const record = "deploy-log-17-1-plan";
const repository = "ssh://git@deployment.fixture.invalid/ai/helm.git";
const privateText = "SYNTHETIC_PRIVATE_MATERIAL";
const manifest =
	JSON.stringify({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "runner-egress", namespace: "agent-infra-runners" },
		spec: { egress: [{ to: [{ ipBlock: { cidr: ip + "/32" } }] }] },
	}) + "\n";
const lane = {
	environment: "prod",
	release: "agent-infra",
	namespace: "agent-infra",
	cluster: { kubeSystemUid: uid },
};
const acceptance =
	JSON.stringify({
		owner: { username: "synthetic-owner", password: privateText },
		other: { username: "synthetic-other", password: privateText },
		relayKey: privateText,
	}) + "\n";

function file(path, data, mode = 0o600) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data, { mode });
	return path;
}

function settings(t) {
	const dir = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-secret-install-")),
	);
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const deploymentRoot = join(dir, "deployment");
	const lanePath = file(
		join(deploymentRoot, "environments/prod/lane.json"),
		JSON.stringify(lane),
	);
	const clusterPath = file(
		join(deploymentRoot, "runners/cluster.yaml"),
		manifest,
	);
	const input = {
		deploymentRoot,
		repository,
		githubAppJson: file(
			join(dir, "app.json"),
			JSON.stringify({ id: 23, installation_id: 41 }),
		),
		githubAppKey: file(join(dir, "app.key"), privateText + "-app\n"),
		deployerKey: file(join(dir, "deploy.key"), privateText + "-deployer\n"),
		knownHosts: file(
			join(dir, "known_hosts"),
			"deployment.fixture.invalid " + privateText + "\n",
			0o644,
		),
		acceptanceJson: file(join(dir, "acceptance.json"), acceptance),
	};
	return { dir, input, lanePath, clusterPath };
}

const ok = (value = "") => ({
	status: 0,
	stdout: typeof value === "string" ? value : JSON.stringify(value),
	stderr: "",
});
const failed = (stderr = privateText) => ({ status: 1, stdout: "", stderr });
const validTable = {
	apiVersion: "meta.k8s.io/v1",
	kind: "Table",
	metadata: {},
	columnDefinitions: ["Name", "Type", "Data", "Age"].map((name) => ({ name })),
	rows: [{ cells: [record, "Opaque", 1, "1m"] }],
};
const baseline = [
	"uid",
	"uid",
	"endpoints",
	"cluster",
	"log-namespace",
	"log-create",
	"log-admission",
	"log-denial",
	"log-inventory",
	"log-validate",
	"log-access",
	"log-ready",
	"app-secret",
	"deployer-secret",
];

function bound(t, options = {}) {
	const { input, lanePath, clusterPath, dir } = settings(t);
	const controller = new AbortController();
	const trace = [];
	const chosen = [];
	const writes = new Map();
	const emit = (step, result) => {
		trace.push(step);
		options.onStep?.({ step, input, lanePath, clusterPath, controller });
		if (options.unknown === step) throw Error(privateText);
		if (options.fail === step) return failed();
		return result;
	};
	const io = {
		signal: controller.signal,
		protectedSource(path, error) {
			chosen.push(path);
			return protectedSource(path, error);
		},
		requireUnchanged: options.requireUnchanged ?? (() => {}),
		async delay(ms) {
			emit("log-delay", ok());
			assert.equal(ms, 1000);
		},
		async kubectl(raw, body) {
			assert.equal(raw[0], "--request-timeout=30s");
			assert.equal(
				raw.filter((arg) => arg.startsWith("--request-timeout")).length,
				1,
			);
			assert(
				!raw.some(
					(arg) =>
						arg.includes(privateText) ||
						/^--(?:kubeconfig|server)(?:=|$)/u.test(arg),
				),
			);
			const args = raw.slice(1);
			if (args[0] === "get" && args[2] === "kube-system") {
				assert.deepEqual(args, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				return emit("uid", ok(options.wrongUid ? "wrong\n" : uid + "\n"));
			}
			if (args[0] === "get" && args[1] === "endpointslices") {
				assert.deepEqual(args, [
					"get",
					"endpointslices",
					"-n",
					"default",
					"-l",
					"kubernetes.io/service-name=kubernetes",
					"-o",
					"json",
				]);
				return emit(
					"endpoints",
					ok({
						apiVersion: "discovery.k8s.io/v1",
						kind: "EndpointSliceList",
						metadata: {},
						items: [
							{
								apiVersion: "discovery.k8s.io/v1",
								kind: "EndpointSlice",
								addressType: "IPv4",
								metadata: {
									name: "kubernetes",
									namespace: "default",
									labels: { "kubernetes.io/service-name": "kubernetes" },
								},
								endpoints: [
									{ addresses: [options.wrongAddress ? "192.0.2.22" : ip] },
								],
							},
						],
					}),
				);
			}
			if (args[0] === "get" && args[2] === logNamespace) {
				assert.match(args.at(-1), /^go-template=/u);
				return emit(
					"log-namespace",
					ok(options.existing ? logNamespace + "/production-deployer" : ""),
				);
			}
			if (args.includes("--dry-run=server")) {
				assert.deepEqual(args, [
					"-n",
					logNamespace,
					"create",
					"secret",
					"generic",
					"deploy-log-admission-probe",
					"--dry-run=server",
					"--from-literal=probe=synthetic",
					"-o",
					"name",
				]);
				return emit(
					"log-denial",
					failed(
						"agent-infra-deploy-log-secrets: This namespace accepts only deploy executor run logs.",
					),
				);
			}
			if (args[0] === "label") {
				assert.equal(args[2], logNamespace);
				return emit(
					args[3].endsWith("-") ? "log-withdraw-readiness" : "log-ready",
					ok(),
				);
			}
			if (args.includes("delete")) {
				assert.deepEqual(args, [
					"-n",
					logNamespace,
					"delete",
					"rolebinding",
					"production-deployer-logs",
					"--ignore-not-found",
				]);
				return emit("log-withdraw-binding", ok());
			}
			const value = JSON.parse(body);
			if (args[0] === "create") {
				assert.equal(value.metadata.name, logNamespace);
				return emit("log-create", ok("namespace/" + logNamespace));
			}
			assert.equal(args[0], "apply");
			assert(args.includes("--field-manager=agent-infra-runners"));
			if (value.kind === "NetworkPolicy") {
				assert.equal(body, manifest);
				return emit("cluster", ok());
			}
			if (value.kind === "List") {
				assert(value.items.length);
				return emit(
					value.items[0].kind.includes("Admission")
						? "log-admission"
						: "log-access",
					ok(),
				);
			}
			assert.deepEqual(args, [
				"apply",
				"--server-side",
				"--force-conflicts",
				"--field-manager=agent-infra-runners",
				"-f",
				"-",
				"-o",
				"name",
			]);
			assert.equal(value.kind, "Secret");
			assert.equal(value.type, "Opaque");
			const app = value.metadata.name === "arc-github-app";
			assert.deepEqual(
				value.metadata,
				app
					? { name: "arc-github-app", namespace: "agent-infra-runners" }
					: { name: "production-deployer", namespace: "agent-infra-deployer" },
			);
			const step = app ? "app-secret" : "deployer-secret";
			writes.set(
				step,
				Object.fromEntries(
					Object.entries(value.data).map(([key, encoded]) => [
						key,
						Buffer.from(encoded, "base64").toString(),
					]),
				),
			);
			return emit(
				step,
				ok(
					options.wrongReceipt === step
						? "secret/wrong\n"
						: "secret/" + value.metadata.name + "\n",
				),
			);
		},
		async request(input) {
			const metadata =
				"application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
			const endpoint = "/api/v1/namespaces/" + logNamespace + "/secrets";
			if (input.method === "GET") {
				assert.deepEqual(input, {
					method: "GET",
					path: endpoint + "?includeObject=None",
					headers: { Accept: "application/json;as=Table;g=meta.k8s.io;v=v1" },
				});
				return emit("log-inventory", {
					status: 200,
					body: options.invalidInventory ? { kind: "SecretList" } : validTable,
				});
			}
			assert.equal(input.method, "PATCH");
			assert.equal(
				input.path,
				endpoint +
					"/" +
					record +
					"?dryRun=All&fieldManager=deploy-log-install-probe",
			);
			assert.deepEqual(input.headers, {
				Accept: metadata,
				"Content-Type": "application/apply-patch+yaml",
			});
			assert.deepEqual(JSON.parse(input.body), {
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
			return emit("log-validate", {
				status: 200,
				body: {
					apiVersion: "meta.k8s.io/v1",
					kind: "PartialObjectMetadata",
					metadata: { name: record, namespace: logNamespace },
				},
			});
		},
	};
	return { io, input, lanePath, clusterPath, dir, trace, chosen, writes };
}

for (const optional of [undefined, "", "present"]) {
	test(`composes selected sources and the real install steps with optional JSON ${JSON.stringify(optional)}`, async (t) => {
		const h = bound(t, { existing: optional === "" });
		if (optional !== "present") h.input.acceptanceJson = optional;
		assert.equal(
			await installRunnerSecretsFromDeployment(h.input, h.io),
			undefined,
		);
		assert.deepEqual(h.chosen, [h.lanePath, h.clusterPath]);
		assert.deepEqual(
			h.trace,
			optional === ""
				? baseline.filter((step) => step !== "log-create")
				: baseline,
		);
		assert.deepEqual(h.writes.get("app-secret"), {
			github_app_id: "23",
			github_app_installation_id: "41",
			github_app_private_key: privateText + "-app\n",
		});
		assert.deepEqual(h.writes.get("deployer-secret"), {
			"helm-repository": repository,
			"helm-deploy-key": privateText + "-deployer\n",
			"known-hosts": "deployment.fixture.invalid " + privateText + "\n",
			...(optional === "present" && { "acceptance.json": acceptance }),
		});
	});
}

for (const [mode, facts, stop, message] of [
	["wrong UID", { wrongUid: true }, ["uid"], "RUNNER_CLUSTER_UID_INVALID"],
	[
		"wrong endpoints",
		{ wrongAddress: true },
		baseline.slice(0, 3),
		"RUNNER_SECRET_CLUSTER_PREPARE_FAILED",
	],
	[
		"unknown cluster apply",
		{ unknown: "cluster" },
		baseline.slice(0, 4),
		"RUNNER_SECRET_CLUSTER_PREPARE_FAILED",
	],
	[
		"invalid inventory",
		{ invalidInventory: true },
		[...baseline.slice(0, 9), "log-withdraw-readiness", "log-withdraw-binding"],
		"RUNNER_SECRET_LOG_PREPARE_FAILED",
	],
	[
		"unexpected log denial",
		{ fail: "log-denial" },
		[...baseline.slice(0, 8), "log-withdraw-readiness", "log-withdraw-binding"],
		"RUNNER_SECRET_LOG_PREPARE_FAILED",
	],
	[
		"unknown app apply",
		{ unknown: "app-secret" },
		baseline.slice(0, -1),
		"RUNNER_SECRET_APP_APPLY_FAILED",
	],
	[
		"wrong app response",
		{ wrongReceipt: "app-secret" },
		baseline.slice(0, -1),
		"RUNNER_SECRET_APP_APPLY_FAILED",
	],
	[
		"unknown deployer apply",
		{ unknown: "deployer-secret" },
		baseline,
		"RUNNER_SECRET_DEPLOYER_APPLY_FAILED",
	],
]) {
	test(
		mode +
			" stops at the failing step without repeating a write or exposing material",
		async (t) => {
			const h = bound(t, facts);
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message,
			});
			assert.deepEqual(h.trace, stop);
		},
	);
}

for (const [label, mutate] of [
	[
		"repository address",
		(h) => {
			h.input.repository =
				"ssh://git@deployment.fixture.invalid/other/project.git";
		},
	],
	[
		"optional JSON",
		(h) => file(h.input.acceptanceJson, "invalid " + privateText),
	],
	[
		"GitHub App JSON",
		(h) =>
			file(h.input.githubAppJson, Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])),
	],
	["deployment key permissions", (h) => chmodSync(h.input.deployerKey, 0o644)],
	[
		"linked known_hosts",
		(h) => {
			h.input.knownHosts = join(h.dir, "alias");
			symlinkSync("known_hosts", h.input.knownHosts);
		},
	],
]) {
	test(
		"invalid " + label + " prevents even the cluster preparation",
		async (t) => {
			const h = bound(t);
			mutate(h);
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message: "RUNNER_SECRET_MATERIAL_INVALID",
			});
			assert.deepEqual(h.trace, ["uid"]);
		},
	);
}

for (const [label, boundary, mutate] of [
	[
		"lane",
		"uid",
		({ lanePath }) => file(lanePath, JSON.stringify({ ...lane, unused: true })),
	],
	[
		"manifest",
		"endpoints",
		({ clusterPath }) => file(clusterPath, manifest + "\n"),
	],
	[
		"material",
		"log-inventory",
		({ input }) => file(input.deployerKey, privateText + "-replaced"),
	],
	[
		"material before the second write",
		"app-secret",
		({ input }) => chmodSync(input.knownHosts, 0o600),
	],
	[
		"cancellation",
		"log-validate",
		({ controller }) => controller.abort(new Error(privateText)),
	],
]) {
	test(
		label + " stops subsequent operations and suppresses raw results",
		async (t) => {
			const h = bound(t, {
				onStep: (state) => {
					if (state.step === boundary) mutate(state);
				},
			});
			const message =
				label === "cancellation"
					? "RUNNER_SECRET_INSTALLATION_INTERRUPTED"
					: "RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED";
			await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
				message,
			});
			assert.deepEqual(
				h.trace,
				baseline.slice(0, baseline.indexOf(boundary) + 1),
			);
		},
	);
}

test("rejects a deployment manifest symlink before bound commands", async (t) => {
	const h = bound(t);
	rmSync(h.clusterPath);
	symlinkSync(file(join(h.dir, "elsewhere.yaml"), manifest), h.clusterPath);
	await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
		message: "RUNNER_SECRET_INSTALLATION_INPUT_INVALID",
	});
	assert.deepEqual(h.trace, []);
});

test("a transient failure of the bound target check prevents the second Secret write", async (t) => {
	let changed = false;
	const h = bound(t, {
		onStep: ({ step }) => {
			changed = step === "app-secret";
		},
		requireUnchanged() {
			if (!changed) return;
			changed = false;
			throw new Error(privateText);
		},
	});
	await assert.rejects(installRunnerSecretsFromDeployment(h.input, h.io), {
		message: "RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED",
	});
	assert.deepEqual(h.trace, baseline.slice(0, -1));
	assert.deepEqual([...h.writes.keys()], ["app-secret"]);
});
