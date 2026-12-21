import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deployRollback } from "../deploy/ack/deploy-rollback.ts";
import {
	preparePreviewRollbackAgent,
	prepareRollbackExecutor,
	rollbackCommit,
	rollbackFixtureCommand,
} from "./support/deploy-rollback-fixture.mjs";

test("a checked rollback reuses the retained pair and never revokes or runs Helm rollback", (t) => {
	const executor = mkdtempSync(join(tmpdir(), "rollback-executor-fixture-"));
	t.after(() => rmSync(executor, { recursive: true, force: true }));
	writeFileSync(join(executor, "template-publication-deploy.ts"), "");
	const calls = [];
	const result = deployRollback(
		{
			environment: "prod",
			release: "platform",
			namespace: "workload",
			helmHistoryNamespace: "history",
			clusterUid: "cluster",
			productionHosts: [],
			installation: {
				namespaceUid: "namespace",
				installationId: "installation",
			},
			deploymentRoot: "/fake/deployment",
			chart: join(executor, "chart"),
			kubeconfig: "/fake/kubeconfig",
		},
		["19", "--check"],
		{
			confirm: () => assert.fail("check cannot prompt"),
			run: (tool, args) => {
				const command = `${tool} ${args.join(" ")}`;
				calls.push(command);
				let stdout = "";
				if (command.includes("get namespace kube-system")) stdout = "cluster\n";
				else if (command.includes("history platform"))
					stdout =
						'[{"revision":"19","status":"superseded"},{"revision":20,"status":"deployed"}]';
				else if (command.includes("get namespace workload"))
					stdout = JSON.stringify({
						metadata: {
							uid: "namespace",
							labels: {
								"agent-infra.agora.io/environment": "prod",
								"agent-infra.agora.io/bootstrap-id": "installation",
							},
						},
					});
				else if (command.includes("get ingress")) stdout = '{"items":[]}';
				else if (command.includes("get manifest")) stdout = "kind: Ingress\n";
				else if (command.includes("get values")) stdout = "{}\n";
				else if (command.includes("template-publication-deploy.ts"))
					stdout = "[]\n";
				return { status: 0, stdout };
			},
		},
	);
	assert.deepEqual(result, {
		checkOnly: true,
		targetRevision: "19",
		currentRevision: 20,
	});
	assert.ok(
		calls.some(
			(command) =>
				command.includes("networkpolicy-gate.mjs --env prod") &&
				command.includes("--rollout rollback --atomic-peer"),
		),
	);
	assert.ok(
		calls.includes(
			"node /fake/deployment/scripts/single-agent-release-deploy.mjs prod rollback-check 19",
		),
	);
	assert.ok(
		!calls.some((command) =>
			/\b(?:helm .* (?:rollback|test)|single-agent-release-deploy\.mjs prod rollback )/u.test(
				command,
			),
		),
	);
});

