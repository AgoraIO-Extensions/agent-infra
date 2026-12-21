import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { protectedSource } from "../deploy/ack/runners/history-install-client.ts";
import { installProductionFromDeployment } from "../deploy/ack/runners/production-installation.ts";
import { kinds } from "../deploy/ack/runners/production-workload-policy.ts";

test("an unselected production action cannot reach the bound commands", async () => {
	const unavailable = () =>
		assert.fail("command did not belong to the selected action");
	await assert.rejects(
		installProductionFromDeployment(
			"apply",
			{},
			{
				signal: new AbortController().signal,
				protectedSource: unavailable,
				requireUnchanged: unavailable,
				kubectl: unavailable,
				bindHelm: unavailable,
			},
		),
		{ message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID" },
	);
});

const repository = "AgoraIO-Extensions/agent-infra";
const prefix = "ghcr.io/" + repository.toLowerCase();
const namespace = "agent-infra";
const history = "agent-infra-helm-history";
const clusterUid = "synthetic-cluster";
const namespaceUid = "00000000-0000-4000-8000-000000000001";
const source = fileURLToPath(new URL("../deploy/ack/", import.meta.url));
const yaml = dirname(
	createRequire(import.meta.url).resolve("yaml/package.json"),
);
const workspace = fileURLToPath(new URL("..", import.meta.url));
const marker = "agent-infra.agora.io/role";
const fixture = "synthetic-configuration-content";
const modules = [
	"production-evaluation-input.ts",
	"production-configuration.ts",
	"production-image-markers.ts",
	"production-render-values.ts",
	"production-workload-adoption.ts",
	"ordinary-manifest-revision.ts",
];
const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
const hash = (text) => createHash("sha256").update(text).digest("hex");
const image = prefix + "/platform-worker@sha256:" + "1".repeat(64);
const ok = (value = "") => ({
	status: 0,
	stdout: typeof value === "string" ? value : JSON.stringify(value),
	stderr: "",
});
const fail = (stderr) => ({ status: 1, stdout: fixture, stderr });
const savedOverrides = Object.fromEntries(
	Object.entries(process.env).filter(([key]) =>
		/^(?:HELM_KUBE|KUBE_|KUBECTL_|KUBERNETES_|KUBECONFIG$|(?:HTTP|HTTPS|ALL|NO)_PROXY$|SSL_CERT_(?:FILE|DIR)$|AGENT_INFRA_HELM_HISTORY_NAMESPACE$)/iu.test(
			key,
		),
	),
);
test.before(() => {
	for (const key of Object.keys(savedOverrides)) delete process.env[key];
	process.env.KUBECTL_KUBERC = "false";
});
test.after(() => {
	delete process.env.KUBECTL_KUBERC;
	Object.assign(process.env, savedOverrides);
});

function write(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		typeof value === "string" ? value : JSON.stringify(value),
		{ mode: 0o600 },
	);
}

function commit(dir) {
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-C",
				dir,
				"-c",
				"user.name=Synthetic",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			options,
		).trim();
	git("init", "-q");
	git("add", ".");
	git("commit", "-qm", "synthetic");
	const sha = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/main", sha);
	return sha;
}

const workload = Object.entries(kinds).flatMap(([kind, { names }]) =>
	names.map((name) => {
		const pod = {
			automountServiceAccountToken: false,
			containers: [{ name: "fixture", image }],
		};
		return {
			apiVersion: { Pod: "v1", Job: "batch/v1" }[kind] ?? "apps/v1",
			kind,
			metadata: {
				name,
				namespace,
				annotations: {
					"helm.sh/hook": "test",
					"helm.sh/hook-delete-policy": "before-hook-creation",
				},
			},
			spec:
				kind === "Pod"
					? pod
					: { template: { metadata: { labels: { app: name } }, spec: pod } },
		};
	}),
);
const cache = {
	apiVersion: "eci.alibabacloud.com/v1",
	kind: "ImageCache",
	metadata: {
		name: "agent-infra-cache-" + hash(image).slice(0, 20),
		labels: {
			"app.kubernetes.io/name": namespace,
			"app.kubernetes.io/managed-by": "Helm",
			"agent-infra.agora.io/cache-owner": namespace,
		},
		annotations: {
			"k8s.aliyun.com/imc-enable-reuse": "true",
			"k8s.aliyun.com/imc-enable-flash": "true",
		},
	},
	spec: {
		imageCacheSize: 20,
		imagePullSecrets: ["agent-infra:synthetic-pull"],
		images: [image],
	},
};
const secret = (name, extra = {}) => ({
	apiVersion: "v1",
	kind: "Secret",
	type: "Opaque",
	metadata: { namespace, name },
	data: { fixture: Buffer.from(fixture).toString("base64") },
	...extra,
});
const generatedSecrets = ["api", "worker", "operations"].map((part) => {
	const name = "agent-infra-" + part + "-configuration-1234567890";
	return secret(name, {
		immutable: true,
		metadata: {
			namespace,
			name,
			labels: {
				"app.kubernetes.io/component":
					part === "operations" ? part : "platform-" + part,
			},
		},
	});
});

