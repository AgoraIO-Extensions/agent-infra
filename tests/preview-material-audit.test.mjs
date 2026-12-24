import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { previewConfigurationPackageBinding } from "../deploy/ack/preview-configuration-package.ts";
import { p3Application } from "../deploy/ack/preview-p3-sequence.ts";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const json = JSON.stringify;
const encode = (value) => Buffer.from(json(value)).toString("base64");
const uid = (n) =>
	`${n.toString(16).padStart(8, "0")}-abcd-4abc-8def-abcdef123456`;
const namespace = "agent-infra-preview-p3";
const node = {
	name: "fixture-p3-node",
	key: ".dockerconfigjson",
	path: "material/pull.json",
};
const application = {
	purpose: "application",
	name: "fixture-p3-application",
	key: "registry",
	path: "material/application.json",
};
const prefix = "registry.invalid/project/example/infra";
const clusterUid = uid(1);
const installationId = uid(2);
const namespaceUid = uid(3);
const sourceSha = "b".repeat(40);
const version = uid(4);
const materialVersion = uid(5);
const installerSha256 = hash("installer");
const installerGroupsSha256 = hash("groups");
const controlUid = uid(6);
const configurationUid = uid(7);
const canary = "never-disclose-synthetic-material";

// Exercise the shipped command. Only the test process substitutes an OS home.
// Disable child programs, network and filesystem writes even on unexpected paths.
const preload = `
import os from "node:os";
import net from "node:net";
import fs from "node:fs";
import child from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
const actual = os.userInfo();
os.userInfo = () => ({...actual, homedir:process.env.TEST_HOME});
const denied = () => process.exit(91);
globalThis.fetch = net.Socket.prototype.connect = denied;
for (const verb of ["execFileSync","spawnSync","spawn","execFile","exec","execSync"]) child[verb] = denied;
const open = fs.openSync, stat = fs.lstatSync;
let reads=0;
fs.openSync = (path, flags, ...rest) => {
  if (path===process.env.TEST_DELIVERY) {
    reads++;
    if (process.env.TEST_MODE==="interrupt") process.kill(process.pid,"SIGTERM");
    if (process.env.TEST_MODE==="unexpected-read") denied();
  }
  return open(path,flags,...rest);
};
fs.lstatSync = (path,...args) => {
  const result = stat(path,...args);
  if (reads && process.env.TEST_MODE==="drift" && path===process.env.TEST_APPROVAL) result.ctimeNs += 1n;
  return result;
};
syncBuiltinESMExports();
`;
const loader = `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;

function fixture(t, edit = () => {}) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "p3-audit-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const inbox = join(home, ".local/state/agent-infra/private/inbox");
	const put = (path, value) => {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const bytes =
			Buffer.isBuffer(value) || typeof value === "string" ? value : json(value);
		writeFileSync(path, bytes, { mode: 0o600 });
		return { path, sha256: hash(bytes) };
	};
	const descriptor = {
		slot: "p3",
		privateSource: "a".repeat(40),
		repository: "ssh://git@repo.invalid/ai/helm.git",
		installerSha256,
		installerGroupsSha256,
		controlUid,
		legacyUid: uid(8),
		keyFile: "unused",
		knownHostsFile: "unused",
		keyFingerprint: `SHA256:${"A".repeat(43)}`,
		storageClass: "fixture",
	};
	const lane = {
		environment: "p3",
		release: "agent-infra",
		namespace,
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
			credentialsSecretRef: { name: application.name, key: application.key },
			repositories: ["project/example/infra/agent-runtime-pi"],
		},
	};
	const items = {
		[node.name]: {
			type: "kubernetes.io/dockerconfigjson",
			keys: { [node.key]: node.path },
		},
		[application.name]: {
			type: "Opaque",
			keys: { [application.key]: application.path },
		},
	};
	const files = { [node.path]: "json", [application.path]: "json" };
	for (let i = 0; i < 19; i++) {
		const path = `material/extra-${i}.json`;
		items[`extra-${i}`] = { keys: { part: path } };
		files[path] = "json";
	}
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
		version: materialVersion,
		files,
	};
	const delivery = Object.fromEntries(
		Object.keys(files).map((file, i) => [file, encode({ canary, i })]),
	);
	const config = {
		"environments/p3/lane.json": lane,
		"environments/p3/deploy-materials.json": spec,
		".secrets/p3/material/installation.json": identity,
		".secrets/p3/secrets.json": { items },
		"values-p3.yaml": {},
		"values-generic-chart-p3.yaml": {},
		"environments/p3/certificate.json": {},
	};
	for (const path of [
		"deploy-access.yaml",
		"status-access.yaml",
		"template-preflight.json",
		"oidc-acceptance.json",
	])
		config[`environments/p3/${path}`] = {};
	for (const path of [
		"api/configuration.mjs",
		"worker/configuration.mjs",
		"api/oidc.json",
		"worker/oidc.json",
		"worker/worker-network.mjs",
		"api/deployment-identities.json",
		"operations/configuration.json",
		"api/file-deployment.json",
	])
		config[`.secrets/p3/config/${path}`] = {};
	const f = {
		home,
		inbox,
		put,
		descriptor,
		items,
		files,
		config,
		spec,
		lane,
		delivery,
		identity,
	};
	edit(f);
	const pkg = {
		schemaVersion: 1,
		slot: "p3",
		version,
		sourceSha,
		namespace,
		installationId,
		files: Object.fromEntries(
			Object.entries(config).map(([path, value]) => [path, encode(value)]),
		),
	};
	const binding = previewConfigurationPackageBinding(pkg);
	const keys = Object.entries(items)
		.flatMap(([name, item]) =>
			Object.entries(item.keys).map(([key, path]) => json([name, key, path])),
		)
		.sort();
	const configSha256 = hash(
		json({
			files: Object.keys(files)
				.sort()
				.map((path) => [path, files[path]]),
			keys,
		}),
	);
	const supply = {
		state: "PREVIEW_DEPLOY_MATERIAL_PROVISIONED",
		namespace: "agent-infra-preview-control",
		name: "p3-deploy-material-source",
		uid: uid(9),
		resourceVersion: "11",
		sourceSha,
		binding: {
			schemaVersion: 1,
			slot: "p3",
			namespace,
			installationId,
			version: materialVersion,
			configSha256,
			clusterUid,
		},
		readback: Object.fromEntries(
			Object.entries(delivery).map(([path, value]) => [
				path,
				hash(Buffer.from(value, "base64")),
			]),
		),
	};
	const prepared = {
		slot: "p3",
		command: "prepare-namespace",
		passed: true,
		namespace,
		namespaceUid,
		state: "namespace-prepared",
		sourceSha: p3Application,
	};
	const approval = {
		schemaVersion: 1,
		slot: "p3",
		purpose: "node-pull",
		pullPrefix: prefix,
		node: { ...node },
		application: { ...application },
		installerSha256,
		installerGroupsSha256,
		controlUid,
		configurationUid,
		installationId,
		clusterUid,
		materialVersion,
		packageSha256: binding.packageSha256,
		configuration: join(inbox, "package.json"),
		descriptor: join(inbox, "installer.json"),
		delivery: join(inbox, "delivery.json"),
	};
	const { sha256: descriptorDigest } = put(approval.descriptor, descriptor);
	put(approval.configuration, f.gzip ? gzipSync(json(pkg)) : pkg);
	put(approval.delivery, delivery);
	approval.supply = {
		...put(join(home, "supply.json"), supply),
		uid: supply.uid,
		resourceVersion: supply.resourceVersion,
	};
	approval.prepare = {
		...put(join(home, "prepare.json"), prepared),
		attempt: "123/1",
		namespaceUid,
	};
	const plans = {};
	for (const family of ["session", "agent"]) {
		const agent = family === "agent";
		const request = {
			slot: "p3",
			executorSha: "e".repeat(40),
			sourceSha: p3Application,
			privateSha: sourceSha,
			configurationVersion: version,
			installationId,
			namespaceUid,
			prepareAttempt: "123/1",
			branch: "main",
			...(agent ? { admission: "agent" } : {}),
		};
		const directory = join(home, family);
		const plan = {
			request,
			clusterUid,
			resources: [null, null],
			predecessor: null,
			definitions: hash(family),
			nonce: uid(agent ? 10 : 11),
			descriptorDigest,
			kubeconfigDigest: hash("unread"),
			privateSource: hash(json([configurationUid, binding])),
		};
		f.editPlan?.(plan, family);
		const { sha256: planSha256 } = put(
			join(directory, "session-eci-plan.json"),
			`${json(plan)}\n`,
		);
		const uids = agent ? [uid(12), uid(13)] : [uid(14), uid(15)];
		const paths = (
			agent
				? ["validatingadmissionpolicies", "validatingadmissionpolicybindings"]
				: ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"]
		).map((resource, index) => {
			const file = join(directory, `${resource}.uid`);
			put(file, `${json({ planId: planSha256, uid: uids[index] })}\n`);
			return file;
		});
		plans[family] = { plan, paths };
		approval[family] = { directory, planSha256, uids };
	}
	const index = join(inbox, "approval.json");
	const save = () => put(index, approval).sha256;
	const run = (expected = save(), mode = "", env = {}) =>
		spawnSync(
			process.execPath,
			[
				"--permission",
				`--allow-fs-read=${process.cwd()}`,
				`--allow-fs-read=${home}`,
				"--import",
				loader,
				"deploy/ack/preview-material-audit.ts",
				"check-p3",
				index,
				expected,
			],
			{
				env: {
					PATH: "",
					TEST_HOME: home,
					TEST_MODE: mode,
					TEST_APPROVAL: index,
					TEST_DELIVERY: approval.delivery,
					...env,
				},
				encoding: "utf8",
				timeout: 15000,
			},
		);
	return Object.assign(f, {
		approval,
		pkg,
		prepared,
		supply,
		plans,
		index,
		save,
		run,
	});
}

function check(f, reason, mode, env) {
	const result = f.run(undefined, mode, env);
	assert.equal(result.stderr, "");
	assert.equal(
		result.status,
		reason === "V1_WITHOUT_NAMESPACE_UID" ? 0 : 1,
		result.stdout,
	);
	const data = JSON.parse(result.stdout);
	assert.equal(data.reason, reason);
	assert.equal(data.deploymentBound, false);
	assert.deepEqual(Object.keys(data).sort(), [
		"applicationIndependent",
		"deliveryMatches",
		"deploymentBound",
		"nodeUnique",
		"reason",
	]);
	for (const value of Object.values(data))
		assert.ok(value === reason || value === null || typeof value === "boolean");
	assert.doesNotMatch(
		result.stdout,
		/fixture|invalid\.example|material\/|credential|\.json|never-disclose|[a-f0-9]{32}/u,
	);
	return data;
}
test("p3 offline original 19/21 and both admission pairs match without a runtime, projection or deployment binding", (t) => {
	const f = fixture(t);
	const before = readFileSync(f.approval.delivery);
	const result = check(f, "V1_WITHOUT_NAMESPACE_UID");
	assert.deepEqual(result, {
		nodeUnique: true,
		deliveryMatches: true,
		applicationIndependent: true,
		deploymentBound: false,
		reason: "V1_WITHOUT_NAMESPACE_UID",
	});
	assert.deepEqual(readFileSync(f.approval.delivery), before);
});

test("p3 accepts the original compressed package and refuses a changed approval without reading v1", (t) => {
	const f = fixture(t, (value) => {
		value.gzip = true;
	});
	check(f, "V1_WITHOUT_NAMESPACE_UID");
	const digest = f.save();
	f.approval.purpose = "application";
	f.save();
	const result = f.run(digest, "unexpected-read");
	assert.equal(result.status, 1);
	assert.equal(result.stderr, "");
	assert.equal(JSON.parse(result.stdout).reason, "APPROVAL_CHANGED");
});

for (const [field, replacement, reason] of [
	["installerSha256", hash("other"), "INSTALLER_MISMATCH"],
	["installerGroupsSha256", undefined, "INSTALLER_MISMATCH"],
	["purpose", "push", "PURPOSE_MISMATCH"],
	["extra", canary, "APPROVAL_INVALID"],
	["pullPrefix", `${prefix}/foreign`, "PROJECT_MISMATCH"],
	["clusterUid", uid(40), "INSTALLATION_MISMATCH"],
	["installationId", uid(41), "INSTALLATION_MISMATCH"],
	["controlUid", uid(42), "INSTALLER_MISMATCH"],
	["configurationUid", uid(43), "SESSION_PLAN_MISMATCH"],
	["materialVersion", uid(44), "VERSION_MISMATCH"],
	["supply.uid", uid(45), "SUPPLY_MISMATCH"],
	["supply.resourceVersion", "12", "SUPPLY_MISMATCH"],
	["prepare.namespaceUid", uid(46), "PREPARE_MISMATCH"],
	["prepare.attempt", "123/2", "SESSION_PLAN_MISMATCH"],
	["agent.planSha256", undefined, "AGENT_APPROVAL_MISSING"],
	["session", undefined, "SESSION_APPROVAL_MISSING"],
	["supply", undefined, "SUPPLY_APPROVAL_MISSING"],
	["session.uids", [uid(14), uid(47)], "SESSION_BINDING_MISMATCH"],
	["node.name", "different", "NODE_SELECTION_MISMATCH"],
	["application.key", "other", "APPLICATION_CONFLICT"],
])
	test(`p3 refuses before delivery / ${field}`, (t) => {
		const f = fixture(t);
		const [top, nested] = field.split(".");
		if (nested) f.approval[top][nested] = replacement;
		else f.approval[top] = replacement;
		const result = check(f, reason, "unexpected-read");
		assert.equal(result.deliveryMatches, null);
	});

test("p3 approvals for the two admission pairs cannot be interchanged", (t) => {
	const f = fixture(t);
	const { approval } = f;
	[approval.session, approval.agent] = [approval.agent, approval.session];
	check(f, "SESSION_PLAN_MISMATCH", "unexpected-read");
});

for (const [label, change, reason] of [
	["descriptor", (f) => f.approval.descriptor, "DESCRIPTOR_MISSING"],
	[
		"original configuration",
		(f) => f.approval.configuration,
		"CONFIGURATION_MISSING",
	],
	["original supply receipt", (f) => f.approval.supply.path, "SUPPLY_MISSING"],
	["prepared receipt", (f) => f.approval.prepare.path, "PREPARE_MISSING"],
	[
		"Session policy journal",
		(f) => f.plans.session.paths[0],
		"SESSION_POLICY_MISSING",
	],
	[
		"Agent binding journal",
		(f) => f.plans.agent.paths[1],
		"AGENT_BINDING_MISSING",
	],
	[
		"Agent plan",
		(f) => join(f.approval.agent.directory, "session-eci-plan.json"),
		"AGENT_PLAN_MISSING",
	],
	["original delivery", (f) => f.approval.delivery, "DELIVERY_MISSING"],
])
	test(`p3 reports only the missing original / ${label}`, (t) => {
		const f = fixture(t);
		rmSync(change(f));
		check(f, reason);
	});

for (const [label, edit, reason] of [
	[
		"wrong application endpoint",
		(f) => {
			f.lane.standardTemplateRegistry.endpoint = "https://other.invalid";
		},
		"PROJECT_MISMATCH",
	],
	[
		"different application project",
		(f) => {
			f.lane.standardTemplateRegistry.imageReferencePrefix =
				"unrelated.invalid";
		},
		"PROJECT_MISMATCH",
	],
	[
		"wrong registry key",
		(f) => {
			f.items[node.name].keys = { other: node.path };
		},
		"NODE_NOT_UNIQUE",
	],
	[
		"configuration without installation",
		(f) => {
			delete f.config[".secrets/p3/material/installation.json"];
		},
		"INSTALLATION_MISSING",
	],
	[
		"shared application bytes in an extra key",
		(f) => {
			f.items[application.name].keys.other = "material/extra-0.json";
			f.delivery["material/extra-0.json"] = f.delivery[node.path];
		},
		"APPLICATION_CONFLICT",
	],
	[
		"missing 19th file",
		(f) => {
			delete f.config["environments/p3/status-access.yaml"];
		},
		"CONFIGURATION_MISMATCH",
	],
	[
		"missing registration",
		(f) => {
			delete f.config["environments/p3/deploy-materials.json"];
		},
		"REGISTRATION_MISSING",
	],
	[
		"only 20 entries",
		(f) => {
			delete f.files["material/extra-1.json"];
		},
		"REGISTRATION_INCOMPLETE",
	],
	[
		"business UID injected into v1",
		(f) => {
			f.spec.namespaceUid = namespaceUid;
		},
		"V1_BINDING_CHANGED",
	],
	[
		"switch to application",
		(f) => {
			f.lane.images.pullSecret = application.name;
		},
		"NODE_SELECTION_MISMATCH",
	],
	[
		"same node bytes registered under a second item",
		(f) => {
			f.delivery["material/extra-2.json"] = f.delivery[node.path];
		},
		"NODE_CONTENT_SHARED",
	],
	[
		"wrong node type",
		(f) => {
			f.items[node.name].type = "Opaque";
		},
		"NODE_NOT_UNIQUE",
	],
	[
		"duplicate node",
		(f) => {
			f.items.alias = f.items[node.name];
		},
		"NODE_NOT_UNIQUE",
	],
	[
		"second node key",
		(f) => {
			f.items[node.name].keys.extra = application.path;
		},
		"NODE_NOT_UNIQUE",
	],
	[
		"aliased node reference",
		(f) => {
			f.items.alias = { keys: { other: node.path } };
		},
		"NODE_NOT_UNIQUE",
	],
	[
		"application selects the node",
		(f) => {
			f.lane.standardTemplateRegistry.credentialsSecretRef = {
				name: node.name,
				key: node.key,
			};
		},
		"APPLICATION_CONFLICT",
	],
	[
		"aliased application path",
		(f) => {
			f.items.alias = { keys: { other: application.path } };
		},
		"APPLICATION_CONFLICT",
	],
	[
		"identical application bytes",
		(f) => {
			f.delivery[application.path] = f.delivery[node.path];
		},
		"APPLICATION_CONFLICT",
	],
	[
		"Agent points to another namespace",
		(f) => {
			f.editPlan = (p, kind) => {
				if (kind === "agent") p.request.namespaceUid = uid(48);
			};
		},
		"AGENT_PLAN_MISMATCH",
	],
	[
		"Session points to another version",
		(f) => {
			f.editPlan = (p, kind) => {
				if (kind === "session") p.request.configurationVersion = uid(49);
			};
		},
		"SESSION_PLAN_MISMATCH",
	],
	[
		"different installers",
		(f) => {
			f.editPlan = (p, kind) => {
				if (kind === "agent") p.kubeconfigDigest = hash("different");
			};
		},
		"ADMISSION_MISMATCH",
	],
])
	test(`p3 rejects internally repacked but inconsistent evidence / ${label}`, (t) => {
		const f = fixture(t, edit);
		check(f, reason, "unexpected-read");
	});

for (const path of [node.path, application.path, "material/extra-15.json"])
	test(`p3 compares original bytes with unchanged mapping / ${path}`, (t) => {
		const f = fixture(t);
		f.delivery[path] = encode({ canary, changed: true });
		f.put(f.approval.delivery, f.delivery);
		const data = check(f, "CONTENT_MISMATCH");
		assert.equal(data.deliveryMatches, false);
	});

test("p3 rejects incomplete and duplicate deliveries and never echoes raw parser errors", (t) => {
	const f = fixture(t);
	const delivery = f.approval.delivery;
	f.put(
		delivery,
		json(f.delivery).replace("{", `{${json(node.path)}:"tripwire",`),
	);
	check(f, "DELIVERY_INVALID");
	f.put(delivery, `{${canary}`);
	check(f, "DELIVERY_INVALID");
	delete f.delivery[node.path];
	f.put(delivery, f.delivery);
	check(f, "DELIVERY_NODE_MISSING");
});

test("p3 does not treat a previous supply marker or incomplete readback as proof of bytes", (t) => {
	const f = fixture(t);
	const save = () => {
		Object.assign(f.approval.supply, f.put(f.approval.supply.path, f.supply));
	};
	delete f.supply.readback[node.path];
	save();
	check(f, "READBACK_NODE_MISSING", "unexpected-read");
	f.supply.binding.configSha256 = hash("wrong");
	save();
	check(f, "MATERIAL_BINDING_MISMATCH", "unexpected-read");
	f.supply.state = "unknown";
	save();
	check(f, "SUPPLY_MISMATCH", "unexpected-read");
});

test("p3 private owner, inode and role boundaries fail closed before reading", (t) => {
	const f = fixture(t);
	check(f, "INSTALLER_REQUIRED", "unexpected-read", { GITHUB_ACTIONS: "true" });
	const original = f.approval.delivery;
	const alias = join(f.inbox, "linked");
	symlinkSync(original, alias);
	f.approval.delivery = alias;
	check(f, "PRIVATE_FILE_REQUIRED", "unexpected-read");
	rmSync(alias);
	linkSync(original, alias);
	check(f, "PRIVATE_FILE_REQUIRED", "unexpected-read");
	rmSync(alias);
	f.approval.delivery = original;
	chmodSync(original, 0o644);
	check(f, "PRIVATE_FILE_REQUIRED", "unexpected-read");
});

test("p3 interruption emits no positive, rechecks all originals and never resumes a prior result", (t) => {
	const f = fixture(t);
	const aborted = f.run(undefined, "interrupt");
	assert.equal(aborted.signal, "SIGTERM");
	assert.equal(aborted.stdout + aborted.stderr, "");
	const drift = check(f, "INPUT_CHANGED", "drift");
	assert.equal(drift.deliveryMatches, null);
	check(f, "V1_WITHOUT_NAMESPACE_UID");
	rmSync(f.approval.supply.path);
	check(f, "SUPPLY_MISSING", "unexpected-read");
});

test("p3 refuses a raw CLI hint or a failed prepare receipt and never reads v1", (t) => {
	const f = fixture(t);
	const missing = f.run("", "unexpected-read");
	assert.equal(missing.status, 1);
	assert.equal(missing.stderr, "");
	assert.equal(JSON.parse(missing.stdout).reason, "APPROVAL_REQUIRED");
	f.prepared.passed = false;
	Object.assign(f.approval.prepare, f.put(f.approval.prepare.path, f.prepared));
	check(f, "PREPARE_MISMATCH", "unexpected-read");
});

test("p3 refuses an altered descriptor even with the same recorded installer", (t) => {
	const f = fixture(t);
	f.descriptor.legacyUid = uid(38);
	f.put(f.approval.descriptor, f.descriptor);
	check(f, "SESSION_PLAN_MISMATCH", "unexpected-read");
});
