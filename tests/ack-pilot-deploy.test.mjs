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
import { deployPilot } from "../deploy/ack/pilot-deploy.ts";
import { adoptTemplateValidationV2 } from "../packages/model-catalog/dist/index.mjs";

const namespace = "agent-infra-pilot";
const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const prefix = "registry.example/pilot";
const attempt = "124-2";
const context = {
	sourceCommit: sha,
	clusterUid: "cluster",
	namespace,
	namespaceUid: "ns-uid",
	installationId: "pilot-install",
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
	let revision = options.fresh ? 0 : 9;
	let adopted;
	const urls = (db, ns = namespace) =>
		Buffer.from(
			`postgresql://agent-infra-postgres.${ns}.svc.cluster.local:5432/agent_infra_${db}`,
		).toString("base64");
	const record = (step) => {
		calls.push(step);
		if (step === options.fail) throw new Error(`failed at ${step}`);
	};
	const run = (cmd, args) => {
		if (cmd === "helm") {
			const [command] = args;
			assert.ok(args.includes(namespace));
			if (command === "list")
				return JSON.stringify(
					revision
						? [{ name: "agent-infra", status: "deployed", revision }]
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
				if (command === "install") {
					assert.ok(args.includes("bootstrap.databaseOnly=true"));
					record("install database");
				} else {
					assert.equal(command, "upgrade");
					assert.ok(args.includes("--install"));
					record(adopted ? "publish catalog" : "upgrade app");
				}
				revision++;
			}
			return "";
		}
		if (cmd === "kubectl") {
			if (args[0] === "version")
				return JSON.stringify({
					serverVersion: { gitVersion: "v1.36.2-ack.1" },
				});
			assert.ok(args.includes(namespace));
			if (args.includes("secret"))
				return urls(
					args[args.indexOf("secret") + 1].slice(6),
					options.liveNamespace,
				);
			if (args.includes("exec")) {
				if (args.at(-1).endsWith(".dump")) record(`backup ${args.at(-2)}`);
				return options.current ? "[11]" : "[]";
			}
		}
		if (cmd === "node") {
			if (args[0].endsWith("render-values.mjs")) {
				assert.equal(args.includes("--preflight-pending"), !adopted);
				const api = adopted
					? { "template-validation-codex.json": encode(adopted) }
					: {};
				const worker = adopted
					? { "execution-capacity-profiles.json": encode({ sourceSha: sha }) }
					: {};
				return JSON.stringify({ configuration: { api, worker } });
			}
			if (args[0].endsWith("template-placement.mjs")) {
				assert.equal(args[2], namespace);
				record("codex only");
				return "";
			}
			assert.ok(args[0].endsWith("template-preflight.mjs"));
			assert.deepEqual(args.slice(1, 4), ["--env", "pilot", "--rendered"]);
			assert.ok(readFileSync(args.at(-1), "utf8").includes("sha256:"));
			record("measure");
			const now = Date.now();
			adopted = adoptTemplateValidationV2({
				candidate: {
					schemaVersion: 1,
					templateId: "codex",
					sourceCommit: sha,
					imageDigest: digest,
					driver: "codex",
					configurationRevision: "cfg1",
					status: "passed",
					evidenceKind: "real-runtime-model",
					executionId: "run1",
					modelId: "model1",
					validatedAt: now - 1000,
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
			deployPilot({ work, app, chart, context, release, attempt, prefix, run }),
	};
}

test("pilot bootstraps an empty database, backs up before hooks and publishes the adopted Codex record", async (t) => {
	const { calls, start } = fixture(t, { fresh: true });
	await start();
	assert.deepEqual(calls, [
		"install database",
		"backup agent_infra_platform",
		"backup agent_infra_directory",
		"upgrade app",
		"test app",
		"codex only",
		"measure",
		"publish catalog",
		"test catalog",
	]);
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
		{ secretNamespace: "agent-infra", fresh: true },
		{ liveNamespace: "agent-infra" },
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
		"codex only",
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

test("the deployment never publishes a production adoption or proceeds with an unpinned hook", async (t) => {
	const wrong = fixture(t, {
		current: true,
		target: { ...context, namespace: "agent-infra" },
	});
	await assert.rejects(wrong.start(), /TEMPLATE_ADOPTION_INVALID/);
	assert.deepEqual(wrong.calls, [
		"upgrade app",
		"test app",
		"codex only",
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
		environment: "pilot",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster" },
		images: { pullPrefix: prefix, pullSecret: "pilot-pull" },
		productionHosts: ["prod.example"],
	};
	const values = {
		publicOrigin: "https://pilot.example",
		ingress: { enabled: true, host: "pilot.example", tlsSecret: "pilot-tls" },
		certificates: [{ secretName: "pilot-tls", dnsNames: ["pilot.example"] }],
		postgres: { enabled: true },
	};
	const material = {
		namespace,
		environment: "pilot",
		installationId: context.installationId,
	};
	const writes = [];
	let current;
	function kubectl(args, stdin) {
		if (args.includes("kube-system")) return "cluster";
		if (args[0] === "get") return current ? JSON.stringify(current) : "";
		const doc = JSON.parse(stdin);
		writes.push(doc);
		if (doc.kind === "Namespace") {
			current = doc;
			current.metadata.uid = context.namespaceUid;
			return JSON.stringify(current);
		}
		return "";
	}
	return {
		chart,
		lane,
		values,
		material,
		writes,
		async start() {
			const { preparePilot } = await import("../deploy/ack/pilot-bootstrap.ts");
			for (const [path, doc] of [
				["environments/pilot/lane.json", lane],
				["values-pilot.yaml", values],
				[".secrets/pilot/material/installation.json", material],
			]) {
				const file = join(chart, path);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify(doc));
			}
			return preparePilot(chart, release, kubectl);
		},
	};
}

test("pilot first install binds the namespace UID and creates only pilot access for the deployer", async (t) => {
	const f = setup(t);
	const inputs = await f.start();
	assert.deepEqual(inputs.context, context);
	assert.equal(inputs.prefix, prefix);
	assert.equal(f.writes[0].kind, "Namespace");
	assert.equal(f.writes[0].metadata.name, namespace);
	assert.deepEqual(
		f.writes[1].items.map((item) => item.kind),
		["ServiceAccount", "RoleBinding"],
	);
	assert.ok(
		f.writes[1].items.every((item) => item.metadata.namespace === namespace),
	);
	assert.equal(f.writes[1].items[1].subjects[0].namespace, namespace);
	const material = JSON.parse(
		readFileSync(
			join(f.chart, ".secrets/pilot/material/installation.json"),
			"utf8",
		),
	);
	assert.equal(material.namespaceUid, context.namespaceUid);
	const pins = JSON.parse(
		readFileSync(join(f.chart, ".secrets/pilot/image-bindings.json"), "utf8"),
	);
	assert.equal(pins.digests.CODEX, digest);
	f.material.installationId = "other-install";
	await assert.rejects(f.start(), /PILOT_NAMESPACE_INVALID/);
	assert.equal(f.writes.length, 2);
});

test("production hosts, other namespaces and cluster drift never receive a pilot write", async (t) => {
	for (const change of [
		(f) => {
			f.lane.namespace = "agent-infra";
		},
		(f) => {
			f.lane.cluster.kubeSystemUid = "different";
		},
		(f) => {
			f.values.ingress.host = "prod.example";
			f.values.publicOrigin = "https://prod.example";
			f.values.certificates[0].dnsNames = ["prod.example"];
		},
		(f) => {
			f.lane.images.pullPrefix = "ghcr.io/agoraio-extensions/agent-infra";
		},
		(f) => {
			f.material.environment = "prod";
		},
	]) {
		const f = setup(t);
		change(f);
		await assert.rejects(f.start());
		assert.deepEqual(f.writes, []);
	}
});

test("the protected runner requires a full private commit and fetches no branch or previous environment", async (t) => {
	const { checkoutPilotChart } = await import(
		"../deploy/ack/pilot-bootstrap.ts"
	);
	const work = mkdtempSync(join(tmpdir(), "pilot-access-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const material = join(work, "helm/agent-infra/.secrets/pilot/material");
	mkdirSync(material, { recursive: true });
	writeFileSync(join(material, "relay-key"), "");
	const calls = [];
	let repository = "ssh://git@git.example/ai/helm.git";
	const kubectl = (args) => {
		assert.deepEqual(args, [
			"get",
			"secret",
			"pilot-deployer",
			"-n",
			"agent-infra-deployer",
			"-o",
			"json",
		]);
		return JSON.stringify({
			data: Object.fromEntries(
				Object.entries({
					"helm-repository": repository,
					"known-hosts": "example",
					"helm-deploy-key": "fixture",
				}).map(([name, text]) => [name, Buffer.from(text).toString("base64")]),
			),
		});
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
	checkoutPilotChart(work, sha, kubectl, git);
	assert.equal(calls.findLast((args) => args.includes("fetch")).at(-1), sha);
	assert.ok(calls.at(-1).includes("agent-infra/values-pilot.yaml"));
	assert.ok(calls.at(-1).includes(sha));
	assert.ok(
		!calls.flat().some((arg) => arg.includes("prod") || arg === "main"),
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
