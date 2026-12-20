import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPreviewInputs } from "../deploy/ack/runners/provision-preview-inputs.ts";

const control = "agent-infra-preview-control";
const source = "p1-input-source";
const bundle = "p1-deploy-input";
const observer = "p1-pi-checkpoint-readonly";
const marker = "agent-infra.agora.io/preview-input";
const observerKey = "pi-checkpoint-readonly.json";
const repository = "ssh://git@repository.invalid/ai/helm.git";
const target = { slot: "p1", kubeSystemUid: "synthetic-cluster", repository };
const encode = (value) => Buffer.from(value).toString("base64");
const fields = {
	"helm-repository": encode(repository),
	"helm-deploy-key": encode("synthetic-key"),
	"known-hosts": encode("synthetic-known-hosts"),
};
const observerData = Buffer.from(
	JSON.stringify({
		schemaVersion: 1,
		host: "agent-infra-postgres.agent-infra-preview-p1.svc",
		port: 5432,
		database: "synthetic-db",
		user: "synthetic-user",
		password: "synthetic-observer-value",
		caCertificate: "synthetic-ca",
	}),
);
const uid = "a00b0000-0000-0000-0000-000000000000";
const secret = (name, data, resourceVersion = "9") => ({
	apiVersion: "v1",
	kind: "Secret",
	type: "Opaque",
	metadata: {
		namespace: control,
		name,
		uid,
		resourceVersion,
		[name === observer ? "labels" : "annotations"]: { [marker]: name },
	},
	...(data === undefined ? {} : { data }),
});