const read = [
	"cluster",
	"namespace",
	"history",
	"ingress",
	"manifest-target",
	"manifest-current",
];
const checks = [
	"network",
	"agent-check",
	"values-current",
	"values-target",
	"publication-plan",
	"publication-check",
];
const write = [
	"approval",
	"git-commit",
	"latest",
	"revoke",
	"rollback",
	"test",
];
const stages = [...read, ...checks, ...write];
const through = (event) => stages.slice(0, stages.indexOf(event) + 1);
const previewStart = [
	"preview-tools",
	...read.slice(0, 2),
	"changing",
	...read.slice(2),
];
const bothNamespaces = ["cluster", "history", ...read.slice(1)];
const scenarios = [
	{ name: "ordinary write", expected: stages },
	{
		name: "split history write",
		split: true,
		expected: [...bothNamespaces, ...checks, ...write],
	},
	{ name: "read-only check", check: true, expected: [...read, ...checks] },
	{
		name: "split history check",
		check: true,
		split: true,
		expected: [...bothNamespaces, ...checks],
	},
	{
		name: "preview check",
		check: true,
		preview: true,
		expected: ["preview-tools", ...read, ...checks],
	},
	{
		name: "preview write",
		preview: true,
		expected: [...previewStart, ...checks, ...write, "reconcile"],
	},
	{
		name: "historical string target",
		failure: "string-history",
		expected: stages,
	},
	{
		name: "empty publication",
		failure: "empty-publication",
		expected: stages.filter((value) => value !== "publication-check"),
	},
	{
		name: "manual write",
		manual: true,
		expected: [...read, ...checks, ...write.slice(3)],
	},
	{
		name: "wrong cluster",
		failure: "wrong-cluster",
		expected: ["cluster"],
		code: "DEPLOY_ROLLBACK_CLUSTER_UNVERIFIED",
	},
	{
		name: "nonzero UID command with matching bytes",
		failure: "uid-nonzero",
		check: true,
		expected: ["cluster"],
		code: "DEPLOY_ROLLBACK_CLUSTER_UNVERIFIED",
		previous: [...read, ...checks],
	},
	{
		name: "wrong installation",
		failure: "wrong-namespace",
		expected: through("namespace"),
		code: "DEPLOY_ROLLBACK_INSTALLATION_UNVERIFIED",
	},
	{
		name: "unsettled split history",
		failure: "split-unsettled",
		split: true,
		expected: ["cluster", "history"],
		code: "DEPLOY_ROLLBACK_HISTORY_UNVERIFIED",
	},
	{
		name: "target is current",
		revision: "20",
		expected: through("history"),
		code: "DEPLOY_ROLLBACK_TARGET_IS_CURRENT",
	},
	{
		name: "invalid target parameter",
		revision: "019",
		expected: through("namespace"),
		code: "DEPLOY_ROLLBACK_REVISION_INVALID",
	},
	{
		name: "lost production domain",
		failure: "domain",
		expected: through("manifest-target"),
		code: "DEPLOY_ROLLBACK_PRODUCTION_HOST_LOST",
	},
	{
		name: "declined confirmation",
		decline: true,
		expected: through("manifest-target"),
		code: "DEPLOY_ROLLBACK_NOT_CONFIRMED",
	},
	{
		name: "declined preview confirmation",
		decline: true,
		preview: true,
		expected: ["preview-tools", ...through("namespace")],
		code: "DEPLOY_ROLLBACK_NOT_CONFIRMED",
	},
	{
		name: "preview marker refusal",
		preview: true,
		failure: "changing",
		expected: previewStart.slice(0, 4),
		code: "DEPLOY_ROLLBACK_PREVIEW_MARK_FAILED",
	},
	{
		name: "network refusal",
		failure: "network",
		expected: through("network"),
		code: "DEPLOY_ROLLBACK_NETWORK_REJECTED",
	},
	{
		name: "agent check refusal",
		failure: "agent-check",
		expected: through("agent-check"),
		code: "DEPLOY_ROLLBACK_AGENT_CHECK_FAILED",
	},
	{
		name: "target values read failure",
		failure: "values-target",
		expected: through("values-target"),
		code: "DEPLOY_ROLLBACK_TARGET_VALUES_UNREADABLE",
	},
	{
		name: "publication plan failure",
		failure: "publication-plan",
		expected: through("publication-plan"),
		code: "DEPLOY_ROLLBACK_PUBLICATION_PLAN_FAILED",
	},
	{
		name: "publication refusal",
		failure: "publication-check",
		expected: through("publication-check"),
		code: "DEPLOY_ROLLBACK_PUBLICATION_CHECK_FAILED",
	},
	{
		name: "unapproved starting revision",
		from: "18",
		expected: [...read, ...checks],
		code: "DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED",
	},
	{
		name: "deployment commit drift",
		failure: "commit-drift",
		expected: through("git-commit"),
		code: "DEPLOY_ROLLBACK_APPROVAL_CHANGED",
	},
	{
		name: "Helm revision drift",
		failure: "revision-drift",
		expected: through("latest"),
		code: "DEPLOY_ROLLBACK_APPROVAL_CHANGED",
	},
	{
		name: "agent revoke failure",
		failure: "revoke",
		expected: through("revoke"),
		code: "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED",
	},
	{
		name: "unknown Helm result",
		failure: "rollback",
		expected: through("rollback"),
		code: "DEPLOY_ROLLBACK_HELM_FAILED",
	},
	{
		name: "Helm test failure",
		failure: "test",
		expected: stages,
		code: "DEPLOY_ROLLBACK_HELM_TEST_FAILED",
	},
	{
		name: "preview reconciles after rollback and preserves first error",
		preview: true,
		failure: "rollback-and-reconcile",
		expected: [...previewStart, ...checks, ...write.slice(0, -1), "reconcile"],
		code: "DEPLOY_ROLLBACK_HELM_FAILED",
	},
	{
		name: "preview reconciliation failure stops completion",
		preview: true,
		failure: "reconcile",
		expected: [...previewStart, ...checks, ...write, "reconcile"],
		code: "DEPLOY_ROLLBACK_PREVIEW_RECONCILE_FAILED",
	},
];

