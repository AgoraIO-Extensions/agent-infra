import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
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

function selectedNamespace(namespace, installationId, slot = "p2") {
	return {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name: namespace,
			labels: {
				"agent-infra.agora.io/environment": slot,
				"agent-infra.agora.io/bootstrap-id": installationId,
			},
		},
	};
}

test("an existing preview namespace gets only a scoped controller inventory Role and binding", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, writes, save, allowed } = await fixture("p2");
	const old = installPreviewInputs("plan", target, io);
	assert.equal(old.namespaceUid, null);
	assert.equal(
		installPreviewInputs("apply", target, io, old).state,
		"installed",
	);
	const namespace = old.namespace;
	const name = `${namespace}-recovery-inventory`;
	save(selectedNamespace(namespace, target.profile.installationId), uid(12));
	const plan = installPreviewInputs("plan", target, io);
	assert.equal(plan.namespaceUid, uid(12));
	assert.equal(plan.objects.length, old.objects.length + 2);
	for (const kind of ["Role", "RoleBinding"]) {
		const planned = plan.objects.find(
			(item) => item.name === name && item.kind === kind,
		);
		assert.equal(planned.namespace, namespace);
		assert.equal(planned.uid, null);
		assert.equal(planned.resourceVersion, null);
		assert.match(planned.contentSha256, /^[a-f0-9]{64}$/u);
	}
	const start = writes.length;
	const receipt = installPreviewInputs("apply", target, io, plan);
	assert.equal(receipt.state, "installed");
	const added = writes.slice(start);
	assert.deepEqual(
		added.map((write) => write.operation),
		["create", "create"],
	);
	const [role, bind] = added.map((write) => write.body);
	assert.deepEqual(role.rules, [
		{ apiGroups: ["apps"], resources: ["daemonsets"], verbs: ["list"] },
		{ apiGroups: ["batch"], resources: ["cronjobs"], verbs: ["list"] },
		{ apiGroups: [""], resources: ["replicationcontrollers"], verbs: ["list"] },
	]);
	assert.deepEqual(bind.roleRef, { apiGroup: rbac, kind: "Role", name });
	assert.deepEqual(bind.subjects, [
		{ apiGroup: rbac, kind: "User", name: deployed },
	]);
	for (const {
		apiGroups: [group],
		resources: [resource],
	} of role.rules) {
		const scope = { group, resource, namespace };
		assert(allowed(deployed, { ...scope, verb: "list" }));
		for (const verb of ["get", "watch", "create", "patch", "update", "delete"])
			assert(!allowed(deployed, { ...scope, verb }));
		assert(
			!allowed(deployed, {
				...scope,
				namespace: "agent-infra-preview-p5",
				verb: "list",
			}),
		);
		assert(
			!allowed(deployed, { ...scope, namespace: "agent-infra", verb: "list" }),
		);
		assert(!allowed(published, { ...scope, verb: "list" }));
	}
	for (const resource of ["secrets", "persistentvolumes"])
		assert(
			!allowed(deployed, { group: "", resource, namespace, verb: "list" }),
		);
	assert.deepEqual(
		installPreviewInputs("readback", target, io, receipt),
		receipt,
	);
	assert.equal(writes.length, start + 2);
});

test("inventory identity, permissions and provenance drift each refuse writes", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, writes, save, objects } = await fixture("p2");
	const old = installPreviewInputs("plan", target, io);
	installPreviewInputs("apply", target, io, old);
	const { namespace } = old;
	const name = `${namespace}-recovery-inventory`;
	const roleId = `role/${namespace}/${name}`;
	const bindingId = `rolebinding/${namespace}/${name}`;
	save(selectedNamespace(namespace, target.profile.installationId), uid(12));
	const fresh = installPreviewInputs("plan", target, io);
	assert.throws(
		() => installPreviewInputs("apply", target, io, old),
		/OWNERSHIP_CHANGED/u,
	);
	const installed = installPreviewInputs("apply", target, io, fresh);
	const settled = installPreviewInputs("plan", target, io);
	const [role, binding] = [objects.get(roleId), objects.get(bindingId)];
	for (const [kind, object] of [
		["Role", role],
		["RoleBinding", binding],
	]) {
		const record = installed.objects.find(
			(item) => item.name === name && item.kind === kind,
		);
		assert.equal(record.uid, object.metadata.uid);
		assert.equal(record.resourceVersion, object.metadata.resourceVersion);
		assert.equal(
			record.contentSha256,
			fresh.objects.find((item) => item.name === name && item.kind === kind)
				.contentSha256,
		);
	}
	const start = writes.length;
	for (const [label, id, value] of [
		[
			"resourceVersion",
			roleId,
			{ ...role, metadata: { ...role.metadata, resourceVersion: "999" } },
		],
		[
			"UID",
			bindingId,
			{ ...binding, metadata: { ...binding.metadata, uid: uid(200) } },
		],
		[
			"namespace UID",
			roleId,
			{
				...role,
				metadata: {
					...role.metadata,
					annotations: {
						...role.metadata.annotations,
						"agent-infra.agora.io/preview-inventory-namespace-uid": uid(200),
					},
				},
			},
		],
		[
			"scope",
			bindingId,
			{
				...binding,
				metadata: { ...binding.metadata, namespace: "agent-infra-preview-p5" },
			},
		],
		["missing role", roleId, undefined],
		[
			"write privilege",
			roleId,
			{
				...role,
				rules: [
					...role.rules,
					{ apiGroups: ["apps"], resources: ["daemonsets"], verbs: ["patch"] },
				],
			},
		],
		[
			"publisher privilege",
			bindingId,
			{ ...binding, subjects: [{ ...binding.subjects[0], name: published }] },
		],
	]) {
		if (value) objects.set(id, value);
		else objects.delete(id);
		assert.throws(
			() => installPreviewInputs("apply", target, io, settled),
			/OWNERSHIP_CHANGED/u,
			label,
		);
		objects.set(roleId, role);
		objects.set(bindingId, binding);
	}
	for (const key of ["privateSource", "publicSource"]) {
		assert.throws(
			() =>
				installPreviewInputs("apply", target, io, {
					...settled,
					[key]: "2".repeat(40),
				}),
			/OWNERSHIP_CHANGED/u,
			key,
		);
	}
	const altered = structuredClone(settled);
	altered.objects.find((item) => item.name === name).contentSha256 = "0".repeat(
		64,
	);
	assert.throws(
		() => installPreviewInputs("apply", target, io, altered),
		/OWNERSHIP_CHANGED/u,
	);
	objects.delete(bindingId);
	const partial = installPreviewInputs("plan", target, io);
	const duringReview = {
		...io,
		kube(args, input) {
			const result = io.kube(args, input);
			if (args[0] === "create" && args[1] === "--raw") {
				const { resource, verb } = JSON.parse(input).spec.resourceAttributes;
				if (resource === "rolebindings" && verb === "create")
					objects.set(roleId, {
						...role,
						metadata: { ...role.metadata, resourceVersion: "999" },
					});
			}
			return result;
		},
	};
	assert.throws(
		() => installPreviewInputs("apply", target, duringReview, partial),
		/OWNERSHIP_CHANGED/u,
	);
	objects.set(roleId, role);
	let bindingReads = 0;
	const duringReads = {
		...io,
		kube(args, input) {
			const result = io.kube(args, input);
			if (
				args[0] === "get" &&
				args[1] === `rolebindings.${rbac}` &&
				args[2] === name &&
				++bindingReads === 2
			)
				objects.set(bindingId, binding);
			return result;
		},
	};
	assert.throws(
		() => installPreviewInputs("apply", target, duringReads, partial),
		/OWNERSHIP_CHANGED/u,
	);
	assert.equal(writes.length, start);
});

const uid = (n) =>
	`${n.toString(16).padStart(8, "0")}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`;
const deployed =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview";
const published = `${deployed}-inputs`;
const rbac = "rbac.authorization.k8s.io";
const admission = "admissionregistration.k8s.io";
const control = "agent-infra-preview-control";
const legacyName = "agent-infra-preview-p1-deploy-scope";
const resourceKinds = {
	namespaces: "namespace",
	configmaps: "configmap",
	secrets: "secret",
	roles: "role",
	rolebindings: "rolebinding",
	clusterroles: "clusterrole",
	clusterrolebindings: "clusterrolebinding",
	validatingadmissionpolicies: "validatingadmissionpolicy",
	validatingadmissionpolicybindings: "validatingadmissionpolicybinding",
};
function limitedInstall(attributes) {
	if (attributes.verb === "create")
		return Object.hasOwn(resourceKinds, attributes.resource);
	return (
		attributes.verb === "patch" &&
		((attributes.group === "" &&
			attributes.resource === "secrets" &&
			attributes.namespace === control &&
			attributes.name === "p3-input-source") ||
			(attributes.group === admission &&
				attributes.resource === "validatingadmissionpolicies" &&
				(attributes.name === legacyName ||
					/^agent-infra-preview-p[2-5]-resource-scope$/u.test(
						attributes.name,
					))) ||
			(attributes.group === "rbac.authorization.k8s.io" &&
				attributes.resource === "roles" &&
				/^p[2-5]-log-writer$/u.test(attributes.name) &&
				attributes.namespace ===
					`agent-infra-preview-${attributes.name.slice(0, 2)}-logs`) ||
			(attributes.group === "rbac.authorization.k8s.io" &&
				attributes.resource === "clusterroles" &&
				/^agent-infra-preview-p[2-5]-bootstrap$/u.test(attributes.name)))
	);
}

