import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import {
	checkExistingInputs,
	prepareBootstrapInputs,
	requiredInputs,
} from "../deploy/ack/bootstrap-inputs.ts";

const firstFile = "chr-00000000-0000-4000-8000-000000000001.jws";
const secondFile = "chr-00000000-0000-4000-8000-000000000002.jws";
const data = { [firstFile]: "e30.e30.YQ", [secondFile]: "e30.e30.Yg" };
const digest =
	"94fd9dec72d607664ef15a3950932ba09168ea4c314967c95c53c03c892efeec";
const configMapName = "synthetic-history-bundle";
const workloadNamespace = "isolated-history";
const object = {
	kind: "ConfigMap",
	metadata: { namespace: workloadNamespace, name: configMapName },
	immutable: true,
	data,
};

const rendered = stringify({
	kind: "Deployment",
	metadata: { name: "agent-infra-api", namespace: workloadNamespace },
	spec: {
		template: {
			spec: {
				initContainers: [
					{
						name: "connection-historical-receipt-bundle",
						env: [{ name: "HISTORICAL_RECEIPT_BUNDLE_DIGEST", value: digest }],
					},
				],
				volumes: [
					{
						name: "connection-historical-receipt-source",
						configMap: { name: configMapName },
					},
				],
			},
		},
	},
});

function readback(observed) {
	return checkExistingInputs(
		rendered,
		(args) => {
			assert.deepEqual(args, [
				"-n",
				workloadNamespace,
				"get",
				"ConfigMap",
				configMapName,
				"-o",
				"json",
			]);
			return observed === undefined ? "" : JSON.stringify(observed);
		},
		"isolated-release",
	);
}

test("checks the pre-created historical receipt bundle in the API workload namespace", () => {
	assert.deepEqual(requiredInputs(rendered), []);
	const receipt = readback(object);
	assert.equal(receipt.objectCount, 1);
	assert(!JSON.stringify(receipt).includes(data[firstFile]));
});

test("rejects missing, foreign, mutable, malformed and mismatched ConfigMaps", () => {
	for (const invalid of [
		undefined,
		{ ...object, metadata: { ...object.metadata, namespace: "foreign" } },
		{ ...object, metadata: { ...object.metadata, name: "foreign" } },
		{ ...object, immutable: false },
		{ ...object, immutable: "true" },
		{ ...object, binaryData: { [firstFile]: "QQ==" } },
		{ ...object, data: "receipt" },
		{ ...object, data: [data[firstFile], data[secondFile]] },
		{ ...object, data: { ...data, [firstFile]: 42 } },
		{ ...object, data: { [firstFile]: data[firstFile] } },
		{ ...object, data: { ...data, [secondFile]: data[firstFile] } },
		{ ...object, data: { ...data, "../foreign.jws": data[firstFile] } },
	]) {
		assert.throws(() => readback(invalid));
	}
});

test("does not bootstrap the pre-created bundle or include its bytes in captured dependencies", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-history-bootstrap-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const ordinary = join(directory, "ordinary");
	const supplied = join(directory, "supplied.jws");
	await writeFile(ordinary, "test-only-input", { mode: 0o600 });
	await writeFile(supplied, data[firstFile], { mode: 0o600 });
	const config = {
		schemaVersion: 1,
		installationId: "22222222-2222-2222-2222-222222222222",
		clusterUid: "11111111-1111-1111-1111-111111111111",
		namespace: workloadNamespace,
		objects: [
			{ kind: "Secret", name: configMapName, files: { token: ordinary } },
		],
	};
	assert.deepEqual(
		(await prepareBootstrapInputs(config, rendered)).map(
			({ kind, metadata }) => [kind, metadata.name],
		),
		[["Secret", configMapName]],
	);
	config.objects.push({
		kind: "ConfigMap",
		name: configMapName,
		files: { [firstFile]: supplied },
	});
	await assert.rejects(prepareBootstrapInputs(config, rendered), (error) => {
		assert(!String(error).includes(data[firstFile]));
		return true;
	});
	const otherNamespace = "ordinary-input";
	const otherConfig = {
		...config,
		namespace: otherNamespace,
		objects: [
			{
				kind: "ConfigMap",
				name: configMapName,
				files: { "config.mjs": ordinary },
			},
		],
	};
	const ordinaryRender = `${rendered}---\n${ordinaryVolume("ConfigMap", otherNamespace)}`;
	const [prepared] = await prepareBootstrapInputs(otherConfig, ordinaryRender);
	assert.equal(prepared.metadata.namespace, otherNamespace);
	assert.equal(prepared.data["config.mjs"], "test-only-input");
});

