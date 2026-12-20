import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/manual-deploy-ops.ts", import.meta.url),
);
const policy = {
	scannerId: "fixture-clamav",
	policyRevision: "revision-1",
	maximumReceiptAgeMs: 300_000,
	engineVersion: "0.1.2",
	rulesetDigest: "a".repeat(64),
	other: { keep: ["same"] },
};
const current = {
	...policy,
	engineVersion: "0.2.0",
	rulesetDigest: "b".repeat(64),
};

function fixture(t: TestContext, environment = "prod", split = false) {
	const root = mkdtempSync(join(tmpdir(), "manual-deploy-ops-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const lane = {
		environment,
		namespace:
			environment === "prod"
				? "agent-infra"
				: `agent-infra-preview-${environment}`,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-uid" },
		...(split ? { helmHistoryNamespace: "agent-infra-helm-history" } : {}),
	};
	const labels = {
		"agent-infra.agora.io/environment": environment,
		"agent-infra.agora.io/bootstrap-id": "install-id",
	};
	const kubeconfig = join(root, "kubeconfig");
	const log = join(root, "invocations.jsonl");
	const laneFile = join(root, "environments", environment, "lane.json");
	const policyFile = join(
		root,
		".secrets",
		environment,
		"config/worker/skill-admission-policy.json",
	);
	const installation = join(
		root,
		".secrets",
		environment,
		"material/installation.json",
	);
	const write = (path: string, value: unknown) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	};
	write(laneFile, lane);
	mkdirSync(join(root, "home"));
	writeFileSync(join(root, `values-${environment}.yaml`), "{}\n");
	write(policyFile, policy);
	write(installation, {
		namespaceUid: "namespace-uid",
		installationId: "install-id",
	});
	const bin = join(root, "bin");
	mkdirSync(bin);
	const stub = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify([command, ...args]) + "\\n");
