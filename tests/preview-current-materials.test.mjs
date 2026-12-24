import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import {
	encodePreviewConfigurationPackage,
	previewConfigurationPackageBinding,
} from "../deploy/ack/preview-configuration-package.ts";
import { checkCurrentP3Materials } from "../deploy/ack/preview-current-materials.ts";
import { p3Application } from "../deploy/ack/preview-p3-sequence.ts";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const bytes = (value) => Buffer.from(`${JSON.stringify(value)}\n`);
const b64 = (data) => Buffer.from(data).toString("base64");
const encoded = (data) => b64(JSON.stringify(data));
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const home = "/synthetic";
const inbox = `${home}/.local/state/agent-infra/private/inbox/`;
const indexPath = `${inbox}index`;
const control = "agent-infra-preview-control";
const namespace = "agent-infra-preview-p3";
const configName = "p3-input-source";
const materialName = "p3-deploy-material-source";
const configurationMarker = "agent-infra.agora.io/preview-input-installation";
const materialMarker = "agent-infra.agora.io/preview-deploy-material-source";
const node = {
	name: "node-synthetic",
	key: ".dockerconfigjson",
	path: "material/node.json",
};
const application = {
	name: "app-synthetic",
	key: "file",
	path: "material/app.json",
	purpose: "application",
};
const prefix = "registry.invalid/repository/example";
const groups = ["synthetic-b", "synthetic-a"];
const username = "synthetic-installer";
const dispatch = "d".repeat(40);
const sourceSha = "b".repeat(40);
const canary = "never-return-the-fixture";
const expectedReads = [configName, materialName, materialName, configName];
const originalOrder = [
	"index",
	"descriptor",
	"configuration",
	"prepare",
	"sessionApproval",
	"sessionPlan",
	"sessionPolicy",
	"sessionBinding",
	"agentApproval",
	"agentPlan",
	"agentPolicy",
	"agentBinding",
	"delivery",
];
const totals = {
	accepted: 0,
	refused: 0,
	originals: 0,
	gets: 0,
	unexpected: 0,
};
const histogram = [0, 0, 0, 0, 0];