test("redacts receipt bytes from a failed preflight command", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-history-preflight-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const manifest = join(directory, "manifest.yaml");
	await writeFile(manifest, rendered);
	const readbackFile = join(directory, "configmap.json");
	const canary = "private-synthetic-history-byte-canary";
	await writeFile(
		readbackFile,
		JSON.stringify({ ...object, data: { ...data, [firstFile]: canary } }),
	);
	await writeFile(
		join(directory, "kubectl"),
		`#!/bin/sh
cat "$ACK_HISTORY_TEST_READBACK"
`,
		{ mode: 0o700 },
	);
	const result = spawnSync(
		process.execPath,
		[
			join(import.meta.dirname, "../deploy/ack/bootstrap-inputs.ts"),
			"existing",
			manifest,
		],
		{
			encoding: "utf8",
			env: {
				PATH: `${directory}:${process.env.PATH}`,
				ACK_HISTORY_TEST_READBACK: readbackFile,
				ACK_NAMESPACE: workloadNamespace,
				ACK_KUBECONFIG: join(directory, "unused-kubeconfig"),
			},
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_BOOTSTRAP_INPUTS_FAILED\n");
});

function ordinaryVolume(kind, namespace) {
	return stringify({
		kind: "Deployment",
		metadata: { name: "enterprise-directory-sync", namespace },
		spec: {
			template: {
				spec: {
					volumes: [
						{
							name: "source",
							...(kind === "ConfigMap"
								? { configMap: { name: configMapName } }
								: { secret: { secretName: configMapName } }),
						},
					],
				},
			},
		},
	});
}

test("capture rejects an ordinary alias before reading or persisting receipt bytes", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-history-capture-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const manifest = join(directory, "manifest.yaml");
	const readbackFile = join(directory, "configmap.json");
	const calls = join(directory, "kubectl-calls");
	const output = join(directory, "output");
	const aliased = `${ordinaryVolume("ConfigMap", workloadNamespace)}---\n${rendered}`;
	await writeFile(manifest, aliased);
	await writeFile(readbackFile, JSON.stringify(object));
	await writeFile(join(directory, "values.schema.json"), "{}");
	await writeFile(
		join(directory, "helm"),
		`#!/bin/sh
case " $* " in
	*" history "*) printf '[{"revision":1}]';;
	*" template "*) cat "$ACK_HISTORY_TEST_RENDERED";;
	*" get values "*) printf '{}';;
	*) exit 1;;
esac
`,
		{ mode: 0o700 },
	);
	await writeFile(
		join(directory, "kubectl"),
		`#!/bin/sh
printf '%s\n' "$*" >>"$ACK_HISTORY_TEST_CALLS"
case " $* " in
	*" version "*) printf '{"serverVersion":{"gitVersion":"v1.36.1"}}';;
	*" get namespace kube-system "*) printf '{"metadata":{"uid":"11111111-1111-1111-1111-111111111111"}}';;
	*" get ConfigMap "*) cat "$ACK_HISTORY_TEST_READBACK";;
	*) exit 1;;
esac
`,
		{ mode: 0o700 },
	);

	const result = spawnSync(
		process.execPath,
		[join(import.meta.dirname, "../deploy/ack/capture-inputs.ts"), output],
		{
			encoding: "utf8",
			env: {
				PATH: `${directory}:${process.env.PATH}`,
				ACK_CHART_DIR: directory,
				ACK_KUBECONFIG: join(directory, "unused-kubeconfig"),
				ACK_NAMESPACE: workloadNamespace,
				ACK_HISTORY_TEST_RENDERED: manifest,
				ACK_HISTORY_TEST_READBACK: readbackFile,
				ACK_HISTORY_TEST_CALLS: calls,
			},
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "ACK_INPUT_CAPTURE_FAILED\n");
	const captured = await readdir(join(output, "objects"));
	const readBundle = (await readFile(calls, "utf8")).includes(
		`get ConfigMap ${configMapName}`,
	);
	assert.deepEqual(
		{ readBundle, captured },
		{ readBundle: false, captured: [] },
	);
});

test("detects aliases across the two capture renders using the release namespace", () => {
	assert.throws(
		() =>
			requiredInputs(
				[ordinaryVolume("ConfigMap"), rendered],
				workloadNamespace,
			),
		/HISTORICAL_RECEIPT_BUNDLE_ALIAS/,
	);
});

test("ordinary same-name resources in another namespace or of another kind remain eligible", () => {
	const ordinaryNamespace = "ordinary-input";
	const manifest = [
		ordinaryVolume("ConfigMap", ordinaryNamespace),
		ordinaryVolume("Secret", workloadNamespace),
		rendered,
	].join("---\n");
	const calls = [];
	const receipt = checkExistingInputs(
		manifest,
		(args) => {
			const [, namespace, , kind, name] = args;
			calls.push([namespace, kind, name]);
			return JSON.stringify(
				kind === "ConfigMap" && namespace === workloadNamespace
					? object
					: { kind, metadata: { namespace, name } },
			);
		},
		ordinaryNamespace,
	);
	assert.equal(receipt.objectCount, 3);
	assert.deepEqual(calls, [
		[workloadNamespace, "ConfigMap", configMapName],
		[ordinaryNamespace, "ConfigMap", configMapName],
		[workloadNamespace, "Secret", configMapName],
	]);
});
