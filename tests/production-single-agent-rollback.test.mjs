import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { deployRollback } from "../deploy/ack/deploy-rollback.ts";
import { readRegular } from "../deploy/ack/single-agent-input.ts";
import {
	rollbackCommit,
	rollbackFixtureCommand,
	singleAgentSql,
	singleAgentSqlPath,
} from "./support/deploy-rollback-fixture.mjs";

const canary = "synthetic-private-rollback-diagnostic";
const legacy = {
	configuration: { api: { "standard-template-release.json": "old" } },
};
const service = "agent-infra-postgres";

function replace(path) {
	writeFileSync(path + ".new", readFileSync(path), { mode: 0o600, flag: "wx" });
	renameSync(path + ".new", path);
}

function exercise(t, options = {}) {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "production-rollback-adapter-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const root = join(directory, "deployment");
	const executor = join(directory, "executor");
	const chart = join(executor, "deploy/ack/chart");
	const kubeconfig = join(directory, "kubeconfig");
	const sql = join(executor, singleAgentSqlPath);
	const namespace = "fixture-workload";
	const release = "fixture-release";
	const history = options.split ? "fixture-history" : namespace;
	const environment = "prod";
	const fixture = {
		root,
		chart,
		kubeconfig,
		namespace,
		release,
		history,
		environment,
		revision: "19",
		failure: options.failure,
	};
	const save = (path, bytes) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bytes, { mode: 0o600 });
	};
	mkdirSync(chart, { recursive: true });
	for (const name of [
		"template-publication-deploy.ts",
		"template-publication-run.ts",
	])
		save(join(chart, "..", name), "");
	save(
		join(root, "environments/prod/lane.json"),
		JSON.stringify({
			namespace,
			release,
			helmHistoryNamespace: options.split ? history : undefined,
		}),
	);
	const url = `postgresql://fixture_api:${canary}@${service}.${namespace}.svc:5432/fixture_platform`;
	const managed = {
		configuration: { api: { "standard-template-target.json": "fixture" } },
		postgres: { enabled: true },
		chartSecrets: {
			enabled: true,
			items: { db: { data: { url: Buffer.from(url).toString("base64") } } },
		},
		secrets: { database: "db" },
	};
	if (!options.unmanaged && !options.legacy) {
		save(
			join(root, "values-prod.yaml"),
			"postgres:\n  adminUser: earlier_admin\n",
		);
		save(
			join(root, "values-generic-chart-prod.yaml"),
			"postgres:\n  adminUser: fixture_admin\n",
		);
		save(
			join(root, ".secrets/prod/material/platform-database-url"),
			url + "\n",
		);
	}
	const config = options.serviceAccount
		? "synthetic-service-account"
		: "synthetic-direct-oidc";
	save(kubeconfig, config);
	save(
		sql,
		options.drift === "sql-input"
			? "different protected SQL bytes"
			: singleAgentSql,
	);
	const sqlSource = readRegular(sql);
	const trace = [];
	const staged = [];
	let approved = false;
	let writes = 0;
	const transport = {
		...(options.forgedAdapter && {
			run() {
				trace.push("forged-phase-success");
				return { status: 0, stdout: "" };
			},
		}),
		confirmSource(input) {
			try {
				sqlSource.confirm();
				if (input !== undefined) assert.equal(input, sqlSource.text);
			} catch {
				throw new Error(canary);
			}
		},
		start(tool, argv, input) {
			assert.deepEqual(argv.slice(0, 2), ["--kubeconfig", kubeconfig]);
			assert.equal(readFileSync(kubeconfig, "utf8"), config);
			const args = argv.slice(2);
			const label = approved ? "approved" : "check";
			if (tool === "helm") {
				assert.equal(input, undefined);
				if (args[0] === "history") {
					assert.deepEqual(args, [
						"history",
						release,
						"--max",
						"10",
						"-n",
						history,
						"-o",
						"json",
					]);
					trace.push(label + "-history");
					if (approved && options.drift === "history-json")
						return { status: 0, stdout: "invalid:" + canary };
					const target = {
						revision: 19,
						status:
							approved && options.drift === "target-failed"
								? "failed"
								: approved && options.prior
									? "deployed"
									: "superseded",
					};
					return {
						status: 0,
						stdout: JSON.stringify([
							...(approved && options.drift === "target-removed"
								? []
								: [target]),
							{
								revision:
									approved && options.drift === "missing-revision"
										? undefined
										: approved && options.drift === "history"
											? 21
											: 20,
								status:
									options.prior ||
									(approved && options.drift === "current-failed")
										? "failed"
										: "deployed",
							},
						]),
					};
				}
				const revision = args[5];
				assert.deepEqual(args, [
					"get",
					"values",
					release,
					"--all",
					"--revision",
					revision,
					"-n",
					history,
					"-o",
					"json",
				]);
				assert.ok(["19", "20"].includes(revision));
				trace.push(label + "-values-" + revision);
				if (
					approved &&
					revision === "20" &&
					options.drift === "config-before-revoke"
				)
					replace(kubeconfig);
				const values =
					revision === "19"
						? options.legacy
							? legacy
							: options.prior ||
									options.retainedTarget ||
									options.drift === "current-failed"
								? managed
								: {}
						: options.unmanaged ||
								options.prior ||
								options.retainedTarget ||
								options.drift === "current-failed"
							? {}
							: managed;
				return { status: 0, stdout: JSON.stringify(values) };
			}
			assert.equal(tool, "kubectl");
			assert.equal(approved, true);
			assert.deepEqual(args, [
				"--request-timeout=30s",
				"-n",
				namespace,
				"exec",
				"-i",
				service + "-0",
				"-c",
				"postgres",
				"--",
				"psql",
				"-XqAt",
				"-U",
				"fixture_admin",
				"-d",
				"fixture_platform",
				"-v",
				"ON_ERROR_STOP=1",
				"-v",
				"release_record=null",
				"-v",
				"database_name=fixture_platform",
				"-v",
				"application_role=fixture_api",
				"-v",
				"administrator_role=fixture_admin",
				"-f",
				"-",
			]);
			const received = spawnSync(
				process.execPath,
				["-e", "process.stdout.write(require('node:fs').readFileSync(0))"],
				{ input },
			);
			assert.ifError(received.error);
			assert.equal(received.status, 0);
			assert.equal(received.stdout.length, 8104);
			assert.deepEqual(received.stdout, singleAgentSql);
			writes++;
			trace.push("revoke");
			if (options.drift === "config-after-revoke") replace(kubeconfig);
			return {
				status: options.unknown ? null : options.denied ? 1 : 0,
				stdout: canary,
				stderr: canary,
			};
		},
	};
	if (options.missing) delete transport.start;

	const execute = () =>
		deployRollback(
			{
				environment,
				namespace,
				release,
				helmHistoryNamespace: history,
				kubeconfig,
				deploymentRoot: root,
				chart,
				productionHosts: ["fixture.example.test"],
				clusterUid: "cluster-uid",
				installation: {
					namespaceUid: "namespace-uid",
					installationId: "installation",
				},
				scopedNetworkReadback: options.serviceAccount,
				approval: options.unapproved
					? undefined
					: {
							deploymentCommit: rollbackCommit,
							fromRevision: options.noApprovedRevision
								? undefined
								: (options.approvedRevision ?? "20"),
						},
			},
			["19", ...(options.check ? ["--check"] : [])],
			{
				productionSingleAgent: transport,
				confirm() {
					assert.ok(!options.check);
					if (options.drift === "before-approval") replace(kubeconfig);
					return true;
				},
				run(tool, args, config) {
					const file = tool === "node" ? basename(args[0]) : "";
					assert.notEqual(file, "single-agent-release-deploy.mjs");
					assert.equal(
						config?.artifact === true,
						!!options.serviceAccount && file === "networkpolicy-gate.mjs",
					);
					if (file === "networkpolicy-gate.mjs")
						staged.push(args[4], args.at(-1));
					const result = rollbackFixtureCommand(
						fixture,
						([step]) => trace.push(step),
						tool,
						args,
						config?.env,
					);
					if (file === "deploy-gate.mjs" && result.status === 0) {
						approved = true;
						if (options.drift === "config-same-bytes") replace(kubeconfig);
						if (options.drift === "config-bytes")
							appendFileSync(kubeconfig, "\n");
						if (options.drift === "sql") replace(sql);
					}
					if (
						options.prior &&
						tool === "helm" &&
						args[2] === "history" &&
						args.includes("10")
					) {
						const rows = JSON.parse(result.stdout);
						rows.at(-1).status = "failed";
						return { ...result, stdout: JSON.stringify(rows) };
					}
					return result;
				},
			},
		);
	if (options.error) {
		let failure;
		try {
			execute();
		} catch (error) {
			failure = error;
		}
		assert.ok(
			failure,
			`expected ${options.error}; SQL writes=${writes}; ${trace.join(", ")}`,
		);
		assert.equal(failure.message, options.error);
		assert.equal(failure.cause?.message, options.cause);
		assert.doesNotMatch(
			String(failure) + String(failure.cause),
			new RegExp(canary),
		);
	} else {
		assert.deepEqual(execute(), {
			checkOnly: !!options.check,
			targetRevision: "19",
			currentRevision: 20,
		});
	}
	assert.ok(staged.every((path) => !existsSync(path)));
	return { trace, writes };
}

