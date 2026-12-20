import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexAcsPlacementV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { verifyTemplatePreflightLive } from "../deploy/ack/template-preflight-live.ts";
import {
	ordinaryWorkerCapacitySha256V1,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

const namespace = "synthetic-lane";
const capacity = {
	schemaVersion: 1,
	resourceProfileRef: "synthetic-profile",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "synthetic-storage",
};
const { schemaVersion, ...tuple } = capacity;
const expectedHash = workloadResourceConfigurationHashV1(tuple);
const binding = (templateId, value) => ({
	templateId,
	imageDigest: `sha256:${value.repeat(64)}`,
});
const target = (templateId, value) => ({
	binding: binding(templateId, value),
	policy: tuple,
	resourceConfigurationHash: expectedHash,
});
const profile = (entry) => ({
	schemaVersion,
	imageDigest: entry.binding.imageDigest,
	resourceProfileRef: entry.policy.resourceProfileRef,
	resourceConfigurationHash: entry.resourceConfigurationHash,
	maximumConcurrentExecutions: 1,
	conformanceEvidenceHash: "b".repeat(64),
});
const ingress = (ns = namespace, ingressClassName = "synthetic-nginx") => ({
	apiVersion: "networking.k8s.io/v1",
	kind: "Ingress",
	metadata: { name: "agent-infra-web", namespace: ns },
	spec: { ingressClassName },
});
const render = (...documents) =>
	documents.map((doc) => JSON.stringify(doc)).join("\n---\n");

function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "preflight-live-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const output = join(directory, "ordinary-capacity.json");
	const current = [
		target("codex", "1"),
		target("claude", "2"),
		target("opencode", "3"),
		target("pi", "4"),
	];
	const retained = [target("codex", "5"), target("pi", "6")];
	const profiles = [...current, retained[0]].map(profile);
	const events = [];
	const reports = [];
	return {
		output,
		retained,
		profiles,
		events,
		reports,
		input: {
			namespace,
			capacity,
			plan: { current, retained, resourceConfigurationHash: expectedHash },
			verifyMount() {
				events.push("mount");
			},
			readProfiles() {
				events.push("profiles");
				return profiles;
			},
			ordinaryReadback: {
				required: true,
				output,
				manifest: render(ingress("other-lane"), ingress()),
			},
			workerReadback: {
				kubectl() {
					events.push("kubectl");
					throw new Error("unexpected worker read");
				},
			},
			report: (line) => reports.push(line),
		},
	};
}

test("scoped verification writes the ordinary consumer's exact inputs and reports missing retained capacity", async (t) => {
	const f = fixture(t);
	const result = await verifyTemplatePreflightLive(f.input);
	assert.deepEqual(f.events, ["mount", "profiles"]);
	assert.deepEqual(result, {
		verifiedWorkers: [],
		missingRetained: [f.retained[1].binding],
	});
	assert.equal(lstatSync(f.output).mode & 0o777, 0o600);
	const selectedPolicy = {
		...tuple,
		namespace,
		ingressClassName: "synthetic-nginx",
	};
	const payload = readFileSync(f.output, "utf8");
	assert.equal(
		payload,
		`${JSON.stringify(
			{
				policy: selectedPolicy,
				profiles: f.profiles,
			},
			null,
			2,
		)}\n`,
	);
	const imported = JSON.parse(payload);
	const mountedConfiguration = "e".repeat(64);
	assert.equal(
		ordinaryWorkerCapacitySha256V1(
			imported.policy,
			imported.profiles,
			mountedConfiguration,
		),
		ordinaryWorkerCapacitySha256V1(
			selectedPolicy,
			f.profiles,
			mountedConfiguration,
		),
	);
	assert.deepEqual(f.reports, [
		"retained bindings without their selected capacity profile: 1 of 2 (pi 666666666666)",
	]);
});

