import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { deployPilot } from "../deploy/ack/pilot-deploy.ts";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";

const namespace = "agent-infra";
const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const prefix = "registry.example/prod";
const attempt = "124-2";
const context = {
	sourceCommit: sha,
	clusterUid: "cluster",
	namespace,
	namespaceUid: "ns-uid",
	installationId: "prod-install",
};
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const image = (name) => ({
	repository: `ghcr.io/agoraio-extensions/agent-infra/${name}`,
	digest,
});
const release = {
	source: {
		sha,
		releaseRun: 24,
		attempt: 1,
		repository: "AgoraIO-Extensions/agent-infra",
	},
	version: "v1.2.3",
	manifests: {
		"templates-amd64": {
			images: Object.fromEntries(
				["codex", "claude", "opencode", "pi"].map((id) => [
					id,
					image(`agent-runtime-${id}`),
				]),
			),
		},
		"platform-amd64": {
			images: {
				platformWorker: image("platform-worker"),
				web: image("web"),
				platformApi: image("platform-api"),
				enterpriseDirectorySync: image("enterprise-directory-sync"),
			},
		},
		"runtime-host": { images: { runtimeHost: image("agent-runtime-host") } },
	},
};

function fixture(t, options = {}) {
	const work = mkdtempSync(join(tmpdir(), "pilot-deploy-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const chart = join(work, "agent-infra");
	const app = join(work, "app");
	const write = (file, value) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(value));
	};
	for (const name of ["platform", "enterprise-directory"])
		write(join(app, "migrations", name, "meta", "_journal.json"), {
			entries: [{ when: 11 }],
		});
	mkdirSync(join(app, "packages"), { recursive: true });
	symlinkSync(
		resolve("packages/model-catalog"),
		join(app, "packages/model-catalog"),
	);
	const calls = [];
	const revision = options.fresh ? 0 : 9;
	let adopted;
	const urls = (db, ns = namespace) =>
		Buffer.from(
			`postgresql://agent-infra-postgres.${ns}.svc.cluster.local:5432/agent_infra_${db}`,
		).toString("base64");
	const record = (step) => {
		calls.push(step);
		if (step === options.fail) throw new Error(`failed at ${step}`);
	};
	const run = (cmd, args, input) => {
		if (cmd === "helm") {
			const [command] = args;
			assert.deepEqual(args.slice(-2), ["--namespace", namespace]);
			if (command === "template" || command === "upgrade") {
				assert.ok(args.includes(join(chart, "values-prod.yaml")));
				assert.ok(!args.includes("--create-namespace"));
				assert.ok(!args.includes("bootstrap.databaseOnly=true"));
			}
			if (command === "list")
				return JSON.stringify(
					revision
						? [
								{
									name: "agent-infra",
									status: options.status ?? "deployed",
									revision,
								},
							]
						: [],
				);
			if (command === "template" || command === "get") {
				if (command === "template")
					assert.equal(args[args.indexOf("--kube-version") + 1], "v1.36.2");
				const docs = [
					{
						kind: "Pod",
						metadata: { annotations: { "helm.sh/hook": "test" } },
						spec: {
							containers: [
								{
									name: "smoke",
									image: options.image ?? `${prefix}/platform-api@${digest}`,
								},
							],
						},
					},
				];
				for (const [db, variable, role] of [
					["platform", "PLATFORM_DATABASE_URL", "platform-api"],
					[
						"directory",
						"DIRECTORY_MIGRATION_DATABASE_URL",
						"enterprise-directory-sync",
					],
				]) {
					const name = `pilot-${db}`;
					docs.push({
						kind: "Secret",
						metadata: { name },
						data: { url: urls(db, options.secretNamespace) },
					});
					docs.push({
						kind: "Job",
						metadata: {
							name: `agent-infra-${db}-migration`,
							annotations: { "helm.sh/hook": "pre-install,pre-upgrade" },
						},
						spec: {
							template: {
								spec: {
									containers: [
										{
											name: "migrate",
											image: `${prefix}/${role}@${digest}`,
											env: [
												{
													name: variable,
													valueFrom: { secretKeyRef: { name, key: "url" } },
												},
											],
										},
									],
								},
							},
						},
					});
				}
				return docs.map((doc) => JSON.stringify(doc)).join("\n---\n");
			}
			if (command === "rollback") {
				assert.equal(args[2], "9");
				assert.ok(args.includes("--wait"));
				record("rollback");
			} else if (command === "test")
				record(adopted ? "test catalog" : "test app");
			else {
				assert.ok(args.includes("--atomic") && args.includes("--wait"));
				assert.ok(
					args[args.indexOf("--post-renderer") + 1].endsWith(
						"/pilot-images.ts",
					),
				);
				assert.equal(command, "upgrade");
				assert.ok(args.includes("--install"));
				record(adopted ? "publish catalog" : "upgrade app");
			}
			return "";
		}
		if (cmd === "kubectl") {
			if (args[0] === "version")
				return JSON.stringify({
					serverVersion: { gitVersion: "v1.36.2-ack.1" },
				});
			assert.deepEqual(args.slice(0, 2), ["-n", namespace]);
			if (args.includes("secret"))
				return urls(
					args[args.indexOf("secret") + 1].slice(6),
					options.liveNamespace,
				);
			if (args.includes("exec")) {
				assert.deepEqual(args.slice(2, 6), [
					"exec",
					"agent-infra-postgres-0",
					"-c",
					"postgres",
				]);
				if (args.at(-1).endsWith(".dump")) record(`backup ${args.at(-2)}`);
				return options.current ? "[11]" : "[]";
			}
		}
		if (cmd === "node") {
			if (args[0].endsWith("render-values.mjs")) {
				assert.deepEqual(args.slice(1, 3), ["--env", "prod"]);
				assert.equal(input, "evaluation-input");
				assert.equal(args.includes("--preflight-pending"), !adopted);
				const api = adopted
					? { "template-validation-codex.json": encode(adopted) }
					: {};
				if (adopted ? options.otherTemplate : options.previous)
					api["template-validation-claude.json"] = encode({});
				const worker = adopted
					? {
							"execution-capacity-profiles.json": encode({
								sourceSha: options.capacitySha ?? sha,
								profiles: options.profiles ?? [{ imageDigest: digest }],
							}),
						}
					: {};
				if (!adopted && options.previousCapacity)
					worker["execution-capacity-profiles.json"] = encode({
						sourceSha: sha,
					});
				return JSON.stringify({ configuration: { api, worker } });
			}
			assert.ok(args[0].endsWith("template-preflight.mjs"));
			assert.deepEqual(args.slice(1, 4), ["--env", "prod", "--rendered"]);
			assert.ok(readFileSync(args.at(-1), "utf8").includes("sha256:"));
			record("measure");
			const now = Date.now() - (options.stale ? 60_000 : 0);
			adopted = adoptTemplateValidationV2({
				candidate: {
					schemaVersion: 1,
					templateId: "codex",
					sourceCommit: sha,
					imageDigest: digest,
					driver: options.driver ?? "codex",
					configurationRevision: options.configurationRevision ?? "cfg1",
					status: "passed",
					evidenceKind: "real-runtime-model",
					executionId: "run1",
					modelId: options.modelId ?? "model1",
					validatedAt: now,
					validUntil: now + 60000,
				},
				context: options.target ?? context,
				adoptedAt: now,
				candidateFileSha256: "e".repeat(64),
				preflightFileSha256: "f".repeat(64),
			});
			return "";
		}
		assert.fail(`${cmd} ${args[0]}`);
	};
	return {
		calls,
		start: () =>
			deployPilot({
				work,
				app,
				chart,
				context,
				release,
				attempt,
				prefix,
				run,
				evaluationRuntime: "evaluation-input",
				codex: { modelId: "model1", configurationRevision: "cfg1" },
			}),
	};
}

