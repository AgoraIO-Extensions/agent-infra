import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	configurationArchiveBytes,
	previewConfigurationArchivePath,
	previewConfigurationPackageBinding,
} from "../deploy/ack/preview-configuration-package.ts";
import {
	bootstrapPreviewRegistryPull,
	verifyInitialRegistrySelection,
} from "../deploy/ack/preview-registry-bootstrap.ts";

const target = {
	namespace: "agent-infra-preview-p2",
	release: "agent-infra",
	name: "registry-pull",
};
const type = "kubernetes.io/dockerconfigjson";
const owned = [type, "Helm", target.release, target.namespace].join("|");
const document = {
	apiVersion: "v1",
	kind: "Secret",
	type,
	metadata: {
		name: target.name,
		labels: { "app.kubernetes.io/managed-by": "Helm" },
	},
	data: { ".dockerconfigjson": "dGVzdA==" },
};

test("the install creates a pull Secret from exactly the rendered preview object before any Helm jobs use it", () => {
	let state = "";
	const calls = [];
	bootstrapPreviewRegistryPull(target, [document], (args, bytes) => {
		calls.push(args[0]);
		assert.ok(args.includes(target.namespace));
		if (args[0] === "get") return state;
		assert.equal(args[0], "create");
		const secret = JSON.parse(bytes);
		assert.equal(secret.metadata.namespace, target.namespace);
		assert.equal(
			secret.metadata.annotations["meta.helm.sh/release-namespace"],
			target.namespace,
		);
		assert.equal(
			secret.data[".dockerconfigjson"],
			document.data[".dockerconfigjson"],
		);
		state = owned;
		throw Error("simulated lost response after create");
	});
	assert.deepEqual(calls, ["get", "create", "get"]);
});

test("a misowned pull Secret deployment cannot replace another namespace's input", () => {
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(target, [document], (args) => {
				assert.equal(args[0], "get");
				return [type, "Helm", target.release, "agent-infra-preview-p3"].join(
					"|",
				);
			}),
		/PREVIEW_REGISTRY_BOOTSTRAP_OWNERSHIP_INVALID/,
	);
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(
				target,
				[
					{
						...document,
						metadata: { ...document.metadata, namespace: "agent-infra" },
					},
				],
				() => "",
			),
		/PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID/,
	);
});

test("each configured preview slot reads its own declared pull Secret", () => {
	for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
		const namespace = `agent-infra-preview-${slot}`;
		const name = `fixture-pull-${slot}`;
		const calls = [];
		bootstrapPreviewRegistryPull(
			{ ...target, namespace, name },
			[{ ...document, metadata: { ...document.metadata, name } }],
			(args) => {
				calls.push(args);
				return [type, "Helm", target.release, namespace].join("|");
			},
		);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].slice(0, 5), [
			"get",
			"secret",
			name,
			"-n",
			namespace,
		]);
	}
});

test("preview ownership stays in the selected slot even if the target contains a history namespace", () => {
	const targetWithHistory = {
		...target,
		helmHistoryNamespace: "other-history",
	};
	const calls = [];
	bootstrapPreviewRegistryPull(targetWithHistory, [document], (args) => {
		calls.push(args[0]);
		return owned;
	});
	assert.deepEqual(calls, ["get"]);
});

test("preview passes a failed Kubernetes read to its existing deployment error handler", () => {
	const failure = Object.assign(new Error("kubectl get failed"), {
		stderr: "synthetic command output",
	});
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(target, [document], () => {
				throw failure;
			}),
		(error) => error === failure,
	);
});

test("preview rejects other namespaces, releases and conflicting rendered ownership", () => {
	for (const invalid of [
		{ ...target, namespace: "agent-infra-preview-p6" },
		{ ...target, namespace: "other-preview-p1" },
		{ ...target, release: "other-release" },
	]) {
		assert.throws(
			() =>
				bootstrapPreviewRegistryPull(invalid, [document], () =>
					assert.fail("unexpected API call"),
				),
			{
				message: "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID",
			},
		);
	}
	const calls = [];
	assert.throws(
		() =>
			bootstrapPreviewRegistryPull(
				target,
				[
					{
						...document,
						metadata: {
							...document.metadata,
							annotations: { "meta.helm.sh/release-name": "other-release" },
						},
					},
				],
				(args) => {
					calls.push(args[0]);
					return "";
				},
			),
		{ message: "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID" },
	);
	assert.deepEqual(calls, ["get"]);
});