test("mount and each current target must pass before the ordinary output or Worker reads", async (t) => {
	const f = fixture(t);
	await assert.rejects(
		verifyTemplatePreflightLive({
			...f.input,
			verifyMount() {
				throw new Error("RETAINED_SDK_CAPACITY_MOUNT_DRIFT");
			},
		}),
		{ message: "RETAINED_SDK_CAPACITY_MOUNT_DRIFT" },
	);
	assert.deepEqual(f.events, []);
	assert.equal(existsSync(f.output), false);
	for (const drift of [
		{ imageDigest: f.profiles[4].imageDigest },
		{ resourceProfileRef: "wrong-tier" },
		{ resourceConfigurationHash: "1".repeat(64) },
	]) {
		await assert.rejects(
			verifyTemplatePreflightLive({
				...f.input,
				readProfiles: () => [
					{ ...f.profiles[0], ...drift },
					...f.profiles.slice(1),
				],
			}),
			{ message: "PREFLIGHT_LIVE_CURRENT_CAPACITY_MISSING" },
		);
		assert.equal(existsSync(f.output), false);
	}
	assert.deepEqual(f.events, ["mount", "mount", "mount"]);
	assert.deepEqual(f.reports, []);
});

test("missing, invalid or existing scoped output cannot fall back to reading Workers", async (t) => {
	const f = fixture(t);
	const invalid = [
		{ required: true },
		{ required: false, output: "relative.json", manifest: render(ingress()) },
		{
			required: true,
			output: f.output,
			manifest: render(ingress("other-lane")),
		},
		{
			required: true,
			output: f.output,
			manifest: render(ingress(), ingress()),
		},
		{
			required: true,
			output: f.output,
			manifest: render(ingress(namespace, " ")),
		},
		{
			required: true,
			output: f.output,
			manifest: `${render(ingress())}\n---\na: [`,
		},
	];
	for (const ordinaryReadback of invalid) {
		await assert.rejects(
			verifyTemplatePreflightLive({ ...f.input, ordinaryReadback }),
			{
				message: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
			},
		);
		assert.equal(existsSync(f.output), false);
	}
	writeFileSync(f.output, "previous", { mode: 0o600 });
	await assert.rejects(verifyTemplatePreflightLive(f.input), {
		message: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
	});
	assert.equal(readFileSync(f.output, "utf8"), "previous");
	assert.ok(f.events.every((event) => event !== "kubectl"));
	assert.deepEqual(f.reports, []);
});

function workerPod(
	name,
	{ ready = true, deleting = false, session = "eci" } = {},
) {
	const metadata = {
		name,
		namespace,
		...(deleting && { deletionTimestamp: "2000-01-01T00:00:00Z" }),
	};
	const status = {
		conditions: [{ type: "Ready", status: ready ? "True" : "False" }],
	};
	const env =
		session === "acs"
			? [
					{
						name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
						value: JSON.stringify({
							architecture: "amd64",
							compute: "eci",
							legacyUnplaced: "reject",
						}),
					},
					{
						name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
						value: JSON.stringify({ architecture: "amd64", compute: "acs" }),
					},
				]
			: [];
	return {
		metadata,
		status,
		spec: { containers: [{ name: "platform-worker", env }] },
	};
}

function direct(f, items, options = {}) {
	const ordinaryReadback = { required: false };
	const live = {
		...tuple,
		namespace,
		ingressClassName: "selected-lane-ingress",
		profiles: f.profiles,
		...options.live,
	};
	const workerReadback = {
		codexAcsPlacementV1,
		workloadResourceConfigurationHashV1,
		ingressClassName: "selected-lane-ingress",
		kubectl(...args) {
			assert.deepEqual(args.slice(0, 2), ["-n", namespace]);
			if (args[2] === "get") {
				assert.deepEqual(args.slice(3), [
					"pods",
					"-l",
					"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker",
					"-o",
					"json",
				]);
				f.events.push("list");
				return JSON.stringify({ items });
			}
			assert.deepEqual(args.slice(2, 10), [
				"exec",
				args[3],
				"-c",
				"platform-worker",
				"--",
				"node",
				"--input-type=module",
				"-e",
			]);
			assert.match(args[10], /file:\/\/\/app\/dist\/configuration\.mjs/u);
			f.events.push(args[3]);
			return options.reply
				? options.reply(args[3], live)
				: JSON.stringify(live);
		},
		...options.workerReadback,
	};
	return { ...f.input, ordinaryReadback, workerReadback };
}