test("pilot backs up both existing prod stores before hooks and publishes only the newly adopted Codex record", async (t) => {
	const { calls, start } = fixture(t);
	await start();
	assert.deepEqual(calls, [
		"backup agent_infra_platform",
		"backup agent_infra_directory",
		"upgrade app",
		"test app",
		"measure",
		"publish catalog",
		"test catalog",
	]);
});

test("missing or unhealthy prod release never starts an install or database bootstrap", async (t) => {
	for (const options of [
		{ fresh: true },
		{ status: "pending-upgrade" },
		{ status: "failed" },
	]) {
		const { calls, start } = fixture(t, options);
		await assert.rejects(start(), /PILOT_RELEASE_NOT_DEPLOYED/);
		assert.deepEqual(calls, []);
	}
});

test("a failed backup for either migration store prevents all upgrades", async (t) => {
	for (const db of ["agent_infra_platform", "agent_infra_directory"]) {
		const { calls, start } = fixture(t, { fail: `backup ${db}` });
		await assert.rejects(start(), /failed at backup/);
		assert.ok(calls.every((action) => action.startsWith("backup ")));
	}
});

test("both the existing and newly rendered migration URLs must point to the database being backed up", async (t) => {
	for (const options of [
		{ secretNamespace: "agent-infra-pilot" },
		{ liveNamespace: "agent-infra-preview-p1" },
	]) {
		const { calls, start } = fixture(t, options);
		await assert.rejects(start(), /PILOT_MIGRATION_TARGET_INVALID/);
		assert.deepEqual(calls, []);
	}
});

