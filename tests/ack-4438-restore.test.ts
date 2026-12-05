import assert from "node:assert/strict";
import test from "node:test";
import { writerIdentity } from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	type Declaration,
	type Descriptor,
	declaredObjects,
	resourceId,
	restPath,
} from "../deploy/ack/external-service-acceptance/objects.ts";
import {
	type AuditedCreation,
	auditedCreationFromEvent,
	createFieldManager,
	type LiveObject,
	type RestoreReceipt,
	runOperation,
	type Version,
} from "../deploy/ack/external-service-acceptance/restore.ts";

const installationDigest = "a".repeat(64);
const namespaceUid = "12345678-1234-1234-1234-123456789abc";
const source = { sha: "a".repeat(40), tree: "b".repeat(40) };
const candidate = declaredObjects();
const deployment = candidate.objects.find(
	(value) => value.kind === "Deployment",
);
assert.ok(deployment);
const id = (object: Declaration) =>
	resourceId({ kind: object.kind, name: object.metadata.name });

function fixture() {
	const live = new Map<string, LiveObject>();
	const writes: string[] = [];
	let version = 0;
	const kube = {
		readBoundary: () => ({
			namespaceUid,
			installationDigest,
			sharedRouteDigest: "fixed",
		}),
		get: (resource: Descriptor) => {
			const object = live.get(resourceId(resource));
			return object ? structuredClone(object) : null;
		},
		previewCreate: (object: Declaration) => ({
			...structuredClone(object),
			metadata: { ...object.metadata, resourceVersion: "", uid: "preview" },
		}),
		create: (object: Declaration) => {
			const key = id(object);
			assert.ok(!live.has(key));
			writes.push(`create ${key}`);
			const value = {
				...structuredClone(object),
				metadata: {
					...object.metadata,
					resourceVersion: String(++version),
					uid: `a2345678-1234-1234-1234-${String(version).padStart(12, "0")}`,
				},
			};
			live.set(key, value);
			return value;
		},
		delete: (resource: Descriptor, { uid, resourceVersion }: Version) => {
			const key = resourceId(resource);
			assert.equal(live.get(key)?.metadata.uid, uid);
			assert.equal(live.get(key)?.metadata.resourceVersion, resourceVersion);
			writes.push(`delete ${key}`);
			live.delete(key);
		},
	};
	const receipts: RestoreReceipt[] = [];
	const execute = (
		operation: "restore" | "status" | "cleanup",
		original?: RestoreReceipt,
		options?: { runId: string; attempt: string },
		auditedCreation?: AuditedCreation,
	) =>
		runOperation(
			{
				...candidate,
				operation,
				namespaceUid,
				installationDigest: kube.readBoundary().installationDigest,
				source,
				run: options ?? { runId: "10", attempt: "1" },
				original,
				auditedCreation,
			},
			kube,
			(receipt) => receipts.push(structuredClone(receipt)),
		);
	return { kube, execute, live, receipts, writes };
}

test("restoration retains original per-object write identity and cleanup uses only creation UIDs", () => {
	const { execute, kube, live, receipts, writes } = fixture();
	const initialCreate = kube.create;
	let reject = true;
	kube.create = (object) => {
		if (object.kind === "Deployment" && reject)
			throw Error("write interrupted");
		return initialCreate(object);
	};
	assert.throws(() => execute("restore"), /write interrupted/);
	const partial = receipts.at(-1);
	assert.ok(partial);
	assert.equal(partial.resources.length, 2);
	assert.equal(partial.complete, false);

	reject = false;
	const restored = execute("restore", partial, { runId: "11", attempt: "2" });
	assert.equal(restored.complete, true);
	assert.equal(restored.resources.length, 9);
	assert.equal(restored.resources[0]?.created.runId, "10");
	assert.equal(restored.resources[2]?.created.runId, "11");
	assert.equal(restored.resources[2]?.created.attempt, "2");
	assert.equal(restored.resources[2]?.observed?.resourceVersion, "3");
	assert.equal(restored.resources[2]?.created.resourceVersion, "3");
	assert.equal(writes.filter((call) => call.startsWith("create")).length, 9);

	const status = execute("status", restored, { runId: "12", attempt: "1" });
	assert.equal(status.resources[0]?.created.runId, "10");
	assert.equal(status.resources[2]?.observed?.resourceVersion, "3");
	assert.equal(status.resources[2]?.created.runId, "11");
	assert.equal(writes.length, 9);

	const old = live.get(id(deployment));
	assert.ok(old);
	live.set(id(deployment), {
		...old,
		metadata: { ...old.metadata, uid: "unrelated" },
	});
	assert.throws(
		() => execute("cleanup", restored, { runId: "12", attempt: "1" }),
		/OWNERSHIP/,
	);
	assert.equal(writes.length, 9);
	live.set(id(deployment), old);

	execute("cleanup", restored, { runId: "13", attempt: "1" });
	assert.equal(live.size, 0);
	assert.equal(writes.filter((call) => call.startsWith("delete")).length, 9);
});