const p3 = { ...target, namespace: "agent-infra-preview-p3" };
const get = ["get", "secret", p3.name, "-n", p3.namespace, "-o", "json"];
const rendered = {
	...document,
	metadata: {
		...document.metadata,
		annotations: { "helm.sh/resource-policy": "keep" },
	},
	data: { ".dockerconfigjson": "e30=" },
};
const current = {
	...rendered,
	metadata: {
		...rendered.metadata,
		namespace: p3.namespace,
		uid: "11111111-1111-4111-8111-111111111111",
		resourceVersion: "32",
		annotations: {
			...rendered.metadata.annotations,
			"meta.helm.sh/release-name": p3.release,
			"meta.helm.sh/release-namespace": p3.namespace,
		},
	},
};

function initialRead() {
	const calls = [];
	function read(
		initial,
		live = current,
		documents = [rendered],
		selected = p3,
	) {
		return bootstrapPreviewRegistryPull(
			selected,
			documents,
			(args, input) => {
				calls.push({ args, input });
				if (live instanceof Error) throw live;
				return typeof live === "string" ? live : JSON.stringify(live);
			},
			initial,
		);
	}
	function checkReads(count) {
		assert.deepEqual(calls, Array(count).fill({ args: get, input: undefined }));
	}
	return { read, checkReads };
}

const pending = { phase: "pending" };
const invalidInput = { message: "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID" };
const invalidRead = { message: "PREVIEW_REGISTRY_BOOTSTRAP_READ_FAILED" };
const mismatch = { message: "PREVIEW_REGISTRY_BOOTSTRAP_READBACK_INVALID" };

test("p3 initial reads the exact node item twice without writing or returning material", () => {
	const { read, checkReads } = initialRead();
	const first = read(pending);
	assert.ok(first);
	assert(!JSON.stringify(first).includes(rendered.data[".dockerconfigjson"]));
	assert.equal(read({ phase: "final", first }), undefined);
	checkReads(2);
});

test("p3 initial rejects an ambiguous or invalid render before any request", () => {
	const { read, checkReads } = initialRead();
	const other = {
		...rendered,
		metadata: { ...rendered.metadata, name: "other" },
	};
	for (const docs of [
		[],
		[rendered, rendered],
		[rendered, other],
		[rendered, { ...other, type: "Opaque" }],
		[
			rendered,
			{
				kind: "Secret",
				metadata: { name: "other" },
				type: "Opaque",
				stringData: { alias: "{}" },
			},
		],
		[{ ...rendered, type: "Opaque" }],
		[{ ...rendered, data: { ...rendered.data, extra: "e30=" } }],
		[{ ...rendered, data: { ".dockerconfigjson": "invalid" } }],
		[{ ...rendered, stringData: {} }],
		[
			{
				...rendered,
				metadata: {
					...rendered.metadata,
					annotations: { "meta.helm.sh/release-name": "other" },
				},
			},
		],
	])
		assert.throws(() => read(pending, current, docs), invalidInput);
	assert.throws(() => read(pending, current, [rendered], target), invalidInput);
	assert.throws(() => read({ phase: "final" }), invalidInput);
	assert.throws(() => read({ phase: "other" }), invalidInput);
	checkReads(0);
});

