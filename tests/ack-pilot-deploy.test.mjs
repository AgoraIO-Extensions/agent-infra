import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
				assert.deepEqual(args.slice(1), [
					"--env",
					"prod",
					"--template",
					"codex",
					...(!adopted ? ["--preflight-pending"] : []),
				]);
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
			assert.deepEqual(args.slice(1), ["--env", "prod", "--template", "codex"]);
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
	const git = (args, ssh, _timeoutMs, input) => {
		assert.match(ssh, /StrictHostKeyChecking=yes/);
		calls.push(args);
		if (args.includes("cat-file"))
			return input?.startsWith("b".repeat(40))
				? `${"b".repeat(40)}^{commit} missing`
				: `${sha} commit`;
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
	assert.equal(
		calls.findLast((args) => args.includes("fetch")).at(-1),
		"refs/heads/main",
	);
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

test("protected source and Helm failures expose only a stage, duration, and safe category", async (t) => {
	const { checkoutPilotChart, verifyPilotSource } = await import(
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
	const work = mkdtempSync(join(tmpdir(), "pilot-failure-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const repository = "ssh://git@git.example/ai/helm.git";
	const kubectl = () =>
		[repository, "fixture", "example", JSON.stringify({ relayKey: "fixture" })]
			.map((text) => Buffer.from(text).toString("base64"))
			.join("\n");
	for (const [code, category] of [
		["EACCES", "auth"],
		["ECONNREFUSED", "transport"],
		["ENETUNREACH", "transport"],
		["ETIMEDOUT", "timeout"],
		["EUNKNOWN", "unknown"],
	]) {
		const git = (args) => {
			if (args.includes("fetch"))
				throw Object.assign(new Error("private remote detail"), { code });
			return sha;
		};
		assert.throws(
			() => checkoutPilotChart(work, sha, kubectl, git),
			(error) =>
				new RegExp(
					`^PILOT_HELM_FIXED_FETCH_FAILED stage=helm-fixed-fetch duration_ms=\\d+ category=${category}$`,
					"u",
				).test(error.message),
		);
	}
	const missingKubectl = () =>
		[repository, "fixture", "example"]
			.map((text) => Buffer.from(text).toString("base64"))
			.join("\n");
	assert.throws(
		() => checkoutPilotChart(work, sha, missingKubectl, () => sha),
		(error) =>
			/^PILOT_HELM_ACCESS_MISSING stage=helm-repository-prepare duration_ms=\d+ category=missing-input$/u.test(
				error.message,
			),
	);
	const invalidKubectl = () =>
		[
			"ssh://git@git.example/ai/other.git",
			"fixture",
			"example",
			JSON.stringify({ relayKey: "fixture" }),
		]
			.map((text) => Buffer.from(text).toString("base64"))
			.join("\n");
	assert.throws(
		() => checkoutPilotChart(work, sha, invalidKubectl, () => sha),
		(error) =>
			/^PILOT_HELM_ACCESS_INVALID stage=helm-repository-prepare duration_ms=\d+ category=invalid-input$/u.test(
				error.message,
			),
	);
	const malformedVersionGit = (args) =>
		args.includes("rev-parse") ? "malformed" : sha;
	assert.throws(
		() => checkoutPilotChart(work, sha, kubectl, malformedVersionGit),
		(error) =>
			/^PILOT_HELM_VERSION_INVALID stage=helm-version-validation duration_ms=\d+ category=unknown$/u.test(
				error.message,
			),
	);
	const missingCommitGit = (args) => {
		if (args.includes("cat-file")) return `${sha} missing`;
		return sha;
	};
	assert.throws(
		() => checkoutPilotChart(work, sha, kubectl, missingCommitGit),
		(error) =>
			/^PILOT_HELM_COMMIT_MISMATCH stage=helm-version-validation duration_ms=\d+ category=mismatch$/u.test(
				error.message,
			),
	);
	for (const [commandName, failure, category, code] of [
		[
			"cat-file",
			new Error("object database detail"),
			"unknown",
			"PILOT_HELM_VERSION_INVALID",
		],
		[
			"cat-file",
			Object.assign(new Error("object timeout detail"), { code: "ETIMEDOUT" }),
			"timeout",
			"PILOT_HELM_VERSION_INVALID",
		],
		[
			"merge-base",
			Object.assign(new Error("not an ancestor"), { status: 1 }),
			"mismatch",
			"PILOT_HELM_COMMIT_MISMATCH",
		],
		[
			"merge-base",
			new Error("merge-base detail"),
			"unknown",
			"PILOT_HELM_VERSION_INVALID",
		],
		[
			"merge-base",
			Object.assign(new Error("merge-base timeout detail"), {
				code: "ETIMEDOUT",
			}),
			"timeout",
			"PILOT_HELM_VERSION_INVALID",
		],
	]) {
		const calls = [];
		const versionGit = (args) => {
			calls.push(args);
			if (args.includes(commandName)) throw failure;
			if (args.includes("cat-file")) return `${sha} commit`;
			return sha;
		};
		assert.throws(
			() => checkoutPilotChart(work, sha, kubectl, versionGit),
			(error) =>
				new RegExp(
					`^${code} stage=helm-version-validation duration_ms=\\d+ category=${category}$`,
					"u",
				).test(error.message),
		);
		assert.ok(!calls.some((args) => args.includes("checkout")));
	}
	const checkoutGit = (args) => {
		if (args.includes("checkout"))
			throw Object.assign(new Error("pathspec detail"), { code: "ENOENT" });
		if (args.includes("cat-file")) return `${sha} commit`;
		return sha;
	};
	assert.throws(
		() => checkoutPilotChart(work, sha, kubectl, checkoutGit),
		(error) =>
			/^PILOT_HELM_CHECKOUT_FAILED stage=helm-checkout duration_ms=\d+ category=missing-path$/u.test(
				error.message,
			),
	);
});

test("old and protected checkout paths are compared on the same advanced-main input", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pilot-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = join(root, "source");
	const remote = join(root, "remote.git");
	const legacyWork = join(root, "legacy-work");
	const work = join(root, "work");
	mkdirSync(legacyWork);
	mkdirSync(work);
	const gitAt = (...args) =>
		execFileSync("git", args, {
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
		}).trim();
	gitAt("init", "-q", "-b", "main", source);
	gitAt("-C", source, "config", "user.email", "fixture@example.invalid");
	gitAt("-C", source, "config", "user.name", "fixture");
	const chart = join(source, "agent-infra");
	for (const file of [
		".helmignore",
		"Chart.yaml",
		"values.yaml",
		"values.schema.json",
		"templates/test.yaml",
		"files/test",
		"scripts/test",
		"values-prod.yaml",
		"values-generic-chart-prod.yaml",
		"environments/prod/lane.json",
		".secrets/prod/material/installation.json",
		".secrets/prod/secrets.json",
	]) {
		mkdirSync(dirname(join(chart, file)), { recursive: true });
		writeFileSync(
			join(chart, file),
			file === "values-prod.yaml" ? "pinned\n" : "fixture\n",
		);
	}
	gitAt("-C", source, "add", "agent-infra");
	gitAt("-C", source, "commit", "-qm", "pinned");
	const pinned = gitAt("-C", source, "rev-parse", "HEAD");
	writeFileSync(join(chart, "values-prod.yaml"), "advanced\n");
	writeFileSync(join(chart, "main-only.txt"), "main\n");
	gitAt("-C", source, "add", "agent-infra");
	gitAt("-C", source, "commit", "-qm", "advanced main");
	gitAt("clone", "-q", "--bare", source, remote);

	const repository = "ssh://git@git.example/ai/helm.git";
	const checkoutPaths = [
		".helmignore",
		"Chart.yaml",
		"values.yaml",
		"values.schema.json",
		"templates",
		"files",
		"scripts",
		"values-prod.yaml",
		"values-generic-chart-prod.yaml",
		"environments/prod",
		".secrets/prod",
	];
	const kubectl = () =>
		[repository, "fixture", "example", JSON.stringify({ relayKey: "fixture" })]
			.map((text) => Buffer.from(text).toString("base64"))
			.join("\n");
	const git = (args, ssh, timeoutMs, input) => {
		if (args.includes("fetch") && args.at(-1) === "refs/heads/main")
			assert.match(ssh, /StrictHostKeyChecking=yes/);
		return execFileSync(
			"git",
			args.map((arg) => (arg === repository ? remote : arg)),
			{
				input,
				encoding: "utf8",
				timeout: timeoutMs,
				env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
			},
		);
	};
	const legacyCheckout = (target, execute) => {
		execute(["init", "--quiet", target], undefined, 30_000);
		execute(
			[
				"-C",
				target,
				"fetch",
				"--quiet",
				"--depth=1",
				"--no-tags",
				repository,
				pinned,
			],
			undefined,
			30_000,
		);
		assert.equal(
			execute(
				["-C", target, "rev-parse", "FETCH_HEAD"],
				undefined,
				30_000,
			).trim(),
			pinned,
		);
		execute(
			[
				"-C",
				target,
				"checkout",
				"--quiet",
				pinned,
				"--",
				...checkoutPaths.map((path) => `agent-infra/${path}`),
				...[
					"release-config",
					"evidence",
					"config/api/template-validation-*.json",
					"config/worker/execution-capacity-profiles.json",
				].map((path) => `:(exclude)agent-infra/.secrets/prod/${path}`),
			],
			undefined,
			30_000,
		);
		return join(target, "agent-infra");
	};
	const legacyChart = legacyCheckout(legacyWork, git);
	assert.equal(
		readFileSync(join(legacyChart, "values-prod.yaml"), "utf8"),
		"pinned\n",
	);
	assert.throws(
		() => readFileSync(join(legacyChart, "main-only.txt"), "utf8"),
		/ENOENT/,
	);
	const rejectingGit = (args, ssh, timeoutMs, input) => {
		if (args.includes("fetch") && args.at(-1) === pinned)
			throw Object.assign(new Error("server rejected arbitrary SHA wants"), {
				code: "EOPNOTSUPP",
			});
		return git(args, ssh, timeoutMs, input);
	};
	assert.throws(
		() => legacyCheckout(join(root, "legacy-rejected"), rejectingGit),
		/server rejected arbitrary SHA wants/,
	);
	const result = (
		await import("../deploy/ack/pilot-bootstrap.ts")
	).checkoutPilotChart(work, pinned, kubectl, rejectingGit);
	assert.equal(
		readFileSync(join(result.chart, "values-prod.yaml"), "utf8"),
		"pinned\n",
	);
	assert.equal(
		readFileSync(join(result.chart, "Chart.yaml"), "utf8"),
		"fixture\n",
	);
	for (const path of checkoutPaths)
		assert.doesNotThrow(() => statSync(join(result.chart, path)));
	assert.throws(
		() => readFileSync(join(result.chart, "main-only.txt"), "utf8"),
		/ENOENT/,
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
