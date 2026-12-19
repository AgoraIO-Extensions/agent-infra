import assert from "node:assert/strict";
import test from "node:test";
import {
	readVerifyManifest,
	verifyWorkerReadback,
} from "../deploy/ack/deploy-verify.ts";

const installation = {
	installationId: "fixture",
	namespaceUid: "namespace-uid",
};
const lane = {
	release: "release",
	namespace: "workload",
	helmHistoryNamespace: "history",
	kubeSystemUid: "cluster",
};
const namespace = JSON.stringify({
	metadata: {
		uid: "namespace-uid",
		labels: {
			"agent-infra.agora.io/environment": "prod",
			"agent-infra.agora.io/bootstrap-id": "fixture",
		},
	},
});

function readers(overrides = {}) {
	const calls = [];
	return {
		calls,
		readClusterUid() {
			calls.push(["cluster"]);
			return overrides.cluster ?? "cluster\n";
		},
		readNamespace(name) {
			calls.push(["namespace", name]);
			return overrides.namespace ?? namespace;
		},
		readInstallation() {
			calls.push(["installation"]);
			return overrides.installation ?? installation;
		},
		helm(...args) {
			calls.push(["helm", ...args]);
			if (args[0] === "get") return "deployed fixture";
			return args.includes("10")
				? (overrides.retained ?? '[{"status":"deployed","revision":8}]')
				: (overrides.latest ?? '[{"status":"deployed","revision":8}]');
		},
	};
}

test("scoped verify reads the deployed revision in the fixed history namespace", () => {
	const source = readers();
	assert.deepEqual(readVerifyManifest(lane, true, source), {
		manifest: "deployed fixture",
		revision: 8,
	});
	assert.deepEqual(source.calls, [
		["cluster"],
		[
			"helm",
			"history",
			"release",
			"-n",
			"history",
			"--max",
			"10",
			"-o",
			"json",
		],
		["namespace", "workload"],
		["installation"],
		["helm", "history", "release", "-n", "history", "--max", "1", "-o", "json"],
		["helm", "get", "manifest", "release", "-n", "history", "--revision", "8"],
	]);
});

test("legacy verify reads the active manifest without a scoped revision", () => {
	const source = readers();
	assert.deepEqual(
		readVerifyManifest(
			{ ...lane, helmHistoryNamespace: "workload" },
			false,
			source,
		),
		{ manifest: "deployed fixture" },
	);
	assert.deepEqual(source.calls, [
		["cluster"],
		["namespace", "workload"],
		["installation"],
		["helm", "get", "manifest", "release", "-n", "workload"],
	]);
});

test("verify keeps the original cluster comparison semantics", () => {
	for (const cluster of ["different", "cluster ", " cluster"]) {
		const source = readers({ cluster });
		assert.throws(
			() => readVerifyManifest(lane, true, source),
			/DEPLOY_VERIFY_CLUSTER_UNVERIFIED/u,
		);
		assert.deepEqual(source.calls, [["cluster"]]);
	}
	assert.equal(
		readVerifyManifest(
			{ ...lane, kubeSystemUid: "" },
			false,
			readers({ cluster: "" }),
		).manifest,
		"deployed fixture",
	);
});

test("a failed cluster UID read stops verify before any history or namespace read", () => {
	const source = readers();
	source.readClusterUid = () => {
		source.calls.push(["cluster"]);
		throw new Error("private command failure");
	};
	assert.throws(
		() => readVerifyManifest(lane, true, source),
		/DEPLOY_VERIFY_CLUSTER_UNVERIFIED/u,
	);
	assert.deepEqual(source.calls, [["cluster"]]);
});

test("verify stops before querying the workload namespace when dedicated history is invalid", () => {
	for (const retained of [
		"not JSON",
		"{}",
		"[]",
		'[{"status":"deployed","revision":"8"}]',
		'[{"status":"deployed","revision":-1}]',
	]) {
		const source = readers({ retained });
		assert.throws(
			() => readVerifyManifest(lane, true, source),
			/DEPLOY_VERIFY_HISTORY_UNVERIFIED/u,
		);
		assert.equal(source.calls.length, 2);
	}
});

test("verify stops before selecting a manifest on installation or latest history drift", () => {
	for (const [overrides, code] of [
		[
			{ installation: { ...installation, namespaceUid: "moved" } },
			/DEPLOY_VERIFY_NAMESPACE_UNVERIFIED/u,
		],
		[
			{
				namespace: JSON.stringify({
					metadata: { uid: "namespace-uid", labels: {} },
				}),
			},
			/DEPLOY_VERIFY_NAMESPACE_UNVERIFIED/u,
		],
		[
			{ latest: '[{"status":"superseded","revision":8}]' },
			/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
		],
		[
			{ latest: '[{"status":"deployed","revision":9007199254740992}]' },
			/DEPLOY_ORDINARY_READBACK_UNAVAILABLE/u,
		],
	]) {
		const source = readers(overrides);
		assert.throws(() => readVerifyManifest(lane, true, source), code);
		assert.ok(source.calls.every(([, command]) => command !== "get"));
	}
});

test("scoped Worker proof confirms the selected revision and positive ready count", () => {
	assert.equal(verifyWorkerReadback({ revision: 8, readyWorkers: 1 }, 8), true);
	for (const proof of [
		undefined,
		{ revision: 7, readyWorkers: 1 },
		{ revision: 8, readyWorkers: 0 },
		{ revision: 8, readyWorkers: "1" },
		{ revision: 8, readyWorkers: 1.5 },
	])
		assert.equal(verifyWorkerReadback(proof, 8), false);
});
