import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
	projectPreviewDeployMaterials,
	provisionPreviewDeployMaterials,
} from "../deploy/ack/preview-deploy-materials.ts";
import { packInputs } from "../deploy/ack/preview-deployment-inputs.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const privateCommit = "b".repeat(40);
const installationId = "aaaa1111-2222-3333-4444-aaaa22223333";
const version = "cccc1111-2222-3333-4444-cccc22223333";
const uid = "bbbb1111-2222-3333-4444-bbbb22223333";
const invalid = /PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/;
const control = "agent-infra-preview-control";
const canary = "synthetic-secret-not-for-output";
const encode = (value) =>
	Buffer.from(
		typeof value === "string" ? value : JSON.stringify(value),
	).toString("base64");

function fixture(t, id = "p2") {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-deploy-material-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const namespace = `agent-infra-preview-${id}`;
	const name = `${id}-deploy-material-source`;
	const put = (file, value) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	};
	const base = `.secrets/${id}`;
	const descriptorPath = `environments/${id}/deploy-materials.json`;
	const identity = {
		schemaVersion: 1,
		environment: id,
		namespace,
		installationId,
	};
	const descriptor = {
		schemaVersion: 1,
		slot: id,
		namespace,
		installationId,
		version,
		files: {
			"material/relay-key": "text",
			"material/oidc-client-secret": "text",
		},
	};
	const data = {
		"material/relay-key": encode(canary),
		"material/oidc-client-secret": encode("synthetic-oidc-secret"),
	};
	const { files, ...binding } = descriptor;
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace: control,
			uid: "secret-uid",
			resourceVersion: "10",
			annotations: {
				"agent-infra.agora.io/preview-deploy-material-source": id,
			},
		},
		data: {
			"binding.json": encode({ ...binding, privateCommit }),
			"material.json": encode(data),
		},
	};
	const calls = [];
	let current = secret;
	const rbac = new Map();
	const kube = (args, input) => {
		calls.push(args);
		if (
			args[0] === "get" &&
			args[1] === "namespace" &&
			args[2] === "kube-system"
		)
			return "cluster-fixture";
		if (args[0] === "get" && args[1] === "namespace" && args[2] === namespace)
			return uid;
		if (args[0] === "get" && ["role", "rolebinding"].includes(args[1])) {
			assert.deepEqual(args.slice(2, 5), [name + "-reader", "-n", control]);
			return rbac.has(args[1]) ? JSON.stringify(rbac.get(args[1])) : "";
		}
		if (args[0] === "get") {
			assert.deepEqual(args.slice(0, 5), [
				"get",
				"secret",
				name,
				"-n",
				control,
			]);
			return current ? JSON.stringify(current) : "";
		}
		assert.ok(["create", "replace"].includes(args[0]));
		const written = JSON.parse(input);
		assert.equal(written.metadata.namespace, control);
		if (["Role", "RoleBinding"].includes(written.kind)) {
			assert.equal(args[0], "create");
			assert.equal(written.metadata.name, name + "-reader");
			rbac.set(written.kind.toLowerCase(), written);
			return "written";
		}
		assert.equal(written.metadata.name, name);
		if (args[0] === "replace")
			assert.equal(
				written.metadata.resourceVersion,
				current.metadata.resourceVersion,
			);
		current = {
			...written,
			metadata: {
				...written.metadata,
				uid: "secret-uid",
				resourceVersion: "11",
			},
		};
		return "written";
	};
	put(`environments/${id}/lane.json`, {
		environment: id,
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-fixture" },
	});
	put(`${base}/material/installation.json`, identity);
	put(`${base}/secrets.json`, {
		items: { oidc: { keys: { secret: "material/oidc-client-secret" } } },
	});
	if (id !== "p1") put(descriptorPath, descriptor);
	put("event.json", { inputs: { command: "deploy", slot: id } });
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_PATH: join(root, "event.json"),
		GITHUB_RUN_ID: "505",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_PRIVATE_SHA: privateCommit,
	};
	const slot = { id, laneRoot: root, kubeconfig: "synthetic-config" };
	return {
		slot,
		root,
		put,
		descriptorPath,
		descriptor,
		binding,
		secret,
		data,
		calls,
		env,
		kube,
		rbac,
		clear: () => {
			current = undefined;
		},
		project: (source = kube) =>
			projectPreviewDeployMaterials(slot, env, source),
		provision: (input = data) =>
			provisionPreviewDeployMaterials(slot, privateCommit, input, kube),
	};
}

