import assert from "node:assert/strict";
import test from "node:test";
import {
	type Declaration,
	type Descriptor,
	declaredObjects,
	resourceId,
} from "../deploy/ack/external-service-acceptance/objects.ts";
import {
	type LiveObject,
	type RestoreReceipt,
	runOperation,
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
		create: (object: Declaration) => {
			const key = id(object);
			assert.ok(!live.has(key));
			writes.push(`create ${key}`);
			const value = {
				...structuredClone(object),
				metadata: {
					...object.metadata,
					resourceVersion: String(++version),
					uid: `uid-${version}`,
				},
			};
			live.set(key, value);
			return value;
		},
		delete: (resource: Descriptor, uid: string) => {
			const key = resourceId(resource);
			assert.equal(live.get(key)?.metadata.uid, uid);
			writes.push(`delete ${key}`);
			live.delete(key);
		},
	};
	const receipts: RestoreReceipt[] = [];
	const execute = (
		operation: "restore" | "status" | "cleanup",
		original?: RestoreReceipt,
		options?: { runId: string; attempt: string },
	) =>
		runOperation(
			{
				...candidate,
				operation,
				namespaceUid,
				installationDigest,
				source,
				run: options ?? { runId: "10", attempt: "1" },
				original,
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
