import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const entry = new URL(
	"../deploy/ack/preview-input-installation.ts",
	import.meta.url,
);

test("the cold installer rejects p1 and production at the CLI boundary", () => {
	for (const slot of ["p1", "prod", "p6", "p2/../prod"]) {
		const result = spawnSync(process.execPath, [entry.pathname, "plan", slot], {
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(
			result.stderr.trim(),
			"PREVIEW_INPUT_INSTALLATION_TARGET_INVALID",
		);
	}
});

test("the plan reads object ownership and records the selected guards without writes", async () => {
	const { installPreviewInputs } = await import(entry);
	const { io, target, writes } = await fixture("p2");
	const plan = installPreviewInputs("plan", target, io);
	assert.equal(plan.slot, "p2");
	assert.equal(plan.namespace, "agent-infra-preview-p2");
	assert.deepEqual(writes, []);
	assert.ok(
		plan.objects.some(
			({ name, kind }) =>
				name === "agent-infra-preview-p2-resource-scope" &&
				kind === "ValidatingAdmissionPolicyBinding",
		),
	);
	assert.ok(
		plan.objects.some(
			({ name, kind }) => name === "p2-input-source" && kind === "Secret",
		),
	);
	assert.equal(JSON.stringify(plan).includes("fake-private-key"), false);
});

const uid = (n) =>
	`${n.toString(16).padStart(8, "0")}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`;
const deployed =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview";
const published = `${deployed}-inputs`;
const rbac = "rbac.authorization.k8s.io";
const admission = "admissionregistration.k8s.io";
const control = "agent-infra-preview-control";

async function fixture(slot) {
	const { createHash } = await import("node:crypto");
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const profile = (slot) => ({
		slot,
		installationId: uid(4),
		clusterUid: uid(1),
		host: `${slot}.preview.example.test`,
		issuer: "preview-issuer",
		ingressClass: "preview-ingress",
		storageClass: "preview-storage",
		imagePrefix: "registry.example.test/org/project",
		releasePrefix: `registry.example.test/org/project/preview/${slot}`,
		pullSecret: `${slot}-pull`,
	});
	const legacyName = "agent-infra-preview-p1-deploy-scope";
	const policy = {
		apiVersion: `${admission}/v1`,
		kind: "ValidatingAdmissionPolicy",
		metadata: { name: legacyName },
		spec: {
			failurePolicy: "Fail",
			validations: [
				{
					expression:
						"request.resource.resource != 'namespaces' || object.metadata.name == 'agent-infra-preview-p1'",
					message: "P1_NAMESPACE_SCOPE",
				},
				{
					expression:
						"request.resource.resource != 'rolebindings' || request.namespace == 'agent-infra-preview-p1'",
					message: "P1_ROLE_BINDING_SCOPE",
				},
				{
					expression:
						"request.resource.resource != 'imagecaches' || object.metadata.name.startsWith('agent-infra-preview-p1-cache-')",
					message: "P1_IMAGE_CACHE_SCOPE",
				},
			],
		},
	};
	const binding = {
		apiVersion: `${admission}/v1`,
		kind: "ValidatingAdmissionPolicyBinding",
		metadata: { name: legacyName },
		spec: { policyName: legacyName, validationActions: ["Deny"] },
	};
	const objectId = (kind, name, namespace = "") =>
		[kind.split(".")[0].toLowerCase(), namespace, name].join("/");
	const objects = new Map();
	let version = 0;
	const save = (object, fixedUid) => {
		const stored = {
			...structuredClone(object),
			metadata: {
				...object.metadata,
				uid: fixedUid ?? uid(100 + version),
				resourceVersion: String(++version),
			},
		};
		objects.set(
			objectId(stored.kind, stored.metadata.name, stored.metadata.namespace),
			stored,
		);
		return stored;
	};
	const ns = (name) => ({
		apiVersion: "v1",
		kind: "Namespace",
		metadata: { name },
	});
	save(ns("kube-system"), uid(1));
	save(ns(control), uid(2));
	save(policy, uid(3));
	save(binding, uid(5));
	save({
		apiVersion: `${rbac}/v1`,
		kind: "ClusterRole",
		metadata: { name: "p1-baseline" },
		rules: [{ apiGroups: [""], resources: ["namespaces"], verbs: ["create"] }],
	});
	save({
		apiVersion: `${rbac}/v1`,
		kind: "ClusterRoleBinding",
		metadata: { name: "p1-baseline" },
		subjects: [{ kind: "User", name: deployed }],
		roleRef: { kind: "ClusterRole", name: "p1-baseline" },
	});
	const writes = [];
	const options = { user: "authorized-installer" };
	function allowed(user, attributes) {
		if (!user) return options.user === "authorized-installer" && !options.deny;
		for (const item of objects.values()) {
			if (item.kind !== "RoleBinding" && item.kind !== "ClusterRoleBinding")
				continue;
			if (
				item.metadata.namespace &&
				item.metadata.namespace !== attributes.namespace
			)
				continue;
			if (
				!item.subjects.some(
					(subject) => subject.kind === "User" && subject.name === user,
				)
			)
				continue;
			const { kind, name } = item.roleRef;
			const role = objects.get(
				objectId(
					kind,
					name,
					kind === "Role" ? item.metadata.namespace : undefined,
				),
			);
			if (
				role?.rules.some(
					(rule) =>
						rule.apiGroups.includes(attributes.group) &&
						rule.resources.includes(attributes.resource) &&
						rule.verbs.includes(attributes.verb) &&
						(!rule.resourceNames ||
							rule.resourceNames.includes(attributes.name)),
				)
			)
				return true;
		}
		return false;
	}
	const kube = (args, raw) => {
		if (args[0] === "auth")
			return JSON.stringify({
				kind: "SelfSubjectReview",
				status: {
					userInfo: {
						username: options.user,
						groups: ["system:authenticated"],
					},
				},
			});
		if (args[0] === "get") {
			const current = objects.get(
				objectId(args[1], args[2], args.includes("-n") ? args[4] : undefined),
			);
			if (args[2] === options.unreadable)
				throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
			return current ? JSON.stringify(current) : "";
		}
		const body = JSON.parse(raw);
		if (args[1] === "--raw") {
			const {
				spec: { user, resourceAttributes },
				apiVersion,
				kind,
			} = body;
			return JSON.stringify({
				apiVersion,
				kind,
				status: {
					allowed: allowed(user, resourceAttributes),
					...(options.reviewError ? { evaluationError: "internal" } : {}),
				},
			});
		}
		writes.push({ operation: args[0], body });
		const id = objectId(body.kind, body.metadata.name, body.metadata.namespace);
		const previous = objects.get(id);
		if (args[0] === "replace") {
			assert.equal(body.metadata.uid, previous.metadata.uid);
			assert.equal(
				body.metadata.resourceVersion,
				previous.metadata.resourceVersion,
			);
		} else {
			assert.equal(args[0], "create");
			assert.equal(previous, undefined);
		}
		if (body.metadata.name === options.fail)
			throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
		const stored = save(body, previous?.metadata.uid);
		if (body.metadata.name === options.afterWrite)
			throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
		return args.includes("json") ? JSON.stringify(stored) : body.metadata.name;
	};
	const target = {
		profile: profile(slot),
		controlUid: uid(2),
		legacyUid: uid(3),
		installerSha256: hash("authorized-installer"),
		installerGroupsSha256: hash('["system:authenticated"]'),
		publicSource: "a".repeat(40),
		privateSource: "b".repeat(40),
		sourceData: {
			"helm-repository": "fake-repository",
			"helm-deploy-key": "fake-private-key",
			"known-hosts": "fake-trust",
		},
	};
	return {
		target,
		io: { kube, legacy: [policy, binding], profile },
		writes,
		objects,
		options,
		save,
		allowed,
	};
}

test("p2 and p5 install isolated grants, route admission and retain publisher-owned payloads", async () => {
	const { installPreviewInputs } = await import(entry);
	for (const slot of ["p2", "p5"]) {
		const { io, target, writes, objects, save, allowed } = await fixture(slot);
		const other = slot === "p2" ? "p5" : "p2";
		const plan = installPreviewInputs("plan", target, io);
		const installed = installPreviewInputs("apply", target, io, plan);
		assert.equal(installed.state, "installed");
		assert.equal(
			allowed(published, {
				group: "",
				resource: "secrets",
				namespace: control,
				name: `${slot}-input-source`,
				verb: "get",
			}),
			true,
		);
		assert.equal(
			allowed(published, {
				group: "",
				resource: "secrets",
				namespace: control,
				name: `${other}-input-source`,
				verb: "get",
			}),
			false,
		);
		assert.equal(
			allowed(deployed, {
				group: "",
				resource: "secrets",
				namespace: control,
				name: `${slot}-input-source`,
				verb: "get",
			}),
			false,
		);
		assert.equal(
			allowed(deployed, {
				group: "",
				resource: "secrets",
				namespace: control,
				name: `${slot}-deploy-input`,
				verb: "get",
			}),
			true,
		);
		assert.equal(
			writes.filter(({ operation }) => operation === "replace").length,
			1,
		);
		assert.equal(
			writes.at(-1).body.metadata.name,
			"agent-infra-preview-p1-deploy-scope",
		);
		assert.ok(
			writes
				.at(-1)
				.body.spec.validations.every((item) =>
					item.expression.includes(`agent-infra-preview-${slot}`),
				),
		);
		assert.equal(
			writes.some(
				({ body }) =>
					body.kind === "Namespace" && body.metadata.name === plan.namespace,
			),
			false,
		);
		const bundle = objects.get(`secret/${control}/${slot}-deploy-input`);
		save(
			{
				...bundle,
				data: { "inputs.gz": "uploaded", "binding.json": "current" },
			},
			bundle.metadata.uid,
		);
		const done = writes.length;
		assert.deepEqual(
			installPreviewInputs("readback", target, io, installed),
			installed,
		);
		assert.deepEqual(
			installPreviewInputs("apply", target, io, installed),
			installed,
		);
		assert.equal(writes.length, done);
		assert.equal(
			objects.get(`secret/${control}/${slot}-deploy-input`).data["inputs.gz"],
			"uploaded",
		);
	}
});

test("the original plan resolves lost replies and resumes an interrupted create without replaying earlier writes", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, options, writes } = await fixture("p2");
	const plan = installPreviewInputs("plan", target, io);
	options.afterWrite = "p2-input-source";
	options.fail = "p2-deploy-input";
	assert.throws(
		() => installPreviewInputs("apply", target, io, plan),
		/READBACK_UNKNOWN/,
	);
	assert.equal(writes.at(-1).body.metadata.name, "p2-deploy-input");
	assert.equal(
		writes.some(({ operation }) => operation === "replace"),
		false,
	);
	delete options.fail;
	assert.equal(
		installPreviewInputs("apply", target, io, plan).state,
		"installed",
	);
	assert.equal(
		writes.filter(({ body }) => body.metadata.name === "p2-input-source")
			.length,
		1,
	);
});