// All identifiers, file identities and bytes below are local constants. Use
// the native supply file, prepare stdout, ECI approvals, plans and .uid files.
// Never issue an auth review, run a provisioner or construct a supply receipt.
function fixture(change = {}) {
	const clusterUid = id(1);
	const controlUid = id(2);
	const installationId = id(3);
	const configurationUid = id(4);
	const namespaceUid = id(5);
	const installerSha256 = hash(username);
	const installerGroupsSha256 = hash(JSON.stringify([...groups].sort()));
	const host = {
		owner: 501n,
		home,
		clusterUid,
		controlUid,
		kubeconfigDigest: hash("synthetic-context"),
		identity: {
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: { userInfo: { username, groups: [...groups] } },
		},
	};
	const descriptor = {
		slot: "p3",
		privateSource: "a".repeat(40),
		repository: "ssh://git@repo.invalid/ai/helm.git",
		installerSha256,
		installerGroupsSha256,
		controlUid,
		legacyUid: id(6),
		keyFile: "unused",
		knownHostsFile: "unused",
		keyFingerprint: `SHA256:${"A".repeat(43)}`,
		storageClass: "fixture",
	};
	const lane = {
		environment: "p3",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: clusterUid },
		images: {
			pullPrefix: prefix,
			releasePullPrefix: `${prefix}/preview/p3`,
			pullSecret: node.name,
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			endpoint: "https://registry.invalid",
			imageReferencePrefix: "registry.invalid",
			repositories: ["repository/example/runtime"],
			credentialsSecretRef: { name: application.name, key: application.key },
		},
	};
	const identity = {
		schemaVersion: 1,
		environment: "p3",
		namespace,
		installationId,
	};
	const spec = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		version: id(7),
		files: { [node.path]: "json", [application.path]: "json" },
	};
	const manifest = {
		items: {
			[node.name]: {
				type: "kubernetes.io/dockerconfigjson",
				keys: { [node.key]: node.path },
			},
			[application.name]: {
				type: "Opaque",
				keys: { [application.key]: application.path },
			},
			ordinary: { keys: {} },
		},
	};
	const delivery = {
		[node.path]: encoded({ synthetic: canary }),
		[application.path]: encoded({ application: true }),
	};
	for (let i = 0; i < 19; i++) {
		const path = `material/example-${i}`;
		spec.files[path] = "text";
		manifest.items.ordinary.keys[`key${i}`] = path;
		delivery[path] = b64(`fixture-${i}`);
	}
	if (change.profile) {
		for (let i = 0; i < 3; i++) {
			delete spec.files[`material/example-${i}`];
			delete delivery[`material/example-${i}`];
			delete manifest.items.ordinary.keys[`key${i}`];
		}
		const database = "material/postgres-initialization.sql";
		spec.files[database] = "role-passwords";
		manifest.items.ordinary.keys.key0 = database;
		delivery[database] = encoded({
			PLATFORM: canary,
			DIRECTORY_MIGRATION: canary,
			DIRECTORY_RUNTIME: canary,
		});
		spec.files["material/relay-key"] = "text";
		delivery["material/relay-key"] = b64(canary);
		spec.files["config/api/storage.json"] = "json";
		delivery["config/api/storage.json"] = encoded({ fixture: true });
	}
	change.package?.({ lane, identity, spec, manifest, delivery });
	const pkg = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		version: id(8),
		sourceSha,
		files: {
			"values-p3.yaml": encoded({}),
			"values-generic-chart-p3.yaml": encoded({}),
			"environments/p3/lane.json": encoded(lane),
			"environments/p3/deploy-materials.json": encoded(spec),
			".secrets/p3/secrets.json": encoded(manifest),
			".secrets/p3/material/installation.json": encoded(identity),
		},
	};
	for (const name of [
		"certificate.json",
		"deploy-access.yaml",
		"status-access.yaml",
		"template-preflight.json",
		"postgres-initialization.json",
		"oidc-acceptance.json",
		"operator/preview-source-sampling.json",
	])
		pkg.files[`environments/p3/${name}`] = encoded({});
	for (const name of [
		"oidc.json",
		"configuration.mjs",
		"session-capacity.json",
		"skill-policy.mjs",
		"worker-network.mjs",
		"skill-scanner.mjs",
	])
		pkg.files[`.secrets/p3/config/api/${name}`] = encoded({});
	if (change.profile) {
		delete pkg.files[".secrets/p3/config/api/session-capacity.json"];
		pkg.files[".secrets/p3/config/api/file-deployment.json"] = encoded({
			storage: { credentialsFile: "/app/deployment/storage.json" },
		});
		pkg.files["environments/p3/postgres-initialization.json"] = b64(
			bytes({
				adminRole: "synthetic",
				platform: { database: "platform", role: "synthetic-a" },
				directoryMigration: { database: "directory", role: "synthetic-b" },
				directoryRuntime: { database: "directory", role: "synthetic-c" },
			}),
		);
	}
	change.configuration?.(pkg);
	const packed = encodePreviewConfigurationPackage(pkg);
	const binding = previewConfigurationPackageBinding(pkg, packed);
	const preparation = {
		slot: "p3",
		command: "prepare-namespace",
		passed: true,
		executor: { dispatchSha: dispatch, sha: dispatch, relation: "dispatch" },
		state: "namespace-prepared",
		namespace,
		namespaceUid,
		sourceSha: p3Application,
	};
	change.prepare?.(preparation);
	const records = new Map();
	const put = (name, path, data) => {
		const entry = {
			name,
			realpath: path,
			directory: { uid: 501n, mode: 0o40700n, dev: 1n, ino: 81n },
			bytes: data,
			stat: {
				dev: 1n,
				ino: BigInt(records.size + 1),
				ctimeNs: 1n,
				mtimeNs: 2n,
				uid: 501n,
				nlink: 1n,
				mode: 0o100600n,
			},
		};
		records.set(path, entry);
		return { path, sha256: hash(data) };
	};
	const descriptorRef = put(
		"descriptor",
		`${inbox}installer`,
		bytes(descriptor),
	);
	const configuration = put(
		"configuration",
		`${inbox}configuration`,
		change.compressed ? packed : bytes(pkg),
	).path;
	const supplied = put(
		"delivery",
		`${inbox}original`,
		change.supply?.(delivery) ?? bytes(delivery),
	);
	const prepare = {
		...put("prepare", `${home}/prepare`, bytes(preparation)),
		namespaceUid,
		attempt: "123/1",
	};
	function admission(family, agent) {
		const directory = `${home}/${family}`;
		const request = {
			slot: "p3",
			sourceSha: p3Application,
			executorSha: "e".repeat(40),
			privateSha: sourceSha,
			namespaceUid,
			installationId,
			branch: "main",
			prepareAttempt: "123/1",
			configurationVersion: pkg.version,
			...(agent ? { admission: "agent" } : {}),
		};
		change.request?.(request, family);
		const approval = put(
			`${family}Approval`,
			`${home}/${family}-approval`,
			bytes(request),
		);
		const plan = {
			request,
			resources: [null, null],
			clusterUid,
			predecessor: null,
			definitions: hash(family),
			nonce: id(agent ? 10 : 9),
			descriptorDigest: descriptorRef.sha256,
			kubeconfigDigest: host.kubeconfigDigest,
			privateSource: hash(JSON.stringify([configurationUid, binding])),
		};
		change.plan?.(plan, family);
		const planSha256 = put(
			`${family}Plan`,
			`${directory}/session-eci-plan.json`,
			bytes(plan),
		).sha256;
		const uids = agent ? [id(11), id(12)] : [id(13), id(14)];
		const resource = agent ? "validatingadmission" : "mutatingadmission";
		for (const [i, suffix] of ["policies", "policybindings"].entries())
			put(
				family + (i ? "Binding" : "Policy"),
				`${directory}/${resource}${suffix}.uid`,
				bytes({ planId: planSha256, uid: uids[i] }),
			);
		return { approval, directory, planSha256, uids };
	}
	const index = {
		schemaVersion: 1,
		slot: "p3",
		purpose: "node-pull",
		pullPrefix: prefix,
		node: { ...node },
		application: { ...application },
		descriptor: descriptorRef.path,
		installerSha256,
		installerGroupsSha256,
		controlUid,
		configuration,
		configurationUid,
		packageSha256: binding.packageSha256,
		clusterUid,
		installationId,
		delivery: supplied.path,
		deliverySha256: supplied.sha256,
		materialVersion: spec.version,
		prepare,
		session: admission("session", false),
		agent: admission("agent", true),
	};
	change.index?.(index);
	const approved = put("index", indexPath, bytes(index)).sha256;
	change.host?.(host);
	const secret = (name, uid, annotations, data) => ({
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		data,
		metadata: {
			name,
			namespace: control,
			uid,
			resourceVersion: "123",
			annotations,
		},
	});
	const config = secret(
		configName,
		configurationUid,
		{ [configurationMarker]: installationId },
		{
			"configuration-package": b64(packed),
			"configuration-binding.json": encoded(binding),
			"oidc-acceptance.json": encoded({}),
		},
	);
	// Independent golden digests for both native v1 mappings.
	const materialBinding = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		...(spec.namespaceUid ? { namespaceUid: spec.namespaceUid } : {}),
		version: spec.version,
		clusterUid,
		configSha256: change.profile
			? "87ea099dd225dddc31400d8a6cc9826a98850264473a54139976e4fe39aecdd3"
			: "927e4e8ef42c1b9ed93ddab41bbeee593df35f62f2d841e4e909ce5b96fed678",
	};
	const material = secret(
		materialName,
		id(15),
		{ [materialMarker]: "p3" },
		{
			"binding.json": encoded(materialBinding),
			"material.json": encoded(delivery),
		},
	);
	const controller = new AbortController();
	if (change.cancel) controller.abort();
	const gets = [];
	const originals = [];
	let unexpected = 0;
	const io = {
		installer() {
			return host;
		},
		original(path) {
			const entry = records.get(path);
			originals.push(entry?.name);
			const result = change.original?.(entry, originals.length, controller);
			return result === undefined ? entry : result;
		},
		getSecret(ns, name) {
			if (ns !== control || name !== expectedReads[gets.length]) unexpected++;
			gets.push(name);
			const secret = structuredClone(name === configName ? config : material);
			const result = change.source?.(secret, gets.length, controller, host);
			return result ?? bytes(secret);
		},
	};
	// Count even an attempted write or fallback that the checker catches.
	const reader = new Proxy(Object.freeze(io), {
		get(target, key) {
			if (!Object.hasOwn(target, key)) unexpected++;
			return Reflect.get(target, key);
		},
	});
	const result = checkCurrentP3Materials(
		reader,
		indexPath,
		change.pin ?? approved,
		controller.signal,
	);
	return { result, gets, originals, unexpected };
}