for (const [name, response, error] of [
	["missing", "", invalidRead],
	["malformed", "private-marker", invalidRead],
	[
		"duplicate data",
		JSON.stringify(current).replace('"data":', '"data":{},"data":'),
		invalidRead,
	],
	[
		"unknown",
		Object.assign(Error("private-marker"), { stderr: "private-marker" }),
		invalidRead,
	],
	["wrong kind", { ...current, kind: "ConfigMap" }, mismatch],
	["wrong API", { ...current, apiVersion: "v2" }, mismatch],
	["wrong type", { ...current, type: "Opaque" }, mismatch],
	[
		"wrong contents",
		{ ...current, data: { ".dockerconfigjson": "e30K" } },
		mismatch,
	],
	[
		"extra contents",
		{ ...current, data: { ...current.data, extra: "e30=" } },
		mismatch,
	],
	["shadow contents", { ...current, stringData: {} }, mismatch],
	...[
		["other name", { name: "other" }],
		["other namespace", { namespace: target.namespace }],
		["missing UID", { uid: undefined }],
		["malformed UID", { uid: "invalid" }],
		["missing RV", { resourceVersion: "" }],
		["invalid RV", { resourceVersion: 32 }],
		["deleting", { deletionTimestamp: "2026-12-24T00:00:00Z" }],
		["owned by a controller", { ownerReferences: [{ name: "other" }] }],
		[
			"foreign manager",
			{ labels: { "app.kubernetes.io/managed-by": "other" } },
		],
		[
			"foreign release",
			{
				annotations: {
					...current.metadata.annotations,
					"meta.helm.sh/release-name": "other",
				},
			},
		],
		[
			"foreign namespace",
			{
				annotations: {
					...current.metadata.annotations,
					"meta.helm.sh/release-namespace": target.namespace,
				},
			},
		],
		[
			"missing retention",
			{
				annotations: {
					...current.metadata.annotations,
					"helm.sh/resource-policy": undefined,
				},
			},
		],
	].map(([name, metadata]) => [
		name,
		{ ...current, metadata: { ...current.metadata, ...metadata } },
		mismatch,
	]),
]) {
	test(`p3 initial stops on ${name} at either read without repair or diagnostics`, () => {
		for (const phase of ["pending", "final"]) {
			const { read, checkReads } = initialRead();
			const request =
				phase === "final" ? { phase, first: read(pending) } : pending;
			assert.throws(
				() => read(request, response),
				(failure) => {
					assert.equal(failure.message, error.message);
					assert(!failure.stack.includes("private-marker"));
					assert.equal(failure.stderr, undefined);
					assert.equal(failure.cause, undefined);
					return true;
				},
			);
			checkReads(phase === "pending" ? 1 : 2);
		}
	});
}

test("p3 final rejects replacement, a new revision or matching changes to both render and live data", () => {
	for (const [metadata, data] of [
		[{ uid: "22222222-2222-4222-8222-222222222222" }, rendered.data],
		[{ resourceVersion: "33" }, rendered.data],
		[{}, { ".dockerconfigjson": "e30K" }],
	]) {
		const { read, checkReads } = initialRead();
		const first = read(pending);
		const live = {
			...current,
			metadata: { ...current.metadata, ...metadata },
			data,
		};
		assert.throws(
			() => read({ phase: "final", first }, live, [{ ...rendered, data }]),
			mismatch,
		);
		checkReads(2);
	}
});