const checkTrace = ["check-values-19", "check-history", "check-values-20"];
const writeTrace = [
	"approved-values-19",
	"approved-history",
	"approved-values-20",
];
const tail = ["revoke", "rollback", "test"];
function phaseEvents(trace) {
	return trace.slice(trace.indexOf("network") + 1);
}

for (const [layout, identity] of [
	[false, false],
	[true, true],
	[true, false],
	[false, true],
]) {
	test(`managed rollback uses bound ${layout ? "split" : "same"} history and ${identity ? "service account" : "direct OIDC"}`, (t) => {
		const { trace, writes } = exercise(t, {
			split: layout,
			serviceAccount: identity,
		});
		assert.equal(writes, 1);
		assert.deepEqual(phaseEvents(trace), [
			...checkTrace,
			"values-current",
			"values-target",
			"publication-plan",
			"publication-check",
			"approval",
			"git-commit",
			"latest",
			...writeTrace,
			...tail,
		]);
	});
}

test("managed --check and unmanaged history never send SQL", (t) => {
	const checked = exercise(t, { check: true, unapproved: true });
	assert.equal(checked.writes, 0);
	assert.deepEqual(phaseEvents(checked.trace), [
		...checkTrace,
		"values-current",
		"values-target",
		"publication-plan",
		"publication-check",
	]);
	const unmanaged = exercise(t, { unmanaged: true });
	assert.equal(unmanaged.writes, 0);
	assert.deepEqual(unmanaged.trace.slice(-5), [
		...writeTrace,
		"rollback",
		"test",
	]);
});