if (args[0] !== "--kubeconfig" || args[1] !== env.AGENT_INFRA_KUBECONFIG) process.exit(98);
if (["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL"].some(key => key in env)) process.exit(96);
const print = (data) => process.stdout.write(data);
if (command === "helm") {
	if (args[2] === "history") {
		if (env.FIXTURE_HISTORY === "error") process.exit(12);
		print(env.FIXTURE_HISTORY ?? '[{"revision":4,"status":"deployed"}]');
	} else if (args[2] === "test") {
		print("helm test summary\\n");
		process.exit(Number(env.FIXTURE_TEST_STATUS || 0));
	} else process.exit(97);
} else if (args[2] !== "--request-timeout=30s") process.exit(99);
else if (args[3] === "get" && args[5] === "kube-system") {
	if (env.FIXTURE_LIVE_CLUSTER === "error") process.exit(4);
	print(env.FIXTURE_LIVE_CLUSTER ?? "cluster-uid");
} else if (args[3] === "get" && args[4] === "namespace") {
	if (env.FIXTURE_NAMESPACE === "error") process.exit(5);
	print(env.FIXTURE_NAMESPACE ?? ${JSON.stringify(JSON.stringify({ metadata: { uid: "namespace-uid", labels } }))});
} else if (args.includes("pods")) {
	if (env.FIXTURE_POD === "error") process.exit(8);
	print(env.FIXTURE_POD ?? "api-pod-123");
} else if (args.includes("exec")) {
	if (env.FIXTURE_SCANNER === "error") {
		process.stderr.write("private scanner error");
		process.exit(9);
	}
	print(env.FIXTURE_SCANNER ?? ${JSON.stringify(JSON.stringify(current))});
} else process.exit(97);
`;
	for (const name of ["kubectl", "helm"])
		writeFileSync(join(bin, name), stub, { mode: 0o700 });
	const run = (command: string, extra: Record<string, string> = {}) => {
		rmSync(log, { force: true });
		return spawnSync(
			process.execPath,
			[entry, command, "--deployment-root", root, "--env", environment],
			{
				env: {
					HOME: join(root, "home"),
					PATH: bin,
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					FIXTURE_LOG: log,
					ACTIONS_RESULTS_URL: "fixture",
					ACTIONS_RUNTIME_TOKEN: "fixture",
					ACTIONS_RUNTIME_URL: "fixture",
					...extra,
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
	};
	return {
		root,
		lane,
		laneFile,
		labels,
		policyFile,
		installation,
		kubeconfig,
		log,
		write,
		run,
		calls: (): string[][] =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
	};
}

test("Helm test uses the protected release and keeps Helm's five-minute timeout and exit status", (t) => {
	const f = fixture(t, "prod", true);
	rmSync(f.installation);
	const result = f.run("test", { FIXTURE_TEST_STATUS: "10" });
	assert.equal(result.status, 10, result.stderr);
	assert.equal(result.stdout, "helm test summary\n");
	assert.deepEqual(
		f.calls().map(([command, , , ...args]) => [command, ...args]),
		[
			[
				"kubectl",
				"--request-timeout=30s",
				"get",
				"namespace",
				"kube-system",
				"-o",
				"jsonpath={.metadata.uid}",
			],
			[
				"helm",
				"history",
				"agent-infra",
				"-n",
				"agent-infra-helm-history",
				"--max",
				"10",
				"-o",
				"json",
			],
			[
				"helm",
				"test",
				"agent-infra",
				"-n",
				"agent-infra-helm-history",
				"--timeout",
				"5m",
			],
		],
	);
});

test("each configured target supports scanner and helm test through their original command sequences", async (t) => {
	for (const [slot, split] of [
		["prod", false],
		["prod", true],
		["p1", false],
		["p2", false],
		["p3", false],
		["p4", false],
		["p5", false],
	] as const) {
		await t.test(split ? "production split history" : slot, (t) => {
			const f = fixture(t, slot, split);
			const scanner = f.run("scanner");
			assert.equal(scanner.status, 0, scanner.stderr);
			assert.deepEqual(JSON.parse(readFileSync(f.policyFile, "utf8")), current);
			assert.equal(statSync(f.policyFile).mode & 0o777, 0o600);
			const calls = f
				.calls()
				.map(([command, , , ...args]) => [command, ...args]);
			assert.deepEqual(calls.at(-3), [
				"kubectl",
				"--request-timeout=30s",
				"get",
				"namespace",
				f.lane.namespace,
				"-o",
				"json",
			]);
			assert.deepEqual(calls.at(-2), [
				"kubectl",
				"--request-timeout=30s",
				"-n",
				f.lane.namespace,
				"get",
				"pods",
				"-l",
				"app.kubernetes.io/component=platform-api",
				"--field-selector=status.phase=Running",
				"-o",
				"jsonpath={.items[0].metadata.name}",
			]);
			const exec = calls.at(-1);
			assert.deepEqual(exec?.slice(0, -1), [
				"kubectl",
				"--request-timeout=30s",
				"-n",
				f.lane.namespace,
				"exec",
				"api-pod-123",
				"-c",
				"platform-api",
				"--",
				"node",
				"--input-type=module",
				"-e",
			]);
			assert.match(exec?.at(-1) ?? "", /createScanner\(\)\.describe\(\)/u);
			assert.match(
				exec?.at(-1) ?? "",
				/import\("\/app\/deployment\/skill-scanner\.mjs"\)/u,
			);

			rmSync(f.installation);
			rmSync(f.policyFile);
			const helm = f.run("test");
			assert.equal(helm.status, 0, helm.stderr);
			const helmCalls = f.calls();
			assert.equal(helmCalls.length, split ? 3 : 2);
			assert.deepEqual(helmCalls.at(-1), [
				"helm",
				"--kubeconfig",
				f.kubeconfig,
				"test",
				f.lane.release,
				"-n",
				f.lane.helmHistoryNamespace ?? f.lane.namespace,
				"--timeout",
				"5m",
			]);
		});
	}
});

test("a matching description leaves policy bytes and identity intact, and each changed field is applied independently", async (t) => {
	for (const [label, description] of [
		["same", policy],
		["engine only", { ...policy, engineVersion: current.engineVersion }],
		["rules only", { ...policy, rulesetDigest: current.rulesetDigest }],
	] as const) {
		await t.test(label, (t) => {
			const f = fixture(t);
			const before = readFileSync(f.policyFile, "utf8");
			const inode = statSync(f.policyFile).ino;
			const result = f.run("scanner", {
				FIXTURE_SCANNER: JSON.stringify({
					...description,
					other: "not-from-pod",
				}),
			});
			assert.equal(result.status, 0, result.stderr);
			if (label === "same") {
				assert.equal(readFileSync(f.policyFile, "utf8"), before);
				assert.equal(statSync(f.policyFile).ino, inode);
			} else {
				assert.deepEqual(
					JSON.parse(readFileSync(f.policyFile, "utf8")),
					description,
				);
			}
		});
	}
});

test("scanner failures leave the policy byte-for-byte intact", async (t) => {
	const cases = [
		[
			"scanner ID",
			{
				FIXTURE_SCANNER: JSON.stringify({ ...current, scannerId: "different" }),
			},
			1,
			"MANUAL_SCANNER_POLICY_MISMATCH scannerId",
			4,
		],
		[
			"policy revision",
			{
				FIXTURE_SCANNER: JSON.stringify({
					...current,
					policyRevision: "different",
				}),
			},
			1,
			"MANUAL_SCANNER_POLICY_MISMATCH policyRevision",
			4,
		],
		[
			"maximum age",
			{
				FIXTURE_SCANNER: JSON.stringify({
					...current,
					maximumReceiptAgeMs: 200_000,
				}),
			},
			1,
			"MANUAL_SCANNER_POLICY_MISMATCH maximumReceiptAgeMs",
			4,
		],
		[
			"malformed scanner JSON",
			{ FIXTURE_SCANNER: "private malformed input" },
			1,
			"MANUAL_SCANNER_DESCRIPTION_INVALID",
			4,
		],
		[
			"missing digest",
			{
				FIXTURE_SCANNER: JSON.stringify({
					...current,
					rulesetDigest: undefined,
				}),
			},
			1,
			"MANUAL_SCANNER_DESCRIPTION_INVALID",
			4,
		],
		[
			"scanner exec failure",
			{ FIXTURE_SCANNER: "error" },
			2,
			"MANUAL_SCANNER_DESCRIBE_FAILED",
			4,
		],
		[
			"missing running Pod",
			{ FIXTURE_POD: "" },
			2,
			"MANUAL_SCANNER_POD_UNAVAILABLE",
			3,
		],
		[
			"Pod list failure",
			{ FIXTURE_POD: "error" },
			8,
			"MANUAL_SCANNER_POD_READ_FAILED",
			3,
		],
		[
			"namespace read failure",
			{ FIXTURE_NAMESPACE: "error" },
			2,
			"MANUAL_DEPLOY_INSTALLATION_MISMATCH",
			2,
		],
	] as const;
	for (const [label, inputs, status, diagnostic, count] of cases) {
		await t.test(label, (t) => {
			const f = fixture(t);
			const before = readFileSync(f.policyFile, "utf8");
			const result = f.run("scanner", inputs);
			assert.equal(result.status, status, result.stderr);
			assert.equal(result.stderr.trim(), diagnostic);
			assert.equal(readFileSync(f.policyFile, "utf8"), before);
			assert.equal(f.calls().length, count);
		});
	}
});

test("an invalid local policy is refused before changing its bytes", (t) => {
	const f = fixture(t);
	const before = "invalid private policy input";
	writeFileSync(f.policyFile, before);
	const result = f.run("scanner");
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "MANUAL_SCANNER_POLICY_INVALID");
	assert.equal(readFileSync(f.policyFile, "utf8"), before);
});

test("scanner refuses each dimension of stale namespace identity before reading API Pods", async (t) => {
	for (const dimension of ["namespace UID", "environment", "bootstrap ID"]) {
		await t.test(dimension, (t) => {
			const f = fixture(t);
			const labels = { ...f.labels };
			if (dimension === "environment")
				labels["agent-infra.agora.io/environment"] = "wrong-slot";
			if (dimension === "bootstrap ID")
				labels["agent-infra.agora.io/bootstrap-id"] = "wrong-installation";
			const result = f.run("scanner", {
				FIXTURE_NAMESPACE: JSON.stringify({
					metadata: {
						uid: dimension === "namespace UID" ? "wrong-uid" : "namespace-uid",
						labels,
					},
				}),
			});
			assert.equal(result.status, 2);
			assert.equal(result.stderr.trim(), "MANUAL_DEPLOY_INSTALLATION_MISMATCH");
			assert.equal(f.calls().length, 2);
		});
	}
});

test("both commands stop on cluster and split history failures before operating on the release", async (t) => {
	for (const command of ["scanner", "test"]) {
		await t.test(command, (t) => {
			const f = fixture(t, "prod", true);
			for (const input of ["wrong-uid", "error"]) {
				const result = f.run(command, { FIXTURE_LIVE_CLUSTER: input });
				assert.equal(result.status, 2);
				assert.equal(result.stderr.trim(), "MANUAL_DEPLOY_CLUSTER_MISMATCH");
				assert.equal(f.calls().length, 1);
			}
			for (const input of [
				"error",
				"{broken",
				"[]",
				'[{"revision":0,"status":"deployed"}]',
			]) {
				const result = f.run(command, { FIXTURE_HISTORY: input });
				assert.equal(result.status, 2);
				assert.equal(result.stderr.trim(), "MANUAL_DEPLOY_HISTORY_UNREADABLE");
				assert.equal(f.calls().length, 2);
			}
		});
	}
});

test("unapproved production and preview targets fail before external commands", async (t) => {
	for (const [slot, override] of [
		["prod", { namespace: "fixture-foreign" }],
		["prod", { release: "fixture-foreign" }],
		["prod", { helmHistoryNamespace: "fixture-foreign" }],
		["p2", { namespace: "agent-infra-preview-p1" }],
		["p2", { helmHistoryNamespace: "agent-infra-preview-p1" }],
		["unknown", {}],
	] as const) {
		await t.test(JSON.stringify([slot, override]), (t) => {
			const f = fixture(t, slot);
			f.write(f.laneFile, { ...f.lane, ...override });
			const result = f.run("test");
			assert.equal(result.status, 2);
			assert.throws(() => statSync(f.log), { code: "ENOENT" });
		});
	}
});

test("a production history override selects the approved installed location and refuses unrelated locations", (t) => {
	const f = fixture(t);
	const result = f.run("test", {
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.ok(f.calls().at(-1)?.includes("agent-infra-helm-history"));

	const rejected = f.run("test", {
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: "fixture-foreign",
	});
	assert.equal(rejected.status, 2);
	assert.equal(
		rejected.stderr.trim(),
		"MANUAL_DEPLOY_HISTORY_NAMESPACE_INVALID",
	);
	assert.throws(() => statSync(f.log), { code: "ENOENT" });
});

test("scanner refuses links to another environment's policy without changing its bytes", async (t) => {
	for (const linkAt of [
		"policy file",
		"worker directory",
		"environment directory",
	]) {
		await t.test(linkAt, (t) => {
			const f = fixture(t, "p2");
			const other = join(f.root, ".secrets", "p3");
			const otherPolicy = join(
				other,
				"config",
				"worker",
				"skill-admission-policy.json",
			);
			f.write(otherPolicy, policy);
			f.write(join(other, "material", "installation.json"), {
				namespaceUid: "namespace-uid",
				installationId: "install-id",
			});
			const before = readFileSync(otherPolicy);
			const inode = statSync(otherPolicy).ino;
			let link = f.policyFile;
			let target = otherPolicy;
			if (linkAt === "worker directory") {
				link = dirname(link);
				target = dirname(target);
			}
			if (linkAt === "environment directory") {
				link = join(f.root, ".secrets", "p2");
				target = other;
			}
			rmSync(link, { recursive: true });
			symlinkSync(target, link);
			const result = f.run("scanner");
			assert.deepEqual(readFileSync(otherPolicy), before);
			assert.equal(statSync(otherPolicy).ino, inode);
			assert.equal(readlinkSync(link), target);
			assert.equal(result.status, 1);
			assert.equal(result.stderr.trim(), "MANUAL_SCANNER_POLICY_INVALID");
		});
	}
});

test("scanner updates a policy alias within the selected environment", (t) => {
	const f = fixture(t, "p2");
	const ownedPolicy = join(
		f.root,
		".secrets",
		"p2",
		"config",
		"owned-policy.json",
	);
	f.write(ownedPolicy, policy);
	rmSync(f.policyFile);
	symlinkSync("../owned-policy.json", f.policyFile);
	const result = f.run("scanner");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readlinkSync(f.policyFile), "../owned-policy.json");
	assert.deepEqual(JSON.parse(readFileSync(ownedPolicy, "utf8")), current);
	assert.equal(statSync(ownedPolicy).mode & 0o777, 0o600);
});

test("missing, dangling and non-file policies report a fixed policy diagnostic", async (t) => {
	for (const kind of ["missing", "dangling", "directory"]) {
		await t.test(kind, (t) => {
			const f = fixture(t);
			rmSync(f.policyFile);
			if (kind === "dangling") symlinkSync("missing-policy.json", f.policyFile);
			if (kind === "directory") mkdirSync(f.policyFile);
			const result = f.run("scanner");
			assert.equal(result.status, 1);
			assert.equal(result.stderr.trim(), "MANUAL_SCANNER_POLICY_INVALID");
			if (kind === "missing")
				assert.throws(() => lstatSync(f.policyFile), { code: "ENOENT" });
			if (kind === "dangling")
				assert.equal(readlinkSync(f.policyFile), "missing-policy.json");
			if (kind === "directory")
				assert.ok(lstatSync(f.policyFile).isDirectory());
		});
	}
});
