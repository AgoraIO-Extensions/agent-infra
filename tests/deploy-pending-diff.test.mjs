import assert from "node:assert/strict";
import test from "node:test";
import { deployPendingDiff } from "../deploy/ack/deploy-diff.ts";

test("a failed second UID read stops the pending diff before history even if stdout matches", () => {
	const calls = [];
	const result = deployPendingDiff(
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
				calls.push(args);
				return { status: 7, stdout: "fixture-cluster\n" };
			},
			helm: () => assert.fail("must not read Helm history"),
		},
	);
	assert.deepEqual(calls, [
		["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"],
	]);
	assert.deepEqual(result, {
		exitCode: 2,
		errorCode: "DEPLOY_DIFF_CLUSTER_UNVERIFIED",
	});
});

function runPending({
	host,
	netFailure,
	recoveryRead,
	installed = true,
	publish = "enabled",
} = {}) {
	const calls = [];
	const namespace = "workloads";
	const history = "history";
	const record = (command, args, stdout = "", status = 0) => {
		calls.push([command, ...args]);
		return { status, stdout };
	};
	const result = deployPendingDiff(
		{
			release: "fixture",
			namespace,
			helmHistoryNamespace: history,
			kubeSystemUid: "fixture-cluster",
			chart: "/chart",
			cutover: true,
			productionHosts: ["active.example.test"],
			checkImages: true,
		},
		{
			kubectl: (...args) => {
				const [, resource, name] = args;
				let stdout = "fixture-cluster";
				if (resource === "namespace" && name === namespace)
					stdout =
						'{"metadata":{"uid":"installation","labels":{"agent-infra.agora.io/environment":"prod","agent-infra.agora.io/bootstrap-id":"standing"}}}';
				if (resource === namespace)
					stdout =
						'{"items":[{"metadata":{"annotations":{"meta.helm.sh/release-name":"fixture"}},"spec":{"rules":[{"host":"active.example.test"}]}}]}';
				if (args[0] === "version")
					stdout = '{"serverVersion":{"gitVersion":"v1.36.0"}}';
				return record("kubectl", args, stdout);
			},
			helm: (...args) => {
				const [command] = args;
				if (command === "history")
					return record(
						"helm",
						args,
						args.includes("10")
							? '[{"revision":3,"status":"deployed"}]'
							: (recoveryRead ??
									'[{"revision":3,"status":"deployed"},{"revision":7,"status":"superseded"},{"revision":9,"status":"failed"}]'),
					);
				if (command === "list")
					return record("helm", args, installed ? "fixture\n" : "");
				if (command === "get") return record("helm", args, "atomic manifest");
				if (command === "lint" || command === "template")
					return record("helm", args, "candidate manifest");
				assert.fail(`unexpected Helm ${command}`);
			},
			readInstallation: () => ({
				installationId: "standing",
				namespaceUid: "installation",
			}),
			readEnvironmentValues: () =>
				`ingress:\n  host: ${host ?? "active.example.test"}\n`,
			copyValues: () => ({
				layers: ["/environment", "/generic", "/generated", "/worker"],
				hasMissingValidations: true,
			}),
			supportsWorkloadNamespace: () => true,
			pendingValues: (layers) => (record("pending", layers), publish),
			stageManifest: (raw) => (record("stage", [raw]), "/candidate"),
			stageAtomicManifest: (raw) => (record("stage", [raw]), "/atomic"),
			checkPlacement: (manifest) => (record("placement", [manifest]), true),
			checkStandardTemplateRegistry: (manifest) => (
				record("admission", [manifest]), true
			),
			checkImageRegistry: (manifest) => (record("images", [manifest]), true),
			checkNetwork: (...args) => (
				record("network", args), args[1] !== netFailure
			),
			readGate: (manifest) => (record("read gate", [manifest]), 0),
		},
	);
	return { result, calls };
}

test("pending diff renders from four checked layers, then compares exact atomic peers before the gate", () => {
	const { result, calls } = runPending();
	assert.equal(result.exitCode, 0);
	const inputs = [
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
		"--set-json",
		"automaticTemplatePublication.publicationIds={}",
		"--set-json",
		"publicationAdminIngress=null",
	];
	assert.deepEqual(calls, [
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
		["kubectl", "-n", "workloads", "get", "ingress", "-o", "json"],
		["pending", "/environment", "/generic", "/generated", "/worker"],
		["kubectl", "version", "-o", "json"],
		[
			"helm",
			"lint",
			"/chart",
			"-n",
			"history",
			"--strict",
			"--kube-version",
			"v1.36.0",
			...inputs,
		],
		[
			"helm",
			"template",
			"fixture",
			"/chart",
			"-n",
			"history",
			"--kube-version",
			"v1.36.0",
			...inputs,
		],
		["stage", "candidate manifest"],
		["placement", "/candidate"],
		["admission", "/candidate"],
		["images", "/candidate"],
		[
			"helm",
			"list",
			"-n",
			"history",
			"--all",
			"--filter",
			"^fixture$",
			"--short",
		],
		[
			"helm",
			"history",
			"fixture",
			"-n",
			"history",
			"--max",
			"2147483647",
			"-o",
			"json",
		],
		["helm", "get", "manifest", "fixture", "-n", "history", "--revision", "7"],
		["stage", "atomic manifest"],
		["network", "/candidate", "upgrade", "check", "/atomic"],
		["network", "/atomic", "atomic-recovery", "rollback", "/candidate"],
		["read gate", "/candidate"],
	]);
});

test("existing production hosts and network failures retain their first rejection order", () => {
	for (const [options, last] of [
		[{ host: "new.example.test" }, ["kubectl", "-n"]],
		[{ publish: "unexpected" }, ["pending"]],
		[
			{ recoveryRead: '[{"revision":"7","status":"superseded"}]' },
			["helm", "history"],
		],
		[{ netFailure: "upgrade" }, ["network", "/candidate", "upgrade"]],
		[
			{ netFailure: "atomic-recovery" },
			["network", "/atomic", "atomic-recovery"],
		],
	]) {
		const { result, calls } = runPending(options);
		assert.equal(result.exitCode, 2, JSON.stringify(options));
		assert.deepEqual(calls.at(-1).slice(0, last.length), last);
	}
});

test("an absent installation checks only the candidate and keeps disabled publication values", () => {
	const { result, calls } = runPending({
		installed: false,
		publish: "disabled",
	});
	assert.equal(result.exitCode, 0);
	assert.ok(
		calls
			.find((call) => call[1] === "template")
			.includes('automaticTemplatePublication={"enabled":false}'),
	);
	assert.deepEqual(calls.slice(-2), [
		["network", "/candidate", "upgrade", "check", undefined],
		["read gate", "/candidate"],
	]);
});