function scenario(title, change, expected, amount = 0, originalCount = null) {
	test(title, () => {
		const { result, gets, originals, unexpected } = fixture(change);
		const passed = expected === "CURRENT_ONLY";
		const yes = passed ? true : null;
		assert.deepEqual(result, {
			history: "unknown",
			deploymentBound: false,
			currentConsistent: passed,
			configurationMatches: yes,
			deliveryMatches: yes,
			nodeUnique: yes,
			applicationIndependent: yes,
			installationMatches: yes,
			reason: expected,
		});
		assert.equal(unexpected, 0);
		assert.deepEqual(gets, expectedReads.slice(0, amount));
		assert.deepEqual(
			originals,
			[...originalOrder, ...originalOrder, ...originalOrder].slice(
				0,
				originalCount ?? originals.length,
			),
		);
		if (passed) assert.equal(originals.length, originalOrder.length * 3);
		if (gets.length) assert.ok(originals.length >= originalOrder.length * 2);
		if (!passed && expected.includes("APPROVAL") && !change.original)
			assert.ok(!originals.includes("delivery"));
		totals[passed ? "accepted" : "refused"]++;
		totals.gets += gets.length;
		totals.originals += originals.length;
		totals.unexpected += unexpected;
		histogram[gets.length]++;
	});
}
after(() =>
	console.log(
		"Synthetic read counts",
		JSON.stringify({ ...totals, histogram }),
	),
);

