import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { consume, publish } from "./support/pilot-delivery.mjs";

const { deployPilot } = await import("../deploy/ack/pilot-deploy.ts");
const { fixture: inputFixture } = await import(
	"./support/pilot-input-fixture.mjs"
);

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
	const chart = options.received?.chart ?? join(work, "agent-infra");
	const app = options.app ?? join(work, "app");
	const active = options.received?.inputs.context ?? context;
	const codex = options.received?.inputs.codex ?? {
		modelId: "model1",
		configurationRevision: "cfg1",
	};
	const evaluationRuntime = options.received
		? options.received.inputs.evaluationRuntime
		: "evaluation-input";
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
	const migrationReads = [];
	const revision = options.fresh ? 0 : 9;
	let adopted;
	let configuration;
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
			if (command === "list") {
				if (options.noHistory) throw new Error("history unavailable");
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
			}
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
				for (const role of ["api", "worker"]) {
					const name = `agent-infra-${role}`;
					const data = { ...configuration[role] };
					if (adopted && role === "worker" && options.staleMount)
						data["configuration.mjs"] = Buffer.from(
							Buffer.from(data["configuration.mjs"], "base64")
								.toString()
								.replace("paseo-sdk-pod", "native"),
						).toString("base64");
					const spec = {
						containers: [
							{
								name: `platform-${role}`,
								image: `${prefix}/platform-${role}@${digest}`,
								volumeMounts: [
									{ name, mountPath: "/app/dist", readOnly: true },
								],
								env:
									role === "api"
										? [
												{
													name: "PLATFORM_API_CONFIGURATION_MODULE",
													value: "file:///app/dist/configuration.mjs",
												},
											]
										: [
												{
													name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
													value: "file:///app/dist/deployment.mjs",
												},
												{
													name: "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY",
													value: `${prefix}/agent-runtime-host`,
												},
												{
													name: "AGENT_INFRA_RUNTIME_IMAGE_DIGEST",
													value: digest,
												},
											],
							},
						],
						volumes: [{ name, secret: { secretName: name } }],
					};
					docs.push(
						{ kind: "Secret", metadata: { name }, immutable: true, data },
						{
							kind: "Deployment",
							metadata: { name },
							spec: { template: { spec } },
						},
					);
				}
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
				if (args.at(-1).endsWith(".dump")) {
					assert.match(args.at(-4), /pg_restore --exit-on-error/);
					record(`backup ${args.at(-2)}`);
				} else {
					if (options.noExec) throw new Error("history query forbidden");
					migrationReads.push(args.at(-2));
				}
				return options.current ? "[11]" : "[]";
			}
		}
		if (cmd === "node") {
			if (args[0].endsWith("render-values.mjs")) {
				assert.deepEqual(args.slice(1), [
					"--env",
					"prod",
					"--template",
					"codex",
					...(!adopted ? ["--preflight-pending"] : []),
				]);
				assert.equal(input, evaluationRuntime);
				assert.equal(args.includes("--preflight-pending"), !adopted);
				const api = adopted
					? { "template-validation-codex.json": encode(adopted) }
					: {};
				if (adopted ? options.otherTemplate : options.previous)
					api["template-validation-claude.json"] = encode({});
				const worker = adopted
					? {
							"execution-capacity-profiles.json": encode({
								sourceSha: options.capacitySha ?? active.sourceCommit,
								profiles: options.profiles ?? [{ imageDigest: digest }],
							}),
						}
					: {};
				if (!adopted && options.previousCapacity)
					worker["execution-capacity-profiles.json"] = encode({
						sourceSha: sha,
					});
				const binding = {
					templateId: "codex",
					driver: "codex",
					protocol: "openai-responses-v1",
					imageDigest: digest,
					...(!options.native && { transport: "paseo-sdk-pod" }),
				};
				const template = {
					templateId: "codex",
					imageDigest: digest,
					configurationRevision: codex.configurationRevision,
					modelBinding: binding,
				};
				const selected = {
					...binding,
					imageRepository: `${prefix}/agent-runtime-codex`,
				};
				api["configuration.mjs"] = Buffer.from(
					`export const apiInput={templates:[${JSON.stringify(template)}]};`,
				).toString("base64");
				worker["configuration.mjs"] = Buffer.from(
					`const templateModelBindings=${JSON.stringify([selected])};
export const workloadInput={templateModelBindings};`,
				).toString("base64");
				configuration = { api, worker };
				return JSON.stringify({ configuration });
			}
			assert.ok(args[0].endsWith("template-preflight.mjs"));
			assert.deepEqual(args.slice(1), ["--env", "prod", "--template", "codex"]);
			record("measure");
			const now = Date.now() - (options.stale ? 60_000 : 0);
			adopted = adoptTemplateValidationV2({
				candidate: {
					schemaVersion: 1,
					templateId: "codex",
					sourceCommit: active.sourceCommit,
					imageDigest: digest,
					driver: options.driver ?? "codex",
					configurationRevision:
						options.configurationRevision ?? codex.configurationRevision,
					status: "passed",
					evidenceKind: "real-runtime-model",
					executionId: "run1",
					modelId: options.modelId ?? codex.modelId,
					validatedAt: now,
					validUntil: now + 60000,
				},
				context: options.target ?? active,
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
		migrationReads,
		start: () =>
			deployPilot({
				work,
				app,
				chart,
				context: active,
				release: options.publication ?? release,
				attempt,
				prefix,
				run,
				evaluationRuntime,
				codex,
			}),
	};
}

test("pilot backs up both existing prod stores before hooks and publishes only the newly adopted Codex record", async (t) => {
	const { calls, start } = fixture(t);
	// Same canonical tuple as sessionSandboxReserveDigestV1, distinct from the image digest.
	const expected =
		"660e91b0f4834169625af8e64fa767ec827fcde1fbd9de0edb37c5df38fdf3bf";
	assert.deepEqual(await start(), {
		releaseBindingSha256: expected,
		workerBindingSha256: expected,
	});
	assert.deepEqual(calls, [
		"backup agent_infra_platform",
		"backup agent_infra_directory",
		"upgrade app",
		"measure",
		"publish catalog",
		"test catalog",
	]);
});

test("pilot refuses matching native Codex bindings before backup or upgrade", async (t) => {
	const { calls, start } = fixture(t, { native: true });
	await assert.rejects(start(), /PILOT_CODEX_BINDING_INVALID/);
	assert.deepEqual(calls, []);
});

test("pilot rolls back without publishing if the actual Worker mount diverges from the measured Codex route", async (t) => {
	const { calls, start } = fixture(t, { current: true, staleMount: true });
	await assert.rejects(start(), /PILOT_CODEX_BINDING_INVALID/);
	assert.deepEqual(calls, ["upgrade app", "measure", "rollback"]);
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
	const stages = ["upgrade app", "measure", "publish catalog", "test catalog"];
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
		assert.deepEqual(calls, ["upgrade app", "measure", "rollback"]);
	}
});

