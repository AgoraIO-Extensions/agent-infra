import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareRollback } from "../deploy/ack/deploy-rollback-preflight.ts";

const target = {
	release: "fixture-release",
	namespace: "workloads",
	productionHosts: ["public.example.test", "second.example.test"],
	preview: false,
};
const history = [
	{ revision: "19", status: "superseded" },
	{ revision: 20, status: "failed" },
];
const manifest = `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: fixture
spec:
  rules:
  - host: 'public.example.test'
  - host: second.example.test
`;
const currentManifest = "kind: Deployment\nmetadata:\n  name: current\n";
const ingress = {
	metadata: { annotations: { "meta.helm.sh/release-name": target.release } },
	spec: {
		rules: [{ host: "public.example.test" }, { host: "second.example.test" }],
	},
};

function fixture({
	rows = history,
	items = [ingress],
	next = manifest,
	failedRead,
} = {}) {
	const calls = [];
	const result = (stage, stdout) => ({
		status: stage === failedRead ? 1 : 0,
		stdout,
	});
	return {
		calls,
		io: {
			guardTarget: () => {
				calls.push("target guard");
			},
			confirm: () => {
				calls.push("confirm");
			},
			beginPreviewChange: () => {
				calls.push("preview state");
			},
			helm: (...args) => {
				calls.push(["helm", ...args]);
				if (args[0] === "history")
					return result("history", JSON.stringify(rows));
				return args.at(-1) === String(rows.at(-1)?.revision)
					? result("current manifest", currentManifest)
					: result("target manifest", next);
			},
			kubectl: (...args) => {
				calls.push(["kubectl", ...args]);
				return result("ingress", JSON.stringify({ items }));
			},
		},
	};
}

test("rollback reads the latest ten revisions and loads both manifests from the Helm history namespace", () => {
	for (const helmHistoryNamespace of [undefined, "release-history"]) {
		const { calls, io } = fixture();
		const location = helmHistoryNamespace ?? "workloads";
		assert.deepEqual(
			prepareRollback(
				{ ...target, helmHistoryNamespace },
				["19", "--check"],
				io,
			),
			{
				targetRevision: "19",
				currentRevision: 20,
				targetManifest: manifest,
				currentManifest,
				checkOnly: true,
			},
		);
		assert.deepEqual(calls, [
			"target guard",
			[
				"helm",
				"history",
				"fixture-release",
				"-n",
				location,
				"--max",
				"10",
				"-o",
				"json",
			],
			["kubectl", "-n", "workloads", "get", "ingress", "-o", "json"],
			[
				"helm",
				"get",
				"manifest",
				"fixture-release",
				"-n",
				location,
				"--revision",
				"19",
			],
			[
				"helm",
				"get",
				"manifest",
				"fixture-release",
				"-n",
				location,
				"--revision",
				"20",
			],
		]);
	}
});

function steps(calls) {
	return calls.map((call) => {
		if (typeof call === "string") return call;
		if (call[0] === "kubectl") return "ingress";
		if (call[1] === "history") return "history";
		return `manifest ${call.at(-1)}`;
	});
}

test("namespace guards run first and invalid arguments stop before history or approval", () => {
	const original = new Error("installation guard refused");
	const guarded = fixture();
	assert.throws(
		() =>
			prepareRollback(target, ["0"], {
				...guarded.io,
				guardTarget: () => {
					throw original;
				},
			}),
		(error) => error === original,
	);
	assert.deepEqual(guarded.calls, []);
	for (const args of [
		[],
		["0"],
		["-19"],
		["019"],
		["+19"],
		["19.0"],
		[" 19"],
		["19\n"],
		["--check"],
	]) {
		const { io, calls } = fixture();
		assert.throws(
			() => prepareRollback({ ...target, preview: true }, args, io),
			{
				message: "DEPLOY_ROLLBACK_REVISION_INVALID",
			},
		);
		assert.deepEqual(calls, ["target guard"]);
	}
	const { io, calls } = fixture();
	assert.throws(() => prepareRollback(target, ["19", "--force"], io), {
		message: "DEPLOY_ROLLBACK_OPTION_INVALID",
	});
	assert.deepEqual(calls, ["target guard"]);
});

