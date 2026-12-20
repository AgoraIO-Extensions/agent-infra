import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareDeployWrite } from "../deploy/ack/deploy-diff.ts";
import { deployOrdinaryWrite } from "../deploy/ack/deploy-ordinary-write.ts";

const target = {
	release: "candidate",
	namespace: "app",
	helmHistoryNamespace: "app",
	chart: "chart",
};
const values = [
	"-f",
	"env.yaml",
	"-f",
	"chart.yaml",
	"-f",
	"generated.json",
	"-f",
	"worker.json",
];

function fixture({ absent = false, failure } = {}) {
	const calls = [];
	const check = (name, ...args) => {
		calls.push([name, ...args]);
		return failure === name ? 7 : 0;
	};
	return {
		calls,
		io: {
			singleAgent: (phase) => check(`agent ${phase}`),
			planPublication: () => ({
				status: check("publication plan"),
				stdout: '[{"id":"fixture"}]\n',
			}),
			publication: (phase, plan) => check(`publication ${phase}`, plan),
			confirmApproval: () => check("approval"),
			bootstrapRegistry: () => check("registry"),
			prewarm: () => check("prewarm"),
			helm: (...args) => {
				const stage = args.includes("bootstrap.databaseOnly=true")
					? "database-only"
					: args[0];
				const status = check(stage, ...args.slice(1));
				return {
					status: status || (args[0] === "status" && absent ? 1 : 0),
					stdout: "",
				};
			},
		},
	};
}

test("ordinary first install writes PostgreSQL, then prewarms and upgrades with the archive", () => {
	const { io, calls } = fixture({ absent: true });
	assert.equal(deployOrdinaryWrite(target, values, "archive", io), 0);
	const args = ["--install", "candidate", "chart", "-n", "app", ...values];
	assert.deepEqual(calls, [
		["agent check"],
		["publication plan"],
		["publication check", '[{"id":"fixture"}]'],
		["approval"],
		["agent prepare"],
		["registry"],
		["status", "candidate", "-n", "app"],
		[
			"database-only",
			...args,
			"--set",
			"bootstrap.databaseOnly=true",
			"--atomic",
			"--wait",
			"--timeout",
			"10m",
			"--history-max",
			"10",
		],
		["prewarm"],
		[
			"upgrade",
			...args,
			"--set-file",
			"deploymentPreflightResults=archive",
			"--atomic",
			"--wait",
			"--timeout",
			"120m",
			"--history-max",
			"10",
		],
		["test", "candidate", "-n", "app", "--timeout", "5m"],
		["publication activate", '[{"id":"fixture"}]'],
		["agent publish"],
	]);
});

test("split history never installs or repeats a rejected or unknown write", () => {
	for (const [failure, terminates] of [
		["approval", "approval"],
		["agent prepare", "agent prepare"],
		["registry", "registry"],
		["prewarm", "prewarm"],
		["upgrade", "upgrade"],
		["test", "test"],
		["publication activate", "publication activate"],
	]) {
		const { io, calls } = fixture({ failure });
		const split = { ...target, helmHistoryNamespace: "history" };
		assert.equal(
			deployOrdinaryWrite(
				split,
				[...values, "--set-string", "workloadNamespace=app"],
				undefined,
				io,
			),
			7,
		);
		const stages = calls.map(([name]) => name);
		assert.equal(stages.at(-1), terminates);
		assert.ok(stages.every((stage, index) => stages.indexOf(stage) === index));
		assert.ok(!stages.includes("status") && !stages.includes("database-only"));
		const upgrade = calls.find(([name]) => name === "upgrade");
		if (upgrade) {
			assert.ok(!upgrade.includes("--install"));
			assert.ok(
				upgrade.includes("history") &&
					upgrade.includes("workloadNamespace=app"),
			);
		}
	}
});

test("formal write preparation stops at live domain, image, capacity and atomic recovery refusals", () => {
	for (const [failure, sequence] of [
		["host", ["cluster", "namespace", "ingress"]],
		[
			"image",
			["cluster", "namespace", "ingress", "render", "registry", "image"],
		],
		[
			"capacity",
			[
				"cluster",
				"namespace",
				"ingress",
				"render",
				"registry",
				"image",
				"diff",
				"confirm",
				"capacity",
			],
		],
		[
			"rollback",
			[
				"cluster",
				"namespace",
				"ingress",
				"render",
				"registry",
				"image",
				"diff",
				"confirm",
				"capacity",
				"network deploy",
				"network rollback",
			],
		],
	]) {
		const calls = [];
		const ok = (stdout) => ({ status: 0, stdout });
		const check = (stage, refusal = stage) => {
			calls.push(stage);
			return failure !== refusal;
		};
		const result = prepareDeployWrite(
			{
				...target,
				checkImages: true,
				cutover: true,
				kubeSystemUid: "uid",
				productionHosts: ["protected.example.test"],
			},
			{
				kubectl: (...args) => {
					if (args.includes("kube-system")) {
						calls.push("cluster");
						return ok("uid");
					}
					if (args.includes("namespace")) {
						calls.push("namespace");
						return ok(
							JSON.stringify({
								metadata: {
									uid: "namespace-uid",
									labels: {
										"agent-infra.agora.io/environment": "prod",
										"agent-infra.agora.io/bootstrap-id": "install",
									},
								},
							}),
						);
					}
					if (args.includes("ingress")) {
						calls.push("ingress");
						return ok(
							JSON.stringify({
								items:
									failure === "host"
										? [
												{
													metadata: {
														annotations: {
															"meta.helm.sh/release-name": "candidate",
														},
													},
													spec: { rules: [{ host: "protected.example.test" }] },
												},
											]
										: [],
							}),
						);
					}
					return ok('{"serverVersion":{"gitVersion":"v1.36.0"}}');
				},
				helm: (verb) => {
					if (verb === "template") return ok("candidate manifest");
					if (verb === "list") return ok("candidate");
					if (verb === "history")
						return ok('[{"revision":1,"status":"deployed"}]');
					if (verb === "get") return ok("atomic manifest");
					if (verb === "plugin") return ok("diff");
					if (verb === "diff") calls.push("diff");
					return ok("");
				},
				readInstallation: () => ({
					installationId: "install",
					namespaceUid: "namespace-uid",
				}),
				readEnvironmentValues: () =>
					"ingress:\n  host: internal.example.test\n",
				copyValues: () => ({
					layers: ["checked.yaml"],
					hasMissingValidations: false,
				}),
				supportsWorkloadNamespace: () => false,
				stageManifest: (manifest) => {
					calls.push("render");
					return manifest;
				},
				checkPlacement: () => assert.fail("no placement diagnostics expected"),
				checkStandardTemplateRegistry: () => check("registry"),
				checkImageRegistry: () => check("image"),
				confirm: () => check("confirm"),
				verifyCapacity: () => check("capacity"),
				stageAtomicManifest: (manifest) => manifest,
				checkNetwork: (manifest, direction, rollout, peer) => {
					assert.deepEqual(
						[manifest, peer],
						direction === "upgrade"
							? ["candidate manifest", "atomic manifest"]
							: ["atomic manifest", "candidate manifest"],
					);
					return check(`network ${rollout}`, rollout);
				},
			},
		);
		assert.equal(result.exitCode, 2);
		assert.deepEqual(calls, sequence);
	}
});