scenario(
	"native JSON supply and prepare, separate ECI approvals, no historical receipt",
	{},
	"CURRENT_ONLY",
	4,
);
scenario(
	"original compressed package and unchanged material source without a prior material UID",
	{ compressed: true },
	"CURRENT_ONLY",
	4,
);

scenario(
	"native fixed and role targets plus exact initialization text",
	{ profile: true },
	"CURRENT_ONLY",
	4,
);
scenario(
	"incomplete initialization metadata",
	{
		profile: true,
		configuration: (p) => {
			p.files["environments/p3/postgres-initialization.json"] = encoded({});
		},
	},
	"INITIALIZATION_INVALID",
);
scenario(
	"wrong native initialization shape",
	{
		profile: true,
		package: ({ delivery }) => {
			delivery["material/postgres-initialization.sql"] = encoded({});
		},
	},
	"DELIVERY_INVALID",
);
scenario(
	"changed initialization text with the same mapping",
	{
		profile: true,
		configuration: (p) => {
			const key = "environments/p3/postgres-initialization.json";
			p.files[key] = b64(Buffer.from(p.files[key], "base64").toString().trim());
		},
	},
	"MATERIAL_SOURCE_MISMATCH",
	2,
);
scenario(
	"opaque side data with invalid encoding",
	at(1, (s) => {
		s.data["oidc-acceptance.json"] = "!";
	}),
	"CONFIGURATION_SOURCE_INVALID",
	1,
);

scenario("no independent digest", { pin: "" }, "APPROVAL_REQUIRED");
scenario(
	"approval digest mismatch",
	{ pin: hash("other") },
	"APPROVAL_CHANGED",
);
scenario("aborted before reading inputs", { cancel: true }, "INTERRUPTED");

// Recompute the package and plan digests before invoking the checker. All
// three refusals must stop after the index, descriptor and original package.
scenario(
	"first package rejects pkg.namespaceUid even when every UID agrees",
	{
		package({ identity, spec }) {
			identity.namespaceUid = id(5);
			spec.namespaceUid = id(5);
		},
		configuration(pkg) {
			pkg.namespaceUid = id(5);
		},
	},
	"CONFIGURATION_MISMATCH",
	0,
	3,
);
scenario(
	"first package rejects installation.json namespaceUid alone",
	{
		package({ identity }) {
			identity.namespaceUid = id(5);
		},
	},
	"CONFIGURATION_INVALID",
	0,
	3,
);
scenario(
	"first package rejects installation.json createdAt from material generation",
	{
		package({ identity }) {
			identity.createdAt = "2026-12-17T08:35:10.012Z";
		},
	},
	"INSTALLATION_MISMATCH",
	0,
	3,
);

