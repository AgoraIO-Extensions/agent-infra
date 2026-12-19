import assert from "node:assert/strict";
import test from "node:test";
import { deployDiff } from "../deploy/ack/deploy-diff.ts";

test("a failed formal UID read stops before Helm history even when its output matches", () => {
	const reads = [];
	const result = deployDiff(
		{
			release: "fixture",
			namespace: "workloads",
			helmHistoryNamespace: "history",
			kubeSystemUid: "fixture-cluster",
			chart: "/chart",
			cutover: true,
			productionHosts: [],
			checkImages: true,
		},
		{
			kubectl: (...args) => {
				reads.push(args);
				return { status: 7, stdout: "fixture-cluster\n" };
			},
			helm: () => assert.fail("must not read Helm history"),
		},
	);
	assert.deepEqual(reads, [
		["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"],
	]);
	assert.deepEqual(result, {
		exitCode: 2,
		errorCode: "DEPLOY_DIFF_CLUSTER_UNVERIFIED",
	});
});

const target = {
	release: "fixture",
	namespace: "workloads",
	helmHistoryNamespace: "history",
	kubeSystemUid: "fixture-cluster",
	chart: "/chart",
	cutover: true,
	productionHosts: ["prod.example.test"],
	checkImages: true,
};

function fixture({
	changes,
	history = target.helmHistoryNamespace,
	...overrides
} = {}) {
	const commands = [];
	const reads = [];
	const argsOf = (command, args, result) => {
		commands.push([command, ...args]);
		return { status: 0, stdout: "", ...result };
	};
	const observed =
		(name, result) =>
		(...args) => {
			reads.push([name, ...args]);
			return result;
		};
	const result = deployDiff(
		{ ...target, helmHistoryNamespace: history, ...changes },
		{
			kubectl: (...args) =>
				argsOf(
					"kubectl",
					args,
					args[2] === "kube-system"
						? { stdout: "fixture-cluster\n" }
						: args[0] === "version"
							? { stdout: '{"serverVersion":{"gitVersion":"v1.36.1"}}' }
							: {
									stdout:
										'{"metadata":{"uid":"installation-uid","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"fixture-id"}}}',
								},
				),
			helm: (...args) =>
				argsOf(
					"helm",
					args,
					{
						history: {
							stdout: '[{"revision":3,"status":"deployed"}]',
							...overrides.historyRead,
						},
						template: { stdout: "manifest", ...overrides.template },
						lint: overrides.lint,
						plugin: { stdout: "NAME\tVERSION\ndiff\t1\n", ...overrides.plugin },
						diff: overrides.diff,
						upgrade: overrides.upgrade,
					}[args[0]],
				),
			readInstallation: observed("installation", {
				installationId: "fixture-id",
				namespaceUid: "installation-uid",
				...overrides.installation,
			}),
			readEnvironmentValues: observed(
				"environment",
				overrides.environment ?? "host: prod.example.test",
			),
			copyValues: observed("copy", {
				layers: ["/environment", "/generic", "/generated", "/worker"],
				hasMissingValidations: overrides.missing ?? false,
			}),
			supportsWorkloadNamespace: observed(
				"chart namespace",
				overrides.namespaceSupport ?? true,
			),
			stageManifest: observed("manifest", "rendered.yaml"),
			checkPlacement: observed("placement", overrides.placement ?? true),
			checkStandardTemplateRegistry: observed(
				"standard template registry",
				overrides.standardRegistry ?? true,
			),
			checkImageRegistry: observed(
				"image registry",
				overrides.imageRegistry ?? true,
			),
		},
	);
	return { result, commands, reads };
}

