import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { previewChartDocuments } from "../deploy/ack/preview-chart.ts";
import {
	configurationArchiveBytes,
	initialRegistryOperation,
	parsePreviewConfigurationPackage,
	previewConfigurationArchivePath,
	previewConfigurationPackageBinding,
} from "../deploy/ack/preview-configuration-package.ts";
import { projectPreviewDeployMaterials } from "../deploy/ack/preview-deploy-materials.ts";
import {
	initialEvidenceFile,
	initialInputsSha256,
	initialProbeSource,
} from "../deploy/ack/preview-initial-evidence.ts";
import { readReviewedP3Scope } from "../deploy/ack/preview-p3-scope.ts";
import {
	assertP3InstallInputs,
	p3Application,
} from "../deploy/ack/preview-p3-sequence.ts";
import {
	bootstrapPreviewRegistryPull,
	verifyInitialRegistryDraft,
	verifyInitialRegistrySelection,
	verifyRenderedPreviewRegistry,
} from "../deploy/ack/preview-registry-bootstrap.ts";
import {
	parseSessionAdmissionPlan,
	sessionAdmissionResources,
} from "../deploy/ack/preview-session-admission.ts";
import {
	initialRegistryComparison,
	retainInitialRegistryCreation,
	suppliedInitialRegistry,
} from "../deploy/ack/registry-bootstrap.ts";
import { networkPolicySpecSha256V1 } from "../packages/platform-core/src/workload-network-policy.ts";
import { approvedBytes } from "./support/p3-preview-release.mjs";
import { reviewedP3Fixture } from "./support/p3-reviewed-scope.mjs";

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

const installation = {
	clusterUid: "33333333-2222-4333-8444-555555555555",
	namespaceUid: "11111111-2222-4333-8444-555555555555",
	installationId: "22222222-2222-4333-8444-555555555555",
};
const creation = {
	...installation,
	name: p3.name,
	version: "44444444-2222-4333-8444-555555555555",
	operation: "isolated-original",
};
const writer = {
	runId: "505",
	attempt: "1",
	installationSha256: networkPolicySpecSha256V1({
		...installation,
		sourceCommit: p3Application,
		namespace: p3.namespace,
	}),
};

function installer(retainOriginal = retainInitialRegistryCreation) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "node-origin-")));
	after(() => rmSync(dir, { recursive: true, force: true }));
	let responses = 0;
	const retain = (
		receive = () => JSON.stringify(current),
		doc = rendered,
		binding = creation,
	) =>
		retainOriginal(dir, binding, [doc], () => {
			responses++;
			return receive();
		});
	return { dir, retain, responses: () => responses };
}

function initialRead(
	source = { retainInitialRegistryCreation, initialRegistryComparison },
) {
	const calls = [];
	let materials;
	function read(
		initial,
		live = current,
		documents = [rendered],
		selected = p3,
	) {
		if (!materials) {
			const declaration =
				documents[0]?.immutable === true ? { immutable: true } : {};
			const held = installer(source.retainInitialRegistryCreation).retain(
				() => JSON.stringify({ ...current, ...declaration }),
				{ ...rendered, ...declaration },
			);
			materials = Object.assign(
				() => assert.fail("unexpected material reread"),
				{
					initialRegistry: source.initialRegistryComparison(
						held,
						creation,
						Buffer.from("{}"),
						writer,
					),
				},
			);
		}
		return bootstrapPreviewRegistryPull(
			selected,
			documents,
			(args, input) => {
				calls.push({ args, input });
				if (live instanceof Error) throw live;
				return typeof live === "string" ? live : JSON.stringify(live);
			},
			{ ...writer, materials, ...initial },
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

for (const phase of ["pending", "final"]) {
	test(`p3 pull immutability must match the render at ${phase}`, () => {
		for (const [desired, observed] of [
			[rendered, true],
			[{ ...rendered, immutable: true }, false],
			[rendered, null],
			[rendered, "private-marker"],
			[rendered, 0],
		]) {
			const { read, checkReads } = initialRead();
			const matching = { ...current, immutable: desired.immutable ?? false };
			const request =
				phase === "pending"
					? pending
					: { phase, first: read(pending, matching, [desired]) };
			let failure;
			try {
				read(request, { ...current, immutable: observed }, [desired]);
			} catch (error) {
				failure = error;
			}
			checkReads(phase === "pending" ? 1 : 2);
			assert.equal(failure?.message, mismatch.message);
			assert(!failure.stack.includes("private-marker"));
			assert.equal(failure.cause, undefined);
		}
	});
}

test("p3 pull immutability rejects an invalid declaration before reading", () => {
	const { read, checkReads } = initialRead();
	for (const immutable of [null, "false", 0]) {
		assert.throws(
			() => read(pending, current, [{ ...rendered, immutable }]),
			invalidInput,
		);
	}
	checkReads(0);
});

test("p3 pull immutability cannot change in both the render and response", () => {
	const { read, checkReads } = initialRead();
	const first = read(pending, { ...current, immutable: false });
	assert.throws(
		() =>
			read({ phase: "final", first }, { ...current, immutable: true }, [
				{ ...rendered, immutable: true },
			]),
		mismatch,
	);
	checkReads(2);
});

test("p3 pull immutability treats only omission as false and accepts matching booleans", () => {
	for (const [declaration, response] of [
		[{ immutable: false }, {}],
		[{}, { immutable: false }],
		[{ immutable: true }, { immutable: true }],
	]) {
		const { read, checkReads } = initialRead();
		const first = read(pending, { ...current, ...response }, [
			{ ...rendered, ...declaration },
		]);
		assert.equal(
			read({ phase: "final", first }, { ...current, ...declaration }, [
				{ ...rendered, ...response },
			]),
			undefined,
		);
		checkReads(2);
	}
});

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
		checkReads(data === rendered.data ? 2 : 1);
	}
});

function initialRegistryFixture(t, name = p3.name) {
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
		images: { pullSecret: name },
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
			[name]: { type, keys: { ".dockerconfigjson": item } },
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
			"values-p3.yaml": b64({ images: { pullSecrets: [name] } }),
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
	const node = { ...rendered, metadata: { ...rendered.metadata, name } };
	const ref = { name };
	const pod = {
		kind: "Pod",
		spec: { imagePullSecrets: [ref], containers: [{ image: "fixture" }] },
	};
	function select({
		mapping = manifest,
		materials = spec,
		selected = lane,
		docs = [node, application],
		consumers = [pod],
		check = verifyInitialRegistrySelection,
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
		return check(slot, [...docs, ...consumers], {
			name,
			namespaceUid,
			configurationSha256:
				previewConfigurationPackageBinding(value).packageSha256,
			...override,
		});
	}
	return {
		slot,
		select,
		write,
		pod,
		identity,
		lane,
		spec,
		manifest,
		application,
		packageFor,
	};
}

// The projection and both reads run independently of the installer. No
// business Secret bytes or receipts occur in the configuration package.
async function originProjection(t, origin, node = rendered) {
	const f = initialRegistryFixture(t);
	const { slot, spec, lane, application, manifest, packageFor, write } = f;
	const pkg = packageFor(manifest, spec, lane);
	for (const [path, bytes] of Object.entries(pkg.files))
		write(path, Buffer.from(bytes, "base64"));
	write(previewConfigurationArchivePath, configurationArchiveBytes(pkg));
	write(
		"event.json",
		JSON.stringify({ inputs: { command: "deploy", slot: slot.id } }),
	);
	const { files, ...identity } = spec;
	const clusterUid = lane.cluster.kubeSystemUid;
	const keys = Object.entries(manifest.items).map(([name, item]) => {
		const [[key, path]] = Object.entries(item.keys);
		return JSON.stringify([name, key, path]);
	});
	const configSha256 = createHash("sha256")
		.update(
			JSON.stringify({
				files: Object.entries(files).sort(),
				keys: keys.sort(),
			}),
		)
		.digest("hex");
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const control = "agent-infra-preview-control";
	const name = "p3-deploy-material-source";
	const source = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace: control,
			uid: "source-uid",
			resourceVersion: "28",
			annotations: {
				"agent-infra.agora.io/preview-deploy-material-source": "p3",
			},
		},
		data: {
			"binding.json": encode({ ...identity, clusterUid, configSha256 }),
			"material.json": encode({
				"material/node.json": node.data[".dockerconfigjson"],
				"material/app.json": application.data["app.json"],
			}),
		},
	};
	const repository = "AgoraIO-Extensions/agent-infra";
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_PATH: join(slot.laneRoot, "event.json"),
		GITHUB_RUN_ID: "505",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_PRIVATE_SHA: pkg.sourceSha,
	};
	const calls = [];
	const materials = await projectPreviewDeployMaterials(
		slot,
		env,
		(args, input) => {
			calls.push([args, input]);
			if (args[1] === "namespace")
				return args[2] === "kube-system" ? clusterUid : spec.namespaceUid;
			return JSON.stringify(source);
		},
		origin,
	);
	const read = (initial, live = current, secret = node) =>
		bootstrapPreviewRegistryPull(
			p3,
			[secret, application, f.pod],
			(args, input) => {
				calls.push([args, input]);
				return JSON.stringify(live);
			},
			{ materials, ...writer, ...initial },
		);
	function counts(n) {
		const uid = (ns) => [
			"get",
			"namespace",
			ns,
			"-o",
			"jsonpath={.metadata.uid}",
		];
		const material = ["get", "secret", name, "-n", control, "-o", "json"];
		assert.deepEqual(
			calls,
			[
				uid("kube-system"),
				uid(p3.namespace),
				material,
				material,
				...Array(n).fill(get),
			].map((args) => [args, undefined]),
		);
	}
	async function select(secret) {
		return verifyInitialRegistrySelection(slot, [secret, application, f.pod], {
			name: p3.name,
			namespaceUid: spec.namespaceUid,
			configurationSha256:
				previewConfigurationPackageBinding(pkg).packageSha256,
		});
	}
	return { read, select, counts, write };
}

test("p3 origin absence stops an otherwise matching projection before the first business GET", async (t) => {
	const f = await originProjection(t);
	await f.select(rendered);
	assert.throws(() => f.read(pending), invalidInput);
	f.counts(0);
});

test("p3 origin projection cannot follow a different node after supply", async (t) => {
	const f = await originProjection(t, installer().retain());
	const data = {
		".dockerconfigjson": Buffer.from('{"changed":true}').toString("base64"),
	};
	const changed = { ...rendered, data };
	f.write(
		".secrets/p3/material/node.json",
		Buffer.from(data[".dockerconfigjson"], "base64"),
	);
	await f.select(changed);
	const live = { ...current, data };
	assert.throws(() => f.read(pending, live, changed), mismatch);
	f.counts(0);
});

test("p3 origin retains one native answer and compares both reads without returning a receipt", async (t) => {
	const issuer = installer();
	const held = issuer.retain();
	assert.equal(JSON.stringify(held), "{}");
	assert.deepEqual(readdirSync(issuer.dir).sort(), [
		"initial-registry.created",
		"initial-registry.started",
	]);
	const path = join(issuer.dir, "initial-registry.created");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	const saved = JSON.parse(readFileSync(path, "utf8"));
	for (const [key, value] of Object.entries(creation))
		assert.equal(saved[key], value);
	assert.equal(saved.uid, current.metadata.uid);
	assert.equal(saved.resourceVersion, current.metadata.resourceVersion);
	assert(!JSON.stringify(saved).includes(current.data[".dockerconfigjson"]));
	assert.throws(() => issuer.retain(), {
		message: "REGISTRY_BOOTSTRAP_CREATION_UNKNOWN",
	});
	assert.equal(issuer.responses(), 1);
	const f = await originProjection(t, held);
	await f.select(rendered);
	const first = f.read(pending);
	assert.equal(JSON.stringify(first), "{}");
	f.counts(1);
	assert.equal(f.read({ phase: "final", first }), undefined);
	assert.throws(() => f.read({ phase: "final", first }), invalidInput);
	f.counts(2);
});

for (const phase of ["pending", "final"]) {
	test(`p3 origin rejects a different native revision at ${phase}`, async (t) => {
		const issuer = installer();
		const f = await originProjection(t, issuer.retain());
		const request =
			phase === "pending" ? pending : { phase, first: f.read(pending) };
		const change =
			phase === "pending"
				? { uid: "66666666-2222-4333-8444-555555555555" }
				: { resourceVersion: "changed" };
		const revised = {
			...current,
			metadata: { ...current.metadata, ...change },
		};
		assert.throws(() => f.read(request, revised), mismatch);
		assert.throws(() => f.read(request), invalidInput);
		assert.equal(issuer.responses(), 1);
		f.counts(phase === "pending" ? 1 : 2);
	});
}

test("p3 origin rejects a late projection swap before a second GET", async (t) => {
	const f = await originProjection(t, installer().retain());
	await f.select(rendered);
	const first = f.read(pending);
	const data = { ".dockerconfigjson": "e30K" };
	const changed = { ...rendered, data };
	f.write(".secrets/p3/material/node.json", Buffer.from("{}\n"));
	await f.select(changed);
	assert.throws(
		() => f.read({ phase: "final", first }, { ...current, data }, changed),
		mismatch,
	);
	f.counts(1);
});