// Mutate the approved originals (including their independent pins). Detect
// cross-record inconsistencies even when each individual hash still matches.
function mutate(part, field, value, expected) {
	scenario(
		[part, field, expected].join(" "),
		{
			[part](input) {
				const path = field.split("/");
				const leaf = path.pop();
				const target = path.reduce((obj, key) => obj[key], input);
				if (value === undefined) delete target[leaf];
				else target[leaf] = value;
			},
		},
		expected,
	);
}
for (const [field, value, expected] of [
	["identity", undefined, "INSTALLER_UNVERIFIED"],
	[
		"identity/status/userInfo/username",
		"github:fixture",
		"INSTALLER_UNVERIFIED",
	],
	["identity/status/userInfo/username", "other", "INSTALLER_MISMATCH"],
	["identity/status/userInfo/groups", ["other"], "INSTALLER_MISMATCH"],
	["controlUid", id(98), "INSTALLER_MISMATCH"],
	["clusterUid", id(98), "INSTALLER_MISMATCH"],
	["kubeconfigDigest", hash("foreign"), "SESSION_PLAN_MISMATCH"],
])
	mutate("host", field, value, expected);
for (const [field, value, expected] of [
	["purpose", "application", "APPROVAL_INVALID"],
	["deliverySha256", undefined, "APPROVAL_INVALID"],
	["deliverySha256", hash("different"), "DELIVERY_CHANGED"],
	["packageSha256", undefined, "APPROVAL_INVALID"],
	["packageSha256", hash("other"), "CONFIGURATION_MISMATCH"],
	["installationId", id(88), "CONFIGURATION_MISMATCH"],
	["configurationUid", undefined, "APPROVAL_INVALID"],
	["configurationUid", id(97), "SESSION_PLAN_MISMATCH"],
	["materialVersion", id(89), "REGISTRATION_MISMATCH"],
	["pullPrefix", "registry.invalid/other", "PROJECT_MISMATCH"],
	["delivery", `${home}/outside`, "DELIVERY_REFERENCE_INVALID"],
	["node/name", "different", "NODE_SELECTION_MISMATCH"],
	["application/path", "material/example-2", "APPLICATION_CONFLICT"],
	["prepare/attempt", undefined, "PREPARE_APPROVAL_INVALID"],
	["agent/approval", undefined, "AGENT_APPROVAL_INVALID"],
	["session/planSha256", hash("other"), "SESSION_PLAN_MISMATCH"],
	["agent/uids/0", id(98), "AGENT_POLICY_MISMATCH"],
])
	mutate("index", field, value, expected);
for (const [field, value, expected] of [
	["spec/namespaceUid", id(5), "REGISTRATION_MISMATCH"],
	["lane/cluster/kubeSystemUid", id(88), "INSTALLATION_MISMATCH"],
	["lane/images/pullSecret", application.name, "NODE_SELECTION_MISMATCH"],
	[
		"manifest/items/ordinary/type",
		"kubernetes.io/dockerconfigjson",
		"NODE_SELECTION_MISMATCH",
	],
	["manifest/items/ordinary/keys/alias", node.path, "NODE_SELECTION_MISMATCH"],
	[
		"manifest/items/ordinary/keys/extra",
		"material/extra",
		"REGISTRATION_INCOMPLETE",
	],
	["manifest/items/ordinary/keys/key5", undefined, "REGISTRATION_INVALID"],
	[
		"lane/standardTemplateRegistry/credentialsSecretRef",
		{ name: node.name, key: node.key },
		"APPLICATION_CONFLICT",
	],
])
	mutate("package", field, value, expected);
for (const [field, value] of [
	["namespaceUid", id(87)],
	["executor", undefined],
	["installationId", id(3)],
	["passed", false],
])
	mutate("prepare", field, value, "PREPARE_MISMATCH");
for (const [field, value] of [
	["admission", "agent"],
	["prepareAttempt", "123/2"],
	["installationId", id(88)],
	["configurationVersion", id(96)],
	["privateSha", "a".repeat(40)],
])
	mutate("request", field, value, "SESSION_PLAN_MISMATCH");
