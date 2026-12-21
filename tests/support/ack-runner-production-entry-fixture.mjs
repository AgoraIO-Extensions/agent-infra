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
import { fileURLToPath } from "node:url";
import { protectedSource } from "../../deploy/ack/runners/history-install-client.ts";
import { kinds } from "../../deploy/ack/runners/production-workload-policy.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const prefix = "ghcr.io/" + repository.toLowerCase();
export const namespace = "agent-infra";
export const history = "agent-infra-helm-history";
export const clusterUid = "synthetic-cluster";
const namespaceUid = "00000000-0000-4000-8000-000000000001";
const source = fileURLToPath(new URL("../../deploy/ack/", import.meta.url));
const yaml = dirname(
	createRequire(import.meta.url).resolve("yaml/package.json"),
);
export const workspace = fileURLToPath(new URL("../..", import.meta.url));
const marker = "agent-infra.agora.io/role";
export const fixture = "synthetic-configuration-content";
const modules = [
	"production-evaluation-input.ts",
	"production-configuration.ts",
	"production-image-markers.ts",
	"production-render-values.ts",
	"production-workload-adoption.ts",
	"ordinary-manifest-revision.ts",
];
export const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
const hash = (text) => createHash("sha256").update(text).digest("hex");
const image = prefix + "/platform-worker@sha256:" + "1".repeat(64);
export const ok = (value = "") => ({
	status: 0,
	stdout: typeof value === "string" ? value : JSON.stringify(value),
	stderr: "",
});
export const fail = (stderr) => ({ status: 1, stdout: fixture, stderr });
export function write(path, value) {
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

export function settings(t, historyNamespace = history) {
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

export function client(testcase, action, mode) {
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
