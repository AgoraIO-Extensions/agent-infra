import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	directWorkerBindings,
	equivalentWorkerFile,
} from "../deploy/ack/worker-network-source.ts";

const source = (path) =>
	readFileSync(new URL("../" + path, import.meta.url), "utf8").trim();
const worker = "apps/platform-worker/src/";

function compare(path, before, after) {
	const actual = source(path);
	assert.ok(actual.includes(before), `missing fixture in ${path}: ${before}`);
	return equivalentWorkerFile(
		path,
		(file) => (file === path ? actual.replace(before, after) : source(file)),
		source,
	);
}

test("frozen App source accepts the fixed-mount observation layered onto its writer", (t) => {
	const app = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
	const revisions = [
		"25a74ac1995a97cde18d89ee9a17421a9a37d3ad",
		"7ec853fc56bdcc80804dd5d7afdce5acac6e71e6",
		"08597e50322c0187359ad148379ad31a660e6ba8",
	];
	const git = (...args) =>
		execFileSync("git", ["--no-replace-objects", ...args], {
			cwd: import.meta.dirname,
			encoding: "utf8",
		}).trim();
	if (
		git("rev-parse", "--is-shallow-repository") === "true" &&
		[app, ...revisions].some(
			(ref) =>
				spawnSync("git", ["cat-file", "-e", ref], {
					cwd: import.meta.dirname,
				}).status !== 0,
		)
	) {
		t.skip("historical commits missing in shallow checkout");
		return;
	}
	const read = (ref) => (path) => git("show", ref + ":" + path);
	for (const ref of revisions) {
		for (const path of [
			worker + "deployment-entry.ts",
			"packages/platform-core/src/index.ts",
		]) {
			assert.equal(
				equivalentWorkerFile(path, read(app), read(ref)),
				true,
				ref + ":" + path,
			);
		}
	}
});

test("only runtime imports from the renderer count as direct bindings", () => {
	const direct = (text) =>
		directWorkerBindings(text, "import", "compiler", ["render"]);
	assert.equal(direct('import { render } from "compiler";'), true);
	for (const statement of [
		'/*\nimport { render } from "compiler";\n*/',
		'import type { render } from "compiler";',
		'import { type render } from "compiler";',
		'import { another as render } from "compiler";',
		'import { render } from "./other";',
		'import { render } from "compiler"; import { other as render } from "fake";',
	])
		assert.equal(direct(statement), false);
});

test("ignore unrelated declarations but retain the complete single- and multi-service write path", () => {
	const path = worker + "workload-runtime.ts";
	const call =
		"await restoreSnapshotProjection(state);\n\t\t\tconst currentConfigurationRevision";
	const apply = "async apply(state, stopped, input) {";
	assert.equal(compare(path, apply, apply + "\n// unrelated formatting"), true);
	assert.equal(
		compare(
			path,
			"export function createWorkloadRuntimeV1(",
			"export function unrelated() { return 5; }\nexport function createWorkloadRuntimeV1(",
		),
		true,
	);
	for (const extra of [
		"if (stopped) return null;",
		"options.policy.modelEgress.splice(0);",
		"options.policy['modelEgress'] = [];",
		"const alias = options.policy; alias.modelEgress = [];",
		"const createAdapter = anotherFactory;",
	])
		assert.equal(compare(path, apply, apply + "\n" + extra), false, extra);
	assert.equal(compare(path, call, "if (false) " + call), false);
	assert.equal(
		compare(
			path,
			"policy: options.policy,",
			"policy: { ...options.policy, dnsEgress: [] },",
		),
		false,
	);
	assert.equal(
		compare(
			path,
			"policy: {\n\t\t\t\t...options.policy,",
			"policy: {\n\t\t\t\t...options.policy, modelEgress: [],",
		),
		false,
	);
});

test("changes before the renderer cannot replace a policy, a source or the runtime", () => {
	const deployment = worker + "workload-deployment.ts";
	for (const extra of [
		"input.policy.modelEgress.splice(0);",
		"replace(input.policy);",
		"const { policy: p } = input; mutate(p);",
		"input.policy['dnsEgress'] = [];",
		"const shadow = input.policy; shadow.modelEgress = [];",
	])
		assert.equal(
			compare(
				deployment,
				"signal.throwIfAborted();",
				extra + "\nsignal.throwIfAborted();",
			),
			false,
			extra,
		);
	assert.equal(
		compare(
			deployment,
			"policy: structuredClone(input.policy),",
			"policy: structuredClone(input.policy), ...overrides,",
		),
		false,
	);
	assert.equal(
		compare(
			worker + "deployment-entry.ts",
			"const effectiveWorkerEgress =",
			"const effectiveWorkerEgress = other ||",
		),
		false,
	);
	assert.equal(
		compare(
			"packages/platform-core/src/workload-reconciliation.ts",
			"const runtime = dependencies.runtime;",
			"const runtime = alternative;",
		),
		false,
	);
});