for (const id of ["p2", "p5"])
	test(`${id} projects only named non-Git material and rejects a changed source`, async (t) => {
		const f = fixture(t, id);
		const assertCurrent = await f.project();
		const file = join(f.root, `.secrets/${id}/material/relay-key`);
		assert.equal(readFileSync(file, "utf8"), canary);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.doesNotThrow(assertCurrent);
		f.secret.metadata.resourceVersion = "11";
		assert.throws(assertCurrent, invalid);
	});

test("rejects foreign scope, untrusted caller, stale binding, unselected paths and diagnostic leaks", async (t) => {
	for (const change of [
		{ slot: "p3" },
		{ namespace: "agent-infra" },
		{ namespaceUid: uid },
		{ installationId: version },
		{ version: uid },
		{ privateCommit: "a".repeat(40) },
	]) {
		const f = fixture(t);
		f.secret.data["binding.json"] = encode({
			...f.binding,
			privateCommit,
			...change,
		});
		await assert.rejects(f.project(), invalid);
	}
	const auth = fixture(t);
	auth.env.GITHUB_REF_PROTECTED = "false";
	await assert.rejects(auth.project(), invalid);
	assert.deepEqual(auth.calls, []);
	const path = fixture(t);
	path.secret.data["material.json"] = encode({
		...path.data,
		"config/api/configuration.mjs": encode("untrusted code"),
	});
	await assert.rejects(path.project(), invalid);
	const git = fixture(t);
	git.put(".secrets/p2/material/relay-key", "owned by Git");
	await assert.rejects(git.project(), invalid);
	const denied = fixture(t);
	await assert.rejects(
		denied.project(() => {
			throw Error(canary);
		}),
		{ message: "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE" },
	);
});

test("p1 legacy material skips the new Secret; approved provisioning creates or CAS replaces only its own source", async (t) => {
	const p1 = fixture(t, "p1");
	assert.equal(await p1.project(), undefined);
	assert.deepEqual(p1.calls, []);
	const p2 = fixture(t);
	p2.clear();
	await p2.provision();
	assert.equal(p2.calls.filter((args) => args[0] === "create").length, 3);
	assert.deepEqual(p2.rbac.get("role").rules, [
		{
			apiGroups: [""],
			resources: ["secrets"],
			resourceNames: ["p2-deploy-material-source"],
			verbs: ["get"],
		},
	]);
	assert.deepEqual(p2.rbac.get("rolebinding").subjects, [
		{
			apiGroup: "rbac.authorization.k8s.io",
			kind: "User",
			name: "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
		},
	]);
	await p2.provision();
	assert.equal(
		p2.calls.filter((args) => ["create", "replace"].includes(args[0])).length,
		3,
	);
	await assert.rejects(
		p2.provision({ ...p2.data, "material/relay-key": encode("changed") }),
		invalid,
	);
	await assert.rejects(
		p2.provision({ ...p2.data, "material/foreign": encode("changed") }),
		invalid,
	);
	p2.put(p2.descriptorPath, { ...p2.descriptor, version: uid });
	await p2.provision({ ...p2.data, "material/relay-key": encode("rotated") });
	assert.equal(p2.calls.filter((args) => args[0] === "replace").length, 1);
	p2.rbac.get("role").rules[0].resourceNames = ["p1-input-source"];
	await assert.rejects(p2.provision(), invalid);
	assert.equal(p2.calls.filter((args) => args[0] === "replace").length, 1);
});