function settings(t, historyNamespace = history) {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "production-install-fixture-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const tools = join(directory, "tools");
	const chart = join(tools, "deploy/ack/chart");
	mkdirSync(chart, { recursive: true });
	for (const module of modules)
		cpSync(join(source, module), join(dirname(chart), module));
	cpSync(join(workspace, "package.json"), join(tools, "package.json"));
	write(join(tools, ".gitignore"), "node_modules/\n");
	write(
		join(chart, "Chart.yaml"),
		"apiVersion: v2\nname: fixture\nversion: 0.0.1\n",
	);
	write(join(chart, "values.yaml"), "{}");
	write(join(chart, "values.schema.json"), {
		properties: { workloadNamespace: { type: "string" } },
	});
	const objects = [
		cache,
		...workload,
		secret("synthetic-fixed"),
		...generatedSecrets,
	];
	const app = join(directory, "business-app");
	write(join(app, "README.md"), "synthetic selected application");
	const sha = commit(app);
	write(
		join(chart, "templates/objects.yaml"),
		'{{- if not (eq .Values.deploymentRelease.source.sha "' +
			sha +
			'") -}}{{ fail "wrong selected App" }}{{- end -}}\n' +
			objects.map((object) => JSON.stringify(object)).join("\n---\n"),
	);
	const toolSha = commit(tools);
	cpSync(yaml, join(tools, "node_modules/yaml"), { recursive: true });
	const manifests = {};
	for (const [family, images] of Object.entries({
		"platform-amd64": {
			web: "web",
			platformApi: "platform-api",
			platformWorker: "platform-worker",
			enterpriseDirectorySync: "enterprise-directory-sync",
		},
		"runtime-host": { runtimeHost: "agent-runtime-host" },
		"templates-amd64": Object.fromEntries(
			["codex", "claude", "opencode", "pi"].map((id) => [
				id,
				"agent-runtime-" + id,
			]),
		),
	})) {
		manifests[family] = {
			schemaVersion: 1,
			commitSha: sha,
			platform: "linux/amd64",
			images: Object.fromEntries(
				Object.entries(images).map(([key, name]) => [
					key,
					{
						repository: prefix + "/" + name,
						digest: "sha256:" + "1".repeat(64),
					},
				]),
			),
		};
	}
	const release = {
		source: { repository, sha, releaseRun: 1, attempt: 1 },
		manifests,
	};
	const releasePath = join(directory, "release.json");
	write(releasePath, release);
	const deploymentRoot = join(directory, "deployment");
	const lane = {
		environment: "prod",
		release: namespace,
		namespace,
		helmHistoryNamespace: historyNamespace,
		cluster: { kubeSystemUid: clusterUid },
		images: { pullSecret: "wrong-registry-source" },
		standardTemplateRegistry: {
			credentialsSecretRef: { name: "approved-registry" },
		},
	};
	const lanePath = join(deploymentRoot, "environments/prod/lane.json");
	const valuesPath = join(deploymentRoot, "values-prod.yaml");
	write(lanePath, lane);
	write(valuesPath, {});
	write(join(deploymentRoot, "values-generic-chart-prod.yaml"), {});
	write(join(deploymentRoot, ".secrets/prod/secrets.json"), {
		items: { "synthetic-fixed": { keys: { fixture: "material/fixture.txt" } } },
	});
	write(join(deploymentRoot, ".secrets/prod/material/fixture.txt"), fixture);
	write(join(deploymentRoot, ".secrets/prod/material/installation.json"), {
		installationId: "synthetic",
		namespaceUid,
	});
	const kubeconfig = join(directory, "kubeconfig");
	write(kubeconfig, "synthetic kubeconfig, only the bound test I/O may use it");
	return {
		lane,
		lanePath,
		valuesPath,
		release,
		releasePath,
		app,
		toolSha,
		chart,
		tools,
		directory,
		historyNamespace,
		selection: {
			deploymentRoot,
			kubeconfig,
			kubeSystemUid: clusterUid,
			env: {
				AGENT_INFRA_CHART_DIR: chart,
				AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: toolSha,
				AGENT_INFRA_SOURCE_WORKTREE: app,
				AGENT_INFRA_RELEASE_FILE: releasePath,
			},
		},
	};
}