test("identity, foreign ownership, UID and permission errors stop before writes", async () => {
	const { installPreviewInputs } = await import(entry);
	for (const change of [
		({ options }) => {
			options.user = published;
		},
		({ target }) => {
			target.profile.clusterUid = uid(99);
		},
		({ target }) => {
			target.controlUid = uid(99);
		},
		({ target }) => {
			target.legacyUid = uid(99);
		},
		({ options }) => {
			options.unreadable = "p2-input-reader";
		},
		({ options }) => {
			options.deny = true;
		},
		({ options }) => {
			options.reviewError = true;
		},
		({ save }) =>
			save({
				apiVersion: "v1",
				kind: "Secret",
				metadata: { name: "p2-input-source", namespace: control },
				type: "Opaque",
				data: { "helm-deploy-key": "foreign-secret" },
			}),
	]) {
		const session = await fixture("p2");
		const { target, io, writes } = session;
		const plan = installPreviewInputs("plan", target, io);
		change(session);
		assert.throws(
			() => installPreviewInputs("apply", target, io, plan),
			(error) =>
				/^PREVIEW_INPUT_INSTALLATION_/u.test(error.message) &&
				!error.message.includes("foreign-secret"),
		);
		assert.equal(writes.length, 0);
	}
});

test("the cold CLI binds the protected key and exact public/private source without emitting raw diagnostics", async () => {
	const { target, io } = await fixture("p2");
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-input-cli-")));
	try {
		const inbox = join(root, ".local/state/agent-infra/private/inbox");
		const privateRepo = join(root, "helm");
		const laneRoot = join(privateRepo, "agent-infra");
		const tools = join(root, "bin");
		for (const dir of [inbox, laneRoot, tools])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		const credentials = "fixture-ssh-secret-never-printed";
		const keyFile = join(inbox, "input-key");
		const knownHostsFile = join(inbox, "known-hosts");
		const descriptorFile = join(inbox, "descriptor");
		const key = Buffer.from("fixture-public-key");
		const data = {
			root: privateRepo,
			target,
			legacy: io.legacy,
			key: key.toString("base64"),
			slots: Object.fromEntries(
				["p2", "p5"].map((slot) => [slot, io.profile(slot)]),
			),
			credentials,
		};
		writeFileSync(keyFile, credentials, { mode: 0o600 });
		writeFileSync(knownHostsFile, "fixture-host-record", { mode: 0o600 });
		const descriptor = {
			slot: "p2",
			privateSource: target.privateSource,
			installerSha256: target.installerSha256,
			installerGroupsSha256: target.installerGroupsSha256,
			controlUid: target.controlUid,
			legacyUid: target.legacyUid,
			keyFile,
			knownHostsFile,
			keyFingerprint: `SHA256:${createHash("sha256").update(key).digest("base64url").replaceAll("-", "+").replaceAll("_", "/")}`,
			storageClass: "preview-storage",
		};
		const fixtureScript = `#!${process.execPath}
const { basename } = require("node:path");
const { readFileSync } = require("node:fs");
const { root, target, legacy, key, slots, credentials, failure } = JSON.parse(readFileSync(${JSON.stringify(join(root, "fixture.json"))}));
const args = process.argv.slice(2);
const print = value => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const find = name => args.indexOf(name);
const mode = failure;
switch (basename(process.argv[1])) {
	case "ssh-keygen":
		print("ssh-ed25519 " + key);
		break;
	case "git": {
		if (args[0] === "ls-remote") {
			const remote = args[2];
			const sha = remote.startsWith("https:") ? target.publicSource : target.privateSource;
			print((mode === "wrong-ref" && remote.startsWith("ssh:") ? "0".repeat(40) : sha) + "\\trefs/heads/main");
		} else if (args.includes("status")) {
			print(mode === "dirty" ? " M deploy/ack/preview-input-installation.ts" : "");
		} else if (args.includes("--show-toplevel")) print(root);
		else if (args.includes("HEAD")) print(args[2] === root ? target.privateSource : target.publicSource);
		else if (args.includes("-t")) print("blob");
		else if (args.includes("get-url")) print("ssh://git@git.agoralab.co/ai/helm.git");
		else {
			const path = args.at(-1);
			if (path.endsWith("preview-deploy-admission.yaml")) { print("policy\\n---\\nbinding"); break; }
			const [, slot] = path.match(/\\/(p[25])\\//);
			const profile = slots[slot];
			const namespace = "agent-infra-preview-" + slot;
			if (path.endsWith("lane.json")) print({
				environment: slot, namespace, release: "agent-infra", cluster: { kubeSystemUid: profile.clusterUid },
				previewCertificateBackup: { namespace: "agent-infra-preview-control", name: slot + "-certificate-backup" },
				productionHosts: ["prod.example.test"],
				images: { pullSecret: profile.pullSecret, pullPrefix: profile.imagePrefix, releasePullPrefix: profile.releasePrefix },
			});
			else if (path.endsWith("certificate.json")) print({
				ingress: { enabled: true, host: profile.host, className: profile.ingressClass, tlsSecret: "fixture-tls" },
				publicOrigin: "https://" + profile.host,
				certificates: [{ secretName: "fixture-tls", dnsNames: [profile.host], clusterIssuer: profile.issuer }],
			});
			else print({ schemaVersion: 1, environment: slot, namespace, installationId: profile.installationId });
		}
		break;
	}
	case "kubectl": {
		if (args.includes("--dry-run=client")) {
			print(legacy[readFileSync(0, "utf8").trim() === "policy" ? 0 : 1]);
		} else if (args.includes("whoami")) {
			print({ kind: "SelfSubjectReview", status: { userInfo: { username: "authorized-installer", groups: ["system:authenticated"] } } });
		} else if (args.includes("get")) {
			const kind = args[find("get") + 1];
			const name = args[find("get") + 2];
			const saved = (object, uid) => print({ ...object, metadata: { ...object.metadata, uid, resourceVersion: "1" } });
			if (kind === "namespace" && ["kube-system","agent-infra-preview-control"].includes(name)) {
				saved({ apiVersion: "v1",kind: "Namespace", metadata: { name } },
					name === "kube-system" ? target.profile.clusterUid : target.controlUid);
			} else if (name === "agent-infra-preview-p1-deploy-scope") {
				saved(legacy[kind.includes("binding") ? 1 : 0], target.legacyUid);
			} else if (mode === "forbidden" && kind === "secret") {
				process.stderr.write("Error from server (Forbidden): " + credentials);
				process.exitCode = 1;
			}
		} else throw new Error("unexpected mutation at planning boundary");
		break;
	}
	default: throw new Error("unknown fixture command");
}
`;
		writeFileSync(join(root, "fixture.json"), JSON.stringify(data), {
			mode: 0o600,
		});
		for (const tool of ["git", "kubectl", "ssh-keygen"])
			writeFileSync(join(tools, tool), fixtureScript, { mode: 0o700 });
		const launch = (slot, failure) => {
			writeFileSync(
				join(root, "fixture.json"),
				JSON.stringify({ ...data, failure }),
				{ mode: 0o600 },
			);
			writeFileSync(descriptorFile, JSON.stringify({ ...descriptor, slot }), {
				mode: 0o600,
			});
			return spawnSync(
				process.execPath,
				[
					entry.pathname,
					"plan",
					slot,
					laneRoot,
					target.publicSource,
					descriptorFile,
				],
				{
					encoding: "utf8",
					env: {
						HOME: root,
						PATH: tools,
						AGENT_INFRA_KUBECONFIG: join(root, "synthetic.ack"),
						TEST_INSTALLER_FAILURE: failure,
					},
				},
			);
		};
		for (const slot of ["p2", "p5"]) {
			const result = launch(slot, "");
			assert.equal(result.status, 0, result.stderr);
			assert.equal(JSON.parse(result.stdout).slot, slot);
			assert.equal(result.stdout.includes(credentials), false);
		}
		for (const [failure, error] of [
			["wrong-ref", "SOURCE_INVALID"],
			["dirty", "SOURCE_INVALID"],
			["forbidden", "ACCESS_DENIED"],
		]) {
			const result = launch("p2", failure);
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr.trim(), `PREVIEW_INPUT_INSTALLATION_${error}`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