test("the deployment never publishes an adoption from a different target or proceeds with an unpinned hook", async (t) => {
	const wrong = fixture(t, {
		current: true,
		target: { ...context, namespaceUid: "retired-namespace" },
	});
	await assert.rejects(wrong.start(), /TEMPLATE_ADOPTION_INVALID/);
	assert.deepEqual(wrong.calls, ["upgrade app", "measure", "rollback"]);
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
		claude: {},
		opencode: {},
		pi: {},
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
	const pins = { reviewed: true };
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

test("the current prod installation and image bindings are read-only, only Codex is selected among four declarations", async (t) => {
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
	assert.deepEqual(pins, { reviewed: true });
});

test("missing, terminating, foreign or rebound prod targets and missing Codex configuration stop before any write", async (t) => {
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
			delete f.templates.codex.modelId;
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

test("protected application failures expose only a stage, duration and category", async () => {
	const { verifyPilotSource } = await import(
		"../deploy/ack/pilot-bootstrap.ts"
	);
	assert.throws(
		() => verifyPilotSource(sha, () => "b".repeat(40)),
		(error) =>
			/^PILOT_SOURCE_MISMATCH stage=application-version-validation duration_ms=\d+ category=mismatch$/u.test(
				error.message,
			),
	);
	assert.throws(
		() =>
			verifyPilotSource(sha, () => {
				throw Object.assign(new Error("private transport detail"), {
					code: "ETIMEDOUT",
				});
			}),
		(error) =>
			/^PILOT_SOURCE_READ_FAILED stage=application-version-read duration_ms=\d+ category=timeout$/u.test(
				error.message,
			),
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

test("the original deployment role still needs in-place Helm history and both database queries after reader withdrawal", async (t) => {
	const current = fixture(t, { current: true });
	await current.start();
	assert.deepEqual(current.migrationReads, [
		"agent_infra_platform",
		"agent_infra_directory",
	]);
	assert.deepEqual(current.calls, [
		"upgrade app",
		"measure",
		"publish catalog",
		"test catalog",
	]);
	for (const restriction of [{ noHistory: true }, { noExec: true }]) {
		const restricted = fixture(t, { current: true, ...restriction });
		await assert.rejects(restricted.start(), /history/);
		assert.deepEqual(restricted.calls, []);
	}
	const failed = fixture(t, { current: true, fail: "test catalog" });
	await assert.rejects(failed.start(), /failed at/);
	assert.equal(failed.calls.at(-1), "rollback");
});

test("the same deployment consumes the verified version only after withdrawal and restores the original revision on a later failure", async (t) => {
	const f = inputFixture(t);
	await publish(f);
	const publication = {
		...release,
		source: { ...release.source, sha: f.sourceSha },
	};
	const received = consume(f, {}, "normal", publication);
	assert.ok(f.state.claimed);
	assert.throws(
		() => consume(f, {}, "normal", publication),
		/PILOT_HELM_INPUTS_INVALID/,
	);
	const original = structuredClone(f.state.trace);
	const delivery = fixture(t, {
		received,
		app: f.app,
		publication,
		fail: "test catalog",
	});
	await assert.rejects(delivery.start(), /failed at test catalog/);
	assert.deepEqual(delivery.migrationReads, [
		"agent_infra_platform",
		"agent_infra_directory",
	]);
	assert.deepEqual(delivery.calls, [
		"backup agent_infra_platform",
		"backup agent_infra_directory",
		"upgrade app",
		"measure",
		"publish catalog",
		"test catalog",
		"rollback",
	]);
	assert.deepEqual(f.state.trace, original);
});
