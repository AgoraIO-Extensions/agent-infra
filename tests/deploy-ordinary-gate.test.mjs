import assert from "node:assert/strict";
import test from "node:test";
import { deployReadyGate } from "../deploy/ack/deploy-diff.ts";

test("ready deployment gate stops on a matching UID from a failed command", () => {
	const calls = [];
	const result = deployReadyGate({
		release: "fixture",
		namespace: "workloads",
		helmHistoryNamespace: "history",
		kubeSystemUid: "fixture-cluster",
		chart: "/chart",
		cutover: true,
		productionHosts: [],
		checkImages: true,
	}, {
		kubectl: (...args) => {
			calls.push(args);
			return { status: 7, stdout: "fixture-cluster\n" };
		},
		helm: () => assert.fail("must not read Helm history"),
	});
	assert.deepEqual(calls, [["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]]);
	assert.deepEqual(result, { exitCode: 2, errorCode: "DEPLOY_DIFF_CLUSTER_UNVERIFIED" });
});