test("the publisher archives the approved mapping and rejects any declared material present in Git", (t) => {
	const root = mkdtempSync(join(tmpdir(), "preview-deploy-input-git-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function git(...args) {
		return execFileSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}
	function stage(path, contents) {
		const file = join(root, "agent-infra", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, contents);
		git("add", file);
	}
	function commit(message) {
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=preview@example.test",
			"commit",
			"-qm",
			message,
		);
		return git("rev-parse", "HEAD");
	}
	git("init", "-q");
	for (const path of [
		"values-p2.yaml",
		"values-generic-chart-p2.yaml",
		"environments/p2/lane.json",
		".secrets/p2/secrets.json",
	])
		stage(path, "{}");
	stage(
		"environments/p2/deploy-materials.json",
		JSON.stringify({ files: { "material/relay-key": "text" } }),
	);
	const packed = JSON.parse(
		gunzipSync(
			packInputs(root, commit("approved configuration"), "p2"),
		).toString(),
	);
	assert.ok(packed["environments/p2/deploy-materials.json"]);
	assert.equal(packed[".secrets/p2/material/relay-key"], undefined);
	stage(".secrets/p2/material/relay-key", canary);
	const contaminated = commit("synthetic conflicting material");
	assert.throws(() => packInputs(root, contaminated, "p2"), {
		message: "PREVIEW_DEPLOY_INPUT_INVALID",
	});
});

test("Postgres role material supplies values to the approved SQL template", async (t) => {
	const f = fixture(t);
	const path = "material/postgres-initialization.sql";
	f.put(f.descriptorPath, {
		...f.descriptor,
		files: { ...f.descriptor.files, [path]: "role-passwords" },
	});
	f.put(".secrets/p2/secrets.json", {
		items: {
			oidc: { keys: { secret: "material/oidc-client-secret" } },
			init: { keys: { "01-roles.sql": path } },
		},
	});
	writeFileSync(
		join(f.root, "environments/p2/postgres-initialization.sql"),
		"ALTER ROLE platform PASSWORD '@@PASSWORD_PLATFORM@@';\n",
		{ mode: 0o600 },
	);
	await assert.rejects(
		f.provision({ ...f.data, [path]: encode("SELECT 1") }),
		invalid,
	);
	await assert.rejects(
		f.provision({
			...f.data,
			[path]: encode({ PLATFORM: "quoted'password1234", EXTRA: "unexpected" }),
		}),
		invalid,
	);
	f.clear();
	await f.provision({
		...f.data,
		[path]: encode({ PLATFORM: "synthetic-password-45678" }),
	});
	await f.project();
	assert.equal(
		readFileSync(join(f.root, ".secrets/p2", path), "utf8"),
		"ALTER ROLE platform PASSWORD 'synthetic-password-45678';\n",
	);
});

test("a pinned installation requires the same live UID before reading raw values", async (t) => {
	const f = fixture(t);
	f.put(f.descriptorPath, { ...f.descriptor, namespaceUid: uid });
	f.put(".secrets/p2/material/installation.json", {
		schemaVersion: 1,
		environment: "p2",
		namespace: f.descriptor.namespace,
		installationId,
		namespaceUid: uid,
	});
	f.secret.data["binding.json"] = encode({
		...f.binding,
		privateCommit,
		namespaceUid: uid,
	});
	await assert.rejects(
		f.project((args) => {
			if (args[1] === "namespace" && args[2] === f.descriptor.namespace)
				return "recreated-namespace";
			return f.kube(args);
		}),
		invalid,
	);
	assert.equal(
		f.calls.some((args) => args[1] === "secret"),
		false,
	);
	const current = await f.project();
	f.env.GITHUB_RUN_ATTEMPT = "2";
	assert.throws(current, invalid);
});
