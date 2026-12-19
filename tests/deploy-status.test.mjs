import assert from "node:assert/strict";
import test from "node:test";
import { deployStatus } from "../deploy/ack/deploy-status.ts";

const target = {
	release: "status-fixture",
	namespace: "fixture-workloads",
	helmHistoryNamespace: "fixture-workloads",
	cluster: { kubeSystemUid: "fixture-cluster-uid" },
};

const uidRead = [
	"kubectl",
	"--request-timeout=30s",
	"get",
	"namespace",
	"kube-system",
	"-o",
	"jsonpath={.metadata.uid}",
];
const podsRead = [
	"kubectl",
	"--request-timeout=30s",
	"-n",
	"fixture-workloads",
	"get",
	"pods",
	"-o",
	"wide",
];
const sameHistoryRead = [
	"helm",
	"history",
	"status-fixture",
	"-n",
	"fixture-workloads",
	"--max",
	"10",
];
const rawHistory = "fixture private Helm history";
const rawPods = "fixture private Pod and node addresses";

async function checkStatus(input, replies, expectedCalls, expectedResult) {
	const calls = [];
	function reply(tool, args) {
		const result = replies[calls.length];
		calls.push([tool, ...args]);
		if (result instanceof Error) throw result;
		return result;
	}

	const result = await deployStatus(input, {
		kubectl: (...args) => reply("kubectl", args),
		helm: (...args) => reply("helm", args),
	});
	assert.deepEqual(calls, expectedCalls);
	assert.deepEqual(result, expectedResult);
}

test("status reads the pinned cluster, Helm history and wide pods in order for a shared namespace", async () => {
	await checkStatus(
		target,
		["fixture-cluster-uid\n\n", rawHistory, rawPods],
		[uidRead, sameHistoryRead, podsRead],
		{ ok: true },
	);
});

const splitTarget = { ...target, helmHistoryNamespace: "fixture-history" };
const splitHistoryRead = [
	"helm",
	"history",
	"status-fixture",
	"-n",
	"fixture-history",
	"--max",
	"10",
];
const splitHistoryCheck = [...splitHistoryRead, "-o", "json"];
const validHistory =
	'[{"revision":3,"status":"deployed"},{"revision":4,"status":"failed"}]';

test("status checks a deployed revision in the separate history namespace before reading wide pods", async () => {
	await checkStatus(
		splitTarget,
		["fixture-cluster-uid", validHistory, rawHistory, rawPods],
		[uidRead, splitHistoryCheck, splitHistoryRead, podsRead],
		{ ok: true },
	);
});

test("status stops at kube-system when the UID is unreadable or differs from the pinned UID", async () => {
	for (const reply of [
		"fixture-other-uid",
		"fixture-cluster-uid ",
		"",
		new Error("fixture private cluster lookup failure"),
	]) {
		await checkStatus(splitTarget, [reply], [uidRead], {
			ok: false,
			code: "DEPLOY_STATUS_CLUSTER_UNVERIFIED",
		});
	}
});

test("status stops when separate Helm history is unreadable or has no valid deployed revision", async () => {
	for (const history of [
		new Error("fixture private Helm lookup failure"),
		"fixture private malformed history",
		'{"revision":1,"status":"deployed"}',
		"[]",
		'[null,{"revision":1,"status":"deployed"}]',
		'[{"revision":1,"status":"superseded"},{"revision":2,"status":"failed"}]',
		'[{"revision":0,"status":"deployed"},{"revision":-1,"status":"deployed"}]',
		'[{"revision":1.5,"status":"deployed"},{"revision":9007199254740992,"status":"deployed"}]',
		'[{"revision":"1","status":"deployed"}]',
	]) {
		await checkStatus(
			splitTarget,
			["fixture-cluster-uid", history],
			[uidRead, splitHistoryCheck],
			{
				ok: false,
				code: "DEPLOY_STATUS_HISTORY_UNVERIFIED",
			},
		);
	}
});

test("status stops before reading pods if the Helm history display command fails", async () => {
	const failure = new Error("fixture private Helm display failure");
	await checkStatus(
		target,
		["fixture-cluster-uid", failure],
		[uidRead, sameHistoryRead],
		{ ok: false, code: "DEPLOY_STATUS_HISTORY_UNREADABLE" },
	);
	await checkStatus(
		splitTarget,
		["fixture-cluster-uid", validHistory, failure],
		[uidRead, splitHistoryCheck, splitHistoryRead],
		{ ok: false, code: "DEPLOY_STATUS_HISTORY_UNREADABLE" },
	);
});

test("status reports only the failure code when reading wide pods fails", async () => {
	await checkStatus(
		splitTarget,
		[
			"fixture-cluster-uid",
			validHistory,
			rawHistory,
			new Error("fixture private Pod lookup failure"),
		],
		[uidRead, splitHistoryCheck, splitHistoryRead, podsRead],
		{ ok: false, code: "DEPLOY_STATUS_PODS_UNREADABLE" },
	);
});

test("status refuses an empty or whitespace-only pinned UID before consulting any read", async () => {
	for (const kubeSystemUid of ["", "  "]) {
		await checkStatus({ ...target, cluster: { kubeSystemUid } }, [], [], {
			ok: false,
			code: "DEPLOY_STATUS_CLUSTER_UNVERIFIED",
		});
	}
});
