import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entrypoint = fileURLToPath(
	new URL("../deploy/ack/observability/node-targets.ts", import.meta.url),
);
const namespace = "test-metrics";
const leaf = "-----BEGIN CERTIFICATE-----\nTEVBRg==\n-----END CERTIFICATE-----";
const root = "-----BEGIN CERTIFICATE-----\nUk9PVA==\n-----END CERTIFICATE-----";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "node-targets-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const fakeCommand = join(bin, "fixture.mjs");
	writeFileSync(
		fakeCommand,
		`#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stdin } from "node:process";
const [kubeconfig, namespace, scenarioFile, events] = [
	process.env.TEST_KUBECONFIG, process.env.TEST_NAMESPACE, process.env.TEST_SCENARIO, process.env.TEST_EVENTS,
];
const { slices, nodes, leaf, root, ca, noSan, noChain, noForward, mode } = JSON.parse(readFileSync(scenarioFile, "utf8"));
const args = process.argv.slice(2);
const command = process.argv[1].split("/").at(-1);
if (command === "kubectl") {
	assert.deepEqual(args.splice(0, 4), ["--kubeconfig", kubeconfig, "-n", namespace]);
	if (args[0] === "port-forward") {
		assert.match(args[2], /^pod\\/exporter-[az]$/u);
		assert.deepEqual(args, ["port-forward", "--address=127.0.0.1", args[2], ":9100"]);
		if (noForward) process.exit(1);
		process.on("SIGTERM", () => {
			appendFileSync(events, "closed " + args[2] + "\\n");
			process.exit(0);
		});
		console.log("Forwarding from 127.0.0.1:12401 -> 9100");
		setInterval(() => {}, 1000);
	} else if (args[1] === "endpointslices") {
		assert.deepEqual(args, ["get", "endpointslices", "-l", "kubernetes.io/service-name=" + (mode === "managed" ? "node-exporter" : "ops-nodes"), "-o", "json"]);
		console.log(JSON.stringify({ items: slices }));
	} else if (args[1] === "secret") {
		assert.deepEqual(args, ["get", "secret", "ops-nodes-serving", "-o", "jsonpath={.data.ca\\\\.crt}"]);
		process.stdout.write(ca);
	} else {
		assert.deepEqual(args, ["get", "nodes", "-o", "json"]);
		console.log(JSON.stringify({ items: nodes }));
	}
} else if (args[0] === "s_client") {
	assert.deepEqual(args, ["s_client", "-connect", "127.0.0.1:12401", "-showcerts"]);
	console.log(noChain ? "no chain" : leaf + "\\n" + root);
} else {
	assert.deepEqual(args, ["x509", "-noout", "-ext", "subjectAltName"]);
	stdin.setEncoding("utf8");
	let input = "";
	for await (const chunk of stdin) input += chunk;
	assert.equal(input, leaf);
	console.log(noSan ? "IP Address:192.0.2.4" : "IP Address:192.0.2.4, DNS:exporter.example.test, DNS:other.example.test");
}
`,
		{ mode: 0o700 },
	);
	for (const name of ["kubectl", "openssl"]) {
		symlinkSync(basename(fakeCommand), join(bin, name));
	}
	const kubeconfig = join(dir, "fake-kubeconfig");
	const events = join(dir, "events");
	const scenarioFile = join(dir, "scenario.json");
	return {
		run(scenario, mode = "managed") {
			writeFileSync(events, "");
			writeFileSync(
				scenarioFile,
				JSON.stringify({ ...scenario, mode, leaf, root }),
			);
			return spawnSync(
				process.execPath,
				[
					entrypoint,
					"--kubeconfig",
					kubeconfig,
					mode === "managed"
						? "--managed-namespace"
						: "--self-hosted-namespace",
					namespace,
				],
				{
					encoding: "utf8",
					timeout: 20_000,
					env: {
						PATH: bin,
						TEST_KUBECONFIG: kubeconfig,
						TEST_NAMESPACE: namespace,
						TEST_SCENARIO: scenarioFile,
						TEST_EVENTS: events,
					},
				},
			);
		},
		closed: () =>
			readFileSync(events, "utf8").trim().split("\n").filter(Boolean),
	};
}