function client(testcase, action, mode) {
	const controller = new AbortController();
	const commands = [];
	const helmBindings = [];
	const helmAttempts = [];
	const helmCalls = [];
	const writes = [];
	const objects = new Map();
	let targetLost = false;
	const checks = { recovery: 0, namespace: 0 };
	const key = (kind, name) => kind.toLowerCase() + "|" + name;
	const stored = (object) =>
		objects.get(key(object.kind, object.metadata.name));
	const fresh = () =>
		[...objects.values()].find((o) => o.kind.endsWith("RoleBinding"));
	const put = (object) => {
		const resource = {
			...object,
			metadata: {
				...object.metadata,
				uid: "object-uid",
				resourceVersion: "42",
			},
		};
		objects.set(key(object.kind, object.metadata.name), resource);
		return resource;
	};
	const io = {
		signal: controller.signal,
		protectedSource,
		requireDeploymentUnchanged() {},
		requireTargetUnchanged() {
			if (targetLost) {
				targetLost = false;
				throw new Error(fixture);
			}
		},
		async delay() {},
		async kubectl(raw, stdin) {
			const args = raw[0].startsWith("--request-timeout=") ? raw.slice(1) : raw;
			commands.push(args);
			const [verb, resource, name] = args.slice(args[0] === "-n" ? 2 : 0);
			const object = stdin === undefined ? undefined : JSON.parse(stdin);
			if (verb === "version")
				return ok({ serverVersion: { gitVersion: "v1.33.4" } });
			if (verb === "get") {
				if (resource === "namespace") {
					checks.namespace++;
					if (mode === "target-drift") targetLost = true;
					const expected =
						name === "kube-system"
							? clusterUid
							: name === history
								? "history-uid"
								: namespaceUid;
					const form = args.at(-1);
					if (form.startsWith("jsonpath=")) return ok(expected);
					if (form.startsWith("go-template="))
						return ok("production-helm-history");
					return ok({
						kind: "Namespace",
						metadata: {
							name,
							uid: expected,
							labels: { [marker]: "production-helm-history" },
						},
					});
				}
				if (resource === "secret") {
					assert.match(args.at(-1), /^go-template=/u);
					assert.doesNotMatch(args.at(-1), /\.data/u);
					return ok();
				}
				if (resource.toLowerCase().endsWith("rolebinding") && fresh())
					checks.recovery++;
				return ok(objects.get(key(resource, name)) ?? "");
			}
			if (args.includes("--dry-run=client"))
				return ok({
					apiVersion: "v1",
					kind: "Service",
					metadata: { namespace, name: args[5] },
				});
			if (args.includes("--dry-run=server")) {
				if (mode === "bad-denial") return fail(fixture);
				if (action === "production-workloads") {
					const group =
						object.kind === "Service"
							? { resource: "services" }
							: kinds[object.kind];
					const policy =
						object.kind === "Service"
							? "agent-infra-production-publication-service"
							: "agent-infra-production-release-" + group.resource;
					const code =
						object.kind === "Service"
							? "PRODUCTION_PUBLICATION_SERVICE_NAME"
							: "PRODUCTION_RELEASE_WORKLOAD_NAME";
					return fail(
						`The ${group.resource} "${object.metadata.name}" is invalid: : ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${code}`,
					);
				}
				const policy = [...objects.values()].find(
					(o) => o.kind === "ValidatingAdmissionPolicy",
				);
				const code =
					policy.spec.validations[action === "production-caches" ? 1 : 0]
						.message;
				const nameOfPolicy = policy.metadata.name;
				const denial = `ValidatingAdmissionPolicy '${nameOfPolicy}' with binding '${nameOfPolicy}' denied request: ${code}`;
				if (action === "production-caches")
					return fail(
						'The imagecaches "production-cache-probe-" is invalid: : ' + denial,
					);
				return fail(
					'error: failed to create secret secrets "agent-infra-release-secret-admission-probe" is forbidden: ' +
						denial,
				);
			}
			if (verb === "delete") {
				assert.deepEqual(object.preconditions, {
					uid: "object-uid",
					resourceVersion: "42",
				});
				const previous = fresh();
				assert(previous);
				objects.delete(key(previous.kind, previous.metadata.name));
				writes.push("retract");
				return ok();
			}
			assert(["apply", "create", "replace"].includes(verb));
			if (object.kind === "List") {
				for (const item of object.items) put(item);
				writes.push("policies");
				return ok();
			}
			if (object.kind.endsWith("RoleBinding")) {
				assert(!stored(object));
				const result = put(object);
				writes.push("grant");
				if (mode === "after-grant-drift")
					write(testcase.valuesPath, { changed: true });
				if (mode === "unknown") throw Error(fixture);
				return ok(result);
			}
			writes.push(object.kind);
			return ok(put(object));
		},
		bindHelm(selected) {
			assert.equal(selected.action, action);
			assert.equal(Object.isFrozen(selected), true);
			assert.equal(helmBindings.length, 0);
			if (action === "production-caches") {
				assert.deepEqual(selected, {
					action,
					historyNamespace: testcase.historyNamespace,
				});
			} else {
				assert.equal(action, "production-secrets");
				assert.deepEqual(Object.keys(selected).sort(), [
					"action",
					"deploymentRoot",
					"selectedChart",
				]);
				assert.equal(
					selected.deploymentRoot,
					testcase.selection.deploymentRoot,
				);
				const chart = selected.selectedChart();
				assert.notEqual(chart, testcase.chart);
				assert.equal(realpathSync(chart), chart);
				assert.equal(existsSync(join(chart, "Chart.yaml")), true);
			}
			helmBindings.push(selected);
			return async (args, env, stdin) => {
				assert.deepEqual(env, { HELM_DRIVER: "secret" });
				const verb = args[0] === "-n" ? args[2] : args[0];
				helmAttempts.push(verb);
				if (args[0] === "template") {
					const chart =
						mode === "original-chart"
							? testcase.chart
							: selected.selectedChart();
					assert.deepEqual(args, [
						"template",
						namespace,
						chart,
						"-n",
						history,
						"--kube-version",
						"v1.33.4",
						"-f",
						join(selected.deploymentRoot, "values-prod.yaml"),
						"-f",
						join(selected.deploymentRoot, "values-generic-chart-prod.yaml"),
						"-f",
						"-",
						"--set-string",
						"workloadNamespace=" + namespace,
					]);
				} else {
					assert.equal(stdin, undefined);
					assert.equal(args[args.indexOf("-n") + 1], testcase.historyNamespace);
				}
				helmCalls.push(verb);
				commands.push(args);
				if (args[0] === "template") {
					assert.equal(action, "production-secrets");
					const render = JSON.parse(stdin);
					assert.deepEqual(render.deploymentRelease, testcase.release);
					assert.equal(
						Buffer.from(
							render.chartSecrets.items["synthetic-fixed"].data.fixture,
							"base64",
						).toString(),
						fixture,
					);
					assert.equal(
						existsSync(
							join(dirname(args[2]), "production-workload-adoption.ts"),
						),
						false,
					);
					return ok(
						execFileSync("helm", args, {
							...options,
							input: stdin,
							stdio: ["pipe", "pipe", "pipe"],
						}),
					);
				}
				assert.equal(args[args.indexOf("-n") + 1], testcase.historyNamespace);
				if (args.includes("list"))
					return ok([{ name: namespace, namespace: history, revision: 3 }]);
				if (args.includes("history"))
					return ok([
						{ status: "deployed", revision: 3 },
						{ status: "superseded", revision: 2 },
					]);
				if (args.includes("values")) return ok({});
				assert(args.includes("manifest"));
				return ok(
					JSON.stringify(
						action === "production-caches" ? cache : secret("synthetic-fixed"),
					),
				);
			};
		},
	};
	return {
		io,
		commands,
		helmBindings,
		helmAttempts,
		helmCalls,
		writes,
		fresh,
		checks,
	};
}

