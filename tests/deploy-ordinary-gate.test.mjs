import assert from "node:assert/strict";
import test from "node:test";
import { deployReadyGate } from "../deploy/ack/deploy-diff.ts";

test("ready deployment gate stops on a matching UID from a failed command", () => {
	const calls = [];
	const result = deployReadyGate(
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

function readyGate({
	networkStatus = true,
	publicationStatus = 0,
	gateStatus = 0,
} = {}) {
	const calls = [];
	const record = (step, stdout = "", status = 0) => {
		calls.push(step);
		return { status, stdout };
	};
	const result = deployReadyGate(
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
				if (args[2] === "kube-system") return record("uid", "fixture-cluster");
				if (args[2] === "workloads")
					return record(
						"namespace",
						JSON.stringify({
							metadata: {
								uid: "standing",
								labels: {
									"agent-infra.agora.io/environment": "prod",
									"agent-infra.agora.io/bootstrap-id": "installation",
								},
							},
						}),
					);
				if (args[2] === "get") return record("ingress", '{"items":[]}');
				return record("version", '{"serverVersion":{"gitVersion":"v1.36.0"}}');
			},
			helm: (...args) => {
				const [command] = args;
				switch (command) {
					case "history":
						return record("history", '[{"revision":3,"status":"deployed"}]');
					case "list":
						return record("list", "fixture");
					case "get":
						return record("atomic manifest", "atomic");
					case "lint":
					case "template":
						assert.ok(args.includes("workloadNamespace=workloads"));
						assert.ok(!args.includes("--set-json"));
						return record(command, "candidate");
					default:
						assert.fail(`unexpected Helm ${command}`);
				}
			},
			readInstallation: () => ({
				installationId: "installation",
				namespaceUid: "standing",
			}),
			readEnvironmentValues: () => "ingress:\n  host: allowed.example.test\n",
			copyValues: () => ({
				layers: ["/first", "/second", "/third", "/fourth"],
				hasMissingValidations: true,
			}),
			supportsWorkloadNamespace: () => true,
			stageManifest: () => "/rendered",
			checkPlacement: (manifest) => (record(`placement ${manifest}`), true),
			checkStandardTemplateRegistry: (manifest) => (
				record(`admission ${manifest}`), true
			),
			checkImageRegistry: () => assert.fail("ready gates never check images"),
			stageAtomicManifest: () => "/atomic",
			checkNetwork: (manifest, direction, _rollout, peer) => {
				record(`network ${direction} ${manifest} ${peer}`);
				return networkStatus;
			},
			checkPublication: (manifest) => (
				record(`publication ${manifest}`), publicationStatus
			),
			readGate: (manifest) => (record(`read gate ${manifest}`), gateStatus),
		},
	);
	return { result, calls };
}

test("ready gate checks the candidate and atomic networks before the publication and approval reads", () => {
	const { result, calls } = readyGate();
	assert.deepEqual(result, { exitCode: 0 });
	assert.deepEqual(calls, [
		"uid",
		"history",
		"namespace",
		"ingress",
		"version",
		"lint",
		"template",
		"placement /rendered",
		"admission /rendered",
		"list",
		"history",
		"atomic manifest",
		"network upgrade /rendered /atomic",
		"network atomic-recovery /atomic /rendered",
		"publication /rendered",
		"read gate /rendered",
	]);
});

test("ready gate preserves a publication failure and never enters the approval read", () => {
	for (const [options, status, last] of [
		[{ networkStatus: false }, 2, "network upgrade /rendered /atomic"],
		[{ publicationStatus: 16 }, 16, "publication /rendered"],
		[{ gateStatus: 11 }, 11, "read gate /rendered"],
	]) {
		const { result, calls } = readyGate(options);
		assert.deepEqual(result, { exitCode: status });
		assert.equal(calls.at(-1), last);
	}
});