for (const [field, value] of [
	["descriptorDigest", hash("other")],
	["privateSource", hash("other")],
	["predecessor", id(89)],
	["approved", true],
	["request/executorSha", "a".repeat(40)],
])
	mutate("plan", field, value, "SESSION_PLAN_MISMATCH");
mutate("plan", "nonce", id(83), "ADMISSION_REUSED");
scenario(
	"agent has no explicit purpose",
	{
		request: (r, f) => {
			if (f === "agent") delete r.admission;
		},
	},
	"AGENT_PLAN_MISMATCH",
);
scenario(
	"agent approved a different namespace",
	{
		request: (r, f) => {
			if (f === "agent") r.namespaceUid = id(96);
		},
	},
	"AGENT_PLAN_MISMATCH",
);
scenario(
	"shared namespace and control UID",
	{
		prepare: (p) => {
			p.namespaceUid = id(2);
		},
		index: (i) => {
			i.prepare.namespaceUid = id(2);
		},
	},
	"IDENTITY_COLLISION",
);
scenario(
	"19-entry package incomplete",
	{
		configuration: (p) => {
			delete p.files["environments/p3/status-access.yaml"];
		},
	},
	"CONFIGURATION_MISMATCH",
);
scenario(
	"21-entry registration incomplete",
	{
		package: ({ spec }) => {
			delete spec.files["material/example-3"];
		},
	},
	"REGISTRATION_MISMATCH",
);
scenario(
	"inconsistent approved format",
	{
		package: ({ spec }) => {
			spec.files[node.path] = "text";
		},
	},
	"REGISTRATION_INVALID",
);
scenario(
	"invalid JSON in native supply",
	{
		package: ({ delivery }) => {
			delivery[node.path] = b64("invalid");
		},
	},
	"DELIVERY_INVALID",
);
for (const path of [application.path, "material/example-3"])
	scenario(
		`node bytes reused in ${path}`,
		{
			package: ({ delivery }) => {
				delivery[path] = delivery[node.path];
			},
		},
		"NODE_CONTENT_SHARED",
	);
scenario(
	"success marker cannot substitute for native supply",
	{ supply: () => Buffer.from("PREVIEW_DEPLOY_MATERIAL_PROVISIONED\n") },
	"DELIVERY_INVALID",
);
scenario(
	"unsupported supply shape",
	{ supply: () => bytes({ state: "success" }) },
	"DELIVERY_INCOMPLETE",
);
scenario(
	"same count but substituted file",
	{
		package: ({ delivery }) => {
			delete delivery["material/example-1"];
			delivery["material/extra"] = b64("extra");
		},
	},
	"DELIVERY_INCOMPLETE",
);
scenario(
	"noncanonical input",
	{
		package: ({ delivery }) => {
			delivery[node.path] += "\n";
		},
	},
	"DELIVERY_INVALID",
);
scenario(
	"duplicate key with identical bytes",
	{
		supply: (d) =>
			Buffer.from(
				`{"material/node.json":${JSON.stringify(d[node.path])},${JSON.stringify(d).slice(1)}`,
			),
	},
	"DELIVERY_INVALID",
);
scenario(
	"missing binding receipt",
	{ original: (e) => (e.name === "sessionBinding" ? null : undefined) },
	"SESSION_BINDING_MISSING",
);
scenario(
	"hard link",
	{
		original: (e) => {
			if (e.name === "descriptor") e.stat.nlink = 2n;
		},
	},
	"DESCRIPTOR_UNPROTECTED",
);
scenario(
	"group-readable directory",
	{
		original: (e) => {
			e.directory.mode = 0o40750n;
		},
	},
	"APPROVAL_UNPROTECTED",
);
scenario(
	"different file owner",
	{
		original: (e) => {
			e.stat.uid = 502n;
		},
	},
	"APPROVAL_UNPROTECTED",
);
scenario(
	"link traversal",
	{
		original: (e) => {
			e.realpath = "/other";
		},
	},
	"APPROVAL_UNPROTECTED",
);
for (const [round, gets] of [
	[2, 0],
	[3, 4],
]) {
	scenario(
		`identical bytes but replaced file on round ${round}`,
		{
			original: (e, n) => {
				if (n === (round - 1) * originalOrder.length + 1) e.stat.ino++;
			},
		},
		"ORIGINAL_CHANGED",
		gets,
	);
	scenario(
		`original delivery drift on round ${round}`,
		{
			original: (e, n) => {
				if (n === round * originalOrder.length) e.bytes = bytes({});
			},
		},
		"ORIGINAL_CHANGED",
		gets,
	);
}
for (const [n, gets] of [
	[5, 0],
	[39, 4],
])
	scenario(
		`interrupt at input ${n}`,
		{
			original: (_e, read, c) => {
				if (n === read) c.abort();
			},
		},
		"INTERRUPTED",
		gets,
	);