test("an atomic upgrade error stops immediately, later errors roll back to the original revision", async (t) => {
	const stages = [
		"upgrade app",
		"test app",
		"measure",
		"publish catalog",
		"test catalog",
	];
	for (const [index, fail] of stages.entries()) {
		const { calls, start } = fixture(t, { current: true, fail });
		await assert.rejects(start(), /failed at/);
		assert.deepEqual(calls, [
			...stages.slice(0, index + 1),
			...(index ? ["rollback"] : []),
		]);
	}
});

test("old results cannot enter the pending upgrade or the Codex publication even on the same prod installation", async (t) => {
	for (const options of [{ previous: true }, { previousCapacity: true }]) {
		const { calls, start } = fixture(t, options);
		await assert.rejects(start(), /PILOT_PREVIOUS_ADOPTION/);
		assert.deepEqual(calls, []);
	}
	for (const options of [
		{ stale: true },
		{ otherTemplate: true },
		{ capacitySha: "f".repeat(40) },
		{ profiles: [] },
		{
			profiles: [
				{ imageDigest: digest },
				{ imageDigest: `sha256:${"d".repeat(64)}` },
			],
		},
		{ configurationRevision: "old" },
		{ driver: "pi" },
		{ modelId: "other" },
	]) {
		const { calls, start } = fixture(t, { current: true, ...options });
		await assert.rejects(start(), /PILOT_ADOPTION_INVALID/);
		assert.deepEqual(calls, ["upgrade app", "test app", "measure", "rollback"]);
	}
});

test("the deployment never publishes an adoption from a different target or proceeds with an unpinned hook", async (t) => {
	const wrong = fixture(t, {
		current: true,
		target: { ...context, namespaceUid: "retired-namespace" },
	});
	await assert.rejects(wrong.start(), /TEMPLATE_ADOPTION_INVALID/);
	assert.deepEqual(wrong.calls, [
		"upgrade app",
		"test app",
		"measure",
		"rollback",
	]);
	const mutable = fixture(t, { image: "web:latest" });
	await assert.rejects(mutable.start(), /PILOT_IMAGE_NOT_PINNED/);
	assert.deepEqual(mutable.calls, []);
});