test("a failed current revision revokes the binding of the preceding retained managed revision", (t) => {
	const { trace, writes } = exercise(t, { prior: true });
	assert.equal(writes, 1);
	assert.deepEqual(trace.slice(-7), [
		...writeTrace,
		"approved-values-19",
		...tail,
	]);
});

for (const split of [false, true]) {
	const layout = split ? "split" : "same";
	test(
		"a forged successful adapter cannot skip either managed phase with " +
			layout +
			" history",
		(t) => {
			const refused = exercise(t, {
				split,
				forgedAdapter: true,
				legacy: true,
				error: "DEPLOY_ROLLBACK_AGENT_CHECK_FAILED",
				cause: "SINGLE_AGENT_RELEASE_LEGACY_BINDING",
			});
			assert.deepEqual(phaseEvents(refused.trace), ["check-values-19"]);
			assert.equal(refused.writes, 0);

			const valid = exercise(t, { split, forgedAdapter: true });
			assert.equal(valid.writes, 1);
			assert.ok(!valid.trace.includes("forged-phase-success"));
			assert.deepEqual(valid.trace.slice(-6), [...writeTrace, ...tail]);
		},
	);

	test(
		"a managed target alone does not cause revoke with " + layout + " history",
		(t) => {
			const result = exercise(t, { split, retainedTarget: true });
			assert.equal(result.writes, 0);
			assert.deepEqual(result.trace.slice(-5), [
				...writeTrace,
				"rollback",
				"test",
			]);
		},
	);

	test(
		"the service account stops on its first denied revoke with " +
			layout +
			" history",
		(t) => {
			const result = exercise(t, {
				split,
				serviceAccount: true,
				denied: true,
				error: "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
				cause: "SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
			});
			assert.equal(result.writes, 1);
			assert.equal(result.trace.at(-1), "revoke");
			assert.ok(!result.trace.includes("rollback"));
		},
	);
}

