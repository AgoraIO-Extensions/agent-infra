import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const moduleUrl = new URL("../deploy/ack/acceptance-target.ts", import.meta.url)
	.href;
const sensitive = "SYNTHETIC_PRIVATE_TARGET_DIAGNOSTIC";
const script = `
import { AcceptanceTargetError, verifyAcceptanceTarget } from ${JSON.stringify(moduleUrl)};
try {
  const options = JSON.parse(process.argv[1]);
  const { namespace, helmHistoryNamespace, namespaceUid, installationId } = verifyAcceptanceTarget(options);
  console.log(JSON.stringify({ namespace, helmHistoryNamespace, namespaceUid, installationId }));
} catch (error) {
  if (!(error instanceof AcceptanceTargetError)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}
`;

function fixture(
	t,
	{ environment = "prod", split = false, legacy = false, variant = "" } = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "acceptance-target-")));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const namespace =
		environment === "prod"
			? "agent-infra"
			: "agent-infra-preview-" + environment;
	const helmHistoryNamespace = split ? "agent-infra-helm-history" : namespace;
	const lane = {
		...(legacy ? {} : { environment }),
		namespace,
		release: "agent-infra",
		helmHistoryNamespace,
		cluster: { kubeSystemUid: "synthetic-cluster" },
	};
	const installation = {
		namespaceUid: "synthetic-namespace",
		installationId: "synthetic-installation",
	};
	const trace = join(root, "trace");
	function write(name, value, mode = 0o600) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(
			path,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode },
		);
		return path;
	}
	const laneName = `environments/${environment}/lane.json`;
	const installationName = `.secrets/${environment}/material/installation.json`;
	write(laneName, lane);
	write(installationName, installation);
	write(`values-${environment}.yaml`, "{}\n");
	const kubeconfig = write("kubeconfig", "fixture");
	write("trace", "");
	const kubectl = (...args) => [
		"kubectl",
		"--kubeconfig",
		kubeconfig,
		"--request-timeout=30s",
		...args,
	];
	const system = kubectl(
		"get",
		"namespace",
		"kube-system",
		"-o",
		"jsonpath={.metadata.uid}",
	);
	const readNamespace = kubectl("get", "namespace", namespace, "-o", "json");
	const history = [
		"helm",
		"--kubeconfig",
		kubeconfig,
		"history",
		"agent-infra",
		"-n",
		helmHistoryNamespace,
		"--max",
		"10",
		"-o",
		"json",
	];
	const tool = write(
		"tool.mjs",
		`
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
const [path, ...args] = process.argv.slice(2);
const actual = [path, ...args];
const variant = ${JSON.stringify(variant)};
assert.equal(process.env.ACTIONS_RUNTIME_TOKEN, undefined);
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(actual) + "\\n");
let output;
let phase;
if (JSON.stringify(actual) === JSON.stringify(${JSON.stringify(system)})) {
	phase = "cluster";
	output = variant === "wrong-cluster" ? "another-cluster" : "synthetic-cluster";
} else if (JSON.stringify(actual) === JSON.stringify(${JSON.stringify(history)})) {
	phase = "history";
	output = variant === "invalid-history" ? "synthetic non-json"
		: JSON.stringify(variant === "no-deployed" ? [{ revision: "5", status: "deployed" }, { revision: 3, status: "failed" }]
		: [{ revision: 4, status: "superseded" }, { revision: 5, status: "deployed" }]);
} else {
	assert.deepEqual(actual, ${JSON.stringify(readNamespace)});
	phase = "namespace";
	if (variant === "drift") writeFileSync(${JSON.stringify(join(root, installationName))}, '{"namespaceUid":"stale","installationId":"synthetic-installation"}');
	output = JSON.stringify({ metadata: {
		name: ${JSON.stringify(namespace)},
		uid: variant === "wrong-uid" ? "different-uid" : "synthetic-namespace",
		labels: { "agent-infra.agora.io/environment": variant === "wrong-environment" ? "foreign" : ${JSON.stringify(environment)},
			"agent-infra.agora.io/bootstrap-id": variant === "wrong-installation" ? "foreign" : "synthetic-installation" },
	} });
}
console.log(output);
if (variant === phase + "-nonzero") {
	console.error(${JSON.stringify(sensitive)});
	process.exitCode = 3;
}
`,
	);
	for (const name of ["helm", "kubectl"]) {
		write(
			"bin/" + name,
			`#!/bin/sh\nexec "${process.execPath}" "${tool}" ${name} "$@"\n`,
			0o700,
		);
	}
	const options = { deploymentRoot: root, environment, kubeconfig };
	const run = (overrides) =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				script,
				JSON.stringify({ ...options, ...overrides }),
			],
			{
				env: {
					HOME: root,
					TMPDIR: root,
					PATH: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
					ACTIONS_RUNTIME_TOKEN: sensitive,
				},
				encoding: "utf8",
				timeout: 15_000,
			},
		);
	return {
		options,
		lane,
		laneName,
		write,
		run,
		reading: [system, ...(split ? [history] : []), readNamespace],
		commands: () =>
			readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		expected: { namespace, helmHistoryNamespace, ...installation },
	};
}

