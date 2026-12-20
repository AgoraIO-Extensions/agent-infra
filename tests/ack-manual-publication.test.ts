import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";

const repository = fileURLToPath(new URL("../", import.meta.url));
// biome-ignore lint/suspicious/noUndeclaredEnvVars: The optional fixed private-script comparison runs directly under node --test.
const archive = process.env.MANUAL_PUBLICATION_COMPARISON_SOURCE;
const privateMarker = "fixture-private-diagnostic";
const history = "agent-infra-helm-history";
const deployedValues = { automaticTemplatePublication: { enabled: false } };
const origin = "https://agent-infra-template-publication.agent-infra.svc";
const privateResponse = `
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
let active = false;
globalThis.fetch = async (request, options) => {
	assert.equal(new URL(request.url).origin, "${origin}:4443");
	assert.equal(options.redirect, "error");
	assert.ok(options.dispatcher);
	const [id, op] = new URL(request.url).pathname.split("/").slice(-2);
	assert.ok(["next-pi", process.env.FIXTURE_CODEX_ID ?? "next-codex", "prior-pi"].includes(id));
	assert.ok(["status-automatic", "activate-automatic"].includes(op));
	assert.equal(request.method, op === "status-automatic" ? "GET" : "POST");
	appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([request.method, id]) + "\\n");
	if (op === "activate-automatic") {
		assert.deepEqual(await request.json(), { schemaVersion: 1 });
		active = process.env.FIXTURE_HTTP !== "lost-unconfirmed";
		throw new Error(${JSON.stringify(privateMarker)});
	}
	const prior = id === "prior-pi";
	return Response.json({
		schemaVersion: 1, publicationId: id,
		status: prior ? "partial" : active ? "active" : (process.env.FIXTURE_HTTP ?? "").startsWith("lost-") &&
			(!process.env.FIXTURE_PREPARED_ID || process.env.FIXTURE_PREPARED_ID === id) ? "prepared" : "completed",
		counts: { pending: 0, unknown: 0, applied: 0, rejected: prior ? 1 : 0 },
		targets: prior ? [{ batchRef: "fixture", attempt: 1, targetRef: "target-" + "a".repeat(64), agentId: "fixture-agent",
			status: "rejected", configurationRevision: null, errorCode: "not_admitted" }] : [],
		nextCursor: null,
	});
};
`;