function applyRecordedPatch(object, operations) {
	const next = structuredClone(object);
	for (const { op, path, value } of operations) {
		const keys = path
			.slice(1)
			.split("/")
			.map((key) => key.replaceAll("~1", "/"));
		const leaf = keys.pop();
		const parent = keys.reduce((current, key) => current[key], next);
		if (op === "test") assert.deepEqual(parent[leaf], value);
		else if (op === "add" && path === "/rules/-") parent.push(value);
		else {
			assert.ok(
				(op === "replace" &&
					/^\/(?:data\/helm-deploy-key|spec(?:\/validations\/[0-2]\/expression)?|rules(?:\/\d+\/resourceNames)?)$/u.test(
						path,
					)) ||
					(op === "add" &&
						/^\/metadata\/annotations(?:\/agent-infra\.agora\.io~1preview-deploy-scope-slots)?$/u.test(
							path,
						)),
			);
			parent[leaf] = value;
		}
	}
	return next;
}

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
	const policy = {
		apiVersion: `${admission}/v1`,
		kind: "ValidatingAdmissionPolicy",
		metadata: { name: legacyName },
		spec: {
			failurePolicy: "Fail",
			matchConditions: [{ name: "writer", expression: "true" }],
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
		[
			(resourceKinds[kind.split(".")[0]] ?? kind).toLowerCase(),
			namespace,
			name,
		].join("/");
	const objects = new Map();
	let version = 0;
	const save = (object, fixedUid) => {
		const stored = {
			...structuredClone(object),
			...(object.kind === "ValidatingAdmissionPolicy" && {
				status: { observedGeneration: 1, typeChecking: {} },
			}),
			metadata: {
				...object.metadata,
				uid: fixedUid ?? uid(100 + version),
				resourceVersion: String(++version),
				generation: 1,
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
		rules: [
			{ apiGroups: [""], resources: ["namespaces"], verbs: ["create"] },
			{
				apiGroups: [""],
				resources: ["namespaces"],
				verbs: ["get"],
				resourceNames: ["kube-system", "agent-infra-preview-p1"],
			},
		],
	});
	save({
		apiVersion: `${rbac}/v1`,
		kind: "ClusterRoleBinding",
		metadata: { name: "p1-baseline" },
		subjects: [{ kind: "User", name: deployed }],
		roleRef: { kind: "ClusterRole", name: "p1-baseline" },
	});
	const writes = [];
	const options = {
		user: "authorized-installer",
		groups: ["system:authenticated"],
	};
	const browserSites = new Map();
	function allowed(user, attributes) {
		if (!user)
			return (
				["authorized-installer", "second-installer"].includes(options.user) &&
				!options.deny &&
				limitedInstall(attributes)
			);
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
		if (args[0] === "wait") {
			assert.ok(options.siteInstaller);
			return "";
		}
		if (args[0] === "auth")
			return JSON.stringify({
				kind: "SelfSubjectReview",
				status: {
					userInfo: {
						username: options.user,
						groups: options.groups,
					},
				},
			});
		if (args[0] === "get") {
			const current = objects.get(
				objectId(args[1], args[2], args.includes("-n") ? args[4] : undefined),
			);
			if (args[2] === options.unreadable)
				throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
			if (args.includes("jsonpath={.metadata.uid}"))
				return current?.metadata.uid ?? "";
			return current ? JSON.stringify(current) : "";
		}
		const patchArg = args.indexOf("-p");
		const body = JSON.parse(patchArg === -1 ? raw : args[patchArg + 1]);
		if (args[0] === "delete") {
			assert.ok(options.siteInstaller && args[1] === "--raw");
			const [, namespace, resource, name] = args[2].match(
				/(?:\/namespaces\/([^/]+))?\/([^/]+)\/([^/]+)$/u,
			);
			const id = objectId(resource, name, namespace);
			const previous = objects.get(id);
			assert.deepEqual(body.preconditions, {
				uid: previous.metadata.uid,
				resourceVersion: previous.metadata.resourceVersion,
			});
			writes.push({ operation: args[0], body, args });
			objects.delete(id);
			return name;
		}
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
		writes.push({ operation: args[0], body, args });
		if (args[0] === "patch") {
			if (options.siteInstaller) {
				const previous = objects.get(objectId(args[1], args[2]));
				const [objectUid, version, patch] = body;
				assert.deepEqual(objectUid, {
					op: "test",
					path: "/metadata/uid",
					value: previous.metadata.uid,
				});
				assert.deepEqual(version, {
					op: "test",
					path: "/metadata/resourceVersion",
					value: previous.metadata.resourceVersion,
				});
				assert.equal(patch.op, "add");
				const next = structuredClone(previous);
				if (patch.path === "/rules") {
					assert.equal(previous.kind, "ClusterRole");
					next.rules = patch.value;
				} else if (patch.path === "/metadata/annotations") {
					assert.equal(previous.kind, "ValidatingAdmissionPolicyBinding");
					assert.ok(
						previous.metadata.name.endsWith("-browser-acceptance-ingress"),
					);
					next.metadata.annotations = patch.value;
				} else {
					assert.equal(previous.kind, "ValidatingAdmissionPolicy");
					assert.equal(patch.path, "/spec/matchConditions");
					next.spec.matchConditions = patch.value;
				}
				save(next, previous.metadata.uid);
				return args[2];
			}
			assert.ok(
				limitedInstall({
					group: args[1].split(".").slice(1).join("."),
					resource: args[1].split(".")[0],
					verb: "patch",
					name: args[2],
					namespace: args.includes("-n") ? args[4] : undefined,
				}),
			);
			assert.ok(args.includes("--patch-file=/dev/stdin"));
			const id = objectId(
				args[1],
				args[2],
				args.includes("-n") ? args[4] : undefined,
			);
			const previous = objects.get(id);
			save(applyRecordedPatch(previous, body), previous.metadata.uid);
			if (options.afterWrite === args[2])
				throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
			return args[2];
		}
		const id = objectId(body.kind, body.metadata.name, body.metadata.namespace);
		assert.equal(args[0], "create");
		assert.equal(objects.has(id), false);
		if (body.metadata.name === options.fail)
			throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
		const stored = save(body);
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
		sourceTrustSha256: hash("fixture-source-identity"),
		sourceData: {
			"helm-repository": "fake-repository",
			"helm-deploy-key": "fake-private-key",
			"known-hosts": "fake-trust",
		},
	};
	return {
		target,
		io: {
			kube,
			legacy: [policy, binding],
			profile: (
				slot,
				source = options.approvedSource ?? target.privateSource,
			) => ({
				...profile(slot),
				...(slot === "p2" &&
					source !== target.privateSource && {
						ingressClass: "unapplied-ingress",
					}),
			}),
			browserSite: (
				slot,
				source = options.approvedSource ?? target.privateSource,
			) => browserSites.get(source)?.get(slot),
		},
		writes,
		objects,
		options,
		save,
		allowed,
		browserSites,
	};
}

async function rotationFixture() {
	const base = await fixture("p3");
	const { target, io } = base;
	const { installPreviewInputs } = await import(
		"../deploy/ack/preview-input-installation.ts"
	);
	const { createHash } = await import("node:crypto");
	const repository = "ssh://git@source.example.test/ai/helm.git";
	const trust = (label) => {
		const fingerprint = `SHA256:${createHash("sha256").update(label).digest("base64").slice(0, -1)}`;
		const hostRecord = Buffer.from("fixture-host-record").toString("base64");
		return {
			keyFingerprint: fingerprint,
			sourceTrustSha256: createHash("sha256")
				.update(JSON.stringify([repository, fingerprint, hostRecord]))
				.digest("hex"),
			sourceData: {
				"helm-repository": Buffer.from(repository).toString("base64"),
				"helm-deploy-key": Buffer.from(label).toString("base64"),
				"known-hosts": hostRecord,
			},
		};
	};
	const previous = { ...target, ...trust("fixture-original-key") };
	const replacement = {
		...target,
		...trust("fixture-replacement-key"),
		publicSource: "c".repeat(40),
	};
	const plan = installPreviewInputs("plan", previous, io);
	const {
		slot,
		namespace,
		namespaceUid,
		controlUid,
		clusterUid,
		legacyUid,
		legacyBindingUid,
		publicSource,
		privateSource,
		objects,
		state,
	} = installPreviewInputs("apply", previous, io, plan);
	const receipt = {
		slot,
		namespace,
		namespaceUid,
		controlUid,
		clusterUid,
		legacyUid,
		legacyBindingUid,
		publicSource,
		privateSource,
		objects,
		state,
	};
	base.writes.length = 0;
	return {
		...base,
		replacement,
		original: { target: previous, plan, receipt },
	};
}

test("p3 rotation plans and changes one existing Secret, then reads it without a second write", async () => {
	const { io, objects, writes, original, replacement } =
		await rotationFixture();
	const { rotatePreviewInputSource, installPreviewInputs } = await import(
		"../deploy/ack/preview-input-installation.ts"
	);
	const sourceId = `secret/${control}/p3-input-source`;
	const inputId = `secret/${control}/p3-deploy-input`;
	const source = objects.get(sourceId);
	source.metadata.labels = { retained: "label" };
	source.metadata.annotations["fixture.example/retained"] = "annotated";
	objects.get(inputId).data = { delivery: "fixture-published-data" };
	const before = structuredClone(objects);
	const plan = rotatePreviewInputSource("plan", replacement, io, original);
	assert.equal(plan.secret.uid, source.metadata.uid);
	assert.equal(plan.secret.resourceVersion, source.metadata.resourceVersion);
	assert.equal(plan.previous.keyFingerprint, original.target.keyFingerprint);
	assert.equal(plan.replacement.keyFingerprint, replacement.keyFingerprint);
	assert.equal(writes.length, 0);
	const applied = rotatePreviewInputSource(
		"apply",
		replacement,
		io,
		original,
		plan,
	);
	assert.equal(applied.state, "installed");
	assert.deepEqual(
		writes.map(({ operation, args, body }) => [
			operation,
			args[2],
			body.map(({ op, path }) => [op, path]),
		]),
		[
			[
				"patch",
				"p3-input-source",
				[
					["test", "/metadata/uid"],
					["test", "/metadata/resourceVersion"],
					["replace", "/data/helm-deploy-key"],
				],
			],
		],
	);
	const saved = objects.get(sourceId);
	assert.notEqual(
		saved.metadata.resourceVersion,
		source.metadata.resourceVersion,
	);
	const expected = before.get(sourceId);
	expected.metadata.resourceVersion = saved.metadata.resourceVersion;
	expected.data["helm-deploy-key"] = replacement.sourceData["helm-deploy-key"];
	assert.deepEqual(objects, before);
	assert.deepEqual(
		rotatePreviewInputSource("readback", replacement, io, original, plan),
		applied,
	);
	assert.deepEqual(
		rotatePreviewInputSource("apply", replacement, io, original, plan),
		applied,
	);
	assert.equal(writes.length, 1);
	assert.equal(installPreviewInputs("plan", replacement, io).state, "planned");
	assert.throws(
		() => installPreviewInputs("plan", original.target, io),
		/OWNERSHIP_CHANGED/u,
	);
	assert.equal(writes.length, 1);
});

test("p3 rotation rejects a corrupted original version after adoption without writing", async (t) => {
	const { rotatePreviewInputSource } = await import(entry);
	const { io, original, replacement, writes, objects } =
		await rotationFixture();
	const plan = rotatePreviewInputSource("plan", replacement, io, original);
	rotatePreviewInputSource("apply", replacement, io, original, plan);
	const installed = structuredClone(objects);
	for (const operation of ["readback", "apply"]) {
		await t.test(operation, () => {
			for (const resourceVersion of [
				{ detail: "fixture-only-plan-marker" },
				[],
				true,
				17,
				"",
				undefined,
			]) {
				assert.throws(
					() =>
						rotatePreviewInputSource(operation, replacement, io, original, {
							...plan,
							secret: { ...plan.secret, resourceVersion },
						}),
					{ message: "PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED" },
				);
			}
			assert.equal(writes.length, 1);
			assert.deepEqual(objects, installed);
		});
	}
});

test("p3 rotation requires a complete historical policy baseline before planning", async (t) => {
	const { rotatePreviewInputSource } = await import(entry);
	const { io, original, replacement, writes } = await rotationFixture();
	const baseline = original.plan.legacyBaseline;
	for (const [label, legacyBaseline] of Object.entries({
		missing: undefined,
		"wrong route": {
			...baseline,
			route: { detail: "fixture-only-plan-marker" },
		},
		"wrong version": { ...baseline, resourceVersion: 17 },
		"missing predicates": { ...baseline, expressions: [] },
		"wrong predicates": { ...baseline, expressions: [false, false, false] },
	})) {
		await t.test(label, () => {
			assert.throws(
				() =>
					rotatePreviewInputSource("plan", replacement, io, {
						...original,
						plan: { ...original.plan, legacyBaseline },
					}),
				{ message: "PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED" },
			);
			assert.deepEqual(writes, []);
		});
	}
});

test("p3 rotation rejects mismatched installation evidence, source, identity and stale plans before writing", async (t) => {
	const cases = {
		"other slot": ({ replacement }) => {
			replacement.profile = { ...replacement.profile, slot: "p5" };
		},
		"source missing": ({ objects }) => {
			objects.delete(`secret/${control}/p3-input-source`);
		},
		"null data": ({ source }) => {
			source.data = null;
		},
		"empty data": ({ source }) => {
			source.data = {};
		},
		"missing key": ({ source }) => {
			delete source.data["helm-deploy-key"];
		},
		"unapproved data": ({ source }) => {
			source.data.extra = "fixture-unapproved";
		},
		"immutable Secret": ({ source }) => {
			source.immutable = true;
		},
		"foreign owner": ({ source }) => {
			source.metadata.ownerReferences = [{ name: "fixture-owner" }];
		},
		"wrong UID": ({ source }) => {
			source.metadata.uid = uid(880);
		},
		"wrong cluster": ({ objects }) => {
			objects.get("namespace//kube-system").metadata.uid = uid(881);
		},
		"wrong owner marker": ({ source }) => {
			source.metadata.annotations = {};
		},
		"wrong installed receipt": ({ original }) => {
			original.receipt.objects[0].uid = uid(882);
		},
		"wrong installer": ({ options }) => {
			options.user = "second-installer";
		},
		"wrong groups": ({ options }) => {
			options.groups = ["different-authorization"];
		},
		"missing patch permission": ({ options }) => {
			options.deny = true;
		},
		"another repository": ({ replacement }) => {
			replacement.sourceData["helm-repository"] = Buffer.from(
				"ssh://git@source.example.test/ai/other.git",
			).toString("base64");
		},
		"wider trust": ({ replacement }) => {
			replacement.sourceData["known-hosts"] += "more";
		},
		"changed key input": ({ replacement }) => {
			replacement.sourceData["helm-deploy-key"] += "more";
		},
		"new public source": ({ replacement }) => {
			replacement.publicSource = "f".repeat(40);
		},
		"stale resource version": ({ source }) => {
			source.metadata.resourceVersion = "888";
		},
		"legacy plan in place of a rotation plan": ({ original }, plan) => {
			Object.assign(plan, original.plan);
		},
		"pending bootstrap migration": ({ objects }) => {
			objects.get("clusterrole//agent-infra-preview-p3-bootstrap").rules.pop();
		},
	};
	const { rotatePreviewInputSource } = await import(
		"../deploy/ack/preview-input-installation.ts"
	);
	for (const [name, mutate] of Object.entries(cases)) {
		await t.test(name, async () => {
			const base = await rotationFixture();
			const { replacement, io, original, objects, writes } = base;
			const plan = rotatePreviewInputSource("plan", replacement, io, original);
			mutate(
				{ ...base, source: objects.get(`secret/${control}/p3-input-source`) },
				plan,
			);
			const before = structuredClone(objects);
			assert.throws(
				() =>
					rotatePreviewInputSource("apply", replacement, io, original, plan),
				/^Error: PREVIEW_INPUT_INSTALLATION_[A-Z_]+$/u,
			);
			assert.deepEqual(objects, before);
			assert.deepEqual(writes, []);
		});
	}
});

test("p3 rotation resolves a lost reply against the original Secret and hands conflicts back without a retry", async (t) => {
	const { rotatePreviewInputSource } = await import(
		"../deploy/ack/preview-input-installation.ts"
	);
	for (const failure of [
		"changed during patch",
		"lost reply",
		"lost reply and readback",
	]) {
		await t.test(failure, async () => {
			const { io, objects, original, replacement, writes, save } =
				await rotationFixture();
			const plan = rotatePreviewInputSource("plan", replacement, io, original);
			assert.throws(
				() =>
					rotatePreviewInputSource("readback", replacement, io, original, plan),
				/INCOMPLETE/u,
			);
			const sourceId = `secret/${control}/p3-input-source`;
			let attempts = 0;
			const unreliable = {
				...io,
				kube(args, body) {
					if (
						failure === "lost reply and readback" &&
						attempts &&
						args[0] === "get"
					)
						throw new Error("fixture-private-detail from get");
					if (args[0] !== "patch") return io.kube(args, body);
					attempts++;
					if (failure === "changed during patch") {
						const source = objects.get(sourceId);
						source.metadata.labels = { competing: "update" };
						save(source, source.metadata.uid);
						assert.throws(() => io.kube(args, body));
					} else io.kube(args, body);
					throw new Error("fixture-private-detail from patch");
				},
			};
			if (failure === "lost reply")
				assert.equal(
					rotatePreviewInputSource(
						"apply",
						replacement,
						unreliable,
						original,
						plan,
					).state,
					"installed",
				);
			else
				assert.throws(
					() =>
						rotatePreviewInputSource(
							"apply",
							replacement,
							unreliable,
							original,
							plan,
						),
					/^Error: PREVIEW_INPUT_INSTALLATION_(OWNERSHIP_CHANGED|READBACK_UNKNOWN)$/u,
				);
			assert.equal(attempts, 1);
			if (failure === "changed during patch") {
				assert.deepEqual(
					objects.get(sourceId).data,
					original.target.sourceData,
				);
				assert.throws(
					() =>
						rotatePreviewInputSource("apply", replacement, io, original, plan),
					/OWNERSHIP_CHANGED/u,
				);
			} else {
				assert.equal(
					rotatePreviewInputSource("readback", replacement, io, original, plan)
						.state,
					"installed",
				);
			}
			assert.equal(writes.length, 1);
		});
	}
});

test("p2 browser registration preserves p2 readback and p5 installation", async () => {
	const { installPreviewInputs } = await import(entry);
	const { configurePreviewBrowserSite } = await import(
		"../deploy/ack/preview-browser-acceptance-control.ts"
	);
	const { io, target, options, objects, writes, save, browserSites } =
		await fixture("p2");
	const nextSource = "c".repeat(40);
	const p5 = {
		...target,
		privateSource: nextSource,
		profile: { ...io.profile("p5"), storageClass: "p5-storage" },
	};
	assert.notEqual(target.profile.storageClass, p5.profile.storageClass);
	const namespace = "agent-infra-preview-p2";
	save(
		{
			apiVersion: "v1",
			kind: "Namespace",
			metadata: {
				name: namespace,
				labels: {
					"agent-infra.agora.io/environment": "p2",
					"agent-infra.agora.io/bootstrap-id": target.profile.installationId,
				},
			},
		},
		uid(12),
	);
	const installed = installPreviewInputs(
		"apply",
		target,
		io,
		installPreviewInputs("plan", target, io),
	);
	assert.equal(installPreviewInputs("plan", p5, io).slot, "p5");

	const site = {
		slot: "p2",
		namespace,
		clusterUid: target.profile.clusterUid,
		host: "browser-p2.example.test",
		registration: {
			origin: "https://browser-p2.example.test",
			accessRule: "p2-browser",
			controllerNamespace: "ingress-nginx",
			issuer: "preview-issuer",
			sandboxCidrs: ["192.0.2.0/24"],
			operatorCidrs: ["198.51.100.0/24"],
			operatorUser: "browser-operator",
		},
	};
	browserSites.set(target.privateSource, new Map([["p2", site]]));
	const pendingSite = {
		...site,
		host: "next-p2.example.test",
		registration: {
			...site.registration,
			origin: "https://next-p2.example.test",
		},
	};
	browserSites.set(nextSource, new Map([["p2", pendingSite]]));
	const registration = {
		schemaVersion: 1,
		slot: site.slot,
		namespace: site.namespace,
		clusterUid: site.clusterUid,
		namespaceUid: uid(12),
		...site.registration,
	};
	options.siteInstaller = true;
	configurePreviewBrowserSite(
		site,
		registration,
		"configure",
		io.kube,
		target.privateSource,
		target.profile.storageClass,
	);
	options.siteInstaller = false;

	const { previewResourceScope } = await import(
		"../deploy/ack/preview-input-guards.ts"
	);
	const registeredPolicy = [...objects.values()].find(
		(object) =>
			object.kind === "ValidatingAdmissionPolicy" &&
			object.metadata.name === `${namespace}-resource-scope`,
	);
	const exceptions = registeredPolicy.spec.matchConditions.filter((condition) =>
		condition.name.startsWith("browser-acceptance-"),
	);
	assert.equal(exceptions.length, 1);
	const exactOld = previewResourceScope(target.profile, false);
	const legacyPolicy = save(
		{
			...registeredPolicy,
			spec: {
				...registeredPolicy.spec,
				...exactOld,
				matchConditions: [...exactOld.matchConditions, ...exceptions],
			},
		},
		registeredPolicy.metadata.uid,
	);
	assert.equal(installPreviewInputs("plan", p5, io).slot, "p5");
	const migration = installPreviewInputs("plan", target, io);
	assert.deepEqual(
		migration.samplingMigrations.map((entry) => entry.resourceVersion),
		[legacyPolicy.metadata.resourceVersion],
	);
	assert.equal(
		installPreviewInputs("apply", target, io, migration).state,
		"installed",
	);
	const updatedPolicy = [...objects.values()].find(
		(object) => object.metadata.uid === registeredPolicy.metadata.uid,
	);
	assert.deepEqual(
		updatedPolicy.spec.matchConditions.filter((condition) =>
			condition.name.startsWith("browser-acceptance-"),
		),
		exceptions,
	);
	const migratedWrites = writes.length;
	assert.equal(
		installPreviewInputs("apply", target, io, migration).state,
		"installed",
	);
	assert.equal(writes.length, migratedWrites);

	options.approvedSource = nextSource;
	const snapshot = structuredClone(objects);
	const before = writes.length;
	const attempts = await Promise.allSettled([
		Promise.resolve().then(() =>
			installPreviewInputs("readback", target, io, installed),
		),
		Promise.resolve().then(() => installPreviewInputs("plan", p5, io)),
	]);
	assert.deepEqual(
		attempts.map((result) =>
			result.status === "rejected" ? result.reason.message : result.value.slot,
		),
		["p2", "p5"],
	);
	assert.equal(writes.length, before);
	const p5Plan = attempts[1].value;
	assert.equal(p5Plan.privateSource, nextSource);

	const find = (kind, name) => {
		const entry = [...objects].find(
			([, item]) => item.kind === kind && name(item.metadata.name),
		);
		assert.ok(entry);
		return entry;
	};
	const record = find("ConfigMap", (name) =>
		name.startsWith("browser-acceptance-"),
	);
	const policy = find(
		"ValidatingAdmissionPolicy",
		(name) => name === "agent-infra-preview-p2-browser-acceptance-ingress",
	);
	const siteBinding = find(
		"ValidatingAdmissionPolicyBinding",
		(name) => name === "agent-infra-preview-p2-browser-acceptance-ingress",
	);
	const sourceAnnotation = "agent-infra.agora.io/browser-acceptance-source";
	const shared = find(
		"ValidatingAdmissionPolicy",
		(name) => name === legacyName,
	);
	const p2Resource = find(
		"ValidatingAdmissionPolicy",
		(name) => name === `${namespace}-resource-scope`,
	);
	const deployer = find(
		"ClusterRole",
		(name) => name === `${namespace}-deployer`,
	);
	const ns = find("Namespace", (name) => name === namespace);
	for (const [label, [key, original], mutate] of [
		[
			"p2 storage changed to selected p5 storage",
			p2Resource,
			(item) => {
				const volume = item.spec.validations.find(
					(entry) => entry.message === "P2_VOLUME_SCOPE",
				);
				volume.expression = volume.expression.replace(
					target.profile.storageClass,
					p5.profile.storageClass,
				);
			},
		],
		[
			"registration owner",
			record,
			(item) => {
				item.metadata.annotations = {};
			},
		],
		[
			"registration source changed",
			record,
			(item) => {
				item.metadata.annotations[sourceAnnotation] = nextSource;
			},
		],
		[
			"binding source changed",
			siteBinding,
			(item) => {
				item.metadata.annotations[sourceAnnotation] = nextSource;
			},
		],
		[
			"registration UID replaced",
			record,
			(item) => {
				item.metadata.uid = uid(99);
			},
		],
		[
			"invalid registration UID",
			record,
			(item) => {
				item.metadata.uid = "invalid";
			},
		],
		[
			"registration origin",
			record,
			(item) => {
				item.data["registration.json"] = JSON.stringify({
					...registration,
					origin: "https://foreign.example.test",
				});
			},
		],
		[
			"namespace UID",
			ns,
			(item) => {
				item.metadata.uid = uid(99);
			},
		],
		[
			"namespace owner",
			ns,
			(item) => {
				item.metadata.labels["agent-infra.agora.io/bootstrap-id"] = uid(99);
			},
		],
		[
			"deployer extra permission",
			deployer,
			(item) => {
				item.rules.push({
					apiGroups: [""],
					resources: ["secrets"],
					verbs: ["list"],
				});
			},
		],
		[
			"fixture admission widened",
			policy,
			(item) => {
				item.spec.validations[1].expression = "true";
			},
		],
		[
			"fixture policy not observed",
			policy,
			(item) => {
				item.status.observedGeneration = 0;
			},
		],
		[
			"shared exception widened",
			shared,
			(item) => {
				item.spec.matchConditions.at(-1).expression = "true";
			},
		],
	]) {
		const changed = structuredClone(original);
		mutate(changed);
		objects.set(key, changed);
		assert.throws(
			() => installPreviewInputs("readback", target, io, installed),
			/OWNERSHIP_CHANGED/,
			label,
		);
		assert.throws(
			() => installPreviewInputs("apply", p5, io, p5Plan),
			/OWNERSHIP_CHANGED/,
			label,
		);
		assert.equal(writes.length, before, label);
		objects.set(key, original);
	}
	browserSites.delete(target.privateSource);
	assert.throws(
		() => installPreviewInputs("apply", p5, io, p5Plan),
		/OWNERSHIP_CHANGED/,
	);
	assert.equal(writes.length, before);
	browserSites.set(target.privateSource, new Map([["p2", site]]));

	assert.equal(
		installPreviewInputs("apply", p5, io, p5Plan).state,
		"installed",
	);
	for (const [key, object] of snapshot) {
		const current = objects.get(key);
		if (
			object.kind === "ValidatingAdmissionPolicy" &&
			object.metadata.name === legacyName
		) {
			assert.deepEqual(
				current.spec.matchConditions,
				object.spec.matchConditions,
			);
			assert.equal(current.metadata.uid, object.metadata.uid);
			assert.equal(
				current.metadata.annotations[
					"agent-infra.agora.io/preview-deploy-scope-slots"
				],
				"p2,p5",
			);
		} else {
			assert.deepEqual(current, object);
		}
	}
	const beforeReentry = writes.length;
	assert.equal(
		installPreviewInputs(
			"apply",
			target,
			io,
			installPreviewInputs("plan", target, io),
		).state,
		"installed",
	);
	assert.equal(writes.length, beforeReentry);

	options.siteInstaller = true;
	configurePreviewBrowserSite(
		site,
		registration,
		"revoke",
		io.kube,
		target.privateSource,
	);
	options.siteInstaller = false;
	assert.equal(objects.has(record[0]), false);
	const beforeRevoked = writes.length;
	assert.equal(installPreviewInputs("plan", target, io).slot, "p2");
	assert.equal(installPreviewInputs("plan", p5, io).slot, "p5");
	assert.equal(writes.length, beforeRevoked);
});

test("p2 and p5 migrate the published bootstrap role with namespace GET and no candidate reads", async () => {
	const { installPreviewInputs } = await import(entry);
	for (const slot of ["p2", "p5"]) {
		const { io, target, writes, objects, save, options, allowed } =
			await fixture(slot);
		const namespace = `agent-infra-preview-${slot}`;
		save(
			selectedNamespace(namespace, target.profile.installationId, slot),
			uid(12),
		);
		const initial = installPreviewInputs("plan", target, io);
		assert.equal(initial.bootstrapMigration, undefined);
		installPreviewInputs("apply", target, io, initial);
		assert.equal(
			installPreviewInputs("plan", target, io).bootstrapMigration,
			undefined,
		);
		const bootstrap = `${namespace}-bootstrap`;
		const roleId = `clusterrole//${bootstrap}`;
		const current = structuredClone(objects.get(roleId));
		const names = [
			namespace + "-candidate-marker",
			namespace + "-candidate-operations",
		];
		const rules = structuredClone(current.rules);
		const ruleIndex = rules.findIndex((rule) =>
			rule.resources.includes("validatingadmissionpolicies"),
		);
		rules[ruleIndex].resourceNames = rules[ruleIndex].resourceNames.filter(
			(name) => !names.includes(name),
		);
		const legacy = save({ ...current, rules }, current.metadata.uid);
		const candidateIds = names.flatMap((name) => [
			`validatingadmissionpolicy//${name}`,
			`validatingadmissionpolicybinding//${name}`,
		]);
		const candidateObjects = candidateIds.map((id) => objects.get(id));
		for (const id of candidateIds) objects.delete(id);
		const before = writes.length;
		const plan = installPreviewInputs("plan", target, io);
		assert.equal(writes.length, before);
		assert.equal(plan.namespaceUid, uid(12));
		assert.equal(plan.sourceTrustSha256, target.sourceTrustSha256);
		assert.deepEqual(plan.bootstrapMigration, {
			name: bootstrap,
			uid: legacy.metadata.uid,
			resourceVersion: legacy.metadata.resourceVersion,
			rules: legacy.rules,
			candidateReads: {
				ruleIndex,
				resourceNames: current.rules[ruleIndex].resourceNames,
			},
		});
		assert.throws(
			() => installPreviewInputs("readback", target, io, plan),
			/INCOMPLETE/u,
		);
		const accessReviews = [];
		const traced = {
			...io,
			kube(args, input) {
				if (args[0] === "create" && args[1] === "--raw")
					accessReviews.push(JSON.parse(input).spec);
				return io.kube(args, input);
			},
		};
		if (slot === "p2") {
			for (const change of [
				(role) => {
					role.metadata.uid = uid(78);
				},
				(role) => {
					role.metadata.resourceVersion = "99";
				},
				(role) => {
					role.metadata.annotations[
						"agent-infra.agora.io/preview-input-installation"
					] = uid(78);
				},
				(role) => {
					role.metadata.labels = {
						"rbac.authorization.k8s.io/aggregate-to-view": "true",
					};
				},
				(role) => {
					role.rules.push(current.rules[0]);
				},
				(role) => {
					role.rules[ruleIndex].verbs.push("list");
				},
				(role) => {
					role.rules[ruleIndex].resourceNames.push(
						"agent-infra-preview-p5-candidate-marker",
					);
				},
				(role) => {
					role.rules[ruleIndex].resourceNames.push(names[0]);
				},
				(role) => {
					role.rules[ruleIndex].resourceNames.shift();
				},
			]) {
				const drifted = structuredClone(legacy);
				change(drifted);
				objects.set(roleId, drifted);
				assert.throws(
					() => installPreviewInputs("apply", target, io, plan),
					/OWNERSHIP_CHANGED/u,
				);
				assert.equal(writes.length, before);
			}
			objects.set(roleId, legacy);
			assert.throws(
				() =>
					installPreviewInputs(
						"apply",
						{ ...target, sourceTrustSha256: "c".repeat(64) },
						io,
						plan,
					),
				/SOURCE_INVALID/u,
			);
			assert.throws(
				() =>
					installPreviewInputs(
						"apply",
						{ ...target, profile: { ...target.profile, slot: "p5" } },
						io,
						plan,
					),
				/OWNERSHIP_CHANGED/u,
			);
			options.user = "different-installer";
			assert.throws(
				() => installPreviewInputs("apply", target, io, plan),
				/ACCESS_DENIED/u,
			);
			options.user = "authorized-installer";
			assert.equal(writes.length, before);
		}
		if (slot === "p2") {
			const unavailable = {
				...io,
				kube(args, input) {
					if (args[0] === "patch" && args[2] === bootstrap)
						throw Error("PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN");
					return io.kube(args, input);
				},
			};
			assert.throws(
				() => installPreviewInputs("apply", target, unavailable, plan),
				/READBACK_UNKNOWN/u,
			);
			assert.deepEqual(objects.get(roleId), legacy);
			assert.equal(writes.length, before);
		}
		options.afterWrite = bootstrap;
		const installed = installPreviewInputs("apply", target, traced, plan);
		assert.equal(installed.state, "installed");
		assert.deepEqual(writes[before].body, [
			{ op: "test", path: "/metadata/uid", value: legacy.metadata.uid },
			{
				op: "test",
				path: "/metadata/resourceVersion",
				value: legacy.metadata.resourceVersion,
			},
			{ op: "test", path: "/rules", value: legacy.rules },
			{
				op: "replace",
				path: `/rules/${ruleIndex}/resourceNames`,
				value: current.rules[ruleIndex].resourceNames,
			},
		]);
		assert.equal(writes.length, before + 5);
		const upgraded = objects.get(roleId);
		assert.deepEqual(upgraded, {
			...current,
			metadata: {
				...current.metadata,
				resourceVersion: upgraded.metadata.resourceVersion,
			},
		});
		for (const [index, id] of candidateIds.entries()) {
			const object = objects.get(id);
			assert.ok(object);
			assert.deepEqual(object.spec, candidateObjects[index].spec);
			assert.ok(
				installed.objects.some(
					(reference) =>
						reference.name === object.metadata.name &&
						reference.kind === object.kind &&
						reference.uid === object.metadata.uid,
				),
			);
		}
		for (const resource of [
			"validatingadmissionpolicies",
			"validatingadmissionpolicybindings",
		]) {
			for (const name of names) {
				assert.ok(
					accessReviews.some(
						(review) =>
							review.user === deployed &&
							JSON.stringify(review.resourceAttributes) ===
								JSON.stringify({
									group: admission,
									resource,
									verb: "get",
									name,
								}),
					),
				);
				for (const verb of ["create", "patch", "update", "delete"])
					assert.equal(
						allowed(deployed, { group: admission, resource, verb, name }),
						false,
					);
			}
			for (const name of [
				undefined,
				`agent-infra-preview-${slot === "p2" ? "p5" : "p2"}-candidate-marker`,
			])
				assert.equal(
					allowed(deployed, { group: admission, resource, verb: "get", name }),
					false,
				);
			for (const verb of ["list", "watch"])
				assert.equal(
					allowed(deployed, { group: admission, resource, verb }),
					false,
				);
		}
		assert.equal(
			allowed(deployed, {
				group: "",
				resource: "secrets",
				verb: "get",
				namespace: control,
				name: slot + "-input-source",
			}),
			false,
		);
		const denied = {
			...io,
			kube(args, input) {
				const response = io.kube(args, input);
				if (args[0] === "create" && args[1] === "--raw") {
					const { user, resourceAttributes } = JSON.parse(input).spec;
					if (
						user === deployed &&
						resourceAttributes.name === names[1] &&
						resourceAttributes.resource === "validatingadmissionpolicybindings"
					) {
						const review = JSON.parse(response);
						return JSON.stringify({ ...review, status: { allowed: false } });
					}
				}
				return response;
			},
		};
		assert.throws(
			() => installPreviewInputs("readback", target, denied, installed),
			/ACCESS_DENIED/u,
		);
		assert.equal(
			installPreviewInputs("readback", target, traced, plan).state,
			"installed",
		);
		assert.equal(
			installPreviewInputs("apply", target, traced, plan).state,
			"installed",
		);
		assert.equal(writes.length, before + 5);
		objects.set(roleId, {
			...upgraded,
			metadata: { ...upgraded.metadata, uid: uid(90) },
		});
		assert.throws(
			() => installPreviewInputs("readback", target, io, plan),
			/OWNERSHIP_CHANGED/u,
		);
	}
});

test("an approved bootstrap migration stays bound to the installer username and groups", async () => {
	const { installPreviewInputs } = await import(entry);
	const { io, target, writes, objects, save, options } = await fixture("p2");
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const username = options.user;
	const groups = ["preview-installers", "system:authenticated"];
	options.groups = [...groups].reverse();
	target.installerGroupsSha256 = hash(JSON.stringify(groups));
	installPreviewInputs(
		"apply",
		target,
		io,
		installPreviewInputs("plan", target, io),
	);
	const id = "clusterrole//agent-infra-preview-p2-bootstrap";
	const current = objects.get(id);
	const legacyRules = structuredClone(current.rules);
	const validating = legacyRules.find((rule) =>
		rule.resources.includes("validatingadmissionpolicies"),
	);
	validating.resourceNames = validating.resourceNames.filter(
		(name) =>
			!name.endsWith("-candidate-marker") &&
			!name.endsWith("-candidate-operations"),
	);
	const previous = save(
		{ ...current, rules: legacyRules },
		current.metadata.uid,
	);
	const plan = installPreviewInputs("plan", target, io);
	const before = writes.length;
	const reject = (descriptor, approved) => {
		for (const operation of ["apply", "readback"])
			assert.throws(
				() => installPreviewInputs(operation, descriptor, io, approved),
				/ACCESS_DENIED/u,
			);
		assert.equal(writes.length, before);
		assert.deepEqual(objects.get(id), previous);
	};
	options.user = "second-installer";
	reject({ ...target, installerSha256: hash(options.user) }, plan);
	options.user = username;
	options.groups = ["other-preview-installers", "system:authenticated"];
	reject(
		{ ...target, installerGroupsSha256: hash(JSON.stringify(options.groups)) },
		plan,
	);
	options.groups = groups;
	for (const field of ["installerSha256", "installerGroupsSha256"]) {
		assert.equal(plan[field], target[field]);
		const withoutIdentity = { ...plan };
		delete withoutIdentity[field];
		reject(target, withoutIdentity);
		reject(target, { ...plan, [field]: "d".repeat(64) });
	}
	assert.equal(
		installPreviewInputs("apply", target, io, plan).state,
		"installed",
	);
	assert.equal(
		installPreviewInputs("readback", target, io, plan).state,
		"installed",
	);
	assert.equal(writes.length, before + 1);
});

test("a bootstrap role from before namespace GET can acquire both published grants in one migration", async () => {
	const { installPreviewInputs } = await import(entry);
	const { io, target, writes, objects, save } = await fixture("p2");
	installPreviewInputs(
		"apply",
		target,
		io,
		installPreviewInputs("plan", target, io),
	);
	const id = "clusterrole//agent-infra-preview-p2-bootstrap";
	const current = objects.get(id);
	const rules = structuredClone(current.rules);
	const namespaceGet = rules.pop();
	const validating = rules.find((rule) =>
		rule.resources.includes("validatingadmissionpolicies"),
	);
	validating.resourceNames = validating.resourceNames.filter(
		(name) =>
			!name.endsWith("-candidate-marker") &&
			!name.endsWith("-candidate-operations"),
	);
	const previous = save({ ...current, rules }, current.metadata.uid);
	const before = writes.length;
	const plan = installPreviewInputs("plan", target, io);
	assert.equal(plan.bootstrapMigration.uid, previous.metadata.uid);
	assert.deepEqual(plan.bootstrapMigration.add, namespaceGet);
	assert.equal(
		installPreviewInputs("apply", target, io, plan).state,
		"installed",
	);
	assert.equal(writes.length, before + 1);
	assert.deepEqual(objects.get(id).rules, current.rules);
	assert.equal(
		installPreviewInputs("readback", target, io, plan).state,
		"installed",
	);
});

test("scheduler migration updates only the exact current sampling policy", async () => {
	const { installPreviewInputs } = await import(entry);
	const { previewResourceScope } = await import(
		"../deploy/ack/preview-input-guards.ts"
	);
	const { target, io, objects, writes, save } = await fixture("p2");
	const namespace = "agent-infra-preview-p2";
	save(selectedNamespace(namespace, target.profile.installationId), uid(12));
	installPreviewInputs(
		"apply",
		target,
		io,
		installPreviewInputs("plan", target, io),
	);
	const id = `validatingadmissionpolicy//${namespace}-resource-scope`;
	const desired = objects.get(id);
	const baseline = {
		...desired,
		spec: {
			...desired.spec,
			...previewResourceScope(target.profile, true, false),
		},
	};
	const old = save(baseline, desired.metadata.uid);
	const plan = installPreviewInputs("plan", target, io);
	assert.deepEqual(plan.samplingMigrations, [
		{
			name: old.metadata.name,
			uid: old.metadata.uid,
			resourceVersion: old.metadata.resourceVersion,
			baselineSha256: createHash("sha256")
				.update(JSON.stringify(old.spec))
				.digest("hex"),
		},
	]);
	const start = writes.length;
	const scopeBinding = objects.get(
		`validatingadmissionpolicybinding//${old.metadata.name}`,
	);
	for (const changed of [
		{ ...old, metadata: { ...old.metadata, uid: uid(181) } },
		{ ...old, metadata: { ...old.metadata, resourceVersion: "9181" } },
		{
			...old,
			spec: {
				...old.spec,
				validations: [
					...old.spec.validations,
					{ expression: "true", message: "unexpected" },
				],
			},
		},
	]) {
		objects.set(id, changed);
		assert.throws(
			() => installPreviewInputs("apply", target, io, plan),
			/OWNERSHIP_CHANGED/u,
		);
	}
	objects.set(id, old);
	objects.delete(`validatingadmissionpolicybinding//${old.metadata.name}`);
	assert.throws(
		() => installPreviewInputs("apply", target, io, plan),
		/OWNERSHIP_CHANGED/u,
	);
	objects.set(
		`validatingadmissionpolicybinding//${old.metadata.name}`,
		scopeBinding,
	);
	assert.throws(
		() => installPreviewInputs("readback", target, io, plan),
		/INCOMPLETE/u,
	);
	assert.equal(writes.length, start);

	const kube = io.kube;
	io.kube = (args, body) => {
		if (args[0] === "patch" && args[2] === old.metadata.name)
			save(old, old.metadata.uid);
		return kube(args, body);
	};
	assert.throws(() => installPreviewInputs("apply", target, io, plan));
	assert.deepEqual(objects.get(id).spec, old.spec);
	assert.equal(writes.length, start + 1);
	io.kube = kube;

	const retry = installPreviewInputs("plan", target, io);
	const before = new Map(objects);
	assert.equal(
		installPreviewInputs("apply", target, io, retry).state,
		"installed",
	);
	assert.equal(writes.length, start + 2);
	assert.deepEqual(writes.at(-1).body, [
		{ op: "test", path: "/metadata/uid", value: old.metadata.uid },
		{
			op: "test",
			path: "/metadata/resourceVersion",
			value: retry.samplingMigrations[0].resourceVersion,
		},
		{ op: "replace", path: "/spec", value: desired.spec },
	]);
	const live = objects.get(id);
	for (const [key, object] of before)
		if (key !== id) assert.deepEqual(objects.get(key), object);

	objects.set(id, {
		...live,
		status: {
			...live.status,
			observedGeneration: live.metadata.generation - 1,
		},
	});
	assert.throws(
		() => installPreviewInputs("readback", target, io, retry),
		/INCOMPLETE/u,
	);
	const warning = (index, kind, field) => ({
		fieldRef: `spec.validations[${index}].expression`,
		warning: `/v1, Kind=${kind}: ERROR: <input>:1:198: undefined field '${field}'\n | object.spec\n | .......^\n`,
	});
	const configMapWarning = warning(1, "ConfigMap", "spec");
	const serviceWarning = warning(1, "Service", "schedulingGates");
	const combined = (first, second) => ({
		...first,
		warning: first.warning + "\n" + second.warning,
	});
	const setWarnings = (expressionWarnings) =>
		objects.set(id, {
			...live,
			status: { ...live.status, typeChecking: { expressionWarnings } },
		});
	setWarnings([
		combined(configMapWarning, serviceWarning),
		warning(4, "Pod", "externalIPs"),
	]);
	assert.equal(
		installPreviewInputs("readback", target, io, retry).state,
		"installed",
	);
	const unexpected = warning(1, "Pod", "spec");
	for (const warnings of [
		[warning(0, "ConfigMap", "spec")],
		[unexpected],
		[warning(2, "ConfigMap", "spec")],
		[warning(3, "Pod", "volumes")],
		[warning(4, "Pod", "unexpectedField")],
		[warning(5, "Service", "selector")],
		[configMapWarning, unexpected],
		[combined(configMapWarning, unexpected)],
		[
			{
				...configMapWarning,
				warning:
					configMapWarning.warning +
					"ERROR: <input>:1:200: undeclared reference",
			},
		],
	]) {
		setWarnings(warnings);
		assert.throws(
			() => installPreviewInputs("readback", target, io, retry),
			/OWNERSHIP_CHANGED/u,
		);
	}
	objects.set(id, live);
	assert.equal(
		installPreviewInputs("readback", target, io, retry).state,
		"installed",
	);
	assert.equal(writes.length, start + 2);
});

test("the original installer migrates exact old sampling guards and bootstrap rules under one plan", async () => {
	const { installPreviewInputs } = await import(entry);
	const { previewResourceScope } = await import(
		"../deploy/ack/preview-input-guards.ts"
	);
	const { io, target, objects, writes, options, save } = await fixture("p2");
	installPreviewInputs(
		"apply",
		target,
		io,
		installPreviewInputs("plan", target, io),
	);
	const guards = [...objects.values()].filter(
		({ kind, metadata }) =>
			(kind === "ValidatingAdmissionPolicy" &&
				metadata.name === "agent-infra-preview-p2-resource-scope") ||
			(kind === "Role" && metadata.name === "p2-log-writer"),
	);
	assert.equal(guards.length, 2);
	const scope = guards.find(
		(object) => object.kind === "ValidatingAdmissionPolicy",
	);
	const role = guards.find((object) => object.kind === "Role");
	const previousScope = {
		...scope,
		spec: { ...scope.spec, ...previewResourceScope(target.profile, false) },
	};
	const previousRole = {
		...role,
		rules: [{ ...role.rules[0], verbs: ["create"] }],
	};
	save(previousScope, scope.metadata.uid);
	save(previousRole, role.metadata.uid);
	const bootstrapId = "clusterrole//agent-infra-preview-p2-bootstrap";
	const bootstrap = objects.get(bootstrapId);
	const legacyRules = structuredClone(bootstrap.rules);
	const validatingReads = legacyRules.find((rule) =>
		rule.resources.includes("validatingadmissionpolicies"),
	);
	validatingReads.resourceNames = validatingReads.resourceNames.filter(
		(name) =>
			!name.endsWith("-candidate-marker") &&
			!name.endsWith("-candidate-operations"),
	);
	const previousBootstrap = save(
		{ ...bootstrap, rules: legacyRules },
		bootstrap.metadata.uid,
	);
	const plan = installPreviewInputs("plan", target, io);
	assert.deepEqual(
		plan.samplingMigrations.map((entry) => entry.name).sort(),
		guards.map((entry) => entry.metadata.name).sort(),
	);
	assert.deepEqual(plan.bootstrapMigration.rules, previousBootstrap.rules);
	assert.equal(plan.bootstrapMigration.uid, previousBootstrap.metadata.uid);
	save(previousScope, scope.metadata.uid);
	const start = writes.length;
	assert.throws(
		() => installPreviewInputs("apply", target, io, plan),
		/OWNERSHIP_CHANGED/u,
	);
	assert.equal(writes.length, start);
	const drift = structuredClone(previousScope);
	drift.spec.validations[0].expression = "true";
	save(drift, scope.metadata.uid);
	assert.throws(
		() => installPreviewInputs("plan", target, io),
		/OWNERSHIP_CHANGED/u,
	);
	save(previousScope, scope.metadata.uid);
	const approved = installPreviewInputs("plan", target, io);
	options.afterWrite = scope.metadata.name;
	assert.equal(
		installPreviewInputs("apply", target, io, approved).state,
		"installed",
	);
	assert.deepEqual(
		writes
			.slice(start)
			.map(({ args, body }) => [args[2], body.map((item) => item.path)]),
		[
			[
				bootstrap.metadata.name,
				[
					"/metadata/uid",
					"/metadata/resourceVersion",
					"/rules",
					`/rules/${approved.bootstrapMigration.candidateReads.ruleIndex}/resourceNames`,
				],
			],
			[
				scope.metadata.name,
				["/metadata/uid", "/metadata/resourceVersion", "/spec"],
			],
			[
				role.metadata.name,
				["/metadata/uid", "/metadata/resourceVersion", "/rules"],
			],
		],
	);
	assert.equal(
		installPreviewInputs("apply", target, io, approved).state,
		"installed",
	);
	assert.equal(
		installPreviewInputs("readback", target, io, approved).state,
		"installed",
	);
	assert.deepEqual(objects.get(bootstrapId).rules, bootstrap.rules);
	assert.equal(writes.length, start + 3);
});

test("p2, p3 and p5 install isolated grants, route admission and retain publisher-owned payloads", async () => {
	const { installPreviewInputs } = await import(entry);
	for (const slot of ["p2", "p3", "p5"]) {
		const { io, target, writes, objects, save, allowed } = await fixture(slot);
		const other = slot === "p2" ? "p5" : "p2";
		const plan = installPreviewInputs("plan", target, io);
		const installed = installPreviewInputs("apply", target, io, plan);
		assert.equal(installed.state, "installed");
		const agentName = `agent-infra-preview-${slot}-agent-workload-eci`;
		for (const resource of [
			"validatingadmissionpolicies",
			"validatingadmissionpolicybindings",
		]) {
			assert.equal(
				allowed(deployed, {
					group: admission,
					resource,
					name: agentName,
					verb: "get",
				}),
				true,
			);
			for (const [principal, name] of [
				[published, agentName],
				[deployed, `agent-infra-preview-${other}-agent-workload-eci`],
			])
				assert.equal(
					allowed(principal, { group: admission, resource, name, verb: "get" }),
					false,
				);
			for (const principal of [published, deployed]) {
				for (const verb of ["list", "watch"])
					assert.equal(
						allowed(principal, { group: admission, resource, verb }),
						false,
					);
				for (const verb of ["create", "update", "patch", "delete"]) {
					assert.equal(
						allowed(principal, {
							group: admission,
							resource,
							verb,
							...(verb === "create" ? {} : { name: agentName }),
						}),
						false,
					);
				}
			}
		}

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
			writes.filter(({ operation }) => operation === "patch").length,
			1,
		);
		assert.equal(writes.at(-1).args[2], legacyName);
		assert.deepEqual(writes.at(-1).body.slice(0, 2), [
			{ op: "test", path: "/metadata/uid", value: plan.legacyUid },
			{
				op: "test",
				path: "/metadata/resourceVersion",
				value: plan.legacyBaseline.resourceVersion,
			},
		]);
		const shared = objects.get(`validatingadmissionpolicy//${legacyName}`);
		assert.ok(
			shared.spec.validations.every(
				({ expression }, index) =>
					expression.startsWith(
						`(${plan.legacyBaseline.expressions[index]}) ||`,
					) &&
					expression.includes(`request.userInfo.username == '${deployed}'`) &&
					expression.includes(`agent-infra-preview-${slot}`),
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
		writes.some(({ operation }) => operation === "patch"),
		false,
	);
	delete options.fail;
	options.afterWrite = legacyName;
	assert.equal(
		installPreviewInputs("apply", target, io, plan).state,
		"installed",
	);
	assert.equal(
		writes.filter(({ body }) => body.metadata?.name === "p2-input-source")
			.length,
		1,
	);
	const finished = writes.length;
	assert.equal(
		installPreviewInputs("apply", target, io, plan).state,
		"installed",
	);
	assert.equal(writes.length, finished);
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
	const { target, io, objects } = await fixture("p2");
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-input-cli-")));
	try {
		const inbox = join(root, ".local/state/agent-infra/private/inbox");
		const privateRepo = join(root, "helm");
		const laneRoot = join(privateRepo, "agent-infra");
		const tools = join(root, "bin");
		const ambientRepo = join(root, "ambient-repo");
		const ambientTmp = join(ambientRepo, "tmp");
		for (const dir of [inbox, laneRoot, tools, ambientTmp])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		execFileSync("git", ["init", "--quiet", ambientRepo]);
		execFileSync("git", [
			"-C",
			ambientRepo,
			"config",
			"http.sslVersion",
			"tlsv1.3",
		]);
		assert.equal(
			execFileSync(
				"git",
				["-C", ambientTmp, "config", "--local", "--get", "http.sslVersion"],
				{
					encoding: "utf8",
				},
			).trim(),
			"tlsv1.3",
		);
		const credentials = "fixture-ssh-secret-never-printed";
		const keyFile = join(inbox, "input-key");
		const newKeyFile = join(inbox, "replacement-key");
		const newKeyBytes = "fixture-new-key-never-printed";
		const newPublicKey = Buffer.from("fixture-new-public-key");
		writeFileSync(newKeyFile, newKeyBytes, { mode: 0o600 });
		const knownHostsFile = join(inbox, "known-hosts");
		const descriptorFile = join(inbox, "descriptor");
		const planFile = join(inbox, "plan");
		const originalDescriptor = join(inbox, "original-p2-descriptor");
		const reviewedRegistration = join(inbox, "registration");
		const repository = "ssh://git@git.agoralab.co/ai/helm.git";
		const store = join(root, "objects.json");
		const proxyAuth = "fixture-user:fixture-proxy-secret";
		const proxy = {
			https_proxy: `http://${proxyAuth}@lower.fixture.test:8080`,
			HTTPS_PROXY: "http://upper.fixture.test:8080",
			all_proxy: "http://fallback-lower.fixture.test:8080",
			ALL_PROXY: "http://fallback-upper.fixture.test:8080",
			no_proxy: "lower-bypass.fixture.test",
			NO_PROXY: "upper-bypass.fixture.test",
		};
		const operatorEnv = {
			...proxy,
			http_proxy: "http://unsupported.fixture.test:8080",
			HTTP_PROXY: "http://unsupported.fixture.test:8080",
			GIT_DIR: join(ambientRepo, ".git"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "url.https://rewrite.fixture.test/.insteadOf",
			GIT_CONFIG_VALUE_0: "https://github.com/",
			GIT_CONFIG_PARAMETERS: "ambient-git-config",
			GIT_CONFIG_GLOBAL: join(root, "ambient-git-config"),
			GIT_CONFIG_NOSYSTEM: "0",
			GIT_TERMINAL_PROMPT: "1",
			GIT_SSL_NO_VERIFY: "1",
			GIT_SSL_CAINFO: join(root, "ambient-ca"),
			CURL_CA_BUNDLE: join(root, "ambient-ca"),
			GIT_ASKPASS: "ambient-askpass",
			SSH_ASKPASS: "ambient-askpass",
			GIT_SSH_COMMAND: "ambient-ssh",
			GIT_TRACE_CURL: "1",
		};
		const key = Buffer.from("fixture-public-key");
		const data = {
			root: privateRepo,
			target,
			legacy: io.legacy,
			key: key.toString("base64"),
			slots: Object.fromEntries(
				["p2", "p3", "p5"].map((slot) => [slot, io.profile(slot)]),
			),
			credentials,
			repository,
			store,
		};
		writeFileSync(keyFile, credentials, { mode: 0o600 });
		const descriptor = {
			slot: "p2",
			privateSource: target.privateSource,
			repository,
			installerSha256: target.installerSha256,
			installerGroupsSha256: target.installerGroupsSha256,
			controlUid: target.controlUid,
			legacyUid: target.legacyUid,
			keyFile,
			knownHostsFile,
			storageClass: "preview-storage",
		};
		const fixtureScript = `#!${process.execPath}
const { basename, dirname } = require("node:path");
const { appendFileSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { root, target, legacy, key, slots, credentials, failure, repository, store, browser, useProxy, alternateInstaller, replacementKey, newPublicKey, newKeyBytes } = JSON.parse(readFileSync(${JSON.stringify(join(root, "fixture.json"))}));
const proxy = ${JSON.stringify(proxy)};
const args = process.argv.slice(2);
const print = value => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const find = name => args.indexOf(name);
const mode = failure;
switch (basename(process.argv[1])) {
	case "ssh-keygen":
		print("ssh-ed25519 " + (args.at(-1) === ${JSON.stringify(newKeyFile)} ? newPublicKey : key));
		break;
	case "git": {
		if (args[0] === "ls-remote") {
			const assert = require("node:assert/strict");
			const publicRemote = "https://github.com/AgoraIO-Extensions/agent-infra.git";
			const reviewed = args[2] === "reviewed-source";
			const remote = reviewed ? process.env.GIT_CONFIG_VALUE_0 : args[2];
			assert.ok(remote === publicRemote || remote === repository);
			const isPublic = remote === publicRemote;
			if (reviewed) {
				assert.deepEqual(args, ["ls-remote", "--exit-code", "reviewed-source", "refs/heads/main"]);
				if (isPublic && useProxy) {
					const git = (command) => spawnSync("git", command, {
						env: { ...process.env, PATH: ${JSON.stringify(process.env.PATH)} },
						encoding: "utf8",
					});
					const settings = git(["config", "--get", "http.sslVersion"]);
					assert.equal(settings.status, 1, "Git discovered the caller's repository config");
					assert.equal(settings.stdout, "");
					const resolved = git(["ls-remote", "--get-url", "reviewed-source"]);
					assert.equal(resolved.status, 0, resolved.stderr);
					assert.equal(resolved.stdout.trim(), publicRemote);
				}
				const { PATH, ...gitEnv } = process.env;
				// macOS can add this variable when launching the fixture interpreter.
				if (process.platform === "darwin") delete gitEnv.__CF_USER_TEXT_ENCODING;
				assert.equal(PATH, ${JSON.stringify(tools)});
				assert.deepEqual(gitEnv, {
					GIT_DIR: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_TERMINAL_PROMPT: "0",
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "remote.reviewed-source.url",
					GIT_CONFIG_VALUE_0: remote,
					...(isPublic && useProxy ? proxy : {}),
					...(!isPublic ? {
						GIT_SSH_COMMAND: ${JSON.stringify(
							"ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes" +
								" -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null" +
								` -o UserKnownHostsFile='${knownHostsFile}' -i '`,
						)} + (replacementKey ? ${JSON.stringify(newKeyFile)} : ${JSON.stringify(keyFile)}) + "'",
					} : {}),
				});
			}
			if (isPublic && mode === "proxy-failure") {
				process.stderr.write("fixture proxy diagnostics " + process.env.https_proxy);
				process.exit(1);
			}
			const wrong = isPublic ? mode === "wrong-public-ref" : mode === "wrong-ref";
			const sha = isPublic ? target.publicSource : target.privateSource;
			print((wrong ? "0".repeat(40) : sha) + "\\trefs/heads/main");
		} else if (args.includes("status")) {
			print(mode === "dirty" ? " M deploy/ack/preview-input-installation.ts" : "");
		} else if (args.includes("--show-toplevel")) print(root);
		else if (args.includes("HEAD")) print([root, root + "/agent-infra"].includes(args[2]) ? target.privateSource : target.publicSource);
		else if (args.includes("-t")) print("blob");
		else if (args.includes("get-url")) print(mode === "wrong-origin" ? "ssh://git@other.fixture.example/ai/helm.git" : repository);
		else if (args.includes("rev-list") && browser) {
			if (!args.includes("--first-parent") || args.at(-1) !== target.privateSource) throw new Error("wrong history request");
			print(target.privateSource + (mode === "side-history" ? "" : "\\n" + browser.source));
		} else {
			const path = args.at(-1);
			if (path.endsWith("preview-deploy-admission.yaml")) { print("policy\\n---\\nbinding"); break; }
			const [, slot] = path.match(/\\/(p[235])\\//);
			const profile = slots[slot];
			const namespace = "agent-infra-preview-" + slot;
			const pendingRotation = browser && slot === "p2" && !path.startsWith(browser.source);
			const registration = browser && slot === "p2"
				? { ...browser.registration, ...(pendingRotation ? { origin: "https://next-p2.example.test" } : {}) }
				: undefined;
			if (path.endsWith("browser-acceptance-site.json")) print({ ...browser.config, origin: registration.origin });
			else if (path.endsWith("lane.json")) print({
				environment: slot, namespace, release: "agent-infra", cluster: { kubeSystemUid: profile.clusterUid },
				previewCertificateBackup: { namespace: "agent-infra-preview-control", name: slot + "-certificate-backup" },
				productionHosts: ["prod.example.test"], browserAcceptanceSite: registration,
				images: { pullSecret: pendingRotation ? "p2-next-pull" : profile.pullSecret, pullPrefix: profile.imagePrefix, releasePullPrefix: profile.releasePrefix },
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
		const assert = require("node:assert/strict");
		const resourceKinds = ${JSON.stringify(resourceKinds)};
		const legacyName = ${JSON.stringify(legacyName)};
		const admission = ${JSON.stringify(admission)};
		const control = ${JSON.stringify(control)};
		const limitedInstall = ${limitedInstall.toString()};
		const applyRecordedPatch = ${applyRecordedPatch.toString()};
		const state = JSON.parse(readFileSync(store));
		const id = (kind, name, namespace = "") => [(resourceKinds[kind.split(".")[0]] ?? kind).toLowerCase(), namespace, name].join("/");
		const recordInventory = (operation, objectId) => {
			if (objectId.endsWith("-recovery-inventory")) appendFileSync(store + ".inventory", operation + " " + objectId + "\\n");
		};
		const save = (object, uid) => {
			state.revision++;
			const { metadata } = object;
			const saved = { ...object, metadata: { ...metadata,
				uid: uid ?? String(state.revision).padStart(8, "0") + "-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
				resourceVersion: String(state.revision) } };
			if (object.kind === "ValidatingAdmissionPolicy") {
				saved.metadata.generation = (metadata.generation ?? 0) + 1;
				saved.status = { observedGeneration: saved.metadata.generation, typeChecking: {} };
			}
			state.objects[id(object.kind, metadata.name, metadata.namespace)] = saved;
			writeFileSync(store, JSON.stringify(state));
			return saved;
		};
		const request = () => JSON.parse(readFileSync(0, "utf8"));
		const allowed = (user, a) => Object.values(state.objects).some(binding => {
			if (!binding.roleRef || !binding.subjects.some(subject => subject.name === user)) return false;
			const { namespace } = binding.metadata;
			if (namespace && namespace !== a.namespace) return false;
			const role = state.objects[id(binding.roleRef.kind, binding.roleRef.name, namespace)];
			const contains = (list, value) => list.includes("*") || list.includes(value);
			return role?.rules.some(rule => contains(rule.apiGroups, a.group) && contains(rule.resources, a.resource) &&
				contains(rule.verbs, a.verb) && (!rule.resourceNames || rule.resourceNames.includes(a.name)));
		});
		if (args.includes("wait")) {
			const [, generation, name, timeout] = args.slice(find("wait"));
			const policy = state.objects[id("validatingadmissionpolicy", name.split("/")[1])];
			assert.equal(generation, "--for=jsonpath={.status.observedGeneration}=" + policy.status.observedGeneration);
			assert.equal(timeout, "--timeout=18s");
		} else if (args.includes("--dry-run=client")) {
			print(legacy[readFileSync(0, "utf8").trim() === "policy" ? 0 : 1]);
		} else if (args.includes("whoami")) {
			print({ kind: "SelfSubjectReview", status: { userInfo: { username: alternateInstaller ?? "authorized-installer", groups: ["system:authenticated"] } } });
		} else if (args.includes("get")) {
			const [kind, name] = args.slice(find("get") + 1);
			const objectId = id(kind, name, args.includes("-n") ? args[find("-n") + 1] : undefined);
			const object = state.objects[objectId];
			recordInventory("get", objectId);
			const user = args.find(arg => arg.startsWith("--as="))?.slice(5);
			if (name === "p3-input-source" && mode === "rotation-null") {
				print("null");
			} else if (name === "p3-input-source" && mode === "rotation-malformed") {
				print("{" + credentials);
			} else if (name === "p3-input-source" && mode === "rotation-lost" &&
				object?.data?.["helm-deploy-key"] === Buffer.from(newKeyBytes).toString("base64")) {
				process.stderr.write(newKeyBytes);
				process.exitCode = 1;
			} else if ((mode === "inventory-role-readback-lost" && name.endsWith("-recovery-inventory") && object?.kind === "Role") ||
				(mode === "bootstrap-readback-lost" && name === "agent-infra-preview-p2-bootstrap" &&
				object?.rules?.at(-1)?.resources.includes("namespaces"))) {
				process.exitCode = 1;
			} else if ((user && !allowed(user, { group: "", resource: kind, verb: "get", name })) ||
				(mode === "forbidden" && kind === "secrets")) {
				process.stderr.write("Error from server (Forbidden): " + credentials);
				process.exitCode = 1;
			} else if (object) {
				print(args.includes("jsonpath={.metadata.uid}") ? object.metadata.uid : object);
			}
		} else if (args.includes("--raw")) {
			const { apiVersion, kind, spec: { user, resourceAttributes: a } } = request();
			const denied = mode === "deny-namespace-get" && a.resource === "namespaces" &&
				a.verb === "get" && a.name === "agent-infra-preview-p2";
			print({ apiVersion, kind, status: { allowed: user ? !denied && allowed(user, a) : limitedInstall(a) } });
		} else if (args.includes("patch")) {
			const [kind, name] = args.slice(find("patch") + 1);
			const namespace = args.includes("-n") ? args[find("-n") + 1] : undefined;
			const previous = state.objects[id(kind, name, namespace)];
			if (name === "p3-input-source") {
				appendFileSync(store + ".source-patches", "attempt\\n");
				assert.deepEqual(args.slice(find("patch")), ["patch", "secrets", name, "-n", control,
					"--type=json", "--patch-file=/dev/stdin", "-o", "name"]);
				const patch = JSON.parse(readFileSync("/dev/stdin", "utf8"));
				assert.deepEqual(patch, [
					{ op: "test", path: "/metadata/uid", value: previous.metadata.uid },
					{ op: "test", path: "/metadata/resourceVersion", value: previous.metadata.resourceVersion },
					{ op: "replace", path: "/data/helm-deploy-key", value: Buffer.from(newKeyBytes).toString("base64") },
				]);
				if (mode === "rotation-race") {
					save({ ...previous, metadata: { ...previous.metadata, labels: { concurrent: "true" } } }, previous.metadata.uid);
					try { applyRecordedPatch(state.objects[id(kind, name, namespace)], patch); }
					catch { process.stderr.write("untrusted " + newKeyBytes); process.exitCode = 1; break; }
					throw Error("the expected version test did not fail");
				}
				save(applyRecordedPatch(previous, patch), previous.metadata.uid);
				if (mode === "rotation-lost") {
					process.stderr.write("untrusted " + newKeyBytes);
					process.exitCode = 1;
					break;
				}
			} else if (args.includes("-p")) {
				const [owned, version, patch] = JSON.parse(args[find("-p") + 1]);
				assert.deepEqual(owned, { op: "test", path: "/metadata/uid", value: previous.metadata.uid });
				assert.deepEqual(version, { op: "test", path: "/metadata/resourceVersion", value: previous.metadata.resourceVersion });
				assert.equal(patch.op, "add");
				if (kind === "validatingadmissionpolicy" &&
					[legacyName, "agent-infra-preview-p2-deploy-scope", "agent-infra-preview-p2-resource-scope"].includes(name)) {
					assert.equal(patch.path, "/spec/matchConditions");
					previous.spec.matchConditions = patch.value;
				} else if (kind === "clusterrole" && name === "agent-infra-preview-p2-deployer") {
					assert.equal(patch.path, "/rules");
					previous.rules = patch.value;
				} else {
					assert.equal(kind, "validatingadmissionpolicybinding");
					assert.equal(name, "agent-infra-preview-p2-browser-acceptance-ingress");
					assert.equal(patch.path, "/metadata/annotations");
					previous.metadata.annotations = patch.value;
				}
				save(previous, previous.metadata.uid);
			} else {
				assert.ok(limitedInstall({ resource: kind.split(".")[0], group: kind.split(".").slice(1).join("."), verb: "patch", name }));
				const option = args.find(arg => arg.startsWith("--patch-file="));
				const file = option?.slice("--patch-file=".length);
				assert.ok(file && file !== "/dev/stdin");
				assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
				assert.equal(statSync(file).mode & 0o777, 0o600);
				appendFileSync(store + ".patch-paths", file + "\\n");
				const patch = JSON.parse(readFileSync(file, "utf8"));
				if (kind.startsWith("clusterroles.")) {
					assert.deepEqual(patch.map(({ op, path }) => [op, path]), [
						["test", "/metadata/uid"], ["test", "/metadata/resourceVersion"],
						["test", "/rules"], ["add", "/rules/-"],
					]);
					if (mode === "bootstrap-patch-lost") {
						process.exitCode = 1;
						break;
					}
					if (mode === "bootstrap-rv-race") save(previous, previous.metadata.uid);
				}
				save(applyRecordedPatch(state.objects[id(kind, name)], patch), previous.metadata.uid);
			}
			print(name);
		} else if (args.includes("create")) {
			const body = request();
			const objectId = id(body.kind, body.metadata.name, body.metadata.namespace);
			recordInventory("create", objectId);
			assert.equal(Object.values(resourceKinds).includes(body.kind.toLowerCase()), true);
			assert.equal(state.objects[objectId], undefined);
			if (args.at(-1) === "name") {
				assert.match(body.metadata.name, /^(?:agent-infra-preview-p2-browser-acceptance(?:-|$)|browser-acceptance-[a-f0-9]{40}$)/u);
			}
			const saved = save(body);
			if (objectId.endsWith("-recovery-inventory") &&
				((body.kind === "Role" && mode === "inventory-role-readback-lost") ||
				(body.kind === "RoleBinding" && mode === "inventory-binding-reply-lost"))) process.exitCode = 1;
			else print(saved);
		} else throw new Error("unknown fixture command");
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
		const launch = (slot, failure, operation = "plan", source = {}) => {
			const reviewedRepository = source.repository ?? repository;
			const reviewedKey =
				source.key ?? (source.replacementKey ? newPublicKey : key);
			const selectedDescriptor = source.descriptorPath ?? descriptorFile;
			writeFileSync(
				knownHostsFile,
				source.knownHosts ?? "fixture-host-record",
				{ mode: 0o600 },
			);
			writeFileSync(
				join(root, "fixture.json"),
				JSON.stringify({
					...data,
					target: {
						...target,
						privateSource: source.privateSource ?? target.privateSource,
					},
					repository: reviewedRepository,
					key: (source.replacementKey ? key : reviewedKey).toString("base64"),
					failure,
					replacementKey: source.replacementKey,
					newPublicKey: reviewedKey.toString("base64"),
					newKeyBytes,
					useProxy: source.useProxy,
					alternateInstaller: source.installer,
				}),
				{ mode: 0o600 },
			);
			writeFileSync(
				selectedDescriptor,
				JSON.stringify({
					...descriptor,
					...(source.replacementKey && { keyFile: newKeyFile }),
					slot,
					privateSource: source.privateSource ?? target.privateSource,
					storageClass: source.storageClass ?? descriptor.storageClass,
					installerSha256: source.installer
						? createHash("sha256").update(source.installer).digest("hex")
						: descriptor.installerSha256,
					repository: reviewedRepository,
					keyFingerprint: `SHA256:${createHash("sha256").update(reviewedKey).digest("base64").replace(/=+$/u, "")}`,
				}),
				{ mode: 0o600 },
			);
			return spawnSync(
				process.execPath,
				[
					entry.pathname,
					operation,
					slot,
					laneRoot,
					target.publicSource,
					selectedDescriptor,
					source.planPath ?? planFile,
					...(source.operands ?? (source.receipt ? [source.receipt] : [])),
				],
				{
					encoding: "utf8",
					env: {
						HOME: root,
						PATH: tools,
						TMPDIR: ambientTmp,
						AGENT_INFRA_KUBECONFIG: join(root, "synthetic.ack"),
						...(source.useProxy ? operatorEnv : {}),
					},
				},
			);
		};
		const writerGet = (namespace) =>
			spawnSync(
				join(tools, "kubectl"),
				[
					`--as=${deployed}`,
					"get",
					"namespaces",
					namespace,
					"--ignore-not-found",
					"-o",
					"json",
				],
				{ encoding: "utf8" },
			);
		{
			const originalP3 = {
				descriptorPath: join(inbox, "p3-original-descriptor"),
				planPath: join(inbox, "p3-original-plan"),
			};
			const p3Receipt = join(inbox, "p3-original-installed");
			const rotation = {
				descriptorPath: join(inbox, "p3-replacement-descriptor"),
				planPath: join(inbox, "p3-rotation-plan"),
				replacementKey: true,
				operands: [originalP3.descriptorPath, originalP3.planPath, p3Receipt],
			};
			writeFileSync(
				store,
				JSON.stringify({ revision: 100, objects: Object.fromEntries(objects) }),
			);
			const p3Plan = launch("p3", "", "plan", originalP3);
			assert.equal(p3Plan.status, 0, p3Plan.stderr);
			const p3Installed = launch("p3", "", "apply", originalP3);
			assert.equal(p3Installed.status, 0, p3Installed.stderr);
			writeFileSync(p3Receipt, p3Installed.stdout, { mode: 0o600 });
			const originals = rotation.operands.map((path) => readFileSync(path));
			const sourceId = `secret/${control}/p3-input-source`;
			const inputId = `secret/${control}/p3-deploy-input`;
			const current = JSON.parse(readFileSync(store));
			current.objects[sourceId].metadata.annotations[
				"fixture.example/retained"
			] = "present";
			current.objects[inputId].data = { delivery: "fixture-published-data" };
			writeFileSync(store, JSON.stringify(current));
			const assertSafe = (result) => {
				for (const secret of [credentials, newKeyBytes]) {
					for (const output of [result.stdout, result.stderr])
						for (const value of [
							secret,
							Buffer.from(secret).toString("base64"),
						])
							assert.equal(output.includes(value), false);
				}
			};
			const rotated = launch("p3", "", "rotate-plan", rotation);
			assert.equal(rotated.status, 0, rotated.stderr);
			assertSafe(rotated);
			assert.deepEqual(JSON.parse(readFileSync(store)), current);
			assert.deepEqual(
				JSON.parse(readFileSync(rotation.planPath, "utf8")),
				JSON.parse(rotated.stdout),
			);
			assert.equal(statSync(rotation.planPath).mode & 0o777, 0o600);
			assert.equal(existsSync(`${store}.source-patches`), false);
			for (const [slot, mode, request] of [
				["p5", "", rotation],
				["p3", "rotation-null", rotation],
				["p3", "rotation-malformed", rotation],
				["p3", "forbidden", rotation],
				[
					"p3",
					"",
					{
						...rotation,
						repository: "ssh://git@other.fixture.test/ai/helm.git",
					},
				],
				["p3", "", { ...rotation, key: Buffer.from("changed-public-key") }],
				["p3", "", { ...rotation, planPath: originalP3.planPath }],
			]) {
				const rejected = launch(slot, mode, "rotate-apply", request);
				assert.equal(rejected.status, 1);
				assert.match(
					rejected.stderr.trim(),
					/^PREVIEW_INPUT_INSTALLATION_[A-Z_]+$/u,
				);
				assertSafe(rejected);
				assert.equal(existsSync(`${store}.source-patches`), false);
				assert.deepEqual(JSON.parse(readFileSync(store)), current);
			}
			const competing = launch("p3", "rotation-race", "rotate-apply", rotation);
			assert.equal(competing.status, 1);
			assertSafe(competing);
			assert.equal(
				readFileSync(`${store}.source-patches`, "utf8"),
				"attempt\n",
			);
			const afterRace = JSON.parse(readFileSync(store));
			assert.deepEqual(
				afterRace.objects[sourceId].data,
				current.objects[sourceId].data,
			);
			assert.deepEqual(afterRace.objects[sourceId].metadata.labels, {
				concurrent: "true",
			});
			const rotation2 = {
				...rotation,
				planPath: join(inbox, "p3-rotation-plan-after-race"),
			};
			const fresh = launch("p3", "", "rotate-plan", rotation2);
			assert.equal(fresh.status, 0, fresh.stderr);
			const lost = launch("p3", "rotation-lost", "rotate-apply", rotation2);
			assert.equal(lost.status, 1);
			assert.equal(
				lost.stderr.trim(),
				"PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN",
			);
			assertSafe(lost);
			const readback = launch("p3", "", "rotate-readback", rotation2);
			assert.equal(readback.status, 0, readback.stderr);
			assert.equal(JSON.parse(readback.stdout).state, "installed");
			assertSafe(readback);
			const persisted = JSON.parse(readFileSync(store));
			assert.equal(persisted.revision, afterRace.revision + 1);
			afterRace.objects[sourceId].metadata.resourceVersion =
				persisted.objects[sourceId].metadata.resourceVersion;
			afterRace.objects[sourceId].data["helm-deploy-key"] =
				Buffer.from(newKeyBytes).toString("base64");
			assert.deepEqual(persisted.objects, afterRace.objects);
			const repeat = launch("p3", "", "rotate-apply", rotation2);
			assert.equal(repeat.status, 0, repeat.stderr);
			assert.deepEqual(JSON.parse(repeat.stdout), JSON.parse(readback.stdout));
			const malformedVersion = {
				...rotation2,
				planPath: join(inbox, "p3-rotation-plan-malformed-version"),
			};
			const malformedPlan = JSON.parse(fresh.stdout);
			malformedPlan.secret.resourceVersion = { detail: newKeyBytes };
			writeFileSync(malformedVersion.planPath, JSON.stringify(malformedPlan), {
				mode: 0o600,
			});
			for (const operation of ["rotate-readback", "rotate-apply"]) {
				const rejected = launch("p3", "", operation, malformedVersion);
				assertSafe(rejected);
				assert.equal(rejected.status, 1);
				assert.equal(rejected.stdout, "");
				assert.equal(
					rejected.stderr.trim(),
					"PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED",
				);
				assert.deepEqual(JSON.parse(readFileSync(store)), persisted);
			}
			assert.equal(
				readFileSync(`${store}.source-patches`, "utf8"),
				"attempt\nattempt\n",
			);
			assert.deepEqual(
				rotation.operands.map((path) => readFileSync(path)),
				originals,
			);
			const ordinary = launch("p3", "", "plan", {
				replacementKey: true,
				planPath: join(inbox, "p3-after-rotation"),
			});
			assert.equal(ordinary.status, 0, ordinary.stderr);
		}
		let p2Installed;
		let p2Plan;
		for (const slot of ["p2", "p5"]) {
			writeFileSync(
				store,
				JSON.stringify({ revision: 100, objects: Object.fromEntries(objects) }),
			);
			rmSync(planFile, { force: true });
			const result = launch(slot, "", "plan", { useProxy: slot === "p2" });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(JSON.parse(result.stdout).slot, slot);
			assert.equal(result.stdout.includes(credentials), false);
			assert.equal(result.stdout.includes("expressions"), false);
			assert.equal(result.stdout.includes(repository), false);
			assert.equal(result.stdout.includes("sourceTrustSha256"), false);
			if (slot === "p2") {
				const original = readFileSync(store);
				const approved = readFileSync(planFile);
				for (const value of [...Object.values(proxy), proxyAuth]) {
					assert.ok(!result.stdout.includes(value));
					assert.ok(!approved.includes(value));
				}
				assert.equal(result.stderr, "");
				for (const newSource of [
					{ repository: "ssh://git@new.fixture.example/ai/helm.git" },
					{ knownHosts: "new-fixture-host-record" },
					{ key: Buffer.from("new-fixture-public-key") },
				]) {
					const rejected = launch(slot, "", "apply", {
						...newSource,
						useProxy: true,
					});
					assert.equal(rejected.status, 1);
					assert.equal(rejected.stdout, "");
					assert.equal(
						rejected.stderr.trim(),
						"PREVIEW_INPUT_INSTALLATION_SOURCE_INVALID",
					);
					assert.deepEqual(readFileSync(store), original);
					assert.deepEqual(readFileSync(planFile), approved);
				}
				for (const field of ["installerSha256", "installerGroupsSha256"]) {
					assert.equal(JSON.parse(approved)[field], descriptor[field]);
					assert.equal(JSON.parse(result.stdout)[field], undefined);
				}
				const otherInstaller = launch(slot, "", "apply", {
					installer: "second-installer",
					useProxy: true,
				});
				assert.equal(otherInstaller.status, 1);
				assert.equal(otherInstaller.stdout, "");
				assert.equal(
					otherInstaller.stderr.trim(),
					"PREVIEW_INPUT_INSTALLATION_ACCESS_DENIED",
				);
				assert.deepEqual(readFileSync(store), original);
				assert.deepEqual(readFileSync(planFile), approved);
				const installed = launch(slot, "", "apply", { useProxy: true });
				assert.equal(installed.status, 0, installed.stderr);
				assert.equal(JSON.parse(installed.stdout).state, "installed");
				assert.equal(installed.stderr, "");
				const preflight = writerGet("agent-infra-preview-p2");
				assert.equal(preflight.status, 0, preflight.stderr);
				for (const value of [...Object.values(proxy), proxyAuth])
					assert.ok(!installed.stdout.includes(value));
				p2Installed = readFileSync(store);
				p2Plan = readFileSync(planFile);
				writeFileSync(originalDescriptor, readFileSync(descriptorFile), {
					mode: 0o600,
				});
			} else {
				const installed = launch(slot, "", "apply");
				assert.equal(installed.status, 0, installed.stderr);
				assert.equal(JSON.parse(installed.stdout).state, "installed");
				assert.equal(writerGet("agent-infra-preview-p5").status, 0);
			}
		}
		const afterP5 = readFileSync(store);
		writeFileSync(store, p2Installed);
		writeFileSync(planFile, p2Plan, { mode: 0o600 });
		for (const namespace of [
			"kube-system",
			"agent-infra-preview-p1",
			"agent-infra-preview-p2",
		])
			assert.equal(writerGet(namespace).status, 0);
		for (const namespace of ["agent-infra-preview-p4", "agent-infra"])
			assert.equal(writerGet(namespace).status, 1);
		const assertRefused = (result, code) => {
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr.trim(), `PREVIEW_INPUT_INSTALLATION_${code}`);
		};
		assertRefused(
			launch("p2", "deny-namespace-get", "readback"),
			"ACCESS_DENIED",
		);
		assert.deepEqual(readFileSync(store), p2Installed);

		const old = JSON.parse(p2Installed);
		const bootstrapId = "clusterrole//agent-infra-preview-p2-bootstrap";
		const role = old.objects[bootstrapId];
		const grant = {
			apiGroups: [""],
			resources: ["namespaces"],
			verbs: ["get"],
			resourceNames: ["agent-infra-preview-p2"],
		};
		assert.deepEqual(role.rules.pop(), grant);
		assert.deepEqual(role.rules[0], { ...grant, verbs: ["patch", "delete"] });
		const input = old.objects[`secret/${control}/p2-deploy-input`];
		input.data = {
			"inputs.gz": "uploaded-archive",
			"binding.json": "published-binding",
		};
		const material = {
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: "p2-deploy-material-source",
				namespace: control,
				uid: uid(60),
				resourceVersion: "60",
			},
			data: Object.fromEntries(
				Array.from({ length: 27 }, (_, index) => [
					`material-${index}`,
					`synthetic-${index}`,
				]),
			),
		};
		old.objects[`secret/${control}/p2-deploy-material-source`] = material;
		const baseline = JSON.stringify(old);
		writeFileSync(store, baseline);
		assert.equal(writerGet("agent-infra-preview-p2").status, 1);
		assertRefused(launch("p2", "", "apply"), "OWNERSHIP_CHANGED");

		const addAggregationLabel = (role) => {
			role.metadata.labels = {
				"rbac.authorization.k8s.io/aggregate-to-view": "true",
			};
		};
		const taggedLegacy = structuredClone(old);
		addAggregationLabel(taggedLegacy.objects[bootstrapId]);
		const taggedLegacySnapshot = JSON.stringify(taggedLegacy);
		writeFileSync(store, taggedLegacySnapshot);
		rmSync(planFile);
		assertRefused(launch("p2", "", "plan"), "OWNERSHIP_CHANGED");
		assert.equal(existsSync(planFile), false);
		assert.equal(readFileSync(store, "utf8"), taggedLegacySnapshot);
		writeFileSync(store, baseline);

		const migration = launch("p2", "", "plan");
		assert.equal(migration.status, 0, migration.stderr);
		assert.equal(JSON.parse(migration.stdout).bootstrapMigration, undefined);
		assert.equal(readFileSync(store, "utf8"), baseline);
		const migrationPlan = JSON.parse(readFileSync(planFile));
		assert.deepEqual(migrationPlan.bootstrapMigration, {
			name: role.metadata.name,
			uid: role.metadata.uid,
			resourceVersion: role.metadata.resourceVersion,
			rules: role.rules,
			add: grant,
		});
		assertRefused(launch("p2", "", "readback"), "INCOMPLETE");
		for (const change of [
			(role) => {
				role.metadata.uid = uid(61);
			},
			(role) => {
				role.metadata.resourceVersion = "unexpected";
			},
			(role) => {
				role.metadata.annotations[
					"agent-infra.agora.io/preview-input-installation"
				] = uid(61);
			},
			addAggregationLabel,
			(role) => {
				role.rules[0].verbs.push("list");
			},
			(role) => {
				role.rules[0].resourceNames.push("agent-infra-preview-p5");
			},
			(role) => {
				role.rules[0].resourceNames = ["agent-infra-preview-p5"];
			},
		]) {
			const drifted = structuredClone(old);
			change(drifted.objects[bootstrapId]);
			const snapshot = JSON.stringify(drifted);
			writeFileSync(store, snapshot);
			assertRefused(launch("p2", "", "apply"), "OWNERSHIP_CHANGED");
			assert.equal(readFileSync(store, "utf8"), snapshot);
		}
		writeFileSync(store, baseline);
		assertRefused(launch("p5", "", "apply"), "OWNERSHIP_CHANGED");
		assert.equal(readFileSync(store, "utf8"), baseline);
		assertRefused(
			launch("p2", "bootstrap-rv-race", "apply"),
			"OWNERSHIP_CHANGED",
		);
		const raced = JSON.parse(readFileSync(store));
		assert.notEqual(
			raced.objects[bootstrapId].metadata.resourceVersion,
			role.metadata.resourceVersion,
		);
		raced.objects[bootstrapId].metadata.resourceVersion =
			role.metadata.resourceVersion;
		assert.deepEqual(raced.objects, old.objects);

		writeFileSync(store, baseline);
		assertRefused(
			launch("p2", "bootstrap-patch-lost", "apply"),
			"READBACK_UNKNOWN",
		);
		assert.equal(readFileSync(store, "utf8"), baseline);
		assertRefused(
			launch("p2", "bootstrap-readback-lost", "apply"),
			"READBACK_UNKNOWN",
		);
		const upgraded = readFileSync(store);
		const upgradedObjects = JSON.parse(upgraded).objects;
		const updatedRole = upgradedObjects[bootstrapId];
		assert.notEqual(
			updatedRole.metadata.resourceVersion,
			role.metadata.resourceVersion,
		);
		assert.deepEqual(updatedRole, {
			...role,
			metadata: {
				...role.metadata,
				resourceVersion: updatedRole.metadata.resourceVersion,
			},
			rules: [...role.rules, grant],
		});
		assert.deepEqual({ ...upgradedObjects, [bootstrapId]: role }, old.objects);
		assert.equal(writerGet("agent-infra-preview-p2").status, 0);
		for (const operation of ["readback", "apply"]) {
			const result = launch("p2", "", operation);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(JSON.parse(result.stdout).state, "installed");
			assert.deepEqual(readFileSync(store), upgraded);
		}
		writeFileSync(store, baseline);
		const appliedMigration = launch("p2", "", "apply");
		assert.equal(appliedMigration.status, 0, appliedMigration.stderr);
		const patchPaths = readFileSync(`${store}.patch-paths`, "utf8")
			.trim()
			.split("\n");
		assert.ok(patchPaths.length >= 2);
		for (const path of patchPaths) {
			assert(!existsSync(path));
		}
		assert.deepEqual(readFileSync(store), upgraded);
		const migrationReadback = launch("p2", "", "readback");
		assert.equal(migrationReadback.status, 0, migrationReadback.stderr);
		assert.deepEqual(
			JSON.parse(migrationReadback.stdout),
			JSON.parse(appliedMigration.stdout),
		);

		const taggedUpgrade = JSON.parse(upgraded);
		addAggregationLabel(taggedUpgrade.objects[bootstrapId]);
		const taggedUpgradeSnapshot = JSON.stringify(taggedUpgrade);
		writeFileSync(store, taggedUpgradeSnapshot);
		assertRefused(launch("p2", "", "readback"), "OWNERSHIP_CHANGED");
		assert.equal(readFileSync(store, "utf8"), taggedUpgradeSnapshot);
		writeFileSync(store, upgraded);

		rmSync(planFile);
		const settled = launch("p2", "", "plan");
		assert.equal(settled.status, 0, settled.stderr);
		assert.equal(
			JSON.parse(readFileSync(planFile)).bootstrapMigration,
			undefined,
		);
		const repeated = launch("p2", "", "apply");
		assert.equal(repeated.status, 0, repeated.stderr);
		assert.deepEqual(readFileSync(store), upgraded);

		const namespace = "agent-infra-preview-p2";
		const active = JSON.parse(upgraded);
		const preparedNamespace = selectedNamespace(
			namespace,
			target.profile.installationId,
		);
		active.objects[`namespace//${namespace}`] = {
			...preparedNamespace,
			metadata: {
				...preparedNamespace.metadata,
				uid: uid(12),
				resourceVersion: String(++active.revision),
			},
		};
		writeFileSync(store, JSON.stringify(active));
		rmSync(planFile);
		const inventoryPlan = launch("p2", "", "plan");
		assert.equal(inventoryPlan.status, 0, inventoryPlan.stderr);
		const approved = JSON.parse(readFileSync(planFile));
		assert.equal(approved.namespaceUid, uid(12));
		const inventoryName = `${namespace}-recovery-inventory`;
		const roleId = `role/${namespace}/${inventoryName}`;
		const bindingId = `rolebinding/${namespace}/${inventoryName}`;
		assert.deepEqual(
			approved.objects
				.filter((item) => item.name === inventoryName)
				.map((item) => [item.kind, item.uid, item.resourceVersion]),
			[
				["Role", null, null],
				["RoleBinding", null, null],
			],
		);
		assert.equal(readFileSync(store, "utf8"), JSON.stringify(active));
		const inventoryCommands = () =>
			readFileSync(`${store}.inventory`, "utf8").trim().split("\n");
		assertRefused(
			launch("p2", "inventory-role-readback-lost", "apply"),
			"READBACK_UNKNOWN",
		);
		assert.deepEqual(inventoryCommands().slice(-2), [
			`create ${roleId}`,
			`get ${roleId}`,
		]);
		const partial = readFileSync(store, "utf8");
		assert.ok(JSON.parse(partial).objects[roleId]);
		assert.equal(JSON.parse(partial).objects[bindingId], undefined);
		assertRefused(launch("p2", "", "readback"), "INCOMPLETE");
		assert.equal(readFileSync(store, "utf8"), partial);
		const inventoryApply = launch(
			"p2",
			"inventory-binding-reply-lost",
			"apply",
		);
		assert.equal(inventoryApply.status, 0, inventoryApply.stderr);
		const receipt = join(inbox, "inventory-receipt");
		writeFileSync(receipt, inventoryApply.stdout, { mode: 0o600 });
		const verified = launch("p2", "", "readback", { receipt });
		assert.equal(verified.status, 0, verified.stderr);
		assert.deepEqual(
			JSON.parse(verified.stdout),
			JSON.parse(inventoryApply.stdout),
		);
		const granted = JSON.parse(readFileSync(store));
		assert.deepEqual(
			inventoryCommands().filter((command) => command.startsWith("create ")),
			[`create ${roleId}`, `create ${bindingId}`],
		);
		assert.ok(granted.objects[roleId]);
		assert.ok(granted.objects[bindingId]);
		assert.deepEqual(
			Object.fromEntries(
				Object.entries(granted.objects).filter(
					([id]) => id !== roleId && id !== bindingId,
				),
			),
			active.objects,
		);
		assert.equal(granted.revision, active.revision + 2);

		writeFileSync(store, afterP5);
		const beforeFailures = readFileSync(store);
		rmSync(planFile);
		for (const [failure, error] of [
			["wrong-public-ref", "SOURCE_INVALID"],
			["proxy-failure", "SOURCE_INVALID"],
			["wrong-ref", "SOURCE_INVALID"],
			["wrong-origin", "SOURCE_INVALID"],
			["dirty", "SOURCE_INVALID"],
			["forbidden", "ACCESS_DENIED"],
		]) {
			const result = launch("p2", failure, "plan", { useProxy: true });
			assert.equal(result.status, 1);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr.trim(), `PREVIEW_INPUT_INSTALLATION_${error}`);
			assert.deepEqual(readFileSync(store), beforeFailures);
			assert.equal(existsSync(planFile), false);
		}
		const site = {
			slot: "p2",
			namespace: "agent-infra-preview-p2",
			clusterUid: target.profile.clusterUid,
			host: "browser-p2.example.test",
			registration: {
				origin: "https://browser-p2.example.test",
				accessRule: "p2-browser",
				controllerNamespace: "ingress-nginx",
				issuer: "preview-issuer",
				sandboxCidrs: ["192.0.2.0/24"],
				operatorCidrs: ["198.51.100.0/24"],
				operatorUser: "browser-operator",
			},
		};
		writeFileSync(
			reviewedRegistration,
			JSON.stringify({
				schemaVersion: 1,
				slot: site.slot,
				namespace: site.namespace,
				clusterUid: site.clusterUid,
				...site.registration,
			}),
			{ mode: 0o600 },
		);
		const expiresAt = new Date(Date.now() + 3600_000)
			.toISOString()
			.replace(/\.\d{3}Z$/u, "Z");
		data.browser = {
			source: target.privateSource,
			registration: site.registration,
			config: {
				schemaVersion: 1,
				slot: site.slot,
				accessRule: site.registration.accessRule,
				expiresAt,
				runs: [
					{ template: "claude", id: uid(301), readDelayMs: 0 },
					{ template: "opencode", id: uid(302), readDelayMs: 0 },
				],
			},
		};
		writeFileSync(store, p2Installed);
		writeFileSync(planFile, p2Plan, { mode: 0o600 });
		writeFileSync(join(root, "fixture.json"), JSON.stringify(data), {
			mode: 0o600,
		});
		const registrationCLI = new URL(
			"../deploy/ack/preview-browser-acceptance-control.ts",
			import.meta.url,
		);
		const configure = (path) =>
			spawnSync(
				process.execPath,
				[
					registrationCLI.pathname,
					"configure",
					"p2",
					laneRoot,
					target.privateSource,
					reviewedRegistration,
					path,
				],
				{
					encoding: "utf8",
					env: {
						HOME: root,
						PATH: tools,
						AGENT_INFRA_KUBECONFIG: join(root, "synthetic.ack"),
					},
				},
			);
		const savedDescriptor = JSON.parse(readFileSync(originalDescriptor));
		const invalidDescriptor = join(inbox, "invalid-descriptor");
		for (const incorrect of [
			{ slot: "p5" },
			{ storageClass: "p5-storage" },
			{ controlUid: uid(996) },
			{ legacyUid: uid(997) },
			{ privateSource: "d".repeat(40) },
		]) {
			writeFileSync(
				invalidDescriptor,
				JSON.stringify({ ...savedDescriptor, ...incorrect }),
				{ mode: 0o600 },
			);
			const rejected = configure(invalidDescriptor);
			assert.equal(rejected.status, 1, rejected.stdout);
			assert.equal(
				rejected.stderr.trim(),
				"PREVIEW_BROWSER_SITE_CONTROL_INVALID",
			);
			assert.deepEqual(readFileSync(store), p2Installed);
		}
		const configured = configure(originalDescriptor);
		assert.equal(configured.status, 0, configured.stderr);
		assert.equal(configured.stdout.trim(), "PREVIEW_BROWSER_SITE_CONFIGURED");
		const readback = launch("p2", "", "readback");
		assert.equal(readback.status, 0, readback.stderr);
		assert.equal(JSON.parse(readback.stdout).state, "installed");
		const selected = {
			privateSource: "c".repeat(40),
			storageClass: "p5-storage",
		};
		rmSync(planFile, { force: true });
		const snapshot = readFileSync(store);
		const side = launch("p5", "side-history", "plan", selected);
		assert.equal(side.status, 1);
		assert.equal(
			side.stderr.trim(),
			"PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED",
		);
		assert.deepEqual(readFileSync(store), snapshot);
		const planned = launch("p5", "", "plan", selected);
		assert.equal(planned.status, 0, planned.stderr);
		assert.equal(
			JSON.parse(planned.stdout).privateSource,
			selected.privateSource,
		);
		const changed = JSON.parse(snapshot);
		const shared = changed.objects[`validatingadmissionpolicy//${legacyName}`];
		const predicate = shared.spec.validations.find(
			({ message }) => message === "P1_IMAGE_CACHE_SCOPE",
		);
		assert.ok(predicate.expression.includes("agent-infra-preview-p2:p2-pull"));
		predicate.expression = predicate.expression.replaceAll(
			"agent-infra-preview-p2:p2-pull",
			"agent-infra-preview-p2:p2-next-pull",
		);
		const unexpected = JSON.stringify(changed);
		writeFileSync(store, unexpected);
		const inconsistent = launch("p5", "", "apply", selected);
		assert.equal(inconsistent.status, 1);
		assert.equal(
			inconsistent.stderr.trim(),
			"PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED",
		);
		assert.equal(readFileSync(store, "utf8"), unexpected);
		writeFileSync(store, snapshot);

		const applied = launch("p5", "", "apply", selected);
		assert.equal(applied.status, 0, applied.stderr);
		assert.equal(JSON.parse(applied.stdout).state, "installed");
		assert.equal(writerGet("agent-infra-preview-p2").status, 0);
		assert.equal(writerGet("agent-infra-preview-p5").status, 0);
		assert.equal(writerGet("agent-infra-preview-p4").status, 1);
		const after = JSON.parse(readFileSync(store)).objects;
		for (const [key, object] of Object.entries(JSON.parse(snapshot).objects)) {
			if (
				object.kind === "ValidatingAdmissionPolicy" &&
				object.metadata.name === legacyName
			) {
				assert.equal(after[key].metadata.uid, object.metadata.uid);
				assert.deepEqual(
					after[key].spec.matchConditions,
					object.spec.matchConditions,
				);
				for (const [index, rule] of object.spec.validations.entries()) {
					const proposed = after[key].spec.validations[index].expression;
					assert.ok(proposed.startsWith("(" + rule.expression + ") || "));
					assert.ok(!proposed.includes("p2-next-pull"));
				}
			} else {
				assert.deepEqual(after[key], object);
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("inventory drift during target readback fences every installer write", async (t) => {
	const { installPreviewInputs } = await import(entry);
	const namespace = "agent-infra-preview-p2";
	const bootstrapName = `${namespace}-bootstrap`;
	const roleId = `role/${namespace}/${namespace}-recovery-inventory`;
	const sharedId = `validatingadmissionpolicy//${legacyName}`;
	for (const [boundary, resource, readName] of [
		["bootstrap PATCH", `clusterroles.${rbac}`, bootstrapName],
		["ordinary CREATE", "secrets", "p2-input-source"],
		[
			"shared Policy PATCH",
			`validatingadmissionpolicies.${admission}`,
			legacyName,
		],
	]) {
		await t.test(boundary, async () => {
			const { target, io, objects, save, writes } = await fixture("p2");
			const inactive = objects.get(sharedId);
			save(
				selectedNamespace(namespace, target.profile.installationId),
				uid(12),
			);
			const initial = installPreviewInputs("plan", target, io);
			installPreviewInputs("apply", target, io, initial);
			if (readName === bootstrapName) {
				const bootstrap = objects.get(`clusterrole//${bootstrapName}`);
				save(
					{ ...bootstrap, rules: bootstrap.rules.slice(0, -1) },
					bootstrap.metadata.uid,
				);
			} else if (readName === legacyName) {
				save(inactive, inactive.metadata.uid);
			} else {
				objects.delete(`secret/${control}/${readName}`);
			}
			const plan = installPreviewInputs("plan", target, io);
			const start = writes.length;
			let reads = 0;
			const kube = io.kube;
			io.kube = (args, input) => {
				const result = kube(args, input);
				if (
					args[0] === "get" &&
					args[1] === resource &&
					args[2] === readName &&
					++reads === 2
				) {
					const role = objects.get(roleId);
					save(role, role.metadata.uid);
				}
				return result;
			};
			let failure;
			try {
				installPreviewInputs("apply", target, io, plan);
			} catch (error) {
				failure = error;
			}
			assert(reads >= 2);
			assert.deepEqual(
				writes.slice(start).map(({ operation }) => operation),
				[],
			);
			assert.match(failure?.message ?? "", /OWNERSHIP_CHANGED/u);
		});
	}
});

test("the original shared Policy resourceVersion fences all writes", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, objects, save, writes } = await fixture("p2");
	const plan = installPreviewInputs("plan", target, io);
	const shared = objects.get(
		"validatingadmissionpolicy//agent-infra-preview-p1-deploy-scope",
	);
	save(shared, shared.metadata.uid);
	assert.throws(
		() => installPreviewInputs("apply", target, io, plan),
		/OWNERSHIP_CHANGED/,
	);
	assert.equal(writes.length, 0);
});

test("a selected guard removed after installation blocks the shared write", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, objects, writes } = await fixture("p2");
	const kubectl = io.kube;
	io.kube = (args, body) => {
		const response = kubectl(args, body);
		if (args[0] === "create" && JSON.parse(body).kind === "ClusterRoleBinding")
			objects.delete(
				"validatingadmissionpolicybinding//agent-infra-preview-p2-creator",
			);
		return response;
	};
	const plan = installPreviewInputs("plan", target, io);
	assert.throws(
		() => installPreviewInputs("apply", target, io, plan),
		/OWNERSHIP_CHANGED/,
	);
	assert.ok(writes.every(({ operation }) => operation === "create"));
});

test("the JSON Patch resourceVersion test rejects a concurrent shared Policy change after the final reads", async () => {
	const { installPreviewInputs } = await import(entry);
	const { target, io, objects, save, writes } = await fixture("p2");
	const kubectl = io.kube;
	const id = `validatingadmissionpolicy//${legacyName}`;
	io.kube = (args, body) => {
		if (args[0] === "patch") {
			const latest = objects.get(id);
			save(
				{
					...latest,
					metadata: {
						...latest.metadata,
						annotations: { "fixture-actor": "updated" },
					},
				},
				latest.metadata.uid,
			);
		}
		return kubectl(args, body);
	};
	const plan = installPreviewInputs("plan", target, io);
	assert.throws(() => installPreviewInputs("apply", target, io, plan));
	assert.equal(
		writes.filter(({ operation }) => operation === "patch").length,
		1,
	);
	const latest = objects.get(id);
	assert.equal(latest.metadata.annotations["fixture-actor"], "updated");
	assert.deepEqual(
		latest.spec.validations.map(({ expression }) => expression),
		plan.legacyBaseline.expressions,
	);
});