test("p3 origin keeps a lost answer or interrupted publication unknown without redelivery", async (t) => {
	for (const fault of ["lost", "interrupted", "wrong-owner", "duplicate"]) {
		const issuer = installer();
		const receive = () => {
			if (fault === "lost") throw Error("private-marker");
			if (fault === "interrupted")
				mkdirSync(join(issuer.dir, "initial-registry.created"));
			const response = structuredClone(current);
			if (fault === "wrong-owner")
				response.metadata.annotations["meta.helm.sh/release-name"] =
					"private-marker";
			if (fault === "duplicate")
				return JSON.stringify(current).replace(
					'"resourceVersion":',
					'"resourceVersion":"private-marker","resourceVersion":',
				);
			return JSON.stringify(response);
		};
		for (const result of [receive, () => JSON.stringify(current)])
			assert.throws(
				() => issuer.retain(result),
				(error) => {
					assert.equal(error.message, "REGISTRY_BOOTSTRAP_CREATION_UNKNOWN");
					assert(!error.stack.includes("private-marker"));
					assert.equal(error.cause, undefined);
					return true;
				},
			);
		assert.equal(issuer.responses(), 1);
		assert(statSync(join(issuer.dir, "initial-registry.started")).isFile());
		const f = await originProjection(t, current);
		assert.throws(() => f.read(pending), invalidInput);
		f.counts(0);
	}
});

test("p3 origin requires original custody, same installation and protected run", async (t) => {
	const held = installer().retain();
	const f = await originProjection(t, held);
	for (const [key, value] of [
		["runId", "506"],
		["attempt", "2"],
		["installationSha256", "0".repeat(64)],
	])
		assert.throws(() => f.read({ ...pending, [key]: value }), invalidInput);
	f.counts(0);
	const other = installer().retain(undefined, rendered, {
		...creation,
		namespaceUid: creation.installationId,
	});
	for (const candidate of [other, held, structuredClone(held)]) {
		const swapped = await originProjection(t, candidate);
		assert.throws(() => swapped.read(pending), invalidInput);
		swapped.counts(0);
	}
});

test("p3 origin compares the installer and supply even when every later value agrees", async (t) => {
	const data = { ".dockerconfigjson": "e30K" };
	const changed = { ...rendered, data };
	const f = await originProjection(t, installer().retain(), changed);
	await f.select(changed);
	assert.throws(() => f.read(pending, { ...current, data }, changed), mismatch);
	f.counts(0);
});

test("p3 origin comparison crosses checkouts without a shared receipt table", async () => {
	const source = await import("../deploy/ack/registry-bootstrap.ts?installer");
	assert.notEqual(
		source.retainInitialRegistryCreation,
		retainInitialRegistryCreation,
	);
	const { read, checkReads } = initialRead(source);
	const first = read(pending);
	assert.throws(
		() => read({ phase: "final", first: structuredClone(first) }),
		invalidInput,
	);
	assert.equal(read({ phase: "final", first }), undefined);
	checkReads(2);
});