function transport({
	successor = false,
	declared = true,
	codexId = "next-codex",
} = {}) {
	const reference = (templateId: string) => ({
		templateId,
		imageDigest: `sha256:${"a".repeat(64)}`,
		configurationRevision: "v1",
	});
	const ids = ["codex", "pi"];
	const publicationIds = { codex: codexId, pi: "next-pi" };
	const policy = {
		enabled: true,
		origin,
		secretRef: { name: "fixture-authority", key: "publications.json" },
		clusterTLS: { caConfigMapName: "fixture-ca", deployerPort: declared },
		publicationIds,
		...(successor && { successorOf: { pi: "prior-pi" } }),
	};
	const api = Object.fromEntries(
		ids.map((id) => [
			`template-validation-${id}.json`,
			Buffer.from(
				JSON.stringify({
					schemaVersion: 2,
					candidate: reference(id),
					adoption: { target: { installationId: "fixture-installation" } },
				}),
			).toString("base64"),
		]),
	);
	const resource = (kind: string, name: string) => ({
		kind,
		metadata: { name, namespace: "agent-infra" },
	});
	const resources = [
		{
			...resource("ConfigMap", "agent-infra-publication-proxy"),
			data: {
				"nginx.conf": `http { server { listen ${declared ? 8444 : 8443} ssl; } }\n`,
			},
		},
		{
			...resource("Deployment", "agent-infra-api"),
			spec: {
				template: {
					spec: {
						containers: [
							{ name: "platform-api", image: "fixture-api" },
							{
								name: "publication-tls",
								image: "fixture-proxy",
								ports: [
									{ name: "publication-tls", containerPort: 8443 },
									...(declared
										? [{ name: "pub-deploy", containerPort: 8444 }]
										: []),
								],
							},
						],
					},
				},
			},
		},
		{
			...resource("Service", "agent-infra-template-publication"),
			spec: {
				type: "ClusterIP",
				selector: { name: "fixture" },
				ports: [
					{ name: "https", port: 443, targetPort: "publication-tls" },
					...(declared
						? [{ name: "deploy-https", port: 4443, targetPort: "pub-deploy" }]
						: []),
				],
			},
		},
	];
	const manifest =
		resources.map((item) => stringify(item)).join("---\n") +
		`# fixture policy attachment\n---\nmetadata:\n  annotations:\n    agent-infra.agora.io/template-publication-config: "${Buffer.from(JSON.stringify(policy)).toString("base64")}"\n`;
	const selected: [string, string][] = [
		...Object.entries(publicationIds).map<[string, string]>(
			([id, publicationId]) => [publicationId, id],
		),
		["prior-pi", "pi"],
	];
	const publications = selected.map(([publicationId, templateId]) => ({
		binding: {
			schemaVersion: 1,
			publicationId,
			templateId,
			targetImageDigest: reference(templateId).imageDigest,
			catalogRevision: "v1",
			deploymentRef: "fixture-installation",
			validationRef: "fixture-validation",
			servicePrincipalRef: "fixture-service",
			authorizationRevision: "fixture-grant",
			expiresAt: "2099-01-01T00:00:00.000Z",
			expectedPreviousPublicationId:
				successor && publicationId === "next-pi" ? "prior-pi" : null,
			operatorIds: [],
		},
		issuer: "fixture",
		keyVersion: "fixture-v1",
		keyBase64: Buffer.alloc(32, 7).toString("base64"),
	}));
	return {
		FIXTURE_CODEX_ID: codexId,
		FIXTURE_VALUES: JSON.stringify({
			automaticTemplatePublication: policy,
			configuration: { api },
		}),
		FIXTURE_MANIFEST: manifest,
		FIXTURE_RESOURCES: JSON.stringify(resources),
		FIXTURE_AUTHORITY: Buffer.from(
			JSON.stringify({ schemaVersion: 1, publications }),
		).toString("base64"),
	};
}

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "manual-publication-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const deployment = join(root, "deployment");
	const bin = join(root, "bin");
	const home = join(root, "home");
	const log = join(root, "calls.jsonl");
	const preload = join(root, "network.mjs");
	const kubeconfig = join(root, "kubeconfig");
	const chart = join(app, "deploy/ack/chart");
	mkdirSync(bin);
	mkdirSync(home);
	mkdirSync(app);
	cpSync(join(repository, "deploy"), join(app, "deploy"), { recursive: true });
	symlinkSync(join(repository, "node_modules"), join(app, "node_modules"));
	symlinkSync(join(repository, "packages"), join(app, "packages"));
	symlinkSync(process.execPath, join(bin, "node"));
	writeFileSync(preload, privateResponse);
	const env = {
		HOME: home,
		PATH: `${bin}:/usr/bin:/bin`,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, { cwd: app, env, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "-q");
	writeFileSync(join(app, ".git/info/exclude"), "/node_modules\n/packages\n");
	git("add", "deploy");
	git(
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"user.name=Fixture",
		"commit",
		"-qm",
		"fixture",
	);
	const sha = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/main", sha);
	if (archive) cpSync(archive, deployment, { recursive: true });
	const write = (name: string, body: unknown) => {
		const file = join(deployment, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(body));
	};
	const stub = `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { basename } = require("node:path");
const [flag, kubeconfig, ...args] = process.argv.slice(2);
const env = process.env;
const binary = basename(process.argv[1]);
let [verb, name] = args;
if (flag !== "--kubeconfig" || kubeconfig !== env.AGENT_INFRA_KUBECONFIG) process.exit(97);
const reply = body => process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));
const n = args.indexOf("-n");
const namespace = n < 0 ? undefined : args.splice(n, 2)[1];
if (binary === "kubectl") {
	let kind;
	[, verb, kind, name] = args;
	appendFileSync(env.FIXTURE_LOG, JSON.stringify([verb, name]) + "\\n");
	if (verb !== "get") process.exit(98);
	if (name === "kube-system") reply(env.FIXTURE_CLUSTER ?? "fixture-system");
	else if (kind === "namespace") reply({metadata: {uid: env.FIXTURE_NAMESPACE_UID ?? "fixture-namespace", labels: {
	  "agent-infra.agora.io/environment": env.FIXTURE_ENV,
	  "agent-infra.agora.io/bootstrap-id": "fixture-installation"
	}}});
	else if (name === "fixture-ca") reply({ data: { "ca.crt": "-----BEGIN CERTIFICATE-----" } });
	else if (name === "fixture-authority") reply({ data: { "publications.json": env.FIXTURE_AUTHORITY } });
	else {
		const resource = JSON.parse(env.FIXTURE_RESOURCES ?? "[]").find(row => row.kind === kind && row.metadata.name === name);
		if (!resource) process.exit(97);
		reply(resource);
	}
} else {
	[verb, name] = args;
	const revision = args[args.indexOf("--revision") + 1];
	const previous = readFileSync(env.FIXTURE_LOG, "utf8").split("\\n").filter(row => row.startsWith('["status"')).length;
	appendFileSync(env.FIXTURE_LOG, JSON.stringify([verb, name, namespace, ...(args.includes("--revision") ? [revision] : [])]) + "\\n");
	if (verb === "history") reply([{revision: 9, status: "deployed"}]);
	else if (verb === "status") reply({ info: { status: env.FIXTURE_STATUS ?? "deployed" }, version: previous ? Number(env.FIXTURE_SECOND_REVISION ?? 9) : 9 });
	else if (verb === "get" && name === "values" && args[2] === "agent-infra") {
		if (env.FIXTURE_VALUES_ERROR) { process.stderr.write(${JSON.stringify(privateMarker)}); process.exit(7); }
		reply(previous > 1 ? env.FIXTURE_SECOND_VALUES ?? env.FIXTURE_VALUES : env.FIXTURE_VALUES);
	} else if (verb === "get" && name === "manifest" && args[2] === "agent-infra") reply(env.FIXTURE_MANIFEST ?? "{}");
	else process.exit(99);
}
`;
	for (const name of ["helm", "kubectl"])
		writeFileSync(join(bin, name), stub, { mode: 0o700 });
	function run(
		command: string,
		environment: string,
		options: {
			extra?: string[];
			variables?: Record<string, string>;
			split?: boolean;
			legacy?: boolean;
			lane?: Record<string, string>;
		} = {},
	) {
		const namespace =
			environment === "prod"
				? "agent-infra"
				: `agent-infra-preview-${environment}`;
		write(`environments/${environment}/lane.json`, {
			environment,
			namespace,
			release: "agent-infra",
			cluster: { kubeSystemUid: "fixture-system" },
			...(options.split && { helmHistoryNamespace: history }),
			...options.lane,
		});
		write(`values-${environment}.yaml`, {});
		write(`.secrets/${environment}/material/installation.json`, {
			namespaceUid: "fixture-namespace",
			installationId: "fixture-installation",
		});
		rmSync(log, { force: true });
		const processEnv = {
			...env,
			NODE_OPTIONS: `--import=${preload}`,
			AGENT_INFRA_CHART_DIR: chart,
			AGENT_INFRA_KUBECONFIG: kubeconfig,
			AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: sha,
			GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
			GITHUB_REF: "refs/heads/main",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_SHA: sha,
			GITHUB_WORKSPACE: app,
			FIXTURE_LOG: log,
			FIXTURE_ENV: environment,
			FIXTURE_VALUES: JSON.stringify(deployedValues),
			...options.variables,
		};
		const extra = options.extra ?? [];
		const result = options.legacy
			? spawnSync(
					"/bin/bash",
					[join(deployment, "deploy.sh"), environment, command, ...extra],
					{ env: processEnv, encoding: "utf8", timeout: 15_000 },
				)
			: spawnSync(
					process.execPath,
					[
						join(app, "deploy/ack/manual-deploy-ops.ts"),
						command,
						"--deployment-root",
						deployment,
						"--env",
						environment,
						...extra,
					],
					{ env: processEnv, encoding: "utf8", timeout: 15_000 },
				);
		assert.ifError(result.error);
		let calls: string[][] = [];
		try {
			calls = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return { ...result, calls };
	}
	return { run, chart };
}

for (const command of ["publication-status", "publication-resume"]) {
	test(`${command} checks scope and pins values to the installed revision without dispatching an empty plan`, (t) => {
		const { run } = fixture(t);
		for (const environment of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
			const namespace =
				environment === "prod"
					? "agent-infra"
					: `agent-infra-preview-${environment}`;
			for (const split of environment === "prod" ? [false, true] : [false]) {
				const result = run(command, environment, { split });
				assert.equal(result.status, 0, result.stderr);
				assert.equal(result.stdout, "");
				const place = split ? history : namespace;
				assert.deepEqual(result.calls, [
					["get", "kube-system"],
					...(split ? [["history", "agent-infra", place]] : []),
					["get", namespace],
					["status", "agent-infra", place],
					["get", "values", place, "9"],
				]);
				if (archive) {
					const old = run(command, environment, { split, legacy: true });
					assert.equal(old.status, result.status, old.stderr);
					assert.equal(old.stdout, result.stdout);
					assert.deepEqual(old.calls, result.calls);
				}
			}
		}
	});
}

test("publication-status reports all or one deployed ID through the protected TLS dispatcher", (t) => {
	const { run } = fixture(t);
	const variables = transport();
	for (const extra of [[], ["next-pi"]]) {
		const result = run("publication-status", "prod", {
			extra,
			variables,
			split: true,
		});
		assert.equal(result.status, 0, result.stderr);
		const ids = extra.length ? extra : ["next-codex", "next-pi"];
		assert.deepEqual(
			JSON.parse(result.stdout),
			ids.map((publicationId) => ({
				publicationId,
				status: "completed",
				counts: { pending: 0, unknown: 0, applied: 0, rejected: 0 },
			})),
		);
		assert.deepEqual(
			result.calls.filter(([op]) => op === "GET" || op === "POST"),
			ids.map((id) => ["GET", id]),
		);
		if (archive) {
			const old = run("publication-status", "prod", {
				extra,
				variables,
				split: true,
				legacy: true,
			});
			assert.equal(old.status, result.status, old.stderr);
			assert.equal(old.stdout, result.stdout);
			assert.deepEqual(old.calls, result.calls);
		}
	}
});

for (const command of ["publication-status", "publication-resume"]) {
	test(`${command} treats hyphen-prefixed IDs literally and dispatches only the selected record`, (t) => {
		const { run } = fixture(t);
		for (const id of ["--", "-chosen", "--env"]) {
			const extra = [id];
			const variables = {
				...transport({ codexId: id, successor: true }),
				FIXTURE_HTTP: "lost-accepted",
				FIXTURE_PREPARED_ID: "next-pi",
			};
			const result = run(command, "prod", { extra, variables });
			assert.deepEqual(
				result.calls.filter(([op]) => op === "GET" || op === "POST"),
				[["GET", id]],
			);
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(
				JSON.parse(result.stdout).map(
					(row: { publicationId: string }) => row.publicationId,
				),
				[id],
			);
			if (archive) {
				const old = run(command, "prod", { extra, variables, legacy: true });
				assert.equal(old.status, result.status, old.stderr);
				assert.equal(old.stdout, result.stdout);
				assert.deepEqual(old.calls, result.calls);
			}
		}
	});

	test(`${command} rejects a missing hyphen-prefixed ID before dispatch and preserves explicit empty selection`, (t) => {
		const { run } = fixture(t);
		const variables = {
			...transport({ successor: true }),
			FIXTURE_HTTP: "lost-accepted",
			FIXTURE_PREPARED_ID: "next-pi",
		};
		const absent = run(command, "prod", { extra: ["--"], variables });
		assert.deepEqual(
			absent.calls.filter(([op]) => op === "GET" || op === "POST"),
			[],
		);
		assert.equal(absent.status, 1, absent.stderr);
		assert.match(absent.stderr, /^MANUAL_PUBLICATION_ID_NOT_DEPLOYED\n$/u);
		if (archive) {
			const old = run(command, "prod", {
				extra: ["--"],
				variables,
				legacy: true,
			});
			assert.equal(old.status, absent.status, old.stderr);
			assert.deepEqual(old.calls, absent.calls);
		}
		const all = run(command, "prod", { variables: transport() });
		const empty = run(command, "prod", { extra: [""], variables: transport() });
		assert.equal(all.status, 0, all.stderr);
		assert.equal(empty.status, 0, empty.stderr);
		assert.equal(empty.stdout, all.stdout);
		assert.deepEqual(empty.calls, all.calls);
		assert.deepEqual(
			empty.calls.filter(([op]) => op === "GET" || op === "POST"),
			[
				["GET", "next-codex"],
				["GET", "next-pi"],
			],
		);
		if (archive) {
			const old = run(command, "prod", {
				extra: [""],
				variables: transport(),
				legacy: true,
			});
			assert.equal(old.status, empty.status, old.stderr);
			assert.equal(old.stdout, empty.stdout);
			assert.deepEqual(old.calls, empty.calls);
		}
	});
}

test("publication-resume reconciles a lost reply without replaying its original ID or preparing", (t) => {
	const { run } = fixture(t);
	for (const uncertainty of ["lost-accepted", "lost-unconfirmed"]) {
		const extra = ["next-pi"];
		const variables = {
			...transport({ successor: true }),
			FIXTURE_HTTP: uncertainty,
		};
		const result = run("publication-resume", "prod", {
			extra,
			variables: {
				...variables,
				AGENT_INFRA_PUBLICATION_DEPLOYMENT:
					'{"run":"123","attempt":"1","approval":"success","version":"v1.2.3"}',
			},
		});
		assert.deepEqual(
			result.calls.filter(([op]) => op === "GET" || op === "POST"),
			[
				["GET", "next-pi"],
				["GET", "prior-pi"],
				["POST", "next-pi"],
				["GET", "next-pi"],
			],
		);
		assert.equal(
			result.status,
			uncertainty === "lost-accepted" ? 0 : 2,
			result.stderr,
		);
		assert.doesNotMatch(result.stderr, new RegExp(privateMarker));
		if (archive) {
			const old = run("publication-resume", "prod", {
				extra,
				variables,
				legacy: true,
			});
			assert.equal(old.status, result.status, old.stderr);
			assert.equal(old.stdout, result.stdout);
			assert.deepEqual(old.calls, result.calls);
		}
	}
});

test("publication-resume keeps the unchanged prepared binding read-only even with inherited Apply facts", (t) => {
	const { run } = fixture(t);
	const extra = ["next-pi"];
	const variables = { ...transport(), FIXTURE_HTTP: "lost-unconfirmed" };
	const result = run("publication-resume", "prod", {
		extra,
		variables: {
			...variables,
			AGENT_INFRA_PUBLICATION_DEPLOYMENT:
				'{"run":"123","attempt":"1","approval":"success","version":"v1.2.3"}',
		},
	});
	assert.equal(result.status, 2, result.stderr);
	assert.deepEqual(
		result.calls.filter(([op]) => op === "GET" || op === "POST"),
		[["GET", "next-pi"]],
	);
	if (archive) {
		const old = run("publication-resume", "prod", {
			extra,
			variables,
			legacy: true,
		});
		assert.equal(old.status, result.status, old.stderr);
		assert.deepEqual(old.calls, result.calls);
	}
});

test("manual publication stops at the failing target, installation, revision, selection or TLS boundary", (t) => {
	const { run } = fixture(t);
	const cases: {
		environment: string;
		variables?: Record<string, string>;
		extra?: string[];
		lane?: Record<string, string>;
		code: string;
		last?: string;
		drift?: boolean;
	}[] = [
		{
			environment: "p2",
			variables: { AGENT_INFRA_CHART_DIR: "/fixture/foreign" },
			code: "SOURCE_INVALID",
			last: "values",
		},
		{
			environment: "p1",
			variables: { GITHUB_REF_PROTECTED: "false" },
			code: "SOURCE_INVALID",
			last: undefined,
		},
		{
			environment: "p2",
			lane: { namespace: "agent-infra-preview-p3" },
			code: "TARGET_INVALID",
			drift: true,
		},
		{
			environment: "prod",
			variables: { AGENT_INFRA_HELM_HISTORY_NAMESPACE: "foreign" },
			code: "HISTORY_NAMESPACE_INVALID",
			last: undefined,
		},
		{
			environment: "p2",
			variables: {
				FIXTURE_CLUSTER: "different",
				AGENT_INFRA_CHART_DIR: "/fixture/foreign",
			},
			code: "CLUSTER_MISMATCH",
			last: "kube-system",
		},
		{
			environment: "p2",
			variables: { FIXTURE_NAMESPACE_UID: "cross-environment" },
			code: "INSTALLATION_MISMATCH",
			last: "agent-infra-preview-p2",
		},
		{
			environment: "prod",
			variables: { FIXTURE_STATUS: "failed" },
			code: "REVISION_UNAVAILABLE",
			last: "agent-infra",
		},
		{
			environment: "prod",
			variables: { FIXTURE_VALUES_ERROR: "yes" },
			code: "VALUES_UNAVAILABLE",
			last: "values",
		},
		{
			environment: "prod",
			variables: { FIXTURE_VALUES: privateMarker },
			code: "VALUES_UNAVAILABLE",
			last: "values",
		},
		{
			environment: "prod",
			extra: [privateMarker],
			variables: transport(),
			code: "ID_NOT_DEPLOYED",
			last: "values",
		},
		{
			environment: "prod",
			extra: ["next-pi", "next-codex"],
			code: "ID_ARGUMENT_INVALID",
			last: undefined,
		},
		{
			environment: "prod",
			extra: ["--", "next-pi"],
			variables: transport({ successor: true }),
			code: "ID_ARGUMENT_INVALID",
			last: undefined,
		},
		{
			environment: "prod",
			variables: { ...transport(), FIXTURE_SECOND_REVISION: "10" },
			code: "TRANSPORT_FAILED",
			last: "values",
			drift: true,
		},
		{
			environment: "prod",
			variables: {
				...transport(),
				FIXTURE_SECOND_VALUES:
					'{ "automaticTemplatePublication": { "clusterTLS": { "deployerPort": true } } }',
			},
			code: "TRANSPORT_FAILED",
			last: "values",
			drift: true,
		},
		{
			environment: "prod",
			variables: {
				...transport({ declared: false }),
				AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
			},
			code: "TRANSPORT_FAILED",
			last: "agent-infra-template-publication",
		},
		...["p1", "p2", "p3", "p4", "p5"].map((environment) => ({
			environment,
			variables: transport(),
			code: "TRANSPORT_FAILED",
			last: "values",
		})),
	];
	for (const {
		environment,
		variables,
		extra,
		lane,
		code,
		last,
		drift,
	} of cases) {
		const result = run("publication-status", environment, {
			variables,
			extra,
			lane,
		});
		assert.notEqual(result.status, 0, code);
		assert.match(
			result.stderr,
			new RegExp(`^MANUAL_(DEPLOY_|PUBLICATION_)${code}\\n$`),
		);
		assert.equal(result.stdout, "");
		assert.equal(result.calls.at(-1)?.[1], last, code);
		assert.ok(
			result.calls.every(([op]) => ["get", "status", "history"].includes(op)),
			code,
		);
		if (archive && !drift) {
			const old = run("publication-status", environment, {
				variables,
				extra,
				legacy: true,
			});
			assert.equal(old.status, result.status, old.stderr);
			assert.deepEqual(old.calls, result.calls);
		}
	}
});