function input(scenario, dir) {
	const environment = scenario.preview ? "p1" : "prod";
	const namespace = scenario.preview ? "agent-infra-preview-p1" : "agent-infra";
	return {
		environment,
		namespace,
		release: "agent-infra",
		history: scenario.split ? "agent-infra-helm-history" : namespace,
		root: join(dir, "deployment"),
		chart: join(
			dir,
			scenario.preview ? "executor/deploy/ack/chart" : "executor/chart",
		),
		kubeconfig: join(dir, "fixture-kubeconfig"),
		revision: scenario.revision ?? "19",
		failure: scenario.failure ?? "",
	};
}

function prepareFixture(fixture, trace) {
	if (fixture.environment === "p1") {
		const source = prepareRollbackExecutor(join(fixture.chart, "../../.."));
		// The Bash subprocess receives a synthetic PATH, while the App still reads real Git objects.
		return {
			executorEnvironment: source.env,
			singleAgentStart: preparePreviewRollbackAgent(fixture)(trace),
		};
	}
	mkdirSync(fixture.chart, { recursive: true });
	for (const name of [
		"template-publication-deploy.ts",
		"template-publication-run.ts",
	])
		writeFileSync(join(fixture.chart, "..", name), "");
	return {};
}

function exercise(scenario, fixture, run, operations) {
	const target = {
		environment: fixture.environment,
		release: fixture.release,
		namespace: fixture.namespace,
		helmHistoryNamespace: fixture.history,
		clusterUid: "cluster-uid",
		productionHosts: ["fixture.example.test", "missing.example.test"],
		installation: fixture.installation ?? {
			namespaceUid: "namespace-uid",
			installationId: "installation",
		},
		deploymentRoot: fixture.root,
		chart: fixture.chart,
		kubeconfig: fixture.kubeconfig,
		scopedNetworkReadback: !!scenario.split,
		...(!scenario.manual && {
			approval: {
				deploymentCommit: rollbackCommit,
				fromRevision: scenario.from ?? "20",
			},
		}),
	};
	let confirms = 0;
	const apply = () =>
		deployRollback(
			target,
			[fixture.revision, ...(scenario.check ? ["--check"] : [])],
			{
				...operations,
				confirm: () => {
					confirms++;
					return !scenario.decline;
				},
				run: (cmd, args, options) => {
					assert.equal(
						options?.artifact === true,
						!!scenario.split && args[0]?.endsWith("networkpolicy-gate.mjs"),
					);
					return run(cmd, args, options);
				},
			},
		);
	let exitCode = 0;
	if (scenario.code) {
		assert.throws(apply, (error) => {
			assert.equal(error.message, scenario.code);
			exitCode = error.exitCode ?? 2;
			return true;
		});
	} else {
		assert.deepEqual(apply(), {
			checkOnly: !!scenario.check,
			targetRevision: fixture.revision,
			currentRevision: 20,
		});
	}
	if (scenario.check) assert.equal(confirms, 0);
	return exitCode;
}

test("rollback executes the fixed check and write sequences and stops at the first refusal", async (t) => {
	for (const scenario of scenarios) {
		await t.test(scenario.name, (subtest) => {
			const dir = realpathSync(
				mkdtempSync(join(tmpdir(), "rollback-sequence-fixture-")),
			);
			subtest.after(() => rmSync(dir, { recursive: true, force: true }));
			const fixture = input(scenario, dir);
			const trace = [];
			const operations = prepareFixture(fixture, (event) => trace.push(event));
			exercise(
				scenario,
				fixture,
				(cmd, args, options) =>
					rollbackFixtureCommand(
						fixture,
						(event) => trace.push(event),
						cmd,
						args,
						options?.env,
					),
				operations,
			);
			assert.deepEqual(
				trace.map(([step]) => step),
				scenario.expected.filter((step) => step !== "preview-tools"),
			);
		});
	}
});