function refused(fixture, code, commands, options) {
	const result = fixture.run(options);
	assert.equal(result.status, 2, result.stderr);
	assert.equal(result.stderr, code + "\n");
	assert.equal(result.stdout, "");
	assert.deepEqual(fixture.commands(), fixture.reading.slice(0, commands));
}

for (const environment of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
	test(`${environment} uses the selected cluster and current namespace with no Helm history call`, (t) => {
		const f = fixture(t, { environment, legacy: environment === "p1" });
		const result = f.run();
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.deepEqual(JSON.parse(result.stdout), f.expected);
		assert.deepEqual(f.commands(), f.reading);
	});
}

test("split production history proves an existing deployed revision before verifying installation", (t) => {
	const f = fixture(t, { split: true });
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), f.expected);
	assert.deepEqual(f.commands(), f.reading);
});

for (const [variant, code, count] of [
	["wrong-cluster", "ACCEPTANCE_CLUSTER_MISMATCH", 1],
	["cluster-nonzero", "ACCEPTANCE_CLUSTER_MISMATCH", 1],
	["invalid-history", "ACCEPTANCE_HISTORY_UNAVAILABLE", 2],
	["no-deployed", "ACCEPTANCE_HISTORY_UNAVAILABLE", 2],
	["history-nonzero", "ACCEPTANCE_HISTORY_UNAVAILABLE", 2],
	["wrong-uid", "ACCEPTANCE_INSTALLATION_MISMATCH", 3],
	["wrong-environment", "ACCEPTANCE_INSTALLATION_MISMATCH", 3],
	["wrong-installation", "ACCEPTANCE_INSTALLATION_MISMATCH", 3],
	["namespace-nonzero", "ACCEPTANCE_INSTALLATION_MISMATCH", 3],
	["drift", "ACCEPTANCE_INSTALLATION_MISMATCH", 3],
]) {
	test(variant + " stops the target check with a fixed error", (t) => {
		refused(fixture(t, { split: true, variant }), code, count);
	});
}

test("invalid environment, kubeconfig, workload and history selection fail before reading the cluster", async (t) => {
	for (const [name, setup] of [
		["unknown slot", (f) => ({ environment: "p6" })],
		["relative kubeconfig", (f) => ({ kubeconfig: "kubeconfig" })],
		[
			"wrong environment",
			(f) => {
				f.write(f.laneName, { ...f.lane, environment: "p1" });
			},
		],
		[
			"missing preview environment",
			(f) => {
				f.write(f.laneName, { ...f.lane, environment: undefined });
			},
		],
		[
			"production workload in a preview lane",
			(f) => {
				f.write(f.laneName, { ...f.lane, namespace: "agent-infra" });
			},
		],
		[
			"wrong release",
			(f) => {
				f.write(f.laneName, { ...f.lane, release: "agent-infra-preview-p2" });
			},
		],
		[
			"split preview history",
			(f) => {
				f.write(f.laneName, {
					...f.lane,
					helmHistoryNamespace: "agent-infra-helm-history",
				});
			},
		],
		[
			"arbitrary production history",
			(f) => ({ productionHistoryNamespace: "other" }),
		],
	]) {
		await t.test(name, (child) => {
			const f = fixture(child, {
				environment: name === "arbitrary production history" ? "prod" : "p2",
			});
			refused(f, "ACCEPTANCE_TARGET_INVALID", 0, setup(f));
		});
	}
});