test("p3 initial selects the unique node and separate application from the sealed ordinary package", async (t) => {
	const { select, write, pod, identity, lane, spec, manifest, application } =
		initialRegistryFixture(t);
	const { namespaceUid, installationId } = identity;
	const app = lane.standardTemplateRegistry.credentialsSecretRef;
	const item = manifest.items[p3.name].keys[".dockerconfigjson"];
	const separate = manifest.items[app.name].keys[app.key];
	const [ref] = pod.spec.imagePullSecrets;
	assert.equal(await select(), undefined);
	for (const consumer of [
		{
			kind: "ServiceAccount",
			metadata: { name: "default" },
			imagePullSecrets: [ref],
		},
		{ kind: "ServiceAccount", secrets: [ref] },
		{
			kind: "Pod",
			spec: { ...pod.spec, containers: [{ envFrom: [{ secretRef: ref }] }] },
		},
		{
			kind: "Deployment",
			spec: {
				template: {
					spec: { ...pod.spec, volumes: [{ secret: { secretName: p3.name } }] },
				},
			},
		},
		{
			kind: "Job",
			spec: {
				template: {
					spec: {
						...pod.spec,
						volumes: [{ projected: { sources: [{ secret: ref }] } }],
					},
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
								...pod.spec,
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

const invalidSelection = { message: "PREVIEW_INITIAL_REGISTRY_INVALID" };
const qualified = `${p3.namespace}:${p3.name}`;

function probeDraft(t) {
	const name = "p3-draft-n";
	const { lane, spec, manifest, packageFor, select } = initialRegistryFixture(
		t,
		name,
	);
	const pullPrefix = "registry.example.test/sample/group/project";
	Object.assign(lane.images, {
		pullPrefix,
		releasePullPrefix: `${pullPrefix}/preview/p3`,
		retainedTemplateReleases: [],
	});
	lane.standardTemplateRegistry.repositories = [
		"sample/group/project/agent-runtime-fixture",
	];
	const draft = { lane, spec, items: manifest.items };
	const pack = ({ lane, spec, items }) =>
		parsePreviewConfigurationPackage(packageFor({ items }, spec, lane));
	const verify = (input) => {
		const value = pack(input);
		assertP3InstallInputs(value);
		const { pull } = initialProbeSource(value);
		assert.equal(pull.probePullSecret, input.lane.images.pullSecret);
		return verifyInitialRegistryDraft(value, pull.probePullSecret);
	};
	return { name, draft, pack, verify, select };
}

test("p3 render requires both declarations and file registrations before fixing the input digest", async (t) => {
	const { name, draft, pack, verify, select } = probeDraft(t);
	const complete = initialInputsSha256(pack(draft));
	const mapping = { items: { [name]: draft.items[name] } };
	const { spec } = structuredClone(draft);
	delete spec.files["material/app.json"];
	for (const missing of [mapping, { spec }, { ...mapping, spec }]) {
		const incomplete = { ...draft, ...missing };
		const value = pack(incomplete);
		assert.equal(initialProbeSource(value).pull.probePullSecret, name);
		assert.throws(() => verify(incomplete), invalidSelection);
		assert.notEqual(initialInputsSha256(value), complete);
	}
	await assert.rejects(select({ mapping, materials: spec }), invalidSelection);
});

test("p3 render fixes both mappings without payloads and excludes only the added evidence", async (t) => {
	const { draft, pack, verify, select } = probeDraft(t);
	draft.items.application.type = "Opaque";
	assert.equal(verify(draft), undefined);
	const value = pack(draft);
	for (const path of Object.keys(draft.spec.files))
		assert.ok(!Object.hasOwn(value.files, `.secrets/p3/${path}`));
	const digest = initialInputsSha256(value);
	value.files[initialEvidenceFile] = Buffer.from(
		"digest comparison only",
	).toString("base64");
	assert.equal(initialInputsSha256(value), digest);
	const changed = structuredClone(draft);
	changed.items.application.keys["app.json"] = "material/other.json";
	delete changed.spec.files["material/app.json"];
	changed.spec.files["material/other.json"] = "json";
	assert.equal(verify(changed), undefined);
	assert.notEqual(initialInputsSha256(pack(changed)), digest);
	assert.equal(await select(), undefined);
});

test("p3 render rejects an unusable application mapping even when the selected node is valid", (t) => {
	const { draft, verify } = probeDraft(t);
	const app = draft.lane.standardTemplateRegistry.credentialsSecretRef;
	const file = draft.items[app.name].keys[app.key];
	for (const change of [
		({ lane }) => {
			lane.standardTemplateRegistry.credentialsSecretRef.key = "other.json";
		},
		({ items }) => {
			items[app.name].type = "kubernetes.io/tls";
		},
		({ items }) => {
			items.extra = { keys: { duplicate: file } };
		},
		({ spec }) => {
			spec.files[file] = "pem";
		},
	]) {
		const copy = structuredClone(draft);
		change(copy);
		assert.throws(() => verify(copy), invalidSelection);
	}
});

test("p3 probe draft rejects an ambiguous or absent node even when the probe name matches the lane", (t) => {
	const { name, draft, verify } = probeDraft(t);
	const file = draft.items[name].keys[".dockerconfigjson"];
	for (const change of [
		({ lane }) => {
			lane.images.pullSecret = "application";
		},
		({ items }) => {
			items.application.keys["shadow.json"] = file;
		},
		({ items }) => {
			delete items[name];
		},
		({ spec }) => {
			delete spec.files[file];
		},
		({ lane }) => {
			lane.standardTemplateRegistry.credentialsSecretRef.name = name;
		},
		({ items }) => {
			items[name].keep = false;
		},
		({ items }) => {
			items.extra = {
				type,
				keys: { ".dockerconfigjson": "material/other.json" },
			};
		},
		({ spec }) => {
			spec.namespaceUid = spec.installationId;
		},
	]) {
		const copy = structuredClone(draft);
		change(copy);
		assert.throws(() => verify(copy), invalidSelection);
	}
});

function renderConsumers(application, ...overrides) {
	const values = {
		images: { pullSecrets: [p3.name] },
		postgres: { enabled: true },
		migrations: { enabled: true },
		smokeTest: { enabled: true },
		files: { enabled: true },
		skillHub: { objectStorage: { enabled: true } },
		chartSecrets: {
			enabled: true,
			items: {
				[p3.name]: { type, data: rendered.data },
				[application.metadata.name]: { data: application.data },
			},
		},
		imageCaches: {
			enabled: true,
			pullSecret: p3.name,
			images: [
				"registry.example/project/preview/p3/platform-worker@sha256:" +
					"a".repeat(64),
			],
		},
	};
	const args = ["template", p3.release, "deploy/ack/chart", "-n", p3.namespace];
	const manifest = execFileSync("helm", [...args, "-f", "-", ...overrides], {
		encoding: "utf8",
		input: JSON.stringify(values),
		env: { PATH: process.env.PATH, KUBECONFIG: "/dev/null" },
	});
	return previewChartDocuments(manifest, p3.namespace);
}

test("p3 merged pull selection checks each chart workload, hook and cache independently", async (t) => {
	const { select, application } = initialRegistryFixture(t);
	const verify = (docs) => select({ docs, consumers: [] });
	const database = ["postgres", "minio", "minio-bucket"];
	const full = [
		...database,
		"api",
		"directory",
		"web",
		"worker",
		"platform-migration",
		"directory-migration",
		"smoke",
		"cache",
	];
	for (const [expected, opts] of [
		[
			full,
			[
				"--set-json",
				'automaticTemplatePublication={"enabled":false}',
				"--set-json",
				"publicationAdminIngress=null",
			],
		],
		[full, []],
		[database, ["--set", "bootstrap.databaseOnly=true"]],
	]) {
		const docs = renderConsumers(application, ...opts);
		await verify(docs);
		const checked = [];
		for (const resource of docs) {
			const spec = resource.spec?.template?.spec ?? resource.spec;
			if (!spec?.imagePullSecrets) continue;
			checked.push(
				resource.kind === "ImageCache"
					? "cache"
					: resource.metadata.name.slice("agent-infra-".length),
			);
			const original = spec.imagePullSecrets;
			delete spec.imagePullSecrets;
			await assert.rejects(
				verify(docs),
				invalidSelection,
				resource.metadata.name,
			);
			spec.imagePullSecrets = original;
		}
		assert.deepEqual(checked.sort(), [...expected].sort());
	}
	// A later Helm layer can override the Pod helper without changing caches.
	const changed = renderConsumers(
		application,
		"--set-json",
		'images.pullSecrets=["another"]',
	);
	assert.deepEqual(
		changed.find((doc) => doc.kind === "ImageCache").spec.imagePullSecrets,
		[qualified],
	);
	let calls = 0;
	await assert.rejects(
		select({
			docs: changed,
			consumers: [],
			check: (slot, documents, initial) =>
				verifyRenderedPreviewRegistry(
					slot,
					{},
					{ documents },
					() => calls++,
					initial,
				),
		}),
		invalidSelection,
	);
	assert.equal(calls, 0);
});

test("p3 merged pull selection refuses matching loss of Helm retention before any node request", async (t) => {
	const { select, application, manifest } = initialRegistryFixture(t);
	const mapping = structuredClone(manifest);
	mapping.items[p3.name].keep = false;
	const docs = renderConsumers(
		application,
		"--set",
		`chartSecrets.items.${p3.name}.keep=false`,
	);
	const node = docs.find(
		(doc) => doc.kind === "Secret" && doc.metadata.name === p3.name,
	);
	assert.equal(
		node.metadata.annotations?.["helm.sh/resource-policy"],
		undefined,
	);
	const live = structuredClone(current);
	live.metadata.labels = node.metadata.labels;
	delete live.metadata.annotations["helm.sh/resource-policy"];
	const { read, checkReads } = initialRead();
	assert.throws(() => read(pending, live, docs), invalidInput);
	checkReads(0);
	await assert.rejects(
		select({ docs, consumers: [], mapping }),
		invalidSelection,
	);
	await assert.rejects(select({ mapping }), invalidSelection);
});

test("p3 merged pull selection refuses an empty consumer set, aliases and extra references", async (t) => {
	const { select, pod, application } = initialRegistryFixture(t);
	const app = application.metadata.name;
	const [ref] = pod.spec.imagePullSecrets;
	const cache = {
		kind: "ImageCache",
		spec: { images: ["fixture"], imagePullSecrets: [qualified] },
	};
	const cron = (spec) => ({
		kind: "CronJob",
		spec: { jobTemplate: { spec: { template: { spec } } } },
	});
	const verify = (...consumers) => select({ consumers });
	await verify(pod, cache, cron(pod.spec));
	for (const consumers of [
		[],
		[cache],
		[pod, { kind: "Job", spec: {} }],
		[pod, { ...pod, spec: { ...pod.spec, containers: [] } }],
		[pod, { ...cache, spec: { ...cache.spec, images: [] } }],
	])
		await assert.rejects(verify(...consumers), invalidSelection);
	for (const refs of [
		undefined,
		null,
		[],
		[p3.name],
		[{ name: app }],
		[{ name: "other" }],
		[ref, ref],
		[ref, { name: "other" }],
		[{ ...ref, extra: true }],
	]) {
		const altered = { ...pod.spec, imagePullSecrets: refs };
		await assert.rejects(verify(pod, cache, cron(altered)), invalidSelection);
	}
	for (const refs of [
		undefined,
		[],
		[ref],
		[p3.name],
		[`other:${p3.name}`],
		[`${p3.namespace}:${app}`],
		[qualified, qualified],
		[qualified, "other:pull"],
	]) {
		const spec = { ...cache.spec, imagePullSecrets: refs };
		await assert.rejects(
			verify(pod, cache, { ...cache, spec }),
			invalidSelection,
		);
	}
});

test("p3 merged pull selection also has to be usable by the Worker", async (t) => {
	const renamed = (name) => initialRegistryFixture(t, name).select();
	await renamed("x");
	await renamed("n".repeat(253));
	for (const name of ["registry.reader", "node-", "n".repeat(254)])
		await assert.rejects(renamed(name), invalidSelection);
});

// Separate Node processes share only the synthetic apiserver. Nothing from
// the installer's JS heap or private directory is imported by the writer.
async function registryProcess() {
	const { default: fs } = await import("node:fs");
	const { default: child } = await import("node:child_process");
	const { default: Module, syncBuiltinESMExports } = await import(
		"node:module"
	);
	const { join } = await import("node:path");
	const { default: assert } = await import("node:assert/strict");
	const { pathToFileURL } = await import("node:url");
	const fromRoot = (name) => pathToFileURL(join(process.cwd(), name)).href;
	const { mockMeasurementCheckout, reviewedP3Fixture } = await import(
		fromRoot("tests/support/p3-reviewed-scope.mjs")
	);
	const request = JSON.parse(fs.readFileSync(0, "utf8"));
	const { root, phase, fault, settings, draft, originals } = request;
	let input = request.input;
	const f = reviewedP3Fixture(settings);
	Date.now = () => f.now;
	const read = fs.readFileSync;
	const get = (name) => JSON.parse(read(join(root, name), "utf8"));
	const put = (name, value, flag = "w") =>
		fs.writeFileSync(join(root, name), JSON.stringify(value), {
			mode: 0o600,
			flag,
		});
	const config = "p3-input-source";
	const material = "p3-deploy-material-source";
	const published = "p3-deploy-input";
	const node = "registry-pull";
	const calls = [];
	const control = "agent-infra-preview-control";
	const project = "agent-infra-preview-p3";
	const { createHash } = await import("node:crypto");
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const syntheticLoss = () => {
		throw new Error("private-origin-error");
	};
	const installer = phase === "acquire";
	const installerReader =
		installer && (await import(fromRoot("deploy/ack/preview-p3-scope.ts")));
	const supply = phase === "supply";
	const writer = phase === "writer";
	const publisher = phase === "publish" || phase === "precheck";
	let rival;
	// Another process sees the same unreserved configuration and supplier.
	const compete = () => {
		rival = JSON.parse(
			execute(process.execPath, process.execArgv, {
				input: JSON.stringify({ ...request, fault: undefined }),
				stdio: "pipe",
			}),
		);
	};
	let requested;
	let disconnect;
	let lateConnect;
	let history;
	if (writer || publisher) {
		const { historyFixture } = await import(
			"./tests/support/p3-executor-history.mjs"
		);
		history = historyFixture(root, f, {
			standalone: true,
			role: fs.existsSync(join(root, "history")) ? "reader" : "writer",
		});
		const from = Module.createRequire;
		Module.createRequire = (url) =>
			url.endsWith("/preview-p3-scope.ts")
				? (name) => {
						assert.equal(name, "./preview-p3-history.ts");
						return {
							supplyApplyHistory: (sha, head) => {
								assert.equal(sha, f.executorSha);
								assert.equal(head, f.reviewedHead);
							},
						};
					}
				: from(url);
	}
	mockMeasurementCheckout();
	fs.readFileSync = (file, ...args) =>
		file?.href?.endsWith("/.github/p3-remaining-6045.json")
			? f.bytes
			: read(file, ...args);
	const execute = child.execFileSync;
	if (fault === "interrupted-journal") {
		const save = fs.writeFileSync;
		fs.writeFileSync = (path, ...args) => {
			if (path.endsWith("initial-registry.created")) syntheticLoss();
			return save(path, ...args);
		};
	}
	child.execFileSync = (file, args, options) => {
		// Only the independent local publisher process is synthetic here.
		// Retain the installer's eight source reads and original intake trace.
		if (
			installer &&
			file === process.execPath &&
			args[0] === join(process.cwd(), "scripts/dev-agents/p3-release.mjs")
		) {
			assert.deepEqual(args.slice(2), ["acquire", f.executorSha]);
			const stamp = "8".repeat(64);
			if (args[1] === "probe-current") return JSON.stringify(stamp);
			assert.equal(args[1], "probe-review");
			const scope = installerReader.readReviewedP3Scope(
				f.get,
				f.executorSha,
				"acquire",
				f.now,
			);
			assert.deepEqual(f.get("branches/main"), {
				name: "main",
				protected: true,
				commit: { sha: f.executorSha },
			});
			return JSON.stringify({
				scope,
				taskDeadline: scope.deadline,
				stamp,
				remaining: 4991,
			});
		}
		if (file === "/usr/bin/curl") {
			const json = JSON.stringify(f.get(args.at(-1).split("agent-infra/")[1]));
			return (
				json + (args.at(-2) === "\n%{http_code}" ? "\n200" : "\n200 core 60 59")
			);
		}
		if (request.cli && file === "kubectl") {
			assert.deepEqual(args.slice(0, 3), [
				"--kubeconfig",
				join(
					root,
					installer ? ".local/state/agent-infra/ack/p3.config" : "client",
				),
				"--request-timeout=20s",
			]);
			return kube(args.slice(3), options.input);
		}
		if (file === "kubectl") {
			assert(publisher || writer);
			assert.equal(args[4], control);
			return Buffer.from(kube(args.slice(5)));
		}
		if (file === "git" && history) return history.run(args, options);
		if (["helm", "git", "tar"].includes(file))
			return execute(file, args, options);
		throw new Error("unexpected executable");
	};
	syncBuiltinESMExports();
	const kube = (args, data) => {
		const [verb, kind, name] = args;
		if (verb === "create" && kind === "--raw") {
			calls.push(["post", "SelfSubjectReview"]);
			if (lateConnect) assert.throws(lateConnect);
			assert(installer);
			assert.deepEqual(args, [
				"create",
				"--raw",
				"/apis/authentication.k8s.io/v1/selfsubjectreviews",
				"-f",
				"-",
			]);
			assert.deepEqual(JSON.parse(data), {
				apiVersion: "authentication.k8s.io/v1",
				kind: "SelfSubjectReview",
			});
			if (fault === "lost-review") syntheticLoss();
			if (fault === "expired-review") Date.now = () => f.record.expiresAt;
			if (fault === "missing-user")
				return JSON.stringify({
					apiVersion: "authentication.k8s.io/v1",
					kind: "SelfSubjectReview",
					status: {},
				});
			return JSON.stringify({
				apiVersion: "authentication.k8s.io/v1",
				kind: "SelfSubjectReview",
				status: {
					userInfo: {
						username:
							fault === "wrong-user"
								? "synthetic-other"
								: "synthetic-installer",
						groups: fault === "wrong-groups" ? ["alpha"] : ["beta", "alpha"],
					},
				},
			});
		}
		if (verb === "get") {
			calls.push([verb, name]);
			if (kind === "namespace") {
				if (name === "kube-system")
					return fault === "wrong-cluster"
						? settings.namespaceUid
						: settings.clusterUid;
				if (!installer) return settings.namespaceUid;
				const key = "agent-infra.agora.io/";
				const prefix = key + "p3-";
				return JSON.stringify({
					apiVersion: "v1",
					kind: "Namespace",
					metadata: {
						name: project,
						uid:
							fault === "wrong-namespace"
								? settings.clusterUid
								: settings.namespaceUid,
						labels: {
							[key + "bootstrap-id"]: settings.installationId,
							[key + "preview-status"]: "initializing",
						},
						annotations: {
							[prefix + "created-attempt"]: "51381248649/1",
							[prefix + "prepared-source"]: f.record.sourceSha,
							[prefix + "created-branch-sha256"]: hash("main"),
							[prefix + "previous-uid"]: "",
						},
						finalizers: [prefix + "bootstrap"],
					},
				});
			}
			if (kind === "role" || kind === "rolebinding") {
				assert(supply);
				if (fault === "missing-reader") return "";
				const metadata = {
					name,
					namespace: control,
					annotations: {
						"agent-infra.agora.io/preview-deploy-material-source": "p3",
					},
				};
				const apiGroup = "rbac.authorization.k8s.io";
				const { previewDeploymentPrincipal } = principals;
				return JSON.stringify({
					apiVersion: apiGroup + "/v1",
					metadata,
					...(kind === "role"
						? {
								kind: "Role",
								rules: [
									{
										apiGroups: [""],
										resources: ["secrets"],
										resourceNames: [material],
										verbs: ["get"],
									},
								],
							}
						: {
								kind: "RoleBinding",
								roleRef: { apiGroup, kind: "Role", name },
								subjects: [
									{ apiGroup, kind: "User", name: previewDeploymentPrincipal },
								],
							}),
				});
			}
			assert.equal(kind, "secret");
			const allowed = writer
				? [published, material, node]
				: publisher
					? [config, published]
					: supply
						? [material, config]
						: [config];
			assert(allowed.includes(name));
			if (name === node) {
				assert.deepEqual(args, [
					"get",
					"secret",
					node,
					"-n",
					project,
					"-o",
					"json",
				]);
				const live = get(node);
				const count = calls.filter(([, key]) => key === node).length;
				if (fault === "lost-read") syntheticLoss();
				if (fault === "before" || (fault === "between" && count === 2))
					live.metadata.uid = settings.clusterUid;
				if (fault === "revision" && count === 2)
					live.metadata.resourceVersion = "43";
				return JSON.stringify(live);
			}
			const live = get(name);
			const decode = (value) => JSON.parse(Buffer.from(value, "base64"));
			const encode = (value) =>
				Buffer.from(JSON.stringify(value)).toString("base64");
			if (name === config && fault === "wrong-source")
				live.metadata.uid = settings.clusterUid;
			if (name === config && fault === "missing-origin")
				delete live.data["initial-registry.json"];
			if (name === config && fault === "missing-revision")
				delete live.metadata.resourceVersion;
			if (name === config && fault === "lost-source") syntheticLoss();
			if (name === material) {
				if (fault === "missing-material") return "";
				const registration = decode(live.data["binding.json"]);
				if (fault === "different-installation")
					registration.installationId = settings.namespaceUid;
				if (fault === "projected-version")
					registration.version = settings.clusterUid;
				if (fault === "stale-source")
					registration.initialRegistry.source.resourceVersion = "20";
				if (fault === "no-origin") delete registration.initialRegistry;
				if (fault === "copied-origin") {
					const marker = decode(registration.initialRegistry.encoded);
					marker.receipt = "e".repeat(64);
					registration.initialRegistry.encoded = encode(marker);
				}
				if (fault === "changed-bytes") {
					const files = decode(live.data["material.json"]);
					files["material/node.json"] = encode({ changed: true });
					live.data["material.json"] = encode(files);
				}
				live.data["binding.json"] = encode(registration);
			}
			if (writer && name === published) {
				const binding = decode(live.data["binding.json"]);
				if (fault === "missing-publication")
					delete binding.initialRegistrySha256;
				if (fault === "another-run") binding.run = "51381248651";
				live.data["binding.json"] = encode(binding);
			}
			return JSON.stringify(live);
		}
		if (verb === "patch") {
			calls.push([verb, name]);
			assert.equal(phase, "publish");
			assert.equal(name, published);
			const target = get(name);
			const patch = JSON.parse(read(args[args.indexOf("--patch-file") + 1]));
			assert.equal(
				patch.metadata.resourceVersion,
				target.metadata.resourceVersion,
			);
			target.metadata.resourceVersion = String(
				Number(target.metadata.resourceVersion) + 1,
			);
			target.data = patch.data;
			put(name, target);
			if (fault === "lost-publish") syntheticLoss();
			return "secret/" + name;
		}
		const object = JSON.parse(data);
		const meta = object.metadata;
		calls.push([verb, meta.name]);
		if (verb === "create") {
			assert.equal(phase, "acquire");
			assert.equal(meta.namespace, project);
			assert.equal(meta.name, node);
			assert.equal(object.type, "kubernetes.io/dockerconfigjson");
			assert.deepEqual(Object.keys(object.data), [".dockerconfigjson"]);
			assert.equal(
				hash(Buffer.from(object.data[".dockerconfigjson"], "base64")),
				request.intake.itemSha256,
			);
			Object.assign(meta, {
				uid: "12345678-aaaa-4444-8888-123456789abc",
				resourceVersion: "42",
			});
			put(node, object, "wx");
			if (fault === "disconnect-after-create") disconnect();
			if (fault === "lost-create") syntheticLoss();
			return JSON.stringify(object);
		}
		assert.equal(verb, "replace");
		assert.equal(meta.namespace, control);
		assert.equal(meta.name, phase === "supply" ? material : config);
		if (installer) {
			const record = JSON.parse(
				Buffer.from(object.data["initial-registry.json"], "base64"),
			);
			assert.equal(record.operation, requested);
		}
		if (fault === "race" && !rival) compete();
		const before = get(meta.name);
		assert.equal(meta.uid, before.metadata.uid);
		if (
			fault === "conflict" ||
			meta.resourceVersion !== before.metadata.resourceVersion
		)
			syntheticLoss();
		if (
			phase === "acquire" &&
			fault === "interrupted" &&
			calls.some(([v]) => v === "create")
		)
			syntheticLoss();
		meta.resourceVersion = String(Number(meta.resourceVersion) + 1);
		put(meta.name, object);
		if (fault === "disconnect-after-reserve") disconnect();
		if (
			fault === "lost-reserve" ||
			fault === "lost-configuration" ||
			(fault === "lost-retention" && calls.some(([v]) => v === "create"))
		)
			syntheticLoss();
		return JSON.stringify(object);
	};
	const principals = await import(
		fromRoot("deploy/ack/preview-slot-writer.ts")
	);
	if (request.intake) {
		const { provideInitialNodeIntake } = await import(
			fromRoot("deploy/ack/preview-initial-node-intake.ts")
		);
		const { binding, inboxFile, itemSha256 } = request.intake;
		const scope = (operation) => {
			assert.equal(operation, binding.operation);
			return { binding, validFrom: f.now - 1, expiresAt: f.record.expiresAt };
		};
		const audit = (step) => {
			if (request.audit) calls.push([step]);
			if (fault === "lost-" + step) syntheticLoss();
		};
		const available = (operation) => ({
			...scope(operation),
			inboxFile,
			itemSha256,
			pullRevision: "current-pull",
			state: "unclaimed",
		});
		// The supplier owns the grant and ledger. Only these three calls cross
		// into the real installer. A withdrawal leaves the taken record intact.
		let projectReads = 0;
		const connection = {
			project(operation) {
				audit("project");
				projectReads++;
				if (fault === "withdrawn-" + projectReads) syntheticLoss();
				const reply = {
					...scope(operation),
					pullRevision: "current-pull",
					pullOnly: true,
					current: true,
					inventory: "local",
					upstream: false,
				};
				if (fault === "no-project") return undefined;
				if (fault === "no-revision") delete reply.pullRevision;
				if (fault === "blank-revision") reply.pullRevision = " ";
				// The grant and the offer can overlap without expiring together.
				if (fault === "midnight") reply.expiresAt--;
				if (fault === "rotated" && requested) reply.pullRevision = "new-pull";
				if (fault === "renewed" && requested) reply.expiresAt++;
				if (fault === "reissued" && requested) reply.validFrom++;
				if (fault === "other-slot")
					reply.binding = { ...binding, namespace: "agent-infra-preview-p2" };
				if (fault === "other-uid")
					reply.binding = { ...binding, namespaceUid: binding.clusterUid };
				if (fault === "other-plan")
					reply.binding = {
						...binding,
						agentPlanSha256: binding.sessionPlanSha256,
					};
				if (fault === "wrong-id")
					reply.binding = { ...binding, operation: "0".repeat(64) };
				if (fault === "stale") reply.expiresAt = f.now;
				if (fault === "accessor-project")
					Object.defineProperty(reply, "current", {
						get() {
							calls.push(["getter"]);
							return true;
						},
					});
				if (fault === "async-project") return Promise.resolve(reply);
				if (fault === "rejected-project")
					return Promise.reject(new Error("private-origin-error"));
				if (fault === "revoked") reply.current = false;
				if (fault === "not-readonly") reply.pullOnly = false;
				if (fault === "missing-image") reply.inventory = "unknown";
				if (fault === "with-upstream") reply.upstream = true;
				if (fault === "other-child")
					reply.binding = { ...binding, image: binding.image + "0" };
				if (fault === "other-config")
					reply.binding = {
						...binding,
						configurationVersion: binding.materialVersion,
					};
				if (fault === "future") reply.validFrom = f.now + 1;
				if (fault === "expiring") reply.expiresAt = f.now + 1;
				return reply;
			},
			lookup(operation) {
				scope(operation);
				audit(requested ? "readback" : "lookup");
				if (fault === "pending" || fault === "unknown") return { state: fault };
				if (fs.existsSync(join(root, "origin-ledger"))) {
					const answer = get("origin-ledger");
					if (fault === "other-challenge")
						answer.challenge = crypto.randomUUID();
					if (fault === "other-lease") answer.expiresAt--;
					if (fault === "no-original") return available(operation);
					if (fault === "disconnected") disconnect();
					if (fault === "expiring") Date.now = () => f.now + 1;
					return answer;
				}
				const offer = available(operation);
				if (fault === "other-pull") offer.pullRevision = "previous-pull";
				if (fault === "no-item") delete offer.itemSha256;
				if (fault === "other-inbox") offer.inboxFile += ".other";
				if (fault === "other-version")
					offer.binding = {
						...binding,
						materialVersion: binding.configurationVersion,
					};
				if (fault === "expired-before-take")
					Date.now = () => f.record.expiresAt;
				return offer;
			},
			take(operation, challenge) {
				assert.equal(requested, undefined);
				requested = operation;
				if (request.trace || request.audit) calls.push(["receive"]);
				if (fault === "race-take") compete();
				const result = { ...available(operation), state: "taken", challenge };
				if (fault === "changed-window") result.expiresAt--;
				put("origin-ledger", result, "wx");
				if (fault === "midnight") {
					assert(!fs.existsSync(inboxFile));
					fs.renameSync(join(root, "held-item"), inboxFile);
					Date.now = () => f.now + 1;
				}
				if (fault === "lost-take") syntheticLoss();
				if (fault === "rejected-take")
					return Promise.reject(new Error("private-origin-error"));
				if (fault === "not-accepted") return available(operation);
				if (fault === "other-item")
					return { ...result, itemSha256: "b".repeat(64) };
				if (fault === "wrong-ack")
					return { ...result, challenge: crypto.randomUUID() };
				return result;
			},
		};
		if (fault === "async-connection")
			assert.throws(() =>
				provideInitialNodeIntake({
					...connection,
					take: async () => {
						throw Error("private-origin-error");
					},
				}),
			);
		else if (fault === "late-connect")
			lateConnect = () => provideInitialNodeIntake(connection);
		else disconnect = provideInitialNodeIntake(connection);
		if (fault === "double-connect")
			assert.throws(() => provideInitialNodeIntake(connection));
	}
	if (request.cli) {
		// Preload the transport in the actual command process, without importing
		// its entry module or replacing the inbox reader.
		for (const [api, method] of [
			[fs.promises, "open"],
			[fs, "openSync"],
			[fs, "readFileSync"],
		]) {
			const open = api[method];
			api[method] = (file, ...args) => {
				if (file === process.env.ACK_P3_INITIAL_PACKAGE && file !== undefined) {
					if (fault === "oversized-draft") calls.push(["opened-oversized"]);
					if (fault === "replaced-draft") {
						const replacement = file + ".new";
						fs.copyFileSync(file, replacement);
						fs.renameSync(replacement, file);
					}
				}
				if (file === process.argv[6]) {
					calls.push(["open"]);
					if (fault === "replaced-file") {
						const replacement = file + ".new";
						fs.copyFileSync(file, replacement);
						fs.renameSync(replacement, file);
					}
				}
				return open(file, ...args);
			};
		}
		syncBuiltinESMExports();
		process.on("exit", () => {
			if (installer) calls.push(["scope", f.reads.length]);
			put("cli-calls", calls);
		});
		return;
	}
	const {
		approvedPreviewConfig,
		provisionPreviewDeployMaterials,
		projectPreviewDeployMaterials,
	} = await import(fromRoot("deploy/ack/preview-deploy-materials.ts"));
	const { currentP3Scope } = await import("./deploy/ack/preview-p3-scope.ts");
	const slot = { id: "p3", laneRoot: join(root, phase) };
	const {
		previewConfigurationArchivePath,
		configurationArchiveBytes,
		initialRegistryOperation,
		provisionPreviewConfigurationPackage,
	} = await import("./deploy/ack/preview-configuration-package.ts");
	let code;
	try {
		if (installer || supply) {
			const scope = installer && currentP3Scope(f.executorSha, "acquire");
			if (fault === "expired-before-review")
				Date.now = () => f.record.expiresAt;
			const original = (family) => ({
				plan: Buffer.from(originals[family].plan),
				planSha256: originals[family].planSha256,
			});
			const expected = () => ({
				clusterUid: settings.clusterUid,
				namespace: project,
				namespaceUid: settings.namespaceUid,
				installationId: settings.installationId,
				name: node,
				path: "material/node.json",
				operation: initialRegistryOperation(
					draft,
					"22222222-3333-4333-8333-222222222222",
					scope.reviewId,
					f.executorSha,
					"33333333-4444-4222-8111-333333333333",
				),
			});
			const acquisition = installer
				? {
						draft,
						scope,
						directory: fs.realpathSync(fs.mkdtempSync(join(root, "private-"))),
						inboxFile: join(
							root,
							".local/state/agent-infra/private/inbox/supply",
						),
						descriptor: Buffer.from(originals.descriptor),
						session: original("session"),
						agent: original("agent"),
						configDigest: () =>
							hash(fault === "wrong-client" ? "wrong" : "synthetic-context"),
					}
				: undefined;
			if (fault === "caller-counts" || fault === "caller-functions") {
				assert(!request.intake);
				const pretend = (holder) => {
					const answer = {
						...expected(),
						key: ".dockerconfigjson",
						holder,
						outsideGroup: 0,
						inFlight: 0,
					};
					return fault === "caller-counts"
						? answer
						: {
								underProtection(_selection, enter) {
									calls.push([holder]);
									enter(answer);
								},
							};
				};
				Object.assign(acquisition, {
					admission: pretend("admission"),
					cache: pretend("cache"),
					take() {
						calls.push(["take"]);
						return get(".local/state/agent-infra/private/inbox/supply");
					},
				});
			}
			const approved = approvedPreviewConfig(
				"p3",
				slot.laneRoot,
				draft.sourceSha,
				false,
				kube,
				acquisition,
			);
			if (request.withoutTransport) calls.push(["registered"]);
			if (request.proxy) {
				input = new Proxy(input, {
					ownKeys() {
						calls.push(["open"]);
						syntheticLoss();
					},
				});
			}
			if (request.accessor) {
				Object.defineProperty(input, "material/node.json", {
					get() {
						calls.push(["open"]);
						syntheticLoss();
					},
				});
			}
			const provision = (reader) =>
				provisionPreviewDeployMaterials(
					slot,
					draft.sourceSha,
					installer && fault !== "caller-input" ? undefined : input,
					kube,
					reader,
				);
			if (fault === "unregistered") {
				await provision((path) => {
					calls.push(["callback"]);
					return approved(path);
				});
			} else {
				if (request.repeat) {
					await assert.rejects(provision(approved), {
						message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE",
					});
					calls.push(["refused"]);
				}
				await provision(approved);
				if (fault === "consumed") await provision(approved);
			}
		} else if (phase === "configure") {
			const { writeNetworkPolicyEvidence } = await import(
				"./tests/support/networkpolicy-evidence.mjs"
			);
			const { initialInputsSha256, initialProbeSource, initialEvidenceFile } =
				await import("./deploy/ack/preview-initial-evidence.ts");
			const { env } = await writeNetworkPolicyEvidence(root, {
				namespace: project,
				namespaceUid: settings.namespaceUid,
				kubeSystemNamespaceUid: settings.clusterUid,
			});
			const evidence = JSON.parse(read(env.ACK_NETWORKPOLICY_EVIDENCE_FILE));
			evidence.namespace.platformAgentAdmissionSha256 = "1".repeat(64);
			evidence.namespace.initialNetwork = {
				...initialProbeSource(draft).pull,
				applicationSha: f.record.sourceSha,
				executorSha: f.executorSha,
				inputsSha256: initialInputsSha256(draft),
				networkSha256: "2".repeat(64),
			};
			const probe = evidence.probes[0];
			probe.destination.controller.kind = "Deployment";
			probe.runtime = { replicaSetUid: crypto.randomUUID() };
			for (const key of ["target", "sourceWorker", "sourceOther"])
				probe.runtime[key] = {
					uid: key === "target" ? probe.destination.uid : crypto.randomUUID(),
					nodeName: probe.destination.nodeName,
					identitySha256: "3".repeat(64),
					imageID: evidence.namespace.initialNetwork.probeImage,
				};
			draft.files[initialEvidenceFile] = Buffer.from(
				JSON.stringify(evidence),
			).toString("base64");
			provisionPreviewConfigurationPackage(draft, kube, {
				version: "33333333-4444-4222-8111-333333333333",
				resourceVersion: "20",
			});
			const stage = (file, content) => {
				const path = join(root, "supply", file);
				fs.mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
				fs.writeFileSync(path, content, { mode: 0o600 });
			};
			stage(previewConfigurationArchivePath, configurationArchiveBytes(draft));
			for (const [file, content] of Object.entries(draft.files))
				stage(file, Buffer.from(content, "base64"));
		} else {
			const { checkBrowserSiteBeforeImages, publishInputs, readInputs } =
				await import("./deploy/ack/preview-deployment-inputs.ts");
			const repository = "AgoraIO-Extensions/agent-infra";
			const env = {
				GITHUB_WORKFLOW_REF:
					repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
				GITHUB_REPOSITORY: repository,
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_EVENT_PATH: join(root, "event"),
				GITHUB_RUN_ID: fault === "another-run" ? "51381248651" : "51381248650",
				GITHUB_RUN_ATTEMPT: "1",
				GITHUB_SHA: f.executorSha,
				KUBERNETES_OIDC_AUDIENCE: "synthetic",
				RUNNER_TEMP: root,
				PREVIEW_PRIVATE_SHA: draft.sourceSha,
				PREVIEW_CONFIGURATION_VERSION: settings.configurationVersion,
			};
			if (phase === "precheck") put("check", checkBrowserSiteBeforeImages(env));
			else if (phase === "publish") {
				env.PREVIEW_SITE_PRECHECK = get("check");
				publishInputs(env);
			} else {
				const { previewChartDocuments } = await import(
					"./deploy/ack/preview-chart.ts"
				);
				const { bootstrapPreviewRegistryPull } = await import(
					"./deploy/ack/preview-registry-bootstrap.ts"
				);
				const { networkPolicySpecSha256V1 } = await import(
					"./packages/platform-core/src/workload-network-policy.ts"
				);
				let window;
				const work = fs.mkdtempSync(join(root, "work-"));
				slot.laneRoot = readInputs(
					work,
					"fixture",
					draft.sourceSha,
					env,
					slot.id,
					(record) => {
						window = record.initialWindow;
					},
				);
				if (fault === "projected-version") {
					const path = join(
						slot.laneRoot,
						"environments/p3/deploy-materials.json",
					);
					const declaration = JSON.parse(read(path));
					declaration.version = settings.clusterUid;
					fs.writeFileSync(path, JSON.stringify(declaration));
				}
				const materials = await projectPreviewDeployMaterials(
					slot,
					env,
					kube,
					window,
				);
				const supplied = read(
					join(slot.laneRoot, ".secrets/p3/material/node.json"),
				).toString("base64");
				const item = {
					type: "kubernetes.io/dockerconfigjson",
					data: { ".dockerconfigjson": supplied },
				};
				const release = "agent-infra";
				const manifest = execute(
					"helm",
					[
						"template",
						release,
						"deploy/ack/chart",
						"--namespace",
						project,
						"--show-only",
						"templates/chart-secrets.yaml",
						"-f",
						"-",
					],
					{
						input: JSON.stringify({
							chartSecrets: { enabled: true, items: { [node]: item } },
						}),
						encoding: "utf8",
						stdio: "pipe",
					},
				);
				const documents = previewChartDocuments(manifest, project);
				const { clusterUid, namespaceUid, installationId } = settings;
				const bound = {
					materials,
					runId: env.GITHUB_RUN_ID,
					attempt: "1",
					installationSha256: networkPolicySpecSha256V1({
						sourceCommit: f.record.sourceSha,
						namespace: project,
						namespaceUid,
						clusterUid,
						installationId,
					}),
				};
				const compare = (phase, first) =>
					bootstrapPreviewRegistryPull(
						{ name: node, namespace: project, release },
						documents,
						kube,
						{ ...bound, phase, first },
					);
				const first = compare("pending");
				compare("final", first);
				if (fault === "reenter") compare("final", first);
			}
		}
	} catch (error) {
		code = error.message;
	}
	if (!code)
		assert.equal(f.reads.length, installer ? 8 : publisher || writer ? 3 : 0);
	process.stdout.write(JSON.stringify({ calls, code, rival }));
}

function protectedRegistry(t) {
	const f = initialRegistryFixture(t);
	const root = f.slot.laneRoot;
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const put = (file, data) => f.write(file, JSON.stringify(data));
	const lane = f.lane;
	const prefix = "registry.example/project/agent-infra";
	Object.assign(lane.images, {
		pullPrefix: prefix,
		releasePullPrefix: prefix + "/preview/p3",
		retainedTemplateReleases: [],
	});
	lane.standardTemplateRegistry.repositories = [
		"project/agent-infra/agent-runtime-codex",
	];
	f.spec.files["material/relay-key"] = "text";
	const draft = f.packageFor(f.manifest, f.spec, lane);
	draft.files["environments/p3/certificate.json"] = encode({
		ingress: { host: "p3.example.test" },
		publicOrigin: "https://p3.example.test",
	});
	const settings = {
		...installation,
		configurationVersion: draft.version,
		materialVersion: f.spec.version,
	};
	const old = structuredClone(draft);
	// Capacity belongs to the reviewed draft, never to the old snapshot.
	draft.files["environments/p3/template-preflight.json"] = encode({
		approvedRelayOrigin: "https://relay.example.test",
	});
	draft.files[".secrets/p3/config/worker/session-capacity.json"] = encode({
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		storageSize: "2Gi",
		storageClassName: "preview-storage",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		modelEgress: [{ port: 443, destination: { ip: "192.0.2.1" } }],
		dnsEgress: [{ ip: "192.0.2.53" }],
	});
	delete old.namespaceUid;
	old.version = "33333333-4444-4222-8111-333333333333";
	const marker = ".secrets/p3/material/installation.json";
	const declaration = "environments/p3/deploy-materials.json";
	for (const path of [marker, declaration]) {
		const data = JSON.parse(Buffer.from(old.files[path], "base64"));
		delete data.namespaceUid;
		if (path === declaration) data.version = old.version;
		old.files[path] = encode(data);
	}
	const source = "p3-input-source";
	const control = (name, uid, label, data) => ({
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			uid,
			namespace: "agent-infra-preview-control",
			resourceVersion: "18",
			annotations: label,
		},
		data,
	});
	const archive = configurationArchiveBytes(old);
	const uid = "22222222-3333-4333-8333-222222222222";
	put(
		source,
		control(
			source,
			uid,
			{
				"agent-infra.agora.io/preview-input-installation":
					installation.installationId,
			},
			{
				"configuration-package": JSON.parse(archive).package,
				"configuration-binding.json": encode(
					previewConfigurationPackageBinding(old),
				),
			},
		),
	);
	f.write("acquire/" + previewConfigurationArchivePath, archive);
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const descriptor = JSON.stringify({
		slot: "p3",
		privateSource: old.sourceSha,
		repository: "ssh://git@repo.invalid/ai/helm.git",
		installerSha256: hash("synthetic-installer"),
		installerGroupsSha256: hash(JSON.stringify(["alpha", "beta"])),
		controlUid: "11111111-2222-4333-8444-555555555552",
		legacyUid: "11111111-2222-4333-8444-555555555553",
		keyFile: "unused",
		knownHostsFile: "unused",
		keyFingerprint: "SHA256:" + "A".repeat(43),
		storageClass: "fixture",
	});
	const original = (agent) => {
		const plan = JSON.stringify({
			descriptorDigest: hash(descriptor),
			kubeconfigDigest: hash("synthetic-context"),
			clusterUid: settings.clusterUid,
			nonce: crypto.randomUUID(),
			privateSource: hash(
				JSON.stringify([uid, previewConfigurationPackageBinding(old)]),
			),
			predecessor: null,
			definitions: hash("synthetic"),
			resources: [null, null],
			request: {
				slot: "p3",
				executorSha: "c".repeat(40),
				sourceSha: p3Application,
				privateSha: old.sourceSha,
				namespaceUid: settings.namespaceUid,
				installationId: old.installationId,
				branch: "main",
				prepareAttempt: "51381248649/1",
				configurationVersion: old.version,
				...(agent && { admission: "agent" }),
			},
		});
		return { plan, planSha256: hash(plan) };
	};
	const originals = {
		descriptor,
		session: original(false),
		agent: original(true),
	};
	put("event", {
		inputs: {
			slot: "p3",
			command: "deploy",
			branch: "main",
			source_sha: p3Application,
			browser_declaration: approvedBytes(),
		},
	});
	const prior = gzipSync(
		JSON.stringify(
			Object.fromEntries(
				["environments/p3/lane.json", marker].map((path) => [
					path,
					old.files[path],
				]),
			),
		),
	);
	const deploy = "p3-deploy-input";
	put(
		deploy,
		control(
			deploy,
			"11111111-2222-4333-8444-555555555556",
			{},
			{
				"inputs.gz": prior.toString("base64"),
				"binding.json": encode({
					run: "51381248649",
					attempt: "1",
					slot: "p3",
					commit: old.sourceSha,
					configurationVersion: old.version,
					sha256: createHash("sha256").update(prior).digest("hex"),
				}),
			},
		),
	);
	const material = "p3-deploy-material-source";
	put(
		material,
		control(
			material,
			"11111111-2222-4333-8444-555555555557",
			{ "agent-infra.agora.io/preview-deploy-material-source": "p3" },
			{
				"binding.json": encode({
					schemaVersion: 1,
					slot: "p3",
					namespace: p3.namespace,
					version: old.version,
					installationId: old.installationId,
					clusterUid: settings.clusterUid,
				}),
				"material.json": encode({}),
			},
		),
	);
	const input = {
		"material/node.json": encode({
			auths: {
				"registry.example": {
					username: "synthetic",
					password: "only-the-synthetic-node",
				},
			},
		}),
	};
	const full = {
		...input,
		"material/app.json": encode({ purpose: "synthetic-application" }),
		"material/relay-key": encode("synthetic-relay"),
	};
	const inbox = ".local/state/agent-infra/private/inbox/supply";
	// Independently provision the upstream records. The child can only ask
	// for an existing operation; it never supplies the decision to match.
	const intake = () => ({
		binding: {
			...installation,
			configurationVersion: settings.configurationVersion,
			materialVersion: settings.materialVersion,
			namespace: p3.namespace,
			operation: priorOperation({ settings, draft, old }, { metadata: { uid } })
				.operation,
			sessionPlanSha256: originals.session.planSha256,
			agentPlanSha256: originals.agent.planSha256,
			name: p3.name,
			path: "material/node.json",
			key: ".dockerconfigjson",
			image: initialProbeSource(draft).pull.probeImage,
		},
		inboxFile: join(root, inbox),
		itemSha256: hash(Buffer.from(input["material/node.json"], "base64")),
	});
	const cli = (lane, contents, success, fault, original) => {
		if (contents !== undefined) put(inbox, contents);
		else
			mkdirSync(dirname(join(root, inbox)), { recursive: true, mode: 0o700 });
		f.write("preload.mjs", "await (" + registryProcess.toString() + ")()");
		put("cli-calls", null);
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				join(root, "preload.mjs"),
				"deploy/ack/preview-deploy-materials.ts",
				"provision",
				"p3",
				join(root, lane),
				draft.sourceSha,
				...(fault === "no-path" ? [] : [join(root, inbox)]),
				...(original?.args ?? []),
			],
			{
				input: JSON.stringify({
					cli: true,
					intake: original?.intake ? intake() : undefined,
					audit: original?.audit,
					phase: original ? "acquire" : "supply",
					root,
					settings,
					fault,
				}),
				env: {
					HOME: root,
					PATH: process.env.PATH,
					GIT_NO_LAZY_FETCH: "1",
					AGENT_INFRA_KUBECONFIG: join(root, "client"),
					...original?.env,
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.ifError(result.error);
		assert.equal(
			result.status,
			success ? 0 : 1,
			readFileSync(join(root, "cli-calls"), "utf8"),
		);
		assert.equal(
			result.stdout,
			success ? "PREVIEW_DEPLOY_MATERIAL_PROVISIONED\n" : "",
		);
		assert.equal(result.stderr, success ? "" : rejectedMaterial + "\n");
		return JSON.parse(readFileSync(join(root, "cli-calls")));
	};
	const stage = (phase, fault, changes = {}) => {
		const { input: delivery, coverage, ...overrides } = changes;
		const connected = phase === "acquire" && !overrides.withoutTransport;
		if (connected) put(inbox, delivery ?? input);
		const result = execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				"await (" + registryProcess.toString() + ")()",
			],
			{
				input: JSON.stringify({
					root,
					phase,
					fault,
					draft: ["acquire", "configure"].includes(phase)
						? draft
						: { sourceSha: draft.sourceSha },
					settings,
					originals: phase === "acquire" ? originals : undefined,
					intake: connected ? intake() : undefined,
					input:
						phase === "supply"
							? (delivery ?? full)
							: fault === "caller-input"
								? (delivery ?? input)
								: undefined,
					...overrides,
				}),
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					HOME: root,
					GIT_NO_LAZY_FETCH: "1",
					...(coverage && { NODE_V8_COVERAGE: coverage }),
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		for (const privateValue of [
			...Object.values(full),
			"private-origin-error",
			"synthetic-installer",
			"only-the-synthetic-node",
		])
			assert(!result.includes(privateValue));
		return JSON.parse(result);
	};
	return {
		stage,
		cli,
		write: f.write,
		root,
		draft,
		settings,
		old,
		encode,
		put,
		control,
		input,
		full,
		originals,
		get: (name) => JSON.parse(readFileSync(join(root, name))),
	};
}

const originPrefix = [
	["post", "SelfSubjectReview"],
	["get", "p3-input-source"],
	["get", "kube-system"],
	["get", p3.namespace],
	["replace", "p3-input-source"],
	["create", p3.name],
	["replace", "p3-input-source"],
];

test("p3 custody reserves and retains the native response in the original source across installer exits", (t) => {
	const { stage, root, input } = protectedRegistry(t);
	const path = join(root, "p3-input-source");
	const before = JSON.parse(readFileSync(path));
	const result = stage("acquire");
	assert.deepEqual(result, { calls: originPrefix });
	const after = JSON.parse(readFileSync(path));
	assert.equal(after.metadata.uid, before.metadata.uid);
	assert.equal(after.metadata.resourceVersion, "20");
	for (const [key, bytes] of Object.entries(before.data))
		assert.equal(after.data[key], bytes);
	assert(!JSON.stringify(after).includes(input["material/node.json"]));
	const duplicate = stage("acquire");
	assert(duplicate.code);
	assert.deepEqual(duplicate.calls, originPrefix.slice(0, 2));
});

test("p3 custody joins two independently read sources before both business reads", (t) => {
	const f = protectedRegistry(t);
	const reader = materialSource + "-reader";
	const gets = (...names) => names.map((name) => ["get", name]);
	const expected = {
		configure: [
			["get", configurationSource],
			["replace", configurationSource],
			["get", configurationSource],
		],
		supply: [
			...gets(
				configurationSource,
				"kube-system",
				p3.namespace,
				reader,
				reader,
				materialSource,
			),
			["replace", materialSource],
			...gets(materialSource, reader, reader, reader, reader),
		],
		precheck: gets(configurationSource, deployInput, configurationSource),
		publish: [
			...gets(configurationSource, deployInput, configurationSource),
			["patch", deployInput],
			["get", deployInput],
		],
		writer: writerPrefix,
	};
	assert.deepEqual(
		f.cli("acquire", f.input, true, undefined, {
			...installerCommand(f),
			intake: true,
		}),
		[
			...originPrefix.slice(0, 2),
			["open"],
			...originPrefix.slice(2),
			["scope", 8],
		],
	);
	for (const [phase, calls] of Object.entries(expected))
		assert.deepEqual(f.stage(phase), { calls }, phase);
	const target = f.get("p3-deploy-input");
	const packed = gunzipSync(Buffer.from(target.data["inputs.gz"], "base64"));
	const publication = decodeJson(target.data["binding.json"]);
	const source = f.get(configurationSource);
	const transfer = decodeJson(
		f.get(materialSource).data["binding.json"],
	).initialRegistry;
	assert.match(publication.initialRegistrySha256, /^[a-f0-9]{64}$/);
	assert.equal(publication.run, "51381248650");
	assert.equal(publication.attempt, "1");
	assert.deepEqual(transfer.source, publication.sourceIdentity);
	assert.equal(transfer.source.resourceVersion, "21");
	assert.equal(transfer.encoded, source.data[custodyKey]);
	assert(
		!JSON.stringify(decodeJson(transfer.encoded)).includes(publication.run),
	);
	const origin = decodeJson(transfer.encoded);
	const original = f.get(p3.name);
	for (const content of [
		...Object.values(f.full),
		original.metadata.uid,
		origin.receipt,
		origin.supplied,
		transfer.encoded,
	]) {
		assert(
			!packed.includes(content) &&
				!JSON.stringify(publication).includes(content),
		);
	}
	for (const content of [...Object.values(f.full), original.metadata.uid]) {
		assert(
			!JSON.stringify(source).includes(content) &&
				!JSON.stringify(origin).includes(content),
		);
	}
	for (const fault of [
		"different-installation",
		"projected-version",
		"stale-source",
		"copied-origin",
		"changed-bytes",
		"no-origin",
		"missing-publication",
		"another-run",
	]) {
		assert.deepEqual(
			f.stage("writer", fault),
			{ code: rejectedMaterial, calls: writerPrefix.slice(0, 4) },
			fault,
		);
	}
	for (const [fault, reads, reason] of [
		["before", 1, "READBACK_INVALID"],
		["between", 2, "READBACK_INVALID"],
		["revision", 2, "READBACK_INVALID"],
		["lost-read", 1, "READ_FAILED"],
		["reenter", 2, "INPUT_INVALID"],
	]) {
		assert.deepEqual(
			f.stage("writer", fault),
			{
				code: "PREVIEW_REGISTRY_BOOTSTRAP_" + reason,
				calls: writerPrefix.slice(0, 5 + reads),
			},
			fault,
		);
	}
	assert.deepEqual(f.get(p3.name), original);
	assert.deepEqual(f.get(deployInput), target);
});

const rejectedMaterial = "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE";
const configurationSource = "p3-input-source";
const materialSource = "p3-deploy-material-source";
const deployInput = "p3-deploy-input";
const custodyKey = "initial-registry.json";
const writerPrefix = [
	deployInput,
	"kube-system",
	p3.namespace,
	materialSource,
	materialSource,
	p3.name,
	p3.name,
].map((name) => ["get", name]);
const decodeJson = (value) => JSON.parse(Buffer.from(value, "base64"));

function intakeCounts(coverage) {
	const reports = readdirSync(coverage);
	assert.equal(reports.length, 1);
	const { result } = JSON.parse(readFileSync(join(coverage, reports[0])));
	return (module, name) => {
		const entries = result
			.filter((r) => r.url.endsWith("/deploy/ack/" + module + ".ts"))
			.flatMap((r) => r.functions.filter((fn) => fn.functionName === name));
		assert.equal(entries.length, 1, name);
		return entries[0].ranges[0].count;
	};
}

// Original installer files, not a delivery, an approval for a pull or a
// replacement for any acquisition code. The CLI preload isolates the
// upstream authorities and the public and Kubernetes transports.
function installerCommand(f, fault) {
	const { root, draft, originals, write } = f;
	const folder = ".local/state/agent-infra/";
	const inbox = folder + "private/inbox/";
	const config = folder + "ack/p3.config";
	write(config, "synthetic-context");
	write(inbox + "descriptor", originals.descriptor);
	const bytes =
		JSON.stringify(draft) +
		(fault === "large-draft" ? " ".repeat(1024 * 1024) : "");
	write(inbox + "draft", bytes);
	if (fault === "read-only-draft") chmodSync(join(root, inbox, "draft"), 0o400);
	if (fault === "oversized-draft")
		truncateSync(join(root, inbox, "draft"), 12 * 1024 * 1024 + 1);
	const args = [join(root, inbox, "descriptor")];
	const duplicate = crypto.randomUUID();
	for (const family of ["session", "agent"]) {
		const { plan, planSha256 } = originals[family];
		write(family + "/session-eci-plan.json", plan);
		const { request } = parseSessionAdmissionPlan(plan);
		for (const resource of sessionAdmissionResources(request)) {
			const planId =
				fault === family + "-receipt" ? "0".repeat(64) : planSha256;
			write(
				family + "/" + resource + ".uid",
				JSON.stringify({
					planId,
					uid: fault === "duplicate" ? duplicate : crypto.randomUUID(),
				}) + "\n",
			);
		}
		args.push(
			join(root, family),
			fault === family + "-plan" ? "0".repeat(64) : planSha256,
		);
	}
	const journal = mkdtempSync(join(root, "journal-"));
	args.push(journal);
	if (fault === "started" || fault === "created")
		writeFileSync(join(journal, "initial-registry." + fault), "interrupted", {
			mode: 0o600,
		});
	if (fault === "alias") args[0] = join(root, inbox, "supply");
	const { pull } = initialProbeSource(draft);
	return {
		args,
		journal,
		env: {
			NODE_V8_COVERAGE: mkdtempSync(join(root, "coverage-")),
			AGENT_INFRA_KUBECONFIG: join(root, config),
			ACK_NAMESPACE: p3.namespace,
			ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
			ACK_P3_INITIAL_PACKAGE: join(root, inbox, "draft"),
			ACK_P3_DRAFT_SHA256:
				fault === "digest"
					? "0".repeat(64)
					: createHash("sha256").update(bytes).digest("hex"),
			ACK_P3_EXECUTOR_SHA: "a".repeat(40),
			NP_PROBE_IMAGE: pull.probeImage,
			NP_PROBE_PULL_SECRET: pull.probePullSecret,
		},
	};
}

const intakeSteps = [
	["project"],
	["lookup"],
	["receive"],
	["readback"],
	["project"],
];
const checkedWrites = originPrefix.slice(4).flatMap((op) => [["project"], op]);

test("p3 first node intake from the protected installer command uses the original item once", (t) => {
	const f = protectedRegistry(t);
	const original = { ...installerCommand(f), intake: true, audit: true };
	assert.deepEqual(f.cli("acquire", f.input, true, undefined, original), [
		...originPrefix.slice(0, 2),
		...intakeSteps,
		["open"],
		...originPrefix.slice(2, 4),
		...checkedWrites,
		["scope", 8],
	]);
	assert.equal(f.get(configurationSource).metadata.resourceVersion, "20");
	assert.equal(
		f.get(p3.name).data[".dockerconfigjson"],
		f.input["material/node.json"],
	);
});

for (const [limit, faults] of [
	[0, ["double-connect", "late-connect", "async-connection"]],
	[
		1,
		[
			"lost-project",
			"revoked",
			"not-readonly",
			"missing-image",
			"with-upstream",
			"other-child",
			"other-config",
			"future",
			"no-project",
			"no-revision",
			"blank-revision",
			"other-slot",
			"other-uid",
			"async-project",
			"rejected-project",
			"other-plan",
			"wrong-id",
			"stale",
			"accessor-project",
		],
	],
	[
		2,
		[
			"lost-lookup",
			"pending",
			"unknown",
			"other-pull",
			"no-item",
			"other-inbox",
			"other-version",
			"expired-before-take",
		],
	],
	[
		3,
		[
			"lost-take",
			"not-accepted",
			"wrong-ack",
			"other-item",
			"rejected-take",
			"changed-window",
		],
	],
	[
		4,
		[
			"lost-readback",
			"other-challenge",
			"other-lease",
			"no-original",
			"disconnected",
			"expiring",
		],
	],
	[5, ["withdrawn-2", "rotated", "renewed", "reissued"]],
]) {
	test("p3 first node intake stops before opening at step " + limit, (t) => {
		for (const fault of faults) {
			const f = protectedRegistry(t);
			const original = { ...installerCommand(f), intake: true, audit: true };
			const before = f.get(configurationSource);
			const denied = (n) => [
				...originPrefix.slice(0, 2),
				...intakeSteps.slice(0, n),
				["scope", 8],
			];
			assert.deepEqual(
				f.cli("acquire", f.input, false, fault, original),
				denied(limit),
				fault,
			);
			if (limit >= 3) {
				// The receiver committed but the installer has no local record.
				// A new process checks the same operation, never redelivers it.
				assert.equal(f.get("origin-ledger").state, "taken");
				assert.deepEqual(
					f.cli("acquire", undefined, false, undefined, original),
					denied(2),
					fault,
				);
			} else assert(!readdirSync(f.root).includes("origin-ledger"), fault);
			assert.deepEqual(f.get(configurationSource), before, fault);
			assert.deepEqual(readdirSync(original.journal), [], fault);
			assert(!readdirSync(f.root).includes(p3.name), fault);
		}
	});
}

test("p3 first node intake rechecks withdrawal before each write without reclaiming", (t) => {
	for (const completed of [0, 1, 2]) {
		const f = protectedRegistry(t);
		const original = { ...installerCommand(f), intake: true, audit: true };
		const fault = "withdrawn-" + (3 + completed);
		assert.deepEqual(f.cli("acquire", f.input, false, fault, original), [
			...originPrefix.slice(0, 2),
			...intakeSteps,
			["open"],
			...originPrefix.slice(2, 4),
			...checkedWrites.slice(0, 2 * completed + 1),
			["scope", 8],
		]);
		const taken = f.get("origin-ledger");
		assert.equal(taken.state, "taken");
		const source = f.get(configurationSource);
		const reserved = source.data[custodyKey];
		if (!completed) assert.equal(reserved, undefined);
		else
			assert.deepEqual(decodeJson(reserved), {
				operation: taken.binding.operation,
			});
		assert.equal(readdirSync(f.root).includes(p3.name), completed === 2);
		assert.deepEqual(
			readdirSync(original.journal).sort(),
			completed === 2
				? ["initial-registry.created", "initial-registry.started"]
				: ["initial-registry.started"],
		);
		assert.deepEqual(f.cli("acquire", undefined, false, undefined, original), [
			...originPrefix.slice(0, 2),
			["scope", 8],
		]);
		assert.deepEqual(f.get("origin-ledger"), taken);
		assert.deepEqual(f.get(configurationSource), source);
	}
});

test("p3 first node intake checks the original bytes and the selected registry before render", (t) => {
	for (const fault of [
		"changed",
		"extra-item",
		"repeated-key",
		"wrong-host",
		"extra-host",
		"empty",
		"replaced-file",
	]) {
		const f = protectedRegistry(t);
		const path = "material/node.json";
		const delivery = { ...f.input };
		if (fault === "changed") {
			const value = Buffer.from(delivery[path], "base64").toString();
			delivery[path] = Buffer.from(value + "\n").toString("base64");
		}
		if (fault === "extra-item") Object.assign(delivery, f.full);
		const other = "other.invalid";
		const docker = decodeJson(delivery[path]);
		if (fault === "wrong-host" || fault === "extra-host") {
			docker.auths[other] = docker.auths["registry.example"];
			if (fault === "wrong-host") delete docker.auths["registry.example"];
		}
		if (fault === "empty") docker.auths["registry.example"] = {};
		if (fault === "repeated-key") {
			const field = '"auths":' + JSON.stringify(docker.auths);
			const malformed = Buffer.from("{" + field + "," + field + "}").toString(
				"base64",
			);
			f.input[path] = delivery[path] = malformed;
		} else if (["wrong-host", "extra-host", "empty"].includes(fault))
			f.input[path] = delivery[path] = f.encode(docker);
		const original = { ...installerCommand(f), intake: true, audit: true };
		assert.deepEqual(
			f.cli("acquire", delivery, false, fault, original),
			[...originPrefix.slice(0, 2), ...intakeSteps, ["open"], ["scope", 8]],
			fault,
		);
		assert.equal(
			intakeCounts(original.env.NODE_V8_COVERAGE)(
				"preview-deploy-materials",
				"nodeDocuments",
			),
			0,
		);
		assert.deepEqual(readdirSync(original.journal), []);
		assert.equal(f.get("origin-ledger").state, "taken");
	}
});

test("p3 first node intake accepts delivery only at take across midnight on the same operation", (t) => {
	const f = protectedRegistry(t);
	f.settings.now = Date.parse("2026-12-25T23:59:59.999Z");
	f.put("held-item", f.input);
	const original = { ...installerCommand(f), intake: true, audit: true };
	assert.deepEqual(f.cli("acquire", undefined, true, "midnight", original), [
		...originPrefix.slice(0, 2),
		...intakeSteps,
		["open"],
		...originPrefix.slice(2, 4),
		...checkedWrites,
		["scope", 8],
	]);
	const origin = decodeJson(f.get(configurationSource).data[custodyKey]);
	assert.equal(origin.operation, f.get("origin-ledger").binding.operation);
	assert.equal(
		f.get(p3.name).data[".dockerconfigjson"],
		f.input["material/node.json"],
	);
});

test("p3 first node intake keeps the native receipt private on disconnect just after creation", (t) => {
	const f = protectedRegistry(t);
	const original = { ...installerCommand(f), intake: true };
	assert.deepEqual(
		f.cli("acquire", f.input, false, "disconnect-after-create", original),
		[
			...originPrefix.slice(0, 2),
			["open"],
			...originPrefix.slice(2, 6),
			["scope", 8],
		],
	);
	const journal = JSON.parse(
		readFileSync(join(original.journal, "initial-registry.created"), "utf8"),
	);
	assert.equal(journal.uid, f.get(p3.name).metadata.uid);
	assert.equal(
		journal.resourceVersion,
		f.get(p3.name).metadata.resourceVersion,
	);
	assert.deepEqual(decodeJson(f.get(configurationSource).data[custodyKey]), {
		operation: journal.operation,
	});
	assert.deepEqual(f.stage("acquire"), {
		code: rejectedMaterial,
		calls: originPrefix.slice(0, 2),
	});
});

test("p3 first node intake fences creation when the channel closes after reservation", (t) => {
	const f = protectedRegistry(t);
	const original = { ...installerCommand(f), intake: true };
	assert.deepEqual(
		f.cli("acquire", f.input, false, "disconnect-after-reserve", original),
		[
			...originPrefix.slice(0, 2),
			["open"],
			...originPrefix.slice(2, 5),
			["scope", 8],
		],
	);
	assert.deepEqual(readdirSync(original.journal), ["initial-registry.started"]);
	assert(!readdirSync(f.root).includes(p3.name));
	assert.equal(f.get(configurationSource).metadata.resourceVersion, "19");
});

function assertSelection(coverage, numbered, selected) {
	const count = intakeCounts(coverage);
	assert.equal(
		count("preview-configuration-package", "initialRegistryOperation"),
		numbered,
		"select the operation before considering the offer",
	);
	assert.equal(
		count("preview-deploy-materials", "provisionInitialNode"),
		selected,
	);
	assert.equal(count("preview-deploy-materials", "registeredFiles"), 0);
	assert.equal(count("preview-deploy-materials", "nodeDocuments"), 0);
	assert.equal(count("registry-bootstrap", "createInitialRegistrySecret"), 0);
}

for (const contents of ["no-path", "missing", "input", "full"]) {
	test("p3 node offer before delivery: ordinary CLI " + contents, (t) => {
		const f = protectedRegistry(t);
		assert.deepEqual(
			f.cli("acquire", f[contents], false, contents),
			f[contents] ? [["get", configurationSource]] : [],
		);
	});
}

for (const [fault, numbered, selected] of [
	["no-transport", 1, 1],
	["caller-input", 1, 1],
	["repeat", 1, 1],
	["whole", 1, 0],
	["other", 1, 0],
	["accessor", 1, 0],
	["proxy", 1, 0],
	["unregistered", 0, 0],
	["wrong-version", 0, 0],
]) {
	test("p3 node offer before delivery: " + fault, (t) => {
		const f = protectedRegistry(t);
		const coverage = mkdtempSync(join(f.root, "coverage-"));
		const before = f.get(configurationSource);
		const calls = [...originPrefix.slice(0, 2), ["registered"]];
		if (fault === "repeat") calls.push(["refused"]);
		if (fault === "wrong-version") f.draft.version = crypto.randomUUID();
		const input =
			fault === "whole"
				? f.full
				: fault === "other"
					? { "material/app.json": f.full["material/app.json"] }
					: f.input;
		const mode = ["no-transport", "unregistered"].includes(fault)
			? fault
			: "caller-input";
		assert.deepEqual(
			f.stage("acquire", mode, {
				withoutTransport: true,
				accessor: fault === "accessor",
				proxy: fault === "proxy",
				repeat: fault === "repeat",
				input,
				coverage,
			}),
			{ code: rejectedMaterial, calls: fault === "wrong-version" ? [] : calls },
		);
		assertSelection(coverage, numbered, selected);
		assert.deepEqual(f.get(configurationSource), before);
	});
}

function priorOperation(f, source) {
	const review = reviewedP3Fixture(f.settings);
	const { executorSha, reviewId } = readReviewedP3Scope(
		review.get,
		review.executorSha,
		"acquire",
		review.now,
	);
	const previousVersion = f.old.version;
	const operation = initialRegistryOperation(
		f.draft,
		source.metadata.uid,
		reviewId,
		executorSha,
		previousVersion,
	);
	return { reviewId, executorSha, previousVersion, operation };
}

for (const [fault, steps, numbered = 0, selected = 0] of [
	["absent", 2, 1, 1],
	["input", 2, 1, 1],
	["full", 2, 1, 1],
	["alias", 0],
	["digest", 0],
	["replaced-draft", 0],
	["read-only-draft", 2, 1, 1],
	["large-draft", 2, 1, 1],
	["oversized-draft", 0],
	["session-plan", 0],
	["agent-plan", 0],
	["session-receipt", 0],
	["agent-receipt", 0],
	["duplicate", 0],
	["material-version", 0],
	["configuration-version", 0],
	["other-registry", 2],
	["other-node", 2],
	["wrong-user", 1],
	["expired-review", 1],
	["lost-review", 1],
	["wrong-source", 2],
	["lost-source", 2],
	["reserved", 2],
	["conflict", 2],
	["started", 2, 1],
	["created", 2, 1],
]) {
	test("p3 installer command before receipt: " + fault, (t) => {
		const f = protectedRegistry(t);
		if (fault === "configuration-version")
			f.draft.version = crypto.randomUUID();
		if (fault === "material-version") {
			const file = "environments/p3/deploy-materials.json";
			f.draft.files[file] = f.encode({
				...decodeJson(f.draft.files[file]),
				version: crypto.randomUUID(),
			});
		}
		if (fault === "other-registry" || fault === "other-node") {
			const file = "environments/p3/lane.json";
			const lane = decodeJson(f.draft.files[file]);
			if (fault === "other-registry") {
				for (const field of ["pullPrefix", "releasePullPrefix"])
					lane.images[field] = lane.images[field].replace(
						"registry.example",
						"other.example",
					);
			} else {
				const manifest = ".secrets/p3/secrets.json";
				const { items } = decodeJson(f.draft.files[manifest]);
				items.other = items[lane.images.pullSecret];
				delete items[lane.images.pullSecret];
				lane.images.pullSecret = "other";
				f.draft.files[manifest] = f.encode({ items });
			}
			f.draft.files[file] = f.encode(lane);
		}
		const before = f.get(configurationSource);
		if (fault === "reserved" || fault === "conflict") {
			const { operation } = priorOperation(f, before);
			before.data[custodyKey] = f.encode({
				operation: fault === "reserved" ? operation : "4".repeat(64),
			});
			f.put(configurationSource, before);
		}
		const original = installerCommand(f, fault);
		const journal = readdirSync(original.journal);
		const contents =
			fault === "absent" ? undefined : fault === "full" ? f.full : f.input;
		assert.deepEqual(f.cli("acquire", contents, false, fault, original), [
			...originPrefix.slice(0, steps),
			["scope", fault === "alias" ? 0 : 8],
		]);
		assertSelection(original.env.NODE_V8_COVERAGE, numbered, selected);
		assert.deepEqual(f.get(configurationSource), before);
		assert.deepEqual(readdirSync(original.journal), journal);
		assert(!readdirSync(f.root).includes(p3.name));
	});
}

test("p3 installer command cannot substitute for sealed ordinary supply", (t) => {
	const f = protectedRegistry(t);
	// Start with a synthetic *prior* retained response at the source. This
	// exercises the ordinary consumer, not creation or the right to take.
	const source = f.get(configurationSource);
	const { reviewId, executorSha, previousVersion, operation } = priorOperation(
		f,
		source,
	);
	const receipt = "c".repeat(64);
	const supplied = suppliedInitialRegistry(
		operation,
		receipt,
		Buffer.from(f.input["material/node.json"], "base64"),
	);
	source.metadata.resourceVersion = "20";
	source.data[custodyKey] = f.encode({
		reviewId,
		executorSha,
		previousVersion,
		operation,
		receipt,
		supplied,
	});
	f.put(configurationSource, source);
	assert.deepEqual(f.stage("configure"), {
		calls: [
			["get", configurationSource],
			["replace", configurationSource],
			["get", configurationSource],
		],
	});
	const original = installerCommand(f);
	assert.deepEqual(f.cli("supply", f.full, false, undefined, original), [
		["scope", 8],
	]);
	assertSelection(original.env.NODE_V8_COVERAGE, 0, 0);
	assertSealedSupply(f);
});

// All of these stop before receipt with the same public error. Count the
// actual operation function in the unmodified child, not just its exit code.
for (const scenario of [
	"missing capacity",
	"missing settings",
	"invalid placement token",
	"invalid executor placement",
	"missing DNS",
	"host instead of model IP",
	"wrong relay port",
	"wrong resource limit",
	"projected capacity",
	"plain capacity",
]) {
	test("p3 acquisition capacity before numbering: " + scenario, (t) => {
		const f = protectedRegistry(t);
		const draft = structuredClone(f.draft);
		const file = ".secrets/p3/config/worker/session-capacity.json";
		const capacity = decodeJson(draft.files[file]);
		if (scenario === "invalid placement token")
			capacity.resourceProfileRef = "@@AGENT_INFRA_UNKNOWN@@";
		if (scenario === "invalid executor placement")
			capacity.codexSessionExecutor = {
				resources: capacity.resources,
				placement: { architecture: "arm64" },
			};
		if (scenario === "missing DNS") delete capacity.dnsEgress;
		if (scenario === "host instead of model IP")
			capacity.modelEgress[0].destination.ip = "relay.example.test";
		if (scenario === "wrong relay port") capacity.modelEgress[0].port = 8443;
		if (scenario === "wrong resource limit")
			capacity.resources.limits.cpu = "2";
		if (scenario === "projected capacity")
			capacity.dnsEgress = [
				{
					namespace: "@@AGENT_INFRA_NAMESPACE@@",
					podLabels: {
						cluster: "@@AGENT_INFRA_CLUSTER_UID@@",
						space: "@@AGENT_INFRA_NAMESPACE_UID@@",
						installation: "@@AGENT_INFRA_INSTALLATION_ID@@",
						source: "@@AGENT_INFRA_SOURCE_SHA@@",
					},
				},
			];
		draft.files[file] = f.encode(capacity);
		if (scenario === "missing capacity") delete draft.files[file];
		if (scenario === "missing settings")
			delete draft.files["environments/p3/template-preflight.json"];

		const before = f.get(configurationSource);
		const coverage = mkdtempSync(join(f.root, "coverage-"));
		assert.deepEqual(
			f.stage("acquire", "no-transport", {
				draft,
				withoutTransport: true,
				coverage,
			}),
			{
				code: rejectedMaterial,
				calls: [...originPrefix.slice(0, 2), ["registered"]],
			},
		);
		assert.deepEqual(f.get(configurationSource), before);
		assert(
			!existsSync(
				join(f.root, ".local/state/agent-infra/private/inbox/supply"),
			),
		);
		const count = intakeCounts(coverage);
		assert.equal(
			count("preview-registry-bootstrap", "verifyInitialRegistryDraft"),
			1,
		);
		assert.equal(count("preview-deploy-materials", "packageRegistration"), 1);
		assert.equal(count("preview-deploy-materials", "registeredFiles"), 0);
		assert.equal(count("preview-deploy-materials", "nodeDocuments"), 0);
		const numbered = count(
			"preview-configuration-package",
			"initialRegistryOperation",
		);
		assert.equal(
			numbered,
			Number(["plain capacity", "projected capacity"].includes(scenario)),
			"initialRegistryOperation",
		);
	});
}

test("p3 intake keeps the command inbox closed for the old source and an unfinished reservation", (t) => {
	const f = protectedRegistry(t);
	const source = f.get(configurationSource);
	const onlySource = [["get", configurationSource]];
	assert.deepEqual(f.cli("acquire", f.input), onlySource);
	for (const [path, bytes] of Object.entries(f.old.files)) {
		const file = join(f.root, "acquire", path);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(file, Buffer.from(bytes, "base64"), { mode: 0o600 });
	}
	assert.deepEqual(f.cli("acquire", f.full), onlySource);
	assert.deepEqual(f.get(configurationSource), source);
	assert.deepEqual(f.stage("acquire", "lost-reserve"), {
		code: rejectedMaterial,
		calls: originPrefix.slice(0, 5),
	});
	const reserved = f.get(configurationSource);
	assert.deepEqual(f.cli("acquire", f.input), onlySource);
	assert.deepEqual(f.get(configurationSource), reserved);
});

test("p3 intake opens only the sealed command delivery and retains the ordinary source checks", (t) => {
	const f = protectedRegistry(t);
	assert.deepEqual(f.stage("acquire"), { calls: originPrefix });
	assert.equal(f.stage("configure").code, undefined);
	assertSealedSupply(f);
});

function assertSealedSupply(f) {
	const checked = [
		["get", configurationSource],
		["get", "kube-system"],
		["get", p3.namespace],
	];
	for (const fault of ["missing-origin", "wrong-source"]) {
		assert.deepEqual(f.cli("supply", f.full, false, fault), checked);
	}
	const opened = [...checked, ["open"]];
	assert.deepEqual(f.cli("supply", f.input), opened);
	const reader = ["get", materialSource + "-reader"];
	assert.deepEqual(f.cli("supply", f.full, true), [
		...opened,
		reader,
		reader,
		["get", materialSource],
		["replace", materialSource],
		["get", materialSource],
		reader,
		reader,
		reader,
		reader,
	]);
}

test("p3 intake rejects caller-supplied holders and counts before taking a delivery", (t) => {
	const f = protectedRegistry(t);
	const source = f.get(configurationSource);
	for (const fault of [
		"no-transport",
		"caller-functions",
		"caller-counts",
		"caller-input",
	]) {
		assert.deepEqual(
			f.stage("acquire", fault, { withoutTransport: true }),
			{
				code: rejectedMaterial,
				calls: [...originPrefix.slice(0, 2), ["registered"]],
			},
			fault,
		);
		assert.deepEqual(f.get(configurationSource), source);
		assert(!readdirSync(f.root).includes(p3.name));
		for (const dir of readdirSync(f.root).filter((s) =>
			s.startsWith("private-"),
		))
			assert.deepEqual(readdirSync(join(f.root, dir)), []);
	}
});

test("p3 intake selects one node and its original operation before isolated receipt", (t) => {
	const f = protectedRegistry(t);
	const source = f.get(configurationSource);
	const prefix = originPrefix.slice(0, 2);
	const trace = { trace: true };
	const reject = (fault, steps, change) => {
		assert.deepEqual(
			f.stage("acquire", fault, { ...trace, ...change }),
			{ code: rejectedMaterial, calls: [...prefix, ...steps] },
			fault,
		);
	};
	const changed = structuredClone(f.draft);
	const path = "environments/p3/deploy-materials.json";
	const registration = decodeJson(changed.files[path]);
	delete registration.files["material/app.json"];
	changed.files[path] = f.encode(registration);
	reject("registration", [], { draft: changed });
	const single = [["receive"]];
	for (const fault of ["lost-take", "also-application"]) {
		const other = protectedRegistry(t);
		const change = fault === "also-application" ? { input: other.full } : {};
		assert.deepEqual(other.stage("acquire", fault, { ...trace, ...change }), {
			code: rejectedMaterial,
			calls: [...prefix, ...single],
		});
		assert.deepEqual(other.stage("acquire", undefined, trace), {
			code: rejectedMaterial,
			calls: prefix,
		});
		assert(!Object.hasOwn(other.get(configurationSource).data, custodyKey));
	}
	assert.deepEqual(f.get(configurationSource), source);
	assert.deepEqual(f.stage("acquire", undefined, trace), {
		calls: [...prefix, ...single, ...originPrefix.slice(2)],
	});
	reject("already-held", []);
});

test("p3 custody validates the original installer and group before any source read", (t) => {
	const f = protectedRegistry(t);
	const changed = structuredClone(f.originals);
	changed.session.planSha256 = "0".repeat(64);
	const fail = (fault, n, overrides) =>
		assert.deepEqual(
			f.stage("acquire", fault, overrides),
			{ code: rejectedMaterial, calls: originPrefix.slice(0, n) },
			fault,
		);
	fail("bad-plan", 0, { originals: changed });
	fail("expired-before-review", 0);
	fail("wrong-client", 0);
	for (const fault of [
		"missing-user",
		"wrong-user",
		"wrong-groups",
		"expired-review",
		"lost-review",
	])
		fail(fault, 1);
	for (const fault of ["wrong-source", "missing-revision", "lost-source"])
		fail(fault, 2);
	for (const [fault, count] of [
		["wrong-cluster", 3],
		["wrong-namespace", 4],
	]) {
		const other = protectedRegistry(t);
		assert.deepEqual(other.stage("acquire", fault), {
			code: rejectedMaterial,
			calls: originPrefix.slice(0, count),
		});
		assert(!Object.hasOwn(other.get(configurationSource).data, custodyKey));
	}
	fail("premature-application", 2, { input: f.full });
	assert(!Object.hasOwn(f.get(configurationSource).data, custodyKey));
});

test("p3 custody keeps the original operation prefix on conflict, loss and interrupted retention", (t) => {
	for (const [fault, count] of [
		["conflict", 5],
		["lost-reserve", 5],
		["lost-create", 6],
		["interrupted-journal", 6],
		["interrupted", 7],
		["lost-retention", 7],
	]) {
		const f = protectedRegistry(t);
		assert.deepEqual(
			f.stage("acquire", fault),
			{ code: rejectedMaterial, calls: originPrefix.slice(0, count) },
			fault,
		);
		const current = f.get(configurationSource);
		const marker = current.data[custodyKey];
		if (fault === "conflict") {
			assert.equal(marker, undefined);
			continue;
		}
		const retained = decodeJson(marker);
		assert.match(retained.operation, /^[0-9a-f]{64}$/);
		assert.equal(Boolean(retained.receipt), fault === "lost-retention");
		assert.deepEqual(f.stage("acquire"), {
			code: rejectedMaterial,
			calls: originPrefix.slice(0, 2),
		});
		assert.deepEqual(f.get(configurationSource), current);
	}
});

for (const fault of ["race-take", "race"]) {
	test("p3 only one installer takes and reserves the node: " + fault, (t) => {
		const f = protectedRegistry(t);
		const result = f.stage("acquire", fault);
		const refused = { calls: originPrefix.slice(0, 2), code: rejectedMaterial };
		const winner = { calls: originPrefix };
		assert.deepEqual(
			result,
			fault === "race-take"
				? { ...refused, rival: winner }
				: { ...winner, rival: refused },
		);
		assert.equal(f.get(configurationSource).metadata.resourceVersion, "20");
		assert.equal(f.get(p3.name).metadata.resourceVersion, "42");
	});
}

test("p3 custody rejects an unregistered wrapper before reading from it or supplying material", (t) => {
	const f = protectedRegistry(t);
	assert.deepEqual(f.stage("acquire"), { calls: originPrefix });
	assert.equal(f.stage("configure").code, undefined);
	const before = f.get(materialSource);
	assert.deepEqual(f.stage("supply", "unregistered"), {
		code: rejectedMaterial,
		calls: [["get", configurationSource]],
	});
	assert.deepEqual(f.get(materialSource), before);
});

test("p3 custody refuses a consumed installer callback without another request", (t) => {
	const f = protectedRegistry(t);
	assert.deepEqual(f.stage("acquire", "consumed"), {
		code: rejectedMaterial,
		calls: originPrefix,
	});
});

test("p3 custody stops stale configuration or mismatched supply before their writes", (t) => {
	const f = protectedRegistry(t);
	assert.deepEqual(f.stage("acquire"), { calls: originPrefix });
	const drift = structuredClone(f.draft);
	drift.files["values-generic-chart-p3.yaml"] = f.encode({ drift: true });
	for (const fault of ["draft", "wrong-source", "missing-origin"]) {
		const attempt = f.stage(
			"configure",
			fault,
			fault === "draft" ? { draft: drift } : {},
		);
		assert(attempt.code);
		assert.deepEqual(attempt.calls, [["get", configurationSource]]);
	}
	assert.equal(f.stage("configure").code, undefined);
	const changed = {
		...f.full,
		"material/node.json": f.encode({ different: true }),
	};
	for (const [fault, count] of [
		["bytes", 3],
		["missing-origin", 3],
		["missing-reader", 4],
		["missing-material", 6],
		["different-installation", 6],
	]) {
		const attempt = f.stage(
			"supply",
			fault,
			fault === "bytes" ? { input: changed } : {},
		);
		assert.equal(attempt.code, rejectedMaterial, fault);
		assert.equal(attempt.calls.length, count);
		assert(attempt.calls.every(([verb]) => verb === "get"));
	}
	assert.equal(f.get(materialSource).metadata.resourceVersion, "18");
});

test("p3 custody reconciles only the same target after a lost publication and never sends it twice", (t) => {
	const f = protectedRegistry(t);
	for (const phase of ["acquire", "configure", "supply", "precheck"])
		assert.equal(f.stage(phase).code, undefined, phase);
	const publication = f.stage("publish", "lost-publish");
	assert.equal(publication.code, "PREVIEW_P3_PUBLICATION_UNCONFIRMED");
	assert.deepEqual(publication.calls, [
		["get", configurationSource],
		["get", deployInput],
		["get", configurationSource],
		["patch", deployInput],
		["get", deployInput],
	]);
	const before = f.get(deployInput);
	const duplicate = f.stage("publish");
	assert(duplicate.code);
	assert.deepEqual(duplicate.calls, [
		["get", configurationSource],
		["get", deployInput],
	]);
	assert.deepEqual(f.get(deployInput), before);
});