function endpoint(nodeName, address, overrides = {}) {
	return {
		nodeName,
		addresses: [address],
		conditions: { ready: true },
		targetRef: { name: `exporter-${nodeName}`, kind: "Pod", namespace },
		...overrides,
	};
}

test("managed discovery sorts Ready IPv4 pods and uses the leaf SAN and final trust certificate", (t) => {
	const h = fixture(t);
	const result = h.run({
		slices: [
			{
				addressType: "IPv4",
				endpoints: [
					endpoint("z", "192.0.2.9"),
					endpoint("unready", "192.0.2.5", { conditions: { ready: false } }),
					endpoint("terminating", "192.0.2.6", {
						conditions: { ready: true, terminating: true },
					}),
					endpoint("a", "192.0.2.4", {
						targetRef: { kind: "Pod", name: "exporter-a" },
					}),
				],
			},
			{ addressType: "IPv6", endpoints: [endpoint("ipv6", "2001:db8::1")] },
		],
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		nodes: [
			{
				name: "a",
				address: "192.0.2.4",
				exporterServerName: "exporter.example.test",
				exporterTrust: `${root}\n`,
			},
			{
				name: "z",
				address: "192.0.2.9",
				exporterServerName: "exporter.example.test",
				exporterTrust: `${root}\n`,
			},
		],
	});
	assert.deepEqual(h.closed(), [
		"closed pod/exporter-z",
		"closed pod/exporter-a",
	]);
});

const labCa = "-----BEGIN CERTIFICATE-----\nQ0E=\n-----END CERTIFICATE-----\n";

function node(name, addresses, labels = { "kubernetes.io/os": "linux" }) {
	return { metadata: { name, labels }, status: { addresses } };
}

function selfHostedScenario() {
	return {
		ca: Buffer.from(labCa).toString("base64"),
		slices: [
			{
				addressType: "IPv4",
				endpoints: [endpoint("z", "203.0.113.9"), endpoint("a", "203.0.113.4")],
			},
		],
		nodes: [
			node("z", [
				{ type: "ExternalIP", address: "198.51.100.9" },
				{ type: "InternalIP", address: "2001:db8::9" },
				{ type: "InternalIP", address: "192.0.2.9" },
			]),
			node("a", [{ type: "InternalIP", address: "192.0.2.4" }]),
			node("windows", [], { "kubernetes.io/os": "windows" }),
			node("virtual", [], {
				"kubernetes.io/os": "linux",
				type: "virtual-kubelet",
			}),
		],
	};
}

test("self-hosted discovery uses InternalIPv4 and the serving CA on Ready non-virtual Linux nodes", (t) => {
	const h = fixture(t);
	const result = h.run(selfHostedScenario(), "self-hosted");
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		nodes: [
			{
				name: "a",
				address: "192.0.2.4",
				exporterServerName: "ops-nodes.test-metrics.svc",
				exporterTrust: labCa,
			},
			{
				name: "z",
				address: "192.0.2.9",
				exporterServerName: "ops-nodes.test-metrics.svc",
				exporterTrust: labCa,
			},
		],
	});
	assert.deepEqual(h.closed(), []);
});

test("self-hosted discovery accepts node metadata larger than the default child process buffer", (t) => {
	const scenario = selfHostedScenario();
	scenario.nodes[2].status.images = [{ names: ["x".repeat(1024 * 1024)] }];
	const result = fixture(t).run(scenario, "self-hosted");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).nodes.length, 2);
});

const readySlice = (ep = endpoint("a", "192.0.2.4")) => ({
	slices: [{ addressType: "IPv4", endpoints: [ep] }],
});