function at(number, edit) {
	return {
		source: (item, n, controller, host) => {
			if (n === number) return edit(item, controller, host);
		},
	};
}
function changeData(item, key, edit) {
	const data = JSON.parse(Buffer.from(item.data[key], "base64").toString());
	edit(data);
	item.data[key] = encoded(data);
}

for (const [n, name] of [
	[1, "CONFIGURATION"],
	[2, "MATERIAL"],
]) {
	for (const [field, edit] of [
		[
			"API version",
			(s) => {
				s.apiVersion = "v2";
			},
		],
		[
			"kind",
			(s) => {
				s.kind = "ConfigMap";
			},
		],
		[
			"type",
			(s) => {
				s.type = "kubernetes.io/dockerconfigjson";
			},
		],
		[
			"name",
			(s) => {
				s.metadata.name = "other";
			},
		],
		[
			"control namespace",
			(s) => {
				s.metadata.namespace = "other";
			},
		],
		[
			"empty UID",
			(s) => {
				delete s.metadata.uid;
			},
		],
		[
			"empty resource version",
			(s) => {
				s.metadata.resourceVersion = " ";
			},
		],
		[
			"deletion timestamp",
			(s) => {
				s.metadata.deletionTimestamp = "2026-01-01T00:00:00Z";
			},
		],
		[
			"foreign owner",
			(s) => {
				s.metadata.ownerReferences = [{ uid: id(99) }];
			},
		],
		[
			"unrecognized data override",
			(s) => {
				s.stringData = {};
			},
		],
		[
			"immutable source",
			(s) => {
				s.immutable = true;
			},
		],
	])
		scenario(
			`${name} rejects ${field}`,
			at(n, edit),
			`${name}_SOURCE_IDENTITY_INVALID`,
			n,
		);
	scenario(
		`${name} rejects the other source marker`,
		at(n, (s) => {
			s.metadata.annotations[n === 1 ? materialMarker : configurationMarker] =
				"p3";
		}),
		`${name}_SOURCE_MISMATCH`,
		n,
	);
	scenario(
		`${name} rejects absence of the original marker`,
		at(n, (s) => {
			s.metadata.annotations = {};
		}),
		`${name}_SOURCE_MISMATCH`,
		n,
	);
	scenario(
		`${name} rejects another source of authority`,
		at(n, (s) => {
			s.data.unknown = encoded({});
		}),
		`${name}_SOURCE_MISMATCH`,
		n,
	);
}
scenario(
	"same named configuration replaced before first GET",
	at(1, (s) => {
		s.metadata.uid = id(96);
	}),
	"CONFIGURATION_SOURCE_MISMATCH",
	1,
);
scenario(
	"material UID reused from configuration",
	at(2, (s) => {
		s.metadata.uid = id(4);
	}),
	"MATERIAL_SOURCE_MISMATCH",
	2,
);
scenario(
	"material UID reused from a business namespace",
	at(2, (s) => {
		s.metadata.uid = id(5);
	}),
	"MATERIAL_SOURCE_MISMATCH",
	2,
);
scenario(
	"package replaced despite an unchanged binding",
	at(1, (s) => {
		s.data["configuration-package"] = b64("different");
	}),
	"CONFIGURATION_SOURCE_MISMATCH",
	1,
);
for (const [field, value] of Object.entries({
	slot: "p4",
	version: id(88),
	sourceSha: "f".repeat(40),
	packageSha256: hash("other"),
	installationId: id(88),
	namespaceUid: id(5),
})) {
	scenario(
		`configuration source binding rejects ${field}`,
		at(1, (s) =>
			changeData(s, "configuration-binding.json", (b) => {
				b[field] = value;
			}),
		),
		"CONFIGURATION_SOURCE_MISMATCH",
		1,
	);
}
for (const [field, value] of Object.entries({
	slot: "p4",
	version: id(88),
	configSha256: hash("other"),
	installationId: id(88),
	clusterUid: id(88),
	namespaceUid: id(5),
})) {
	scenario(
		`independent v1 mapping rejects ${field}`,
		at(2, (s) =>
			changeData(s, "binding.json", (b) => {
				b[field] = value;
			}),
		),
		"MATERIAL_SOURCE_MISMATCH",
		2,
	);
}
for (const [title, edit] of [
	[
		"same mapping but node bytes changed",
		(d) => {
			d[node.path] = encoded({ changed: true });
		},
	],
	[
		"application bytes changed",
		(d) => {
			d[application.path] = encoded({ changed: true });
		},
	],
	[
		"ordinary bytes changed",
		(d) => {
			d["material/example-17"] = b64("other");
		},
	],
	[
		"node and application swapped",
		(d) => {
			[d[application.path], d[node.path]] = [d[node.path], d[application.path]];
		},
	],
	[
		"extra record",
		(d) => {
			d.other = b64("extra");
		},
	],
	[
		"missing record",
		(d) => {
			delete d["material/example-1"];
		},
	],
	[
		"same count but a different path",
		(d) => {
			d.extra = d[node.path];
			delete d[node.path];
		},
	],
	[
		"decodes to same bytes but not canonical base64",
		(d) => {
			d[node.path] += " ";
		},
	],
])
	scenario(
		title,
		at(2, (s) => changeData(s, "material.json", edit)),
		"MATERIAL_CONTENT_MISMATCH",
		2,
	);