test("client namespace, binding predicates and the path to runtime.apply are sealed", () => {
	const changed = [
		[
			worker + "deployment-entry.ts",
			"nativeMetadataGateway: configuredNativeMetadataGateway,",
			"nativeMetadataGateway: configuredNativeMetadataGateway = { port: 9000 },",
		],
		[
			worker + "workload-deployment.ts",
			"signal.throwIfAborted();",
			'const { workerSelector: labels } = input.policy; labels.app = "other"; signal.throwIfAborted();',
		],
		[
			worker + "workload-deployment.ts",
			"signal.throwIfAborted();",
			'const labels = input.policy.workerSelector; labels.app = "other"; signal.throwIfAborted();',
		],
		[
			"packages/platform-core/src/workload-reconciliation.ts",
			'management.desiredState === "stopped" ||',
			'management.desiredState === "stopped" &&',
		],
		[
			worker + "workload-deployment.ts",
			"createWorkerKubernetesClientV1(\n\t\t\tinput.policy.namespace,",
			"createWorkerKubernetesClientV1(\n\t\t\tinput.workerId,",
		],
		[
			"packages/platform-core/src/workload-reconciliation.ts",
			"switch (state.phase) {",
			'if (state.phase === "applying") return advance("preflight"); switch (state.phase) {',
		],
		[
			worker + "workload-runtime.ts",
			'state && purpose === "authorize"\n\t\t\t\t? bindingsForAgent',
			"false\n\t\t\t\t? bindingsForAgent",
		],
		[
			worker + "workload-runtime.ts",
			"(scopedClaudeReadback\n\t\t\t\t\t\t? frozenBinding",
			"(true\n\t\t\t\t\t\t? frozenBinding",
		],
		[
			worker + "workload-runtime.ts",
			"readiness?.installedStdioReadback ??",
			"readiness?.installedStdioReadback &&",
		],
	];
	for (const [path, before, after] of changed)
		assert.equal(compare(path, before, after), false, before);
});

test("the executable setup cannot rewrite inputs through new aliases or the environment", () => {
	const deployment = worker + "deployment-entry.ts";
	const runtime = worker + "workload-runtime.ts";
	const egress = "const effectiveWorkerEgress =";
	const bindings =
		"const templateModelBindings = validateStandardTemplateModelBindingsV1(";
	for (const [path, anchor, extra] of [
		[
			deployment,
			egress,
			'const labels = configuredWorkloadInput.policy.workerSelector; Object.assign(labels, { app: "other" });',
		],
		[
			deployment,
			egress,
			"if (configuredNativeMetadataGateway) Object.assign(configuredNativeMetadataGateway, { port: 9000 });",
		],
		[
			deployment,
			egress,
			'process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT = "9001";',
		],
		[
			runtime,
			bindings,
			'const labels = options.policy.workerSelector; Object.assign(labels, { app: "other" });',
		],
		[
			deployment,
			"const workload = {",
			"const labels = productionWorkload.policy.workerSelector; Object.assign(labels, productionWorkload.policy.routeSelector);",
		],
		[runtime, bindings, "rewrite(options.policy.workerSelector);"],
	])
		assert.equal(compare(path, anchor, extra + "\n" + anchor), false, extra);
	assert.throws(() =>
		compare(runtime, bindings, "if (true) return anotherWriter;\n" + bindings),
	);
});

test("called helpers cannot mutate the environment or replace imported dependencies", () => {
	const path = worker + "deployment-entry.ts";
	const marker = 'if (!("workerCredentialSource" in config)) return config;';
	for (const line of [
		'process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT = "9001";',
		'const env = process.env; env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT = "9001";',
		'const labels = config.workloadInput.policy.workerSelector; labels.app = "other";',
	])
		assert.equal(compare(path, marker, line + "\n" + marker), false);
	assert.equal(
		compare(path, 'from "node:fs";', 'from "./elsewhere.js";'),
		false,
	);
});