test("rollback keeps the legacy preview and production confirmation positions", () => {
	const preview = fixture();
	assert.equal(
		prepareRollback({ ...target, preview: true }, ["19", ""], preview.io)
			.checkOnly,
		false,
	);
	assert.deepEqual(steps(preview.calls), [
		"target guard",
		"confirm",
		"preview state",
		"history",
		"ingress",
		"manifest 19",
		"manifest 20",
	]);
	const production = fixture();
	assert.equal(prepareRollback(target, ["19"], production.io).checkOnly, false);
	assert.deepEqual(steps(production.calls), [
		"target guard",
		"history",
		"ingress",
		"manifest 19",
		"confirm",
		"manifest 20",
	]);
	const previewCheck = fixture();
	assert.equal(
		prepareRollback(
			{ ...target, preview: true },
			["19", "--check"],
			previewCheck.io,
		).checkOnly,
		true,
	);
	assert.deepEqual(steps(previewCheck.calls), [
		"target guard",
		"history",
		"ingress",
		"manifest 19",
		"manifest 20",
	]);
});

test("declined confirmation stops preview before history and production before loading the current manifest", () => {
	const refusal = new Error("approval declined");
	for (const [preview, expected] of [
		[true, ["target guard", "confirm"]],
		[false, ["target guard", "history", "ingress", "manifest 19", "confirm"]],
	]) {
		const { io, calls } = fixture();
		const confirm = () => {
			io.confirm();
			throw refusal;
		};
		assert.throws(
			() => prepareRollback({ ...target, preview }, ["19"], { ...io, confirm }),
			(error) => error === refusal,
		);
		assert.deepEqual(steps(calls), expected);
	}
});

test("history requires a retained deployed or superseded target and a different settled current revision", () => {
	const cases = [
		[history, "18", "TARGET_NOT_RETAINED"],
		[[], "19", "TARGET_NOT_RETAINED"],
		[
			[{ revision: 19, status: "pending-rollback" }, history[1]],
			"19",
			"TARGET_STATUS_INVALID",
		],
		[history, "20", "TARGET_STATUS_INVALID"],
		[
			[history[0], { revision: 20, status: "deployed" }],
			"20",
			"TARGET_IS_CURRENT",
		],
		[
			[history[0], { revision: 20, status: "pending-upgrade" }],
			"19",
			"CURRENT_STATUS_INVALID",
		],
		[
			[history[0], { revision: 20, status: "superseded" }],
			"19",
			"CURRENT_STATUS_INVALID",
		],
	];
	for (const [rows, revision, code] of cases) {
		const { io, calls } = fixture({ rows });
		assert.throws(() => prepareRollback(target, [revision], io), {
			message: `DEPLOY_ROLLBACK_${code}`,
		});
		assert.deepEqual(steps(calls), ["target guard", "history"]);
	}
	const { io } = fixture({
		rows: [
			{ revision: 19, status: "deployed" },
			{ revision: 20, status: "deployed" },
		],
	});
	assert.equal(
		prepareRollback(target, ["19", "--check"], io).currentRevision,
		20,
	);
});

test("retained string target revisions are read verbatim, while the current revision must be a safe positive integer", () => {
	const legacyRevision = "9007199254740993";
	const legacyTarget = fixture({
		rows: [{ revision: legacyRevision, status: "superseded" }, history[1]],
	});
	assert.equal(
		prepareRollback(target, [legacyRevision, "--check"], legacyTarget.io)
			.targetRevision,
		legacyRevision,
	);
	assert.ok(steps(legacyTarget.calls).includes(`manifest ${legacyRevision}`));
	for (const revision of ["20", 0, 1.5, 9007199254740992, undefined]) {
		const { io, calls } = fixture({
			rows: [history[0], { revision, status: "failed" }],
		});
		assert.throws(() => prepareRollback(target, ["19"], io), {
			message: "DEPLOY_ROLLBACK_CURRENT_REVISION_INVALID",
		});
		assert.deepEqual(steps(calls), [
			"target guard",
			"history",
			"ingress",
			"manifest 19",
			"confirm",
		]);
	}
});