test("checks every live Ready Worker and skips deleted or non-Ready Worker Pods", async (t) => {
	const f = fixture(t);
	const input = direct(f, [
		workerPod("worker-one"),
		workerPod("pending", { ready: false }),
		workerPod("deleting", { deleting: true }),
		workerPod("worker-two"),
	]);
	assert.deepEqual(await verifyTemplatePreflightLive(input), {
		verifiedWorkers: ["worker-one", "worker-two"],
		missingRetained: [f.retained[1].binding],
	});
	assert.deepEqual(f.events, [
		"mount",
		"profiles",
		"list",
		"worker-one",
		"worker-two",
	]);
	assert.deepEqual(
		f.reports.map((report) => report.split(":")[0]),
		[
			"worker-one",
			"worker-two",
			"retained bindings without their selected capacity profile",
		],
	);
});

test("binds the actual Ready Worker and mounted policy to the selected App's ACS placement", async (t) => {
	const f = fixture(t);
	const sessionRuntimePlacement = { architecture: "amd64", compute: "acs" };
	const selectedPolicy = { ...tuple, sessionRuntimePlacement };
	const selectedHash = workloadResourceConfigurationHashV1(selectedPolicy);
	const current = [
		{
			...f.input.plan.current[0],
			policy: selectedPolicy,
			resourceConfigurationHash: selectedHash,
		},
	];
	const profiles = [profile(current[0]), f.profiles[4]];
	const input = direct(f, [workerPod("worker-acs", { session: "acs" })], {
		live: { sessionRuntimePlacement, profiles },
		workerReadback: { compute: { agent: "eci", session: "acs" } },
	});
	input.plan = {
		...input.plan,
		current,
		resourceConfigurationHash: selectedHash,
	};
	input.sessionRuntimePlacement = sessionRuntimePlacement;
	input.readProfiles = () => profiles;
	assert.deepEqual((await verifyTemplatePreflightLive(input)).verifiedWorkers, [
		"worker-acs",
	]);

	const wrongPod = direct(f, [workerPod("worker-eci")], {
		workerReadback: { compute: { agent: "eci", session: "acs" } },
	});
	f.events.length = 0;
	await assert.rejects(verifyTemplatePreflightLive(wrongPod), {
		message: "CAPACITY_WORKER_COMPUTE_DRIFT",
	});
	assert.deepEqual(f.events, ["mount", "profiles", "list"]);
});

test("no available Worker, a failed response or drift in any Ready Worker stops verification", async (t) => {
	const f = fixture(t);
	const pods = [workerPod("worker-one"), workerPod("worker-two")];
	const error = "PREFLIGHT_LIVE_WORKER_UNAVAILABLE";
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, [workerPod("deleted", { deleting: true })]),
		),
		{ message: error },
	);
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, [pods[0], { ...pods[1], status: { conditions: "invalid" } }]),
		),
		{ message: error },
	);
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, [
				{
					...pods[0],
					metadata: { name: "wrong-lane", namespace: "other-lane" },
				},
			]),
		),
		{ message: error },
	);
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, pods, {
				workerReadback: {
					kubectl() {
						throw new Error("synthetic private command output");
					},
				},
			}),
		),
		{ message: error },
	);
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, pods, { reply: () => "{synthetic private invalid response" }),
		),
		{ message: error },
	);
	for (const [field, value] of [
		["namespace", "other-lane"],
		["ingressClassName", "wrong-ingress"],
		["storageSize", "10Gi"],
		["profiles", f.profiles.slice(1)],
	]) {
		f.events.length = 0;
		f.reports.length = 0;
		await assert.rejects(
			verifyTemplatePreflightLive(
				direct(f, pods, {
					reply: (name, live) =>
						JSON.stringify(
							name === "worker-two" ? { ...live, [field]: value } : live,
						),
				}),
			),
			{ message: "PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT" },
		);
		assert.deepEqual(f.events.slice(-2), ["worker-one", "worker-two"]);
		assert.equal(f.reports.length, 1);
	}
	const wrongHash = direct(f, pods);
	wrongHash.plan = {
		...wrongHash.plan,
		resourceConfigurationHash: "2".repeat(64),
	};
	await assert.rejects(verifyTemplatePreflightLive(wrongHash), {
		message: "PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT",
	});
	await assert.rejects(
		verifyTemplatePreflightLive(
			direct(f, pods, {
				live: {
					sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
				},
			}),
		),
		{ message: "CAPACITY_WORKER_COMPUTE_DRIFT" },
	);
});