test("p3 initial selects the unique node and separate application from the sealed ordinary package", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-pull-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const slot = { id: "p3", laneRoot: root };
	const write = (file, bytes) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, bytes, { mode: 0o600 });
	};
	const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
	const namespaceUid = "11111111-2222-4333-8444-555555555555";
	const installationId = "22222222-2222-4333-8444-555555555555";
	const item = "material/node.json";
	const separate = "material/app.json";
	const app = { name: "application", key: "app.json" };
	const lane = {
		environment: slot.id,
		namespace: p3.namespace,
		release: p3.release,
		cluster: { kubeSystemUid: "33333333-2222-4333-8444-555555555555" },
		images: { pullSecret: p3.name },
		standardTemplateRegistry: { credentialsSecretRef: app },
	};
	const identity = {
		schemaVersion: 1,
		namespace: p3.namespace,
		installationId,
		namespaceUid,
	};
	const spec = {
		...identity,
		slot: slot.id,
		version: "44444444-2222-4333-8444-555555555555",
		files: { [item]: "json", [separate]: "json" },
	};
	const manifest = {
		items: {
			[p3.name]: { type, keys: { ".dockerconfigjson": item } },
			[app.name]: { keys: { [app.key]: separate } },
		},
	};
	const application = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: { name: app.name },
		data: { [app.key]: b64({ synthetic: "application" }) },
	};
	const packageFor = (mapping, materials, selected) => ({
		...identity,
		slot: slot.id,
		sourceSha: "a".repeat(40),
		version: "55555555-2222-4333-8444-555555555555",
		files: {
			"values-p3.yaml": b64({}),
			"values-generic-chart-p3.yaml": b64({}),
			"environments/p3/lane.json": b64(selected),
			"environments/p3/deploy-materials.json": b64(materials),
			".secrets/p3/secrets.json": b64(mapping),
			".secrets/p3/material/installation.json": b64({
				...identity,
				environment: "p3",
			}),
		},
	});
	function select({
		mapping = manifest,
		materials = spec,
		selected = lane,
		docs = [rendered, application],
		override = {},
		change,
	} = {}) {
		const value = packageFor(mapping, materials, selected);
		for (const [file, encoded] of Object.entries(value.files))
			write(file, Buffer.from(encoded, "base64"));
		write(previewConfigurationArchivePath, configurationArchiveBytes(value));
		write(
			`.secrets/p3/${item}`,
			Buffer.from(rendered.data[".dockerconfigjson"], "base64"),
		);
		write(
			`.secrets/p3/${separate}`,
			Buffer.from(application.data[app.key], "base64"),
		);
		change?.();
		return verifyInitialRegistrySelection(slot, docs, {
			name: p3.name,
			namespaceUid,
			configurationSha256:
				previewConfigurationPackageBinding(value).packageSha256,
			...override,
		});
	}
	assert.equal(await select(), undefined);
	const ref = { name: p3.name };
	const pod = {
		kind: "Pod",
		spec: { imagePullSecrets: [ref], containers: [{}] },
	};
	assert.equal(await select({ docs: [rendered, application, pod] }), undefined);
	for (const consumer of [
		{
			kind: "ServiceAccount",
			metadata: { name: "default" },
			imagePullSecrets: [ref],
		},
		{ kind: "ServiceAccount", secrets: [ref] },
		{ kind: "Pod", spec: { containers: [{ envFrom: [{ secretRef: ref }] }] } },
		{
			kind: "Deployment",
			spec: {
				template: { spec: { volumes: [{ secret: { secretName: p3.name } }] } },
			},
		},
		{
			kind: "Job",
			spec: {
				template: {
					spec: { volumes: [{ projected: { sources: [{ secret: ref }] } }] },
				},
			},
		},
		{
			kind: "CronJob",
			spec: {
				jobTemplate: {
					spec: {
						template: {
							spec: {
								initContainers: [
									{ env: [{ valueFrom: { secretKeyRef: ref } }] },
								],
							},
						},
					},
				},
			},
		},
	]) {
		await assert.rejects(select({ docs: [rendered, application, consumer] }), {
			message: "PREVIEW_INITIAL_REGISTRY_INVALID",
		});
	}
	// bindInstallation preserves the approved fields, rewriting only the
	// serialization when the ordinary package already pins the business UID.
	const marker = ".secrets/p3/material/installation.json";
	const installed = { ...identity, environment: "p3" };
	assert.equal(
		await select({
			change: () => write(marker, `${JSON.stringify(installed, null, 2)}\n`),
		}),
		undefined,
	);
	const alias = (path) => ({
		items: { ...manifest.items, extra: { keys: { shared: path } } },
	});
	const mounted = "config/api/wecom-userid-app.json";
	for (const change of [
		{ override: { name: "other" } },
		{ override: { namespaceUid: installationId } },
		{ override: { configurationSha256: "0".repeat(64) } },
		{ materials: { ...spec, namespaceUid: undefined } },
		{
			change: () =>
				write(
					marker,
					JSON.stringify({ ...installed, namespaceUid: installationId }),
				),
		},
		{
			change: () =>
				write(marker, JSON.stringify({ ...installed, unexpected: true })),
		},
		{
			change: () =>
				write(
					marker,
					`{"schemaVersion":2,${JSON.stringify(installed).slice(1)}`,
				),
		},
		{ materials: { ...spec, installationId: namespaceUid } },
		{ materials: { ...spec, files: { [item]: "json" } } },
		{ selected: { ...lane, images: { pullSecret: app.name } } },
		{ mapping: alias(item) },
		{ mapping: alias(separate) },
		{
			mapping: {
				items: {
					...manifest.items,
					[p3.name]: { type, keys: { ".dockerconfigjson": mounted } },
				},
			},
			materials: { ...spec, files: { [mounted]: "json", [separate]: "json" } },
			change: () => write(`.secrets/p3/${mounted}`, "{}"),
		},
		{
			mapping: {
				items: { ...manifest.items, extra: { type, keys: { x: separate } } },
			},
		},
		{ docs: [rendered] },
		{
			docs: [
				{ ...rendered, data: { ...rendered.data, extra: "e30=" } },
				application,
			],
		},
		{
			docs: [
				rendered,
				{ ...application, data: { ...application.data, alias: "e30=" } },
			],
		},
		{ docs: [rendered, { ...application, data: { [app.key]: "e30=" } }] },
		{
			docs: [rendered, { ...application, data: { [app.key]: "e30=" } }],
			change: () => write(`.secrets/p3/${separate}`, "{}"),
		},
		{ change: () => write(`.secrets/p3/${item}`, "private-marker") },
		{ change: () => write(".secrets/p3/secrets.json", "{}") },
	])
		await assert.rejects(select(change), {
			message: "PREVIEW_INITIAL_REGISTRY_INVALID",
		});
});