test("the target Ingresses must retain every production host the live release serves", () => {
	const partial = manifest.replace("  - host: second.example.test\n", "");
	const { io, calls } = fixture({
		next: `${partial}--- \nkind: ConfigMap\ndata:\n  host: second.example.test\n`,
	});
	assert.throws(() => prepareRollback(target, ["19"], io), {
		message: "DEPLOY_ROLLBACK_PRODUCTION_HOST_LOST",
	});
	assert.deepEqual(steps(calls), [
		"target guard",
		"history",
		"ingress",
		"manifest 19",
	]);

	const foreign = {
		...ingress,
		metadata: { annotations: { "meta.helm.sh/release-name": "different" } },
	};
	const nonproduction = {
		...ingress,
		spec: { rules: [{ host: "private.example.test" }] },
	};
	const separate = fixture({
		items: [foreign, nonproduction],
		next: "kind: ConfigMap\n",
	});
	assert.equal(
		prepareRollback(target, ["19", "--check"], separate.io).currentRevision,
		20,
	);
	const splitHosts = fixture({
		next: `${partial}---\nkind: Ingress\nspec:\n  rules:\n  - host: "second.example.test"\n`,
	});
	assert.equal(
		prepareRollback(target, ["19", "--check"], splitHosts.io).currentRevision,
		20,
	);
});

test("failed reads short-circuit even when they return valid-looking output", () => {
	const sequence = [
		"target guard",
		"history",
		"ingress",
		"manifest 19",
		"manifest 20",
	];
	for (const [failedRead, code, count] of [
		["history", "HISTORY_UNREADABLE", 2],
		["ingress", "INGRESSES_UNREADABLE", 3],
		["target manifest", "TARGET_MANIFEST_UNREADABLE", 4],
		["current manifest", "CURRENT_MANIFEST_UNREADABLE", 5],
	]) {
		const { io, calls } = fixture({ failedRead });
		assert.throws(() => prepareRollback(target, ["19", "--check"], io), {
			message: `DEPLOY_ROLLBACK_${code}`,
		});
		assert.deepEqual(steps(calls), sequence.slice(0, count));
	}
});

test("invalid history is rejected before the Ingress or manifests are read", () => {
	for (const stdout of ["invalid json", '{"revision":20}', "[null]"]) {
		const { calls, io } = fixture();
		const helm = (...args) => {
			io.helm(...args);
			return { status: 0, stdout };
		};
		assert.throws(
			() => prepareRollback(target, ["19", "--check"], { ...io, helm }),
			{ message: "DEPLOY_ROLLBACK_HISTORY_INVALID" },
		);
		assert.deepEqual(steps(calls), ["target guard", "history"]);
	}
});

test("malformed Ingress data is evaluated after reading the target manifest and before confirmation", () => {
	const { io, calls } = fixture({ items: null });
	assert.throws(() => prepareRollback(target, ["19"], io), {
		message: "DEPLOY_ROLLBACK_INGRESSES_INVALID",
	});
	assert.deepEqual(steps(calls), [
		"target guard",
		"history",
		"ingress",
		"manifest 19",
	]);
	const unreadableTarget = fixture({
		items: null,
		failedRead: "target manifest",
	});
	assert.throws(() => prepareRollback(target, ["19"], unreadableTarget.io), {
		message: "DEPLOY_ROLLBACK_TARGET_MANIFEST_UNREADABLE",
	});
});