test("formal diff uses the same bound inputs for strict lint, template and plugin", () => {
	const { result, commands, reads } = fixture({
		missing: true,
		diff: { status: 2 },
	});
	const layers = [
		"-f",
		"/environment",
		"-f",
		"/generic",
		"-f",
		"/generated",
		"-f",
		"/worker",
		"--set-string",
		"workloadNamespace=workloads",
	];
	assert.deepEqual(commands, [
		[
			"kubectl",
			"get",
			"namespace",
			"kube-system",
			"-o",
			"jsonpath={.metadata.uid}",
		],
		[
			"helm",
			"history",
			"fixture",
			"-n",
			"history",
			"--max",
			"10",
			"-o",
			"json",
		],
		["kubectl", "get", "namespace", "workloads", "-o", "json"],
		["kubectl", "version", "-o", "json"],
		[
			"helm",
			"lint",
			"/chart",
			"-n",
			"history",
			"--strict",
			"--kube-version",
			"v1.36.1",
			...layers,
		],
		[
			"helm",
			"template",
			"fixture",
			"/chart",
			"-n",
			"history",
			"--kube-version",
			"v1.36.1",
			...layers,
		],
		["helm", "plugin", "list"],
		[
			"helm",
			"diff",
			"upgrade",
			"fixture",
			"/chart",
			"-n",
			"history",
			"--allow-unreleased",
			"--detailed-exitcode",
			...layers,
		],
	]);
	assert.deepEqual(reads, [
		["installation"],
		["environment"],
		["copy"],
		["chart namespace"],
		["manifest", "manifest"],
		["placement", "rendered.yaml"],
		["standard template registry", "rendered.yaml"],
		["image registry", "rendered.yaml"],
	]);
	assert.deepEqual(result, {
		exitCode: 0,
		message: "helm diff: changes above",
	});
});

test("failed plugin enumeration refuses empty output and a listed diff", () => {
	for (const stdout of ["", "NAME\tVERSION\ndiff\t1\n"]) {
		const { result, commands } = fixture({ plugin: { status: 7, stdout } });
		assert.deepEqual(commands.at(-1), ["helm", "plugin", "list"]);
		assert.deepEqual(result, {
			exitCode: 2,
			errorCode: "DEPLOY_DIFF_PLUGIN_LIST_FAILED",
		});
	}
});

test("a successful listing without diff uses only the scoped server dry run", () => {
	for (const history of ["workloads", "history"]) {
		const { commands, result } = fixture({
			history,
			plugin: { stdout: "NAME\tVERSION\nother\t1\n" },
			upgrade: { status: 9 },
		});
		const split = history !== "workloads";
		assert.deepEqual(commands.at(-1), [
			"helm",
			"upgrade",
			...(split ? [] : ["--install"]),
			"fixture",
			"/chart",
			"-n",
			history,
			"-f",
			"/environment",
			"-f",
			"/generic",
			"-f",
			"/generated",
			"-f",
			"/worker",
			...(split ? ["--set-string", "workloadNamespace=workloads"] : []),
			"--dry-run=server",
		]);
		assert.equal(result.exitCode, 9);
	}
});

test("plugin failures never fall back and plugin list keeps the legacy line-prefix match", () => {
	const { commands, result } = fixture({
		plugin: { stdout: "diff-legacy\t1\n" },
		diff: { status: 7 },
	});
	assert.equal(commands.at(-1)[1], "diff");
	assert.deepEqual(result, { exitCode: 2 });
});

test("formal guards stop at the first rejected read or gate", () => {
	for (const [options, lastCommand, lastRead] of [
		[
			{ historyRead: { stdout: '[{"revision":"3","status":"deployed"}]' } },
			"history",
			undefined,
		],
		[{ historyRead: { status: 7 } }, "history", undefined],
		[{ installation: { namespaceUid: "another-uid" } }, "get", "installation"],
		[{ changes: { cutover: false } }, "get", "environment"],
		[{ environment: "key: true\nkey: false" }, "get", "environment"],
		[{ namespaceSupport: false }, "get", "chart namespace"],
		[{ lint: { status: 1 } }, "lint", "chart namespace"],
		[{ template: { status: 1 } }, "template", "chart namespace"],
		[{ missing: true, placement: false }, "template", "placement"],
		[{ standardRegistry: false }, "template", "standard template registry"],
		[{ imageRegistry: false }, "template", "image registry"],
	]) {
		const { result, commands, reads } = fixture(options);
		assert.deepEqual(result, { exitCode: 2 }, JSON.stringify(options));
		assert.equal(commands.at(-1)[1], lastCommand, JSON.stringify(options));
		assert.equal(reads.at(-1)?.[0], lastRead, JSON.stringify(options));
	}
});