function harness({
	before = {},
	projection = fields,
	fail,
	alterResponse,
} = {}) {
	const slots = new Map(Object.entries(structuredClone(before)));
	const trace = [];
	const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
	const error = () => ({
		status: 1,
		stdout: "synthetic-sensitive-stdout",
		stderr: "synthetic-sensitive-stderr",
	});
	let version = 10;
	let allow = false;
	let namespaceApplied = false;
	const io = {
		async kubectl(args, input) {
			const command = args.slice(1);
			const outer =
				command[0] === "get" ||
				command[0] === "apply" ||
				command[1] === "namespace";
			assert.equal(
				args[0],
				outer ? "--request-timeout=30s" : "--request-timeout=20s",
			);
			if (command[0] === "get") {
				assert.deepEqual(command, [
					"get",
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				trace.push("cluster");
				return ok(
					fail === "cluster" ? "different-cluster" : target.kubeSystemUid,
				);
			}
			if (command[0] === "-n" && command[1] === "agent-infra-deployer") {
				trace.push("project");
				assert.deepEqual(command, [
					"-n",
					"agent-infra-deployer",
					"get",
					"secret",
					"production-deployer",
					"-o",
					'go-template={{index .data "helm-repository"}}{{"\\n"}}{{index .data "helm-deploy-key"}}{{"\\n"}}{{index .data "known-hosts"}}',
				]);
				return ok(Object.values(projection).join("\n") + "\n");
			}
			if (command[0] === "-n") {
				const name = command[4];
				assert.ok([source, bundle, observer].includes(name));
				assert.deepEqual(command, [
					"-n",
					control,
					"get",
					"secret",
					name,
					"--ignore-not-found",
					"-o",
					"json",
				]);
				trace.push("get:" + name);
				const current = slots.get(name);
				if (!current) return ok();
				const response =
					alterResponse?.("get:" + name, structuredClone(current), trace) ??
					current;
				return ok(JSON.stringify(response));
			}
			if (command[0] === "create" && command[1] === "namespace") {
				trace.push("draft-namespace");
				assert.deepEqual(command, [
					"create",
					"namespace",
					control,
					"--dry-run=client",
					"-o",
					"json",
				]);
				return ok(
					JSON.stringify({
						apiVersion: "v1",
						kind: "Namespace",
						metadata: {
							name: fail === "draft-namespace" ? "unapproved" : control,
							creationTimestamp: null,
						},
						spec: {},
						status: {},
					}),
				);
			}
			if (command[0] === "apply") {
				const isAccess =
					command[2] === "--field-manager=preview-inputs-installer";
				trace.push(isAccess ? "apply-access" : "apply-namespace");
				assert.deepEqual(command, [
					"apply",
					"--server-side",
					...(isAccess ? ["--field-manager=preview-inputs-installer"] : []),
					"-f",
					"-",
				]);
				if (fail === "namespace" && !isAccess) return error();
				if (isAccess) {
					assert.equal(
						createHash("sha256").update(input).digest("hex"),
						"9d0d7340d39107b4eb3e8bc47c02d0b7d8e1660b102e38a0a32b7191ce919dd8",
					);
					allow = true;
				} else {
					assert.deepEqual(JSON.parse(input), {
						apiVersion: "v1",
						kind: "Namespace",
						metadata: { name: control },
					});
					namespaceApplied = true;
				}
				return ok("synthetic-command-return");
			}
			const [verb] = command;
			assert.ok(verb === "create" || verb === "replace");
			assert.deepEqual(command, [verb, "-f", "-", "-o", "json"]);
			const body = JSON.parse(input);
			const { name, namespace, resourceVersion } = body.metadata;
			trace.push(verb + ":" + name);
			assert.equal(namespace, control);
			assert.ok([source, bundle, observer].includes(name));
			const previous = slots.get(name);
			if (
				verb === "create"
					? previous
					: previous?.metadata.resourceVersion !== resourceVersion
			)
				return error();
			if (fail === "conflict:" + name) return error();
			const written = {
				...body,
				metadata: { ...body.metadata, uid, resourceVersion: String(++version) },
			};
			slots.set(name, written);
			if (fail === "lost:" + name) return error();
			if (fail === "malformed:" + name) return ok("synthetic-private-sample{");
			const response =
				alterResponse?.(verb + ":" + name, structuredClone(written), trace) ??
				written;
			return ok(JSON.stringify(response));
		},
	};
	return { slots, trace, io, applied: () => ({ allow, namespaceApplied }) };
}

test("repository mode projects exactly three fields and applies only the original p1 access after readback", async () => {
	const h = harness();
	const result = await installPreviewInputs(
		target,
		{ kind: "repository" },
		h.io,
	);
	assert.equal(result, undefined);
	assert.deepEqual(h.slots.get(source).data, fields);
	assert.equal(h.slots.get(bundle).data, undefined);
	assert.deepEqual(h.trace, [
		"cluster",
		"draft-namespace",
		"apply-namespace",
		"project",
		"get:" + source,
		"get:" + bundle,
		"create:" + source,
		"create:" + bundle,
		"get:" + source,
		"get:" + bundle,
		"apply-access",
	]);
	assert.deepEqual(h.applied(), { allow: true, namespaceApplied: true });
});

test("rotation preserves both acceptance values, the bundle and independent observer material", async () => {
	const acceptance = {
		"oidc-acceptance.json": encode("synthetic-oidc"),
		"task-acceptance.json": encode("synthetic-task"),
	};
	const original = {
		[source]: secret(source, { ...fields, ...acceptance }),
		[bundle]: secret(bundle, { package: encode("synthetic-bundle") }),
		[observer]: secret(observer, { [observerKey]: encode(observerData) }),
	};
	const rotated = { ...fields, "helm-deploy-key": encode("synthetic-rotated") };
	const h = harness({ before: original, projection: rotated });
	await installPreviewInputs(target, { kind: "repository" }, h.io);
	assert.deepEqual(h.slots.get(source).data, { ...rotated, ...acceptance });
	assert.deepEqual(h.slots.get(bundle), original[bundle]);
	assert.deepEqual(h.slots.get(observer), original[observer]);
	assert.deepEqual(
		h.trace.filter((event) => /^(create|replace|get:.*readonly)/u.test(event)),
		["replace:" + source],
	);

	const again = harness({
		before: Object.fromEntries(h.slots),
		projection: rotated,
	});
	await installPreviewInputs(target, { kind: "repository" }, again.io);
	assert.deepEqual(again.slots, h.slots);
	assert.equal(
		again.trace.some((event) => /^(create|replace):/u.test(event)),
		false,
	);
});

test("repository failures give a fixed error and stop before grants or subsequent writes", async (t) => {
	const differentUid = (object) => {
		object.metadata.uid = "e00b0000-0000-0000-0000-000000000000";
		return object;
	};
	const cases = [
		["wrong cluster", { fail: "cluster" }, target, "cluster", []],
		[
			"namespace draft for another target",
			{ fail: "draft-namespace" },
			target,
			"draft-namespace",
			[],
		],
		["namespace apply", { fail: "namespace" }, target, "apply-namespace", []],
		["wrong slot", {}, { ...target, slot: "p2" }, undefined, []],
		[
			"written data gives no authority over repository",
			{
				projection: {
					...fields,
					"helm-repository": encode("ssh://git@elsewhere.invalid/ai/helm.git"),
				},
			},
			target,
			"project",
			[],
		],
		[
			"noncanonical base64",
			{ projection: { ...fields, "helm-deploy-key": "c2VjcmV0====" } },
			target,
			"project",
			[],
		],
		[
			"unregistered source field",
			{
				before: {
					[source]: secret(source, { ...fields, foreign: encode("synthetic") }),
				},
			},
			target,
			"get:" + bundle,
			[source],
		],
		[
			"immutable bundle",
			{ before: { [bundle]: { ...secret(bundle), immutable: true } } },
			target,
			"get:" + bundle,
			[bundle],
		],
		[
			"foreign bundle",
			{
				before: {
					[bundle]: {
						...secret(bundle),
						metadata: { ...secret(bundle).metadata, annotations: {} },
					},
				},
			},
			target,
			"get:" + bundle,
			[bundle],
		],
		[
			"create conflict",
			{ fail: "conflict:" + source },
			target,
			"create:" + source,
			[],
		],
		[
			"replace conflict",
			{ fail: "conflict:" + source, before: { [source]: secret(source, {}) } },
			target,
			"replace:" + source,
			[source],
		],
		[
			"lost write response",
			{ fail: "lost:" + source },
			target,
			"create:" + source,
			[source],
		],
		[
			"malformed write response",
			{ fail: "malformed:" + source },
			target,
			"create:" + source,
			[source],
		],
		[
			"source UID changed during readback",
			{
				alterResponse: (event, object) =>
					event === "get:" + source ? differentUid(object) : object,
			},
			target,
			"get:" + bundle,
			[source, bundle],
		],
		[
			"unexpected replacement response",
			{
				before: { [source]: secret(source, {}) },
				alterResponse: (event, object) =>
					event === "replace:" + source ? differentUid(object) : object,
			},
			target,
			"replace:" + source,
			[source],
		],
	];
	for (const [label, fixture, lane, last, contents] of cases) {
		await t.test(label, async () => {
			const h = harness(fixture);
			await assert.rejects(
				installPreviewInputs(lane, { kind: "repository" }, h.io),
				{ message: "PREVIEW_INPUT_PROVISION_FAILED" },
			);
			assert.equal(h.trace.at(-1), last);
			assert.equal(h.applied().allow, false);
			assert.deepEqual([...h.slots.keys()], contents);
		});
	}
});

test("observer files create or rotate independently and explicit clear leaves an owned empty object", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "preview-observer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "observer.json");
	const sourceSecret = secret(source, fields);
	const bundleSecret = secret(bundle, { package: encode("synthetic-bundle") });
	writeFileSync(file, observerData, { mode: 0o600 });
	const before = { [source]: sourceSecret, [bundle]: bundleSecret };
	for (const prior of [
		undefined,
		secret(observer, { [observerKey]: encode("previous-synthetic-observer") }),
	]) {
		const h = harness({
			before: prior ? { ...before, [observer]: prior } : before,
		});
		await installPreviewInputs(target, { kind: "observer-update", file }, h.io);
		assert.deepEqual(h.trace, [
			"cluster",
			"get:" + observer,
			(prior ? "replace:" : "create:") + observer,
			"get:" + observer,
		]);
		assert.deepEqual(h.slots.get(observer).data, {
			[observerKey]: encode(observerData),
		});
		assert.deepEqual(h.slots.get(source), sourceSecret);
		assert.deepEqual(h.slots.get(bundle), bundleSecret);
		assert.deepEqual(h.applied(), { allow: false, namespaceApplied: false });
		const unchanged = harness({ before: Object.fromEntries(h.slots) });
		await installPreviewInputs(
			target,
			{ kind: "observer-update", file },
			unchanged.io,
		);
		assert.deepEqual(unchanged.trace, [
			"cluster",
			"get:" + observer,
			"get:" + observer,
		]);
		const clear = harness({ before: Object.fromEntries(h.slots) });
		await installPreviewInputs(target, { kind: "observer-clear" }, clear.io);
		assert.deepEqual(clear.trace, [
			"cluster",
			"get:" + observer,
			"replace:" + observer,
			"get:" + observer,
		]);
		assert.deepEqual(clear.slots.get(observer).data, {});
		assert.equal(
			clear.slots.get(observer).metadata.uid,
			h.slots.get(observer).metadata.uid,
		);
	}
	const absent = harness({ before });
	await installPreviewInputs(target, { kind: "observer-clear" }, absent.io);
	assert.deepEqual(absent.trace, ["cluster", "get:" + observer]);
	assert.equal(absent.slots.has(observer), false);
});

test("observer file conflicts, malformed responses, and unapproved objects fail closed with sanitized errors", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "preview-observer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "observer.json");
	const permissive = join(dir, "permissive.json");
	const invalid = join(dir, "invalid.json");
	const oversize = join(dir, "oversize.json");
	const linked = join(dir, "linked.json");
	writeFileSync(file, observerData, { mode: 0o600 });
	writeFileSync(permissive, observerData, { mode: 0o600 });
	chmodSync(permissive, 0o644);
	assert.equal(statSync(permissive).mode & 0o7777, 0o644);
	writeFileSync(
		invalid,
		observerData.toString().replace(".svc", ".unauthorized.invalid"),
		{ mode: 0o600 },
	);
	writeFileSync(oversize, Buffer.alloc(65537), { mode: 0o600 });
	symlinkSync(file, linked);
	for (const badFile of [
		permissive,
		invalid,
		oversize,
		linked,
		"relative.json",
		dir,
	]) {
		const h = harness();
		await assert.rejects(
			installPreviewInputs(
				target,
				{ kind: "observer-update", file: badFile },
				h.io,
			),
			{ message: "PREVIEW_INPUT_PROVISION_FAILED" },
		);
		assert.deepEqual(h.trace, ["cluster"]);
		assert.deepEqual(h.applied(), { allow: false, namespaceApplied: false });
	}
	const conflictingAction = harness();
	await assert.rejects(
		installPreviewInputs(
			target,
			{ kind: "observer-clear", file },
			conflictingAction.io,
		),
		{ message: "PREVIEW_INPUT_PROVISION_FAILED" },
	);
	assert.deepEqual(conflictingAction.trace, []);
	for (const label of [
		"foreign",
		"extra-data",
		"conflict",
		"lost",
		"malformed",
		"stale-readback",
	]) {
		await t.test(label, async () => {
			const prior = secret(observer, {
				[observerKey]: encode("old-synthetic-value"),
			});
			if (label === "foreign") prior.metadata.labels = {};
			if (label === "extra-data")
				prior.data.unregistered = encode("synthetic-unregistered");
			const h = harness({
				before: { [observer]: prior },
				fail: label + ":" + observer,
				alterResponse(event, object, trace) {
					if (
						label === "stale-readback" &&
						event === "get:" + observer &&
						trace.includes("replace:" + observer)
					)
						object.metadata.resourceVersion = "9";
					return object;
				},
			});
			await assert.rejects(
				installPreviewInputs(target, { kind: "observer-update", file }, h.io),
				{ message: "PREVIEW_INPUT_PROVISION_FAILED" },
			);
			assert.equal(
				h.trace.at(-1),
				(["foreign", "extra-data", "stale-readback"].includes(label)
					? "get:"
					: "replace:") + observer,
			);
			assert.deepEqual(
				h.slots.get(observer).data,
				["lost", "malformed", "stale-readback"].includes(label)
					? { [observerKey]: encode(observerData) }
					: prior.data,
			);
			assert.deepEqual(h.applied(), { allow: false, namespaceApplied: false });
		});
	}
});