test("status is read-only and a fresh restore refuses a pre-existing fixed name", () => {
	const { execute, kube, writes } = fixture();
	kube.create(deployment);
	assert.equal(execute("status").observations.length, 9);
	assert.throws(() => execute("restore"), /OWNERSHIP/);
	assert.equal(writes.length, 1);
});

test("restoration refuses boundary and resource-version drift before writes", () => {
	const { execute, kube, live, writes } = fixture();
	kube.readBoundary = () => ({
		namespaceUid: "other",
		installationDigest,
		sharedRouteDigest: "fixed",
	});
	assert.throws(() => execute("restore"), /BOUNDARY/);
	assert.equal(writes.length, 0);
	kube.readBoundary = () => ({
		namespaceUid,
		installationDigest,
		sharedRouteDigest: "fixed",
	});
	const restored = execute("restore");
	let reads = 0;
	const get = kube.get;
	kube.get = (resource) => {
		if (++reads === 10) {
			const target = live.get(resourceId(resource));
			assert.ok(target);
			target.metadata.resourceVersion = "99";
		}
		return get(resource);
	};
	assert.throws(
		() => execute("restore", restored, { runId: "12", attempt: "1" }),
		/DRIFT/,
	);
	assert.equal(writes.length, 9);
});

test("uncertain writes are never adopted from a matching label without a creation receipt", () => {
	const { execute, kube, receipts, writes } = fixture();
	const initialCreate = kube.create;
	kube.create = (object) => {
		initialCreate(object);
		throw Error("lost acknowledgment");
	};
	assert.throws(() => execute("restore"), /lost acknowledgment/);
	assert.equal(receipts.at(-1)?.resources.length, 0);
	assert.throws(
		() => execute("restore", receipts.at(-1), { runId: "12", attempt: "1" }),
		/OWNERSHIP/,
	);
	assert.equal(writes.length, 1);
});

test("writes refuse installation and shared-route drift across restore runs", () => {
	for (const changed of ["installationDigest", "sharedRouteDigest"] as const) {
		for (const operation of ["restore", "cleanup"] as const) {
			const { execute, kube, writes } = fixture();
			const original = execute("restore");
			const before = kube.readBoundary();
			kube.readBoundary = () => ({ ...before, [changed]: "changed" });
			assert.throws(
				() => execute(operation, original, { runId: "14", attempt: "1" }),
				/ORIGINAL_BOUNDARY_DRIFT/,
			);
			assert.equal(writes.length, 9);
		}
	}
});

test("metadata audit binds the server UID and permits cleanup only for the pending creation", () => {
	const { execute, kube, live, receipts, writes } = fixture();
	const create = kube.create;
	kube.create = (object) => {
		create(object);
		throw Error("lost acknowledgment");
	};
	assert.throws(() => execute("restore"), /lost acknowledgment/);
	const original = receipts.at(-1);
	assert.ok(original);
	const target = execute("status").observations[0];
	assert.ok(target?.live);
	const created = live.get(resourceId(target));
	assert.ok(created);
	const path = restPath(target);
	const canonical =
		"github:repo:AgoraIO-Extensions@10/agent-infra@20:environment:ack-4438-receivers";
	const writer = writerIdentity("10", "20");
	const event = {
		level: "Metadata",
		verb: "create",
		stage: "ResponseComplete",
		user: { username: canonical },
		responseStatus: { code: 201 },
		auditID: "12345678-1234-1234-1234-123456789abc",
		requestURI: `${path.slice(0, path.lastIndexOf("/"))}?fieldManager=${createFieldManager(original.run)}`,
		annotations: {
			"ack-4438-receivers-configmap/created-object": `${target.name}:${created.metadata.uid}`,
		},
	};
	const read = () => created;
	const legacy = structuredClone(original);
	assert.ok(legacy.pendingCreate);
	Reflect.deleteProperty(legacy.pendingCreate, "intentDigest");
	assert.throws(
		() => auditedCreationFromEvent(event, legacy, writer, read),
		/CREATE_INTENT_DRIFT/,
	);
	for (const changed of [
		{ requestURI: `${event.requestURI}&dryRun=All` },
		{
			requestURI: event.requestURI.replace(
				createFieldManager(original.run),
				"other-run",
			),
		},
		{ user: { username: canonical.slice("github:".length) } },
		{ user: { username: "other-identity" } },
		{ impersonatedUser: { username: "unexpected-identity" } },
		{ annotations: {}, responseObject: created },
		{
			annotations: {
				"ack-4438-receivers-configmap/created-object": `wrong-name:${created.metadata.uid}`,
			},
		},
		{
			annotations: {
				"other-policy/created-object": `${target.name}:${created.metadata.uid}`,
			},
		},
	])
		assert.throws(
			() =>
				auditedCreationFromEvent(
					{ ...event, ...changed },
					original,
					writer,
					read,
				),
			/AUDIT_EVENT_MISMATCH/,
		);
	assert.throws(
		() =>
			auditedCreationFromEvent(event, original, writer, () => ({
				...created,
				metadata: {
					...created.metadata,
					uid: "12345678-1234-1234-1234-123456789abc",
				},
			})),
		/AUDIT_OWNERSHIP_MISMATCH/,
	);
	const audit = auditedCreationFromEvent(event, original, writer, read);
	for (const change of [{ name: "other" }, { uid: "wrong" }]) {
		assert.throws(
			() =>
				execute(
					"cleanup",
					original,
					{ runId: "13", attempt: "1" },
					{ ...audit, ...change },
				),
			/AUDIT/,
		);
	}
	assert.throws(
		() => execute("cleanup", legacy, { runId: "13", attempt: "1" }, audit),
		/CREATE_INTENT_DRIFT/,
	);
	assert.equal(writes.length, 1);
	const cleaned = execute(
		"cleanup",
		original,
		{ runId: "14", attempt: "1" },
		audit,
	);
	assert.deepEqual(cleaned.auditedCreation, audit);
	assert.equal(live.size, 0);
	kube.create = create;
	assert.equal(
		execute("restore", undefined, { runId: "15", attempt: "1" }).resources
			.length,
		9,
	);
});

