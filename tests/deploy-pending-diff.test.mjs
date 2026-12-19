import assert from "node:assert/strict";
import test from "node:test";
import { deployPendingDiff } from "../deploy/ack/deploy-diff.ts";

test("a failed second UID read stops the pending diff before history even if stdout matches", () => {
	const calls = [];
	const result = deployPendingDiff({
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