const hasHelm = (() => {
	try {
		execFileSync("helm", ["version", "--short"], options);
		return true;
	} catch {
		return false;
	}
})();
const nativeEnvironment = process.env.PATH;
for (const [action, layout, laneHistory, override] of [
	["production-caches", "default", namespace],
	["production-caches", "same namespace", namespace],
	["production-caches", "dedicated history", history],
	["production-caches", "dedicated history override", namespace, history],
	["production-caches", "same namespace override", history, namespace],
	["production-workloads", "dedicated history", history],
	["production-secrets", "dedicated history", history],
]) {
	test(`${action} uses the selected renderer and authorizes after real Helm and original evidence (${layout})`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t, laneHistory);
		if (layout === "default") {
			delete testcase.lane.helmHistoryNamespace;
			write(testcase.lanePath, testcase.lane);
		}
		if (override) {
			testcase.selection.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = override;
			testcase.historyNamespace = override;
		}

		const target = client(testcase, action);
		const scratch = join(testcase.directory, "scratch");
		mkdirSync(scratch, { mode: 0o700 });
		const temporary = process.env.TMPDIR;
		process.env.TMPDIR = scratch;
		t.after(() => {
			if (temporary === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = temporary;
		});
		const result = await installProductionFromDeployment(
			action,
			testcase.selection,
			target.io,
		);
		assert.equal(target.writes.at(-1), "grant");
		assert.equal(target.writes.filter((write) => write === "grant").length, 1);
		assert.equal(process.env.PATH, nativeEnvironment);
		assert.deepEqual(readdirSync(scratch), []);
		assert.equal(
			target.helmBindings.length,
			action === "production-workloads" ? 0 : 1,
		);
		if (action === "production-caches") {
			assert.deepEqual(result.revisions, [3, 2]);
			assert.deepEqual(target.helmCalls, [
				"history",
				"get",
				"get",
				"history",
				"history",
				"history",
			]);
		}
		if (action === "production-workloads")
			assert.deepEqual(target.helmAttempts, []);
		if (action === "production-secrets") {
			assert.equal(result.registryRead, "approved-registry");
			assert.equal(result.chartSecrets.length, 4);
			assert.deepEqual(target.helmCalls, [
				"template",
				"list",
				"history",
				"get",
				"get",
				"get",
				"get",
				"list",
				"history",
				"list",
				"history",
			]);
		}
		assert.doesNotMatch(
			JSON.stringify(result) ?? "",
			/synthetic-configuration-content/u,
		);
	});
}