scenario(
	"material source UID replaced under same name",
	at(3, (s) => {
		s.metadata.uid = id(94);
	}),
	"MATERIAL_SOURCE_CHANGED",
	3,
);
scenario(
	"material changes despite stable UID and RV",
	at(3, (s) =>
		changeData(s, "material.json", (d) => {
			d[node.path] = encoded({ different: true });
		}),
	),
	"MATERIAL_CONTENT_MISMATCH",
	3,
);
scenario(
	"configuration source UID replaced under same name",
	at(4, (s) => {
		s.metadata.uid = id(94);
	}),
	"CONFIGURATION_SOURCE_MISMATCH",
	4,
);
scenario(
	"configuration changes despite stable UID and RV",
	at(4, (s) => {
		s.data["configuration-package"] = b64("different");
	}),
	"CONFIGURATION_SOURCE_MISMATCH",
	4,
);
scenario(
	"unchanged configuration binding cannot mask other content drift",
	at(4, (s) => {
		s.data["oidc-acceptance.json"] = encoded({ changed: true });
	}),
	"CONFIGURATION_SOURCE_CHANGED",
	4,
);
scenario(
	"material resource version drift",
	at(3, (s) => {
		s.metadata.resourceVersion = "124";
	}),
	"MATERIAL_SOURCE_CHANGED",
	3,
);
scenario(
	"configuration resource version drift",
	at(4, (s) => {
		s.metadata.resourceVersion = "124";
	}),
	"CONFIGURATION_SOURCE_CHANGED",
	4,
);
for (let n = 1; n <= 4; n++) {
	const part = n === 1 || n === 4 ? "CONFIGURATION" : "MATERIAL";
	scenario(
		`interrupted read stops at GET ${n}`,
		at(n, (_s, c) => {
			c.abort();
		}),
		"INTERRUPTED",
		n,
	);
	scenario(
		`no retry or raw error on denied GET ${n}`,
		at(n, () => {
			throw new Error(canary);
		}),
		`${part}_SOURCE_UNREADABLE`,
		n,
	);
	scenario(
		`no fallback for missing object at GET ${n}`,
		at(n, () => Buffer.alloc(0)),
		`${part}_SOURCE_UNREADABLE`,
		n,
	);
	scenario(
		`malformed response at GET ${n}`,
		at(n, () => Buffer.from(canary)),
		`${part}_SOURCE_INVALID`,
		n,
	);
	scenario(
		`same client loses its protected context at GET ${n}`,
		at(n, (_s, _c, h) => {
			h.controlUid = id(88);
		}),
		"INSTALLER_CHANGED",
		n,
	);
}
