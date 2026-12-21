import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { previewRollbackSourceFiles } from "../../deploy/ack/preview-rollback-source.ts";

export const singleAgentSqlPath =
	"deploy/ack/operator/single-agent-release-compat.sql";
export const singleAgentSql = readFileSync(
	new URL(`../../${singleAgentSqlPath}`, import.meta.url),
);

export const rollbackTargetManifest =
	"kind: Ingress\nspec:\n  rules:\n  - host: fixture.example.test\n";
export const rollbackCurrentManifest = "kind: Deployment\n";
export const rollbackCommit = "a".repeat(40);
export const rollbackPublication = '[{"id":"fixture"}]';

export function prepareRollbackExecutor(
	root,
	archive = false,
	additionalFiles = [],
) {
	const chart = join(root, "deploy/ack/chart");
	mkdirSync(chart, { recursive: true });
	writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\n");
	writeFileSync(join(root, ".gitignore"), "ignored.ts\nignored.yaml\n");
	for (const file of new Set([
		...previewRollbackSourceFiles,
		...additionalFiles,
		singleAgentSqlPath,
	])) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			file === singleAgentSqlPath ? singleAgentSql : "export {};\n",
		);
	}
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-C",
				root,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
	git("init", "-q");
	git("add", ".");
	const commit = () => git("commit", "-qm", "protected source");
	const runnerTemp = join(root, "..", "runner-temp");
	mkdirSync(runnerTemp, { recursive: true });
	const metadata = join(runnerTemp, "executor-commit.json");
	let sha;
	if (archive) {
		sha = "d".repeat(40);
		writeFileSync(
			metadata,
			JSON.stringify({ sha, tree: { sha: git("write-tree") } }),
		);
	} else {
		commit();
		sha = git("rev-parse", "HEAD");
	}
	return {
		root,
		chart,
		git,
		commit,
		metadata,
		env: {
			...process.env,
			RUNNER_TEMP: runnerTemp,
			GITHUB_WORKSPACE: root,
			GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
			GITHUB_REF: "refs/heads/main",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_SHA: sha,
		},
	};
}

export function preparePreviewRollbackAgent(fixture) {
	const { root, namespace, release, kubeconfig, revision } = fixture;
	const installation = {
		namespaceUid: "11111111-1111-4111-8111-111111111111",
		installationId: "22222222-2222-4222-8222-222222222222",
	};
	const cluster = { kubeSystemUid: "cluster-uid" };
	const write = (path, value) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	};
	write(kubeconfig, {});
	write(join(root, "environments/p1/lane.json"), {
		namespace,
		release,
		cluster,
	});
	write(join(root, ".secrets/p1/material/installation.json"), {
		schemaVersion: 1,
		environment: "p1",
		namespace,
		...installation,
	});
	fixture.installation = installation;
	return (trace) => {
		let phases = 0;
		return (tool, args, options) => {
			assert.deepEqual(args.slice(0, 2), ["--kubeconfig", kubeconfig]);
			assert.equal(options.input, undefined);
			assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
			const request = args.slice(2);
			const pass = (value) => ({ status: 0, stdout: JSON.stringify(value) });
			if (tool === "kubectl") {
				const name = request[3];
				assert.deepEqual(request, [
					"--request-timeout=30s",
					"get",
					"namespace",
					name,
					"-o",
					"json",
				]);
				assert.ok(name === "kube-system" || name === namespace);
				if (name === "kube-system") {
					trace([phases++ === 0 ? "agent-check" : "revoke"]);
					return pass({
						kind: "Namespace",
						metadata: { name, uid: cluster.kubeSystemUid },
					});
				}
				return pass({
					kind: "Namespace",
					metadata: {
						name,
						uid: installation.namespaceUid,
						labels: {
							"agent-infra.agora.io/environment": "p1",
							"agent-infra.agora.io/bootstrap-id": installation.installationId,
						},
					},
				});
			}
			assert.equal(tool, "helm");
			if (request[0] === "history") {
				assert.deepEqual(request, [
					"history",
					release,
					"--max",
					"10",
					"-n",
					namespace,
					"-o",
					"json",
				]);
				return pass([
					{ revision: Number(revision), status: "superseded" },
					{ revision: 20, status: "deployed" },
				]);
			}
			const requested = request[request.indexOf("--revision") + 1];
			assert.ok(requested === revision || requested === "20");
			assert.deepEqual(request, [
				"get",
				"values",
				release,
				"--all",
				"--revision",
				requested,
				"-n",
				namespace,
				"-o",
				"json",
			]);
			return pass({});
		};
	};
}