test("the original Chart cannot authorize a template using the staged Chart", {
	skip: !hasHelm,
}, async (t) => {
	const testcase = settings(t);
	const action = "production-secrets";
	const target = client(testcase, action, "original-chart");
	await assert.rejects(
		installProductionFromDeployment(action, testcase.selection, target.io),
		{
			message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
		},
	);
	assert.deepEqual(target.helmAttempts, ["template"]);
	assert.deepEqual(target.helmCalls, []);
	assert.deepEqual(target.writes, []);
});

test("the Helm handoff rejects a replaced staged file before executing a command", async (t) => {
	const testcase = settings(t);
	const action = "production-secrets";
	const target = client(testcase, action);
	const bind = target.io.bindHelm;
	target.io.bindHelm = (selected) => {
		const helm = bind(selected);
		const file = join(selected.selectedChart(), "templates/objects.yaml");
		rmSync(file);
		write(file, "kind: SyntheticReplacement");
		assert.throws(selected.selectedChart, {
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		});
		return helm;
	};
	await assert.rejects(
		installProductionFromDeployment(action, testcase.selection, target.io),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		},
	);
	assert.equal(target.helmBindings.length, 1);
	assert.deepEqual(target.helmAttempts, []);
	assert.deepEqual(target.writes, []);
});