function setup(t) {
	const chart = mkdtempSync(join(tmpdir(), "pilot-chart-"));
	t.after(() => rmSync(chart, { recursive: true, force: true }));
	const lane = {
		environment: "prod",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster" },
		images: { pullPrefix: prefix, pullSecret: "prod-pull" },
		productionHosts: ["prod.example"],
	};
	const values = {
		publicOrigin: "https://prod.example",
		ingress: { enabled: true, host: "prod.example", tlsSecret: "prod-tls" },
		certificates: [{ secretName: "prod-tls", dnsNames: ["prod.example"] }],
		postgres: { enabled: true },
	};
	const material = {
		namespace,
		environment: "prod",
		installationId: context.installationId,
		namespaceUid: context.namespaceUid,
	};
	const metadata = {
		name: namespace,
		uid: context.namespaceUid,
		labels: {
			"agent-infra.agora.io/environment": "prod",
			"agent-infra.agora.io/bootstrap-id": context.installationId,
		},
	};
	const templates = {
		codex: { modelId: "model1", configurationRevision: "cfg1" },
	};
	const calls = [];
	function kubectl(args) {
		calls.push(args);
		assert.equal(args[0], "get");
		assert.equal(args[1], "namespace");
		if (args[2] === "kube-system") return "cluster";
		assert.deepEqual(args, ["get", "namespace", namespace, "-o", "json"]);
		return JSON.stringify({ metadata });
	}
	const baseDigest = `sha256:${"5".repeat(64)}`;
	const row = {
		templateId: "codex",
		imageDigest: baseDigest,
		transport: "paseo-sdk-pod",
	};
	const pins = {
		digests: Object.fromEntries(
			["CLAUDE", "CODEX", "OPENCODE", "PI", "WORKER", "RUNTIME_HOST"].map(
				(key) => [key, baseDigest],
			),
		),
		bindings: { api: [row], worker: [row] },
	};
	return {
		chart,
		lane,
		values,
		material,
		metadata,
		templates,
		calls,
		async start() {
			const { preparePilot } = await import("../deploy/ack/pilot-bootstrap.ts");
			for (const [path, doc] of [
				["environments/prod/lane.json", lane],
				["environments/prod/template-preflight.json", { templates }],
				["values-prod.yaml", values],
				[".secrets/prod/material/installation.json", material],
				[".secrets/prod/image-bindings.json", pins],
				[".secrets/prod/secrets.json", { items: {} }],
			]) {
				const file = join(chart, path);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify(doc));
			}
			return preparePilot(chart, release, kubectl);
		},
	};
}

test("the current prod cluster, namespace and installation are read-only inputs, with bindings for the selected tag", async (t) => {
	const f = setup(t);
	const inputs = await f.start();
	assert.deepEqual(inputs.context, context);
	assert.equal(inputs.prefix, prefix);
	assert.deepEqual(inputs.codex, f.templates.codex);
	assert.equal(f.calls.length, 2);
	assert.deepEqual(
		JSON.parse(
			readFileSync(
				join(f.chart, ".secrets/prod/material/installation.json"),
				"utf8",
			),
		),
		f.material,
	);
	const pins = JSON.parse(
		readFileSync(join(f.chart, ".secrets/prod/image-bindings.json"), "utf8"),
	);
	assert.equal(pins.digests.CODEX, digest);
	for (const role of ["api", "worker"])
		assert.ok(
			pins.bindings[role].some(
				(b) => b.imageDigest === digest && b.transport === "paseo-sdk-pod",
			),
		);
});

test("missing, terminating, foreign or rebound prod targets and extra preflight models stop before any write", async (t) => {
	for (const change of [
		(f) => {
			f.lane.namespace = "agent-infra-pilot";
		},
		(f) => {
			f.lane.release = "another";
		},
		(f) => {
			f.lane.environment = "pilot";
		},
		(f) => {
			f.lane.cluster.kubeSystemUid = "different";
		},
		(f) => {
			f.lane.productionHosts = [];
		},
		(f) => {
			f.lane.images.pullPrefix = "ghcr.io/agoraio-extensions/agent-infra";
		},
		(f) => {
			f.material.environment = "pilot";
		},
		(f) => {
			delete f.material.namespaceUid;
		},
		(f) => {
			f.material.installationId = "other";
		},
		(f) => {
			f.metadata.uid = "other";
		},
		(f) => {
			f.metadata.name = "agent-infra-pilot";
		},
		(f) => {
			f.metadata.deletionTimestamp = "now";
		},
		(f) => {
			f.metadata.labels["agent-infra.agora.io/environment"] = "preview";
		},
		(f) => {
			f.values.postgres.enabled = false;
		},
		(f) => {
			f.templates.pi = {};
		},
		(f) => {
			delete f.templates.codex;
		},
	]) {
		const f = setup(t);
		change(f);
		await assert.rejects(f.start(), /PILOT_/);
		assert.ok(f.calls.every((args) => args[0] === "get"));
	}
});