const managedFailures = [
	[
		"no Ready IPv4 node-exporter targets",
		readySlice(endpoint("a", "192.0.2.4", { conditions: { ready: false } })),
	],
	[
		"expected a node-exporter Pod in the managed namespace",
		readySlice(
			endpoint("a", "192.0.2.4", {
				targetRef: { kind: "Pod", name: "exporter-a", namespace: "different" },
			}),
		),
	],
	[
		"expected a node-exporter Pod in the managed namespace",
		readySlice(
			endpoint("a", "192.0.2.4", {
				targetRef: { kind: "Service", name: "exporter-a", namespace },
			}),
		),
	],
	[
		"node-exporter Pod needs an IPv4 address",
		readySlice(endpoint("a", "2001:db8::1")),
	],
	["node-exporter port-forward failed", { ...readySlice(), noForward: true }],
	[
		"node-exporter returned no certificate",
		{ ...readySlice(), noChain: true },
		true,
	],
	[
		"node-exporter certificate needs a DNS SAN",
		{ ...readySlice(), noSan: true },
		true,
	],
];

test("managed discovery fails without publishing partial targets", async (t) => {
	for (const [error, scenario, closed] of managedFailures) {
		await t.test(error, (subtest) => {
			const h = fixture(subtest);
			const result = h.run(scenario);
			assert.equal(result.status, 1, result.stderr);
			assert.equal(result.stderr.trim(), error);
			assert.equal(result.stdout, "");
			assert.deepEqual(h.closed(), closed ? ["closed pod/exporter-a"] : []);
		});
	}
});

test("self-hosted discovery rejects incomplete coverage or invalid CA data", async (t) => {
	const base = selfHostedScenario();
	const scenarios = [
		[
			"self-hosted exporter is not Ready on a",
			{
				...base,
				slices: readySlice(
					endpoint("a", "192.0.2.4", {
						conditions: { ready: true, terminating: true },
					}),
				).slices,
				nodes: [base.nodes[1]],
			},
		],
		["no eligible Linux nodes", { ...base, nodes: base.nodes.slice(2) }],
		[
			"no InternalIPv4 on a",
			{
				...base,
				nodes: [node("a", [{ type: "InternalIP", address: "2001:db8::1" }])],
			},
		],
		[
			"invalid self-hosted node-exporter CA encoding",
			{ ...base, ca: "invalid base64!" },
		],
	];
	for (const [error, scenario] of scenarios) {
		await t.test(error, (subtest) => {
			const result = fixture(subtest).run(scenario, "self-hosted");
			assert.equal(result.status, 1, result.stderr);
			assert.equal(result.stderr.trim(), error);
			assert.equal(result.stdout, "");
		});
	}
});

test("discovery requires an explicit kubeconfig and exactly one namespace mode", () => {
	for (const args of [
		["--managed-namespace", namespace],
		["--kubeconfig", "synthetic-config"],
		[
			"--kubeconfig",
			"synthetic-config",
			"--managed-namespace",
			namespace,
			"--self-hosted-namespace",
			namespace,
		],
	]) {
		const result = spawnSync(process.execPath, [entrypoint, ...args], {
			env: { PATH: "" },
			encoding: "utf8",
		});
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /provide --kubeconfig and exactly one/u);
		assert.equal(result.stdout, "");
	}
});

test("managed discovery rejects an endpoint without a node name before opening its tunnel", (t) => {
	const h = fixture(t);
	const result = h.run({
		slices: [
			{
				addressType: "IPv4",
				endpoints: [
					endpoint("z", "192.0.2.9"),
					endpoint("a", "192.0.2.4", { nodeName: undefined }),
				],
			},
		],
	});
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /node-exporter Pod needs a node name/u);
	assert.equal(result.stdout, "");
	assert.deepEqual(h.closed(), ["closed pod/exporter-z"]);
});