for (const [reason, expected] of [
	["unknown", "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED"],
	["nonzero", "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED"],
	["cancel", "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED"],
]) {
	test(`production release stops after the first bound Helm ${reason} result`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const action = "production-secrets";
		const target = client(testcase, action);
		const bind = target.io.bindHelm;
		const controller = new AbortController();
		target.io.signal = controller.signal;
		let attempts = 0;
		target.io.bindHelm = (selected) => {
			const helm = bind(selected);
			return async (...request) => {
				attempts++;
				assert.equal(request[0][0], "template");
				if (reason === "unknown") throw Error(fixture);
				if (reason === "nonzero") return fail(fixture);
				const result = await helm(...request);
				controller.abort(Error(fixture));
				return result;
			};
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, target.io),
			{
				message: expected,
			},
		);
		assert.equal(attempts, 1);
		assert.deepEqual(target.helmCalls, reason === "cancel" ? ["template"] : []);
		assert.deepEqual(target.writes, []);
	});
}

test("rejects unselected release, wrong lane and redirected native history before writes", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-workloads");
	await assert.rejects(
		installProductionFromDeployment(
			"production-workloads",
			{ ...testcase.selection, kubeSystemUid: "other" },
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID",
		},
	);
	const releasePath = testcase.releasePath;
	write(releasePath, {
		...testcase.release,
		source: { ...testcase.release.source, sha: "1".repeat(40) },
	});
	await assert.rejects(
		installProductionFromDeployment(
			"production-caches",
			testcase.selection,
			target.io,
		),
	);
	write(releasePath, testcase.release);
	const previous = process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
	process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = "another-namespace";
	try {
		await assert.rejects(
			installProductionFromDeployment(
				"production-workloads",
				testcase.selection,
				target.io,
			),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID",
			},
		);
	} finally {
		if (previous === undefined)
			delete process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
		else process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = previous;
	}
	assert.deepEqual(target.commands, []);
});

for (const action of [
	"production-caches",
	"production-workloads",
	"production-secrets",
]) {
	for (const mode of ["after-grant-drift", "unknown"]) {
		test(`${action} ${mode} retracts this attempt with the original preconditions`, {
			skip: !hasHelm,
		}, async (t) => {
			const testcase = settings(t);
			const target = client(testcase, action, mode);
			await assert.rejects(
				installProductionFromDeployment(action, testcase.selection, target.io),
				(error) => {
					assert.doesNotMatch(
						error.message,
						/synthetic-configuration-content/u,
					);
					if (mode === "after-grant-drift")
						assert.equal(
							error.message,
							"RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
						);
					return true;
				},
			);
			assert.deepEqual(target.writes.slice(-2), ["grant", "retract"]);
			assert.equal(target.writes.filter((step) => step === "grant").length, 1);
			assert.equal(target.fresh(), undefined);
		});
	}
}

test("bound target failure stays fatal after a transient check error", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-caches", "target-drift");
	await assert.rejects(
		installProductionFromDeployment(
			"production-caches",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_TARGET_CHANGED",
		},
	);
	assert.equal(target.commands.length, 1);
	assert.deepEqual(target.writes, []);
});