test("production deploy identity matches the existing OIDC mode and never selects a pilot ServiceAccount", async () => {
	const { pilotIdentity } = await import("../deploy/ack/pilot-bootstrap.ts");
	assert.equal(pilotIdentity(""), undefined);
	assert.equal(
		pilotIdentity("service-account"),
		"system:serviceaccount:agent-infra-deployer:production-deployer",
	);
	assert.throws(() => pilotIdentity("untrusted"), /PILOT_IDENTITY_INVALID/);
});

test("the protected runner uses production-deployer and a fixed prod checkout without old results", async (t) => {
	const { checkoutPilotChart } = await import(
		"../deploy/ack/pilot-bootstrap.ts"
	);
	const work = mkdtempSync(join(tmpdir(), "pilot-access-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const calls = [];
	let repository = "ssh://git@git.example/ai/helm.git";
	let acceptance = { relayKey: "fixture" };
	const kubectl = (args) => {
		assert.deepEqual(args.slice(0, -1), [
			"get",
			"secret",
			"production-deployer",
			"-n",
			"agent-infra-deployer",
			"-o",
		]);
		assert.equal(
			args.at(-1),
			String.raw`jsonpath={.data.helm-repository}{"\n"}{.data.helm-deploy-key}{"\n"}{.data.known-hosts}{"\n"}{.data.acceptance\.json}`,
		);
		return [repository, "fixture", "example", JSON.stringify(acceptance)]
			.map((text) => Buffer.from(text).toString("base64"))
			.join("\n");
	};
	const git = (args, ssh) => {
		assert.match(ssh, /StrictHostKeyChecking=yes/);
		calls.push(args);
		return sha;
	};
	assert.throws(
		() => checkoutPilotChart(work, "main", kubectl, git),
		/PILOT_HELM_COMMIT_INVALID/,
	);
	assert.throws(
		() => checkoutPilotChart(work, "b".repeat(40), kubectl, git),
		/PILOT_HELM_COMMIT_MISMATCH/,
	);
	assert.ok(!calls.some((args) => args.includes("checkout")));
	const { chart, relayFile } = checkoutPilotChart(work, sha, kubectl, git);
	assert.equal(chart, join(work, "helm/agent-infra"));
	assert.equal(statSync(relayFile).mode & 0o777, 0o600);
	assert.equal(readFileSync(relayFile, "utf8"), "fixture");
	assert.equal(calls.findLast((args) => args.includes("fetch")).at(-1), sha);
	const checkout = calls.at(-1);
	assert.ok(checkout.includes(sha));
	for (const input of [
		"values-prod.yaml",
		"environments/prod",
		".secrets/prod",
	])
		assert.ok(checkout.includes(`agent-infra/${input}`));
	for (const old of [
		"release-config",
		"evidence",
		"config/api/template-validation-*.json",
		"config/worker/execution-capacity-profiles.json",
	])
		assert.ok(checkout.includes(`:(exclude)agent-infra/.secrets/prod/${old}`));
	assert.ok(
		!calls
			.flat()
			.some(
				(arg) =>
					(arg.includes("/pilot") && arg.startsWith("agent-infra/")) ||
					arg === "main",
			),
	);
	acceptance = {};
	assert.throws(
		() => checkoutPilotChart(work, sha, kubectl, git),
		/PILOT_RELAY_MISSING/,
	);
	repository = "ssh://git@git.example/ai/other.git";
	assert.throws(
		() => checkoutPilotChart(work, sha, kubectl, git),
		/PILOT_HELM_ACCESS_INVALID/,
	);
});

test("the deploy entry rejects direct execution outside a protected pilot dispatch without invoking any client", async (t) => {
	const { spawnSync } = await import("node:child_process");
	const temp = mkdtempSync(join(tmpdir(), "pilot-entry-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const result = spawnSync(process.execPath, ["deploy/ack/pilot-deploy.ts"], {
		env: { RUNNER_TEMP: temp, PATH: "" },
		encoding: "utf8",
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /PILOT_DISPATCH_REQUIRED/);
});