test("catalog revalidation is part of the apply path before multi-service writes", () => {
	const path = worker + "workload-runtime.ts";
	const anchor =
		'if (\n\t\t\tstate.candidate.configuration.source.kind !== "standard" ||\n\t\t\t(!force &&';
	for (const change of [
		'const labels = options.policy.routeSelector; Object.assign(labels, { component: "api" });',
		"const ref = options; rewrite(ref);",
		"return;",
	])
		assert.equal(compare(path, anchor, change + "\n" + anchor), false, change);
	assert.equal(
		compare(
			path,
			"const binding =\n\t\t\t\tinstalledStdioReadback ??",
			"const binding =\n\t\t\t\tinstalledStdioReadback &&",
		),
		false,
	);
	assert.equal(
		compare(
			path,
			"const binding = await readStdioWorkloadBindingForOrdinarySessionV1(",
			"const binding = await differentBindingReader(",
		),
		false,
	);
});

test("non-writing archive and capacity changes do not mask policy overrides", () => {
	const client = worker + "kubernetes-client.ts";
	assert.equal(compare(client, '"workspace-archive",', ""), true);
	const adapter = worker + "kubernetes-runtime-adapter.ts";
	assert.throws(() =>
		compare(
			adapter,
			'client.read<V1Secret>("Secret", ref.name)',
			'client.read<V1Secret>("Secret", "another")',
		),
	);
	const workload = worker + "workload-runtime.ts";
	assert.equal(
		compare(
			workload,
			"readiness?.archiveReadOnly\n\t\t\t\t\t? undefined",
			"true\n\t\t\t\t\t? undefined",
		),
		false,
	);
	const resource =
		"packages/platform-core/src/workload-resource-configuration.ts";
	const before = source(resource);
	const compareAddition = (addition) =>
		equivalentWorkerFile(
			resource,
			() => before,
			() => before + "\n" + addition,
		);
	assert.equal(
		compareAddition("export function unrelatedCapacity() { return 10; }"),
		true,
	);
	assert.equal(compareAddition("overridePolicy();"), false);
	assert.equal(
		compareAddition("export function replaceNetworkPolicy() { return {}; }"),
		false,
	);
	const network = worker + "workload-network.ts";
	assert.equal(compare(network, "if (podLabels)", "if (false)"), false);
});

test("invalid syntax or a shadowed renderer cannot establish equivalent wiring", () => {
	const runtime = worker + "workload-runtime.ts";
	const signature = "function createAdapter(";
	const call = "return createKubernetesRuntimeAdapterV1({";
	for (const line of [
		"readiness = { archiveReadOnly: true };",
		"const { policy: p } = options; mutate(p);",
		"const alias = options.policy; mutate(alias);",
		"const mutate = () => override(options.policy); mutate();",
	])
		assert.equal(compare(runtime, call, line + "\n" + call), false, line);
	assert.equal(
		compare(
			runtime,
			signature,
			"const createKubernetesRuntimeAdapterV1 = fake;\n" + signature,
		),
		false,
	);
	assert.throws(() => compare(runtime, signature, "function ("));
	assert.throws(() =>
		compare(
			runtime,
			"async apply(state, stopped, input) {",
			"apply: differentWriter, async unused(state, stopped, input) {",
		),
	);
});

test("the Worker build filter pins reachable dependencies and the split build helper", () => {
	const lock = JSON.stringify({
		importers: {
			"apps/platform-worker": { dependencies: { compiler: { version: "1" } } },
			"apps/other": { dependencies: { lint: { version: "1" } } },
		},
		packages: { "compiler@1": { resolution: { integrity: "digest" } } },
		snapshots: { "compiler@1": {} },
	});
	const same = (text) =>
		equivalentWorkerFile(
			"pnpm-lock.yaml",
			() => lock,
			() => text,
		);
	assert.equal(same(lock.replace("lint", "format")), true);
	assert.equal(same(lock.replace("digest", "changed")), false);
	assert.throws(() => same(lock.replace('"compiler@1"', '"missing"')));
	const docker = "apps/platform-worker/Dockerfile";
	assert.throws(() =>
		equivalentWorkerFile(
			docker,
			(path) => (path === docker ? source(path) : "unverified"),
			source,
		),
	);
	assert.equal(
		compare(
			docker,
			'CMD ["node", "dist/index.mjs"]',
			'CMD ["node", "dist/other.mjs"]',
		),
		false,
	);
});