test("metadata audit cannot establish the state of an interrupted Deployment from its first read", () => {
	const { execute, kube, live, receipts, writes } = fixture();
	const create = kube.create;
	kube.create = (object) => {
		const result = create(object);
		if (object.kind === "Deployment") throw Error("lost acknowledgment");
		return result;
	};
	assert.throws(() => execute("restore"), /lost acknowledgment/);
	const original = receipts.at(-1);
	assert.ok(original?.pendingCreate);
	const target = original.pendingCreate;
	const current = live.get(resourceId(target));
	assert.ok(current);
	const changed = {
		...current,
		metadata: { ...current.metadata, resourceVersion: "99" },
		spec: { ...current.spec, replicas: 2 },
	};
	const path = restPath(target);
	const writer = "dedicated-test-writer";
	const event = {
		level: "Metadata",
		verb: "create",
		stage: "ResponseComplete",
		user: { username: writer },
		responseStatus: { code: 201 },
		auditID: "12345678-1234-1234-1234-123456789abc",
		requestURI: `${path.slice(0, path.lastIndexOf("/"))}?fieldManager=${createFieldManager(original.run)}`,
		annotations: {
			"ack-4438-receivers-deployment/created-object": `${target.name}:${current.metadata.uid}`,
		},
	};
	const proof = auditedCreationFromEvent(event, original, writer, kube.get);
	assert.deepEqual(Object.keys(proof).sort(), [
		"auditId",
		"kind",
		"name",
		"uid",
	]);
	live.set(resourceId(target), changed);
	assert.throws(
		() => auditedCreationFromEvent(event, original, writer, kube.get),
		/CREATE_INTENT_DRIFT/,
	);
	assert.throws(
		() => execute("cleanup", original, { runId: "12", attempt: "1" }, proof),
		/CREATE_INTENT_DRIFT/,
	);
	assert.equal(writes.filter((call) => call.startsWith("delete")).length, 0);
});

test("cleanup accepts a Service allocation without treating Service policy drift as an allocation", () => {
	const { execute, kube, live, receipts } = fixture();
	const preview = kube.previewCreate;
	const create = kube.create;
	function allocated(object: LiveObject, address: string): LiveObject {
		return {
			...object,
			spec: {
				...object.spec,
				clusterIP: address,
				clusterIPs: [address],
				ipFamilyPolicy: "SingleStack",
				ipFamilies: ["IPv4"],
			},
		};
	}
	kube.previewCreate = (object) =>
		object.kind === "Service"
			? allocated(preview(object), "192.0.2.1")
			: preview(object);
	kube.create = (object) => {
		const result = create(object);
		if (object.kind !== "Service") return result;
		live.set(id(object), allocated(result, "192.0.2.2"));
		throw Error("lost acknowledgment");
	};
	assert.throws(() => execute("restore"), /lost acknowledgment/);
	const original = receipts.at(-1);
	assert.ok(original?.pendingCreate);
	const target = original.pendingCreate;
	const saved = kube.get(target);
	assert.ok(saved);
	const audit = {
		kind: target.kind,
		name: target.name,
		uid: saved.metadata.uid,
		auditId: "12345678-1234-1234-1234-123456789abc",
	};
	live.set(resourceId(target), {
		...saved,
		spec: { ...saved.spec, ipFamilyPolicy: "PreferDualStack" },
	});
	assert.throws(
		() => execute("cleanup", original, { runId: "12", attempt: "1" }, audit),
		/CREATE_INTENT_DRIFT/,
	);
	live.set(resourceId(target), saved);
	assert.equal(
		execute("cleanup", original, { runId: "12", attempt: "1" }, audit).complete,
		true,
	);
	assert.equal(live.size, 0);
});