for (const [action, fault, expectedError] of [
	["production-caches", "source", "SOURCE_CHANGED"],
	["production-workloads", "source", "SOURCE_CHANGED"],
	["production-secrets", "source", "SOURCE_CHANGED"],
	["production-secrets", "material", "SOURCE_CHANGED"],
	["production-caches", "automatic-material", "SOURCE_CHANGED"],
	["production-workloads", "automatic-material", "SOURCE_CHANGED"],
	["production-secrets", "automatic-material", "SOURCE_CHANGED"],
	["production-secrets", "foreign-attempt", "SOURCE_CHANGED"],
	["production-workloads", "target", "TARGET_CHANGED"],
	["production-caches", "cancel", "INTERRUPTED"],
]) {
	test(`${action} checks recovery evidence with ${fault} change on confirmation`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const target = client(testcase, action, "unknown");
		const controller = new AbortController();
		target.io.signal = controller.signal;
		const call = target.io.kubectl;
		const material = join(
			testcase.selection.deploymentRoot,
			".secrets/prod/material/fixture.txt",
		);
		if (fault === "material") {
			const source = protectedSource(material, "synthetic fixture error");
			target.io.requireDeploymentUnchanged = source.requireUnchanged;
		}
		let confirmation;
		target.io.kubectl = async (args, input) => {
			const result = await call(args, input);
			if (
				target.fresh() &&
				args.includes("get") &&
				args.some((value) => /rolebinding$/iu.test(value))
			) {
				assert.equal(result.status, 0);
				confirmation = target.commands.length;
				if (fault === "target") {
					target.io.requireTargetUnchanged = () => {
						throw Error(fixture);
					};
				} else if (fault === "cancel") {
					controller.abort(Error(fixture));
				} else {
					write(
						fault === "material" || fault === "automatic-material"
							? material
							: testcase.valuesPath,
						{
							changed: true,
						},
					);
					if (fault === "foreign-attempt") {
						const live = target.fresh();
						const [key] = Object.keys(live.metadata.annotations);
						live.metadata.annotations[key] = "different-attempt";
						return ok(live);
					}
				}
			}
			return result;
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, target.io),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_" + expectedError,
			},
		);
		assert.equal(target.checks.recovery, 1);
		assert.equal(target.writes.filter((step) => step === "grant").length, 1);
		assert(target.commands[confirmation - 1].includes("get"));
		const withdraw = ["source", "material", "automatic-material"].includes(
			fault,
		);
		assert.deepEqual(
			target.commands.slice(confirmation).map((args) => args[0]),
			withdraw ? ["delete"] : [],
		);
		assert.equal(target.writes.includes("retract"), withdraw);
		assert.equal(target.fresh() === undefined, withdraw);
	});
}

test("production-secrets retracts this grant when a tool dependency changes during final readback", {
	skip: !hasHelm,
}, async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	const call = target.io.kubectl;
	let changedAt;
	target.io.kubectl = async (args, input) => {
		const result = await call(args, input);
		if (
			target.fresh() &&
			args.includes("get") &&
			args.includes("ValidatingAdmissionPolicy")
		) {
			assert.equal(result.status, 0);
			changedAt = target.commands.length;
			write(join(testcase.tools, "node_modules/yaml/package.json"), {});
		}
		return result;
	};
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		},
	);
	assert.equal(target.writes.filter((step) => step === "grant").length, 1);
	assert.deepEqual(
		target.commands.slice(changedAt).map((args) => args[0]),
		["delete"],
	);
	assert.equal(target.writes.at(-1), "retract");
	assert.equal(target.fresh(), undefined);
});

test("cancellation before installation runs no bound command and emits a fixed error", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	target.io.signal = AbortSignal.abort(new Error(fixture));
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED",
		},
	);
	assert.deepEqual(target.commands, []);
});

test("cancellation during a bound read suppresses the response and stops the remaining commands", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	const controller = new AbortController();
	const kubectl = target.io.kubectl;
	target.io.signal = controller.signal;
	target.io.kubectl = async (args, input) => {
		const result = await kubectl(args, input);
		controller.abort(new Error(fixture));
		return result;
	};
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED",
		},
	);
	assert.equal(target.commands.length, 1);
	assert.deepEqual(target.writes, []);
});

for (const action of [
	"production-caches",
	"production-workloads",
	"production-secrets",
]) {
	test(`${action} stops after the first command when manifest-referenced material changes`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const { io, commands, writes } = client(testcase, action);
		const original = io.kubectl;
		io.kubectl = async (args, input) => {
			const reply = await original(args, input);
			if (commands.length === 1)
				write(
					join(
						testcase.selection.deploymentRoot,
						".secrets/prod/material/fixture.txt",
					),
					"changed fixture",
				);
			return reply;
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, io),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
			},
		);
		assert.equal(commands.length, 1);
		assert.deepEqual(writes, []);
	});
}