for (const [name, options, last, writes] of [
	[
		"legacy target",
		{
			legacy: true,
			error: "DEPLOY_ROLLBACK_AGENT_CHECK_FAILED",
			cause: "SINGLE_AGENT_RELEASE_LEGACY_BINDING",
		},
		"check-values-19",
		0,
	],
	[
		"approval refused",
		{ failure: "commit-drift", error: "DEPLOY_ROLLBACK_APPROVAL_CHANGED" },
		"git-commit",
		0,
	],
	[
		"approval missing",
		{ unapproved: true, error: "DEPLOY_ROLLBACK_APPROVAL_CHANGED" },
		"manifest-current",
		0,
	],
	[
		"approval omits the previous revision",
		{ noApprovedRevision: true, error: "DEPLOY_ROLLBACK_APPROVAL_CHANGED" },
		"manifest-current",
		0,
	],
	[
		"approval names a different previous revision",
		{
			approvedRevision: "21",
			error: "DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED",
		},
		"publication-check",
		0,
	],
	[
		"missing production transport",
		{ missing: true, error: "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED" },
		undefined,
		0,
	],
	[
		"same-byte kubeconfig replaced before approval",
		{
			drift: "before-approval",
			error: "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED",
		},
		"manifest-target",
		0,
	],
	[
		"same-byte kubeconfig replaced during approval",
		{
			drift: "config-same-bytes",
			error: "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED",
		},
		"latest",
		0,
	],
	[
		"kubeconfig edited during approval",
		{
			drift: "config-bytes",
			error: "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED",
		},
		"latest",
		0,
	],
	[
		"source SQL replaced during approval",
		{ drift: "sql", error: "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED" },
		"latest",
		0,
	],
	[
		"SQL input differs from the bound source",
		{
			drift: "sql-input",
			error: "DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED",
		},
		"approved-values-20",
		0,
	],
	[
		"kubeconfig replaced just before revoke",
		{
			drift: "config-before-revoke",
			error: "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED",
		},
		"approved-values-20",
		0,
	],
	[
		"kubeconfig replaced during revoke",
		{
			drift: "config-after-revoke",
			error: "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED",
		},
		"revoke",
		1,
	],
	[
		"history moved after approval",
		{ drift: "history", error: "DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED" },
		"approved-history",
		0,
	],
	[
		"current revision failed after approval",
		{
			drift: "current-failed",
			error: "DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED",
		},
		"approved-history",
		0,
	],
	[
		"target revision failed after approval",
		{ drift: "target-failed", error: "DEPLOY_ROLLBACK_TARGET_STATUS_INVALID" },
		"approved-history",
		0,
	],
	[
		"target revision disappeared after approval",
		{ drift: "target-removed", error: "DEPLOY_ROLLBACK_TARGET_NOT_RETAINED" },
		"approved-history",
		0,
	],
	[
		"history is malformed after approval",
		{
			drift: "history-json",
			error: "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
			cause: "SINGLE_AGENT_RELEASE_INPUT_INVALID",
		},
		"approved-history",
		0,
	],
	[
		"current revision is unknown after approval",
		{
			drift: "missing-revision",
			error: "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
			cause: "SINGLE_AGENT_RELEASE_REVISION_INVALID",
		},
		"approved-history",
		0,
	],
	[
		"unknown revoke result",
		{
			unknown: true,
			error: "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
			cause: "SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
		},
		"revoke",
		1,
	],
	[
		"Helm test failed after revoke",
		{ failure: "test", error: "DEPLOY_ROLLBACK_HELM_TEST_FAILED" },
		"test",
		1,
	],
]) {
	for (const split of [
		"current-failed",
		"target-failed",
		"target-removed",
	].includes(options.drift)
		? [false, true]
		: [false]) {
		test(
			"managed rollback stops at " +
				name +
				(split ? " with split history" : ""),
			(t) => {
				const result = exercise(t, { ...options, split });
				assert.equal(result.trace.at(-1), last);
				assert.equal(result.writes, writes);
				assert.ok(!result.trace.includes("rollback") || last === "test");
			},
		);
	}
}