/** Model only the known boundary commands. Unknown commands never run. */
export function rollbackFixtureCommand(
	fixture,
	trace,
	tool,
	rawArgs,
	env,
	runGate,
) {
	const args =
		tool === "node" ? [resolve(rawArgs[0]), ...rawArgs.slice(1)] : rawArgs;
	const {
		environment,
		release,
		namespace,
		history,
		kubeconfig,
		root,
		chart,
		failure,
		revision,
		installation = {
			namespaceUid: "namespace-uid",
			installationId: "installation",
		},
	} = fixture;
	const pass = (stdout = "") => ({ status: 0, stdout });
	const fail = (status = 7, stdout = "") => ({ status, stdout });
	const step = (name, details = []) => trace([name, ...details]);
	const held = (name) => failure === name;
	if (tool === "git") {
		const normalized = [args[0], resolve(args[1]), ...args.slice(2)];
		step("git-commit", normalized);
		assert.deepEqual(normalized, ["-C", root, "rev-parse", "HEAD"]);
		return pass(
			(held("commit-drift") ? "b".repeat(40) : rollbackCommit) + "\n",
		);
	}
	if (tool === "kubectl" || tool === "helm") {
		assert.deepEqual(args.slice(0, 2), ["--kubeconfig", kubeconfig]);
		if (tool === "kubectl") {
			assert.equal(args[2], "--request-timeout=30s");
			const request = args.slice(3);
			if (request[2] === "kube-system") {
				step("cluster", args);
				assert.deepEqual(request, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				return held("uid-nonzero")
					? fail(7, "cluster-uid\n")
					: pass(held("wrong-cluster") ? "another-cluster\n" : "cluster-uid\n");
			}
			if (request[1] === "namespace") {
				step("namespace", args);
				assert.deepEqual(request, [
					"get",
					"namespace",
					namespace,
					"-o",
					"json",
				]);
				return pass(
					JSON.stringify({
						metadata: {
							uid: held("wrong-namespace")
								? "other-uid"
								: installation.namespaceUid,
							labels: {
								"agent-infra.agora.io/environment": environment,
								"agent-infra.agora.io/bootstrap-id":
									installation.installationId,
							},
						},
					}),
				);
			}
			step("ingress", args);
			assert.deepEqual(request, [
				"-n",
				namespace,
				"get",
				"ingress",
				"-o",
				"json",
			]);
			return pass(
				JSON.stringify({
					items: [
						{
							metadata: {
								annotations: { "meta.helm.sh/release-name": release },
							},
							spec: {
								rules: [
									{
										host: held("domain")
											? "missing.example.test"
											: "fixture.example.test",
									},
								],
							},
						},
					],
				}),
			);
		}
		const request = args.slice(2);
		const loc = ["-n", history];
		switch (request[0]) {
			case "history": {
				const latest = request.includes("1");
				step(latest ? "latest" : "history", args);
				assert.deepEqual(request, [
					"history",
					release,
					...loc,
					"--max",
					latest ? "1" : "10",
					"-o",
					"json",
				]);
				return pass(
					latest
						? JSON.stringify([{ revision: held("revision-drift") ? 21 : 20 }])
						: JSON.stringify([
								{
									revision: held("string-history") ? "19" : 19,
									status: "superseded",
								},
								{
									revision: 20,
									status: held("split-unsettled") ? "failed" : "deployed",
								},
							]),
				);
			}
			case "get": {
				const requested = request[1];
				const target = request.includes("19");
				step(requested + (target ? "-target" : "-current"), args);
				assert.deepEqual(request, [
					"get",
					requested,
					release,
					...loc,
					...(target
						? ["--revision", "19"]
						: requested === "manifest"
							? ["--revision", "20"]
							: []),
					...(requested === "values" ? ["-o", "json"] : []),
				]);
				if (held(requested + (target ? "-target" : "-current"))) return fail();
				return pass(
					requested === "manifest"
						? target
							? rollbackTargetManifest
							: rollbackCurrentManifest
						: JSON.stringify({ revision: target ? 19 : 20 }) + "\n",
				);
			}
			case "rollback":
				step("rollback", args);
				assert.deepEqual(request, [
					"rollback",
					release,
					revision,
					...loc,
					"--wait",
					"--timeout",
					"15m",
					"--history-max",
					"10",
				]);
				return held("rollback") || held("rollback-and-reconcile")
					? fail()
					: pass();
			case "test":
				step("test", args);
				assert.deepEqual(request, ["test", release, ...loc, "--timeout", "5m"]);
				return held("test") ? fail() : pass();
			default:
				assert.fail(`unexpected Helm command ${request[0]}`);
		}
	}
	assert.equal(tool, "node");
	const [file, ...argv] = args;
	assert.equal(env.AGENT_INFRA_KUBECONFIG, kubeconfig);
	switch (basename(file)) {
		case "deployment-tools.mjs":
			step("preview-tools", args);
			assert.deepEqual(args, [join(root, "scripts/deployment-tools.mjs")]);
			return held("preview-tools") ? fail() : pass(chart);
		case "preview-slot-writer.ts": {
			const [phase] = argv;
			assert.deepEqual(args, [
				join(chart, "../preview-slot-writer.ts"),
				phase,
				namespace,
				release,
				...(phase === "reconcile" ? ["preview-version"] : []),
			]);
			assert.equal(
				env.AGENT_INFRA_PREVIEW_NAMESPACE_UID,
				installation.namespaceUid,
			);
			step(phase, args);
			return held(phase) ||
				(phase === "reconcile" && held("rollback-and-reconcile"))
				? fail(8)
				: pass(phase === "changing" ? "preview-version\n" : "");
		}
		case "networkpolicy-gate.mjs":
			assert.deepEqual(args, [
				join(root, "scripts/networkpolicy-gate.mjs"),
				"--env",
				environment,
				"--rendered",
				argv[3],
				"--kubeconfig",
				kubeconfig,
				"--rollout",
				"rollback",
				"--atomic-peer",
				argv[9],
			]);
			assert.equal(env.ACK_NETWORK_MOUNTS_DIRECTION, "rollback");
			assert.equal(readFileSync(argv[3], "utf8"), rollbackTargetManifest);
			assert.equal(readFileSync(argv[9], "utf8"), rollbackCurrentManifest);
			step("network", [
				file,
				...argv.slice(0, 3),
				basename(argv[3]),
				...argv.slice(4, 9),
				basename(argv[9]),
			]);
			return held("network") ? fail() : pass();
		case "single-agent-release-deploy.mjs": {
			const phase = argv[1];
			assert.ok(phase === "rollback" || phase === "rollback-check");
			assert.deepEqual(args, [
				join(root, "scripts/single-agent-release-deploy.mjs"),
				environment,
				phase,
				revision,
			]);
			const name = phase === "rollback" ? "revoke" : "agent-check";
			step(name, args);
			return held(name) ? fail() : pass();
		}
		case "template-publication-deploy.ts":
			assert.deepEqual(args, [
				join(chart, "../template-publication-deploy.ts"),
				argv[0],
				argv[1],
				"rollback",
			]);
			assert.deepEqual(JSON.parse(readFileSync(argv[0], "utf8")), {
				revision: 20,
			});
			assert.deepEqual(JSON.parse(readFileSync(argv[1], "utf8")), {
				revision: 19,
			});
			step("publication-plan", [
				file,
				basename(argv[0]),
				basename(argv[1]),
				...argv.slice(2),
			]);
			return held("publication-plan")
				? fail()
				: pass((held("empty-publication") ? "[]" : rollbackPublication) + "\n");
		case "template-publication-run.ts":
			assert.deepEqual(args, [
				join(chart, "../template-publication-run.ts"),
				"check",
				kubeconfig,
				history,
				rollbackPublication,
				argv[4],
			]);
			assert.equal(readFileSync(argv[4], "utf8"), rollbackTargetManifest);
			step("publication-check", [file, ...argv.slice(0, 4), basename(argv[4])]);
			return held("publication-check") ? fail() : pass();
		case "deploy-gate.mjs":
			assert.deepEqual(args, [
				join(root, "scripts/deploy-gate.mjs"),
				"--env",
				environment,
				"--rollback-from",
				"20",
			]);
			assert.equal(env.PLANNED_HELM_COMMIT, rollbackCommit);
			step("approval", args);
			if (runGate) return runGate(file, argv);
			step("git-commit", ["-C", root, "rev-parse", "HEAD"]);
			if (held("commit-drift")) return fail(1);
			step("latest", [
				"--kubeconfig",
				kubeconfig,
				"history",
				release,
				"-n",
				history,
				"--max",
				"1",
				"-o",
				"json",
			]);
			return held("revision-drift") ? fail(1) : pass();
		default:
			assert.fail(`unexpected script ${basename(file)}`);
	}
}

if (import.meta.main) {
	const [tool, ...args] = process.argv.slice(2);
	// The original Bash performs its own inline parsing and target checks.
	const realNode = (argv) =>
		spawnSync(process.execPath, argv, { stdio: "inherit" }).status ?? 1;
	if (tool === "node" && args[0]?.startsWith("-")) {
		process.exitCode = realNode(args);
	} else {
		const fixture = JSON.parse(process.env.ROLLBACK_FIXTURE);
		const trace = (event) =>
			appendFileSync(process.env.ROLLBACK_TRACE, JSON.stringify(event) + "\n");
		const result = rollbackFixtureCommand(
			fixture,
			trace,
			tool,
			args,
			process.env,
			(file, argv) => ({ status: realNode([file, ...argv]), stdout: "" }),
		);
		process.stdout.write(result.stdout);
		process.exitCode = result.status;
	}
}