const legacySource = process.env.AGENT_INFRA_ROLLBACK_LEGACY_FIXTURE;
if (legacySource)
	test("the fixed Bash rollback and TypeScript entry use the same synthetic commands", (t) => {
		const dir = realpathSync(
			mkdtempSync(join(tmpdir(), "rollback-compare-fixture-")),
		);
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const adapter = fileURLToPath(
			new URL("./support/deploy-rollback-fixture.mjs", import.meta.url),
		);
		for (const tool of ["node", "kubectl", "helm", "git"])
			writeFileSync(
				join(bin, tool),
				`#!/bin/sh\nexec "${process.execPath}" "${adapter}" ${tool} "$@"\n`,
				{ mode: 0o700 },
			);
		for (const [index, scenario] of scenarios.entries()) {
			const fixture = input(scenario, join(dir, String(index)));
			const nativeAgentTrace = (event) =>
				appendFileSync(traceFile, JSON.stringify(event) + "\n");
			const traceFile = join(fixture.root, "trace");
			const operations = prepareFixture(fixture, nativeAgentTrace);
			mkdirSync(join(fixture.root, "scripts"), { recursive: true });
			for (const file of [
				"deploy.sh",
				"scripts/deployment-release.mjs",
				"scripts/deploy-gate.mjs",
			])
				copyFileSync(join(legacySource, file), join(fixture.root, file));
			const lane = join(fixture.root, "environments", fixture.environment);
			const material = join(
				fixture.root,
				".secrets",
				fixture.environment,
				"material",
			);
			mkdirSync(lane, { recursive: true });
			mkdirSync(material, { recursive: true });
			writeFileSync(
				join(lane, "lane.json"),
				JSON.stringify({
					release: fixture.release,
					namespace: fixture.namespace,
					helmHistoryNamespace: fixture.history,
					cluster: { kubeSystemUid: "cluster-uid" },
					productionHosts: ["fixture.example.test", "missing.example.test"],
				}),
			);
			writeFileSync(
				join(material, "installation.json"),
				JSON.stringify(
					fixture.installation
						? {
								schemaVersion: 1,
								environment: fixture.environment,
								namespace: fixture.namespace,
								...fixture.installation,
							}
						: { namespaceUid: "namespace-uid", installationId: "installation" },
				),
			);
			writeFileSync(
				join(fixture.root, `values-${fixture.environment}.yaml`),
				"{}",
			);
			const env = {
				PATH: `${bin}:/usr/bin:/bin`,
				TMPDIR: dir,
				LC_ALL: "C",
				ROLLBACK_FIXTURE: JSON.stringify(fixture),
				ROLLBACK_TRACE: traceFile,
				AGENT_INFRA_CHART_DIR: fixture.chart,
				AGENT_INFRA_KUBECONFIG: fixture.kubeconfig,
				...(!scenario.manual && {
					PLANNED_HELM_COMMIT: rollbackCommit,
					AGENT_INFRA_ROLLBACK_FROM: scenario.from ?? "20",
				}),
			};
			const events = () =>
				readFileSync(traceFile, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
			writeFileSync(traceFile, "");
			const old = spawnSync(
				"/bin/bash",
				[
					join(fixture.root, "deploy.sh"),
					fixture.environment,
					"rollback",
					fixture.revision,
					...(scenario.check ? ["--check"] : []),
				],
				{ env, input: scenario.decline ? "n\n" : "y\n", encoding: "utf8" },
			);
			const previous = events();
			assert.equal(
				old.status === 0,
				!scenario.code || !!scenario.previous,
				`${scenario.name}: ${old.stderr}`,
			);
			assert.deepEqual(
				previous.map(([step]) => step),
				scenario.previous ?? scenario.expected,
				scenario.name,
			);
			writeFileSync(traceFile, "");
			const currentStatus = exercise(
				scenario,
				fixture,
				(cmd, args, options) => {
					const result = spawnSync(join(bin, cmd), args, {
						env: { ...env, ...options?.env },
						encoding: "utf8",
					});
					assert.ifError(result.error);
					return { status: result.status ?? 1, stdout: result.stdout };
				},
				operations,
			);
			const current = events();
			assert.equal(
				currentStatus,
				scenario.previous ? 2 : old.status,
				scenario.name,
			);
			assert.deepEqual(
				current,
				scenario.previous
					? previous.slice(0, 1)
					: previous
							.filter(([step]) => step !== "preview-tools")
							.map((entry) =>
								scenario.preview && ["agent-check", "revoke"].includes(entry[0])
									? [entry[0]]
									: entry,
							),
				scenario.name,
			);
		}
		console.log(
			`Compared ${scenarios.length} scenarios including the nonzero UID refusal.`,
		);
	});
