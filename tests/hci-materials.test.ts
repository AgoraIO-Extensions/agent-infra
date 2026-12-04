import assert from "node:assert/strict";
import test from "node:test";
import {
	type MaterialSpec,
	prepareMaterials,
	verifyMaterials,
} from "../deploy/hci/materials.ts";
import { target } from "../deploy/hci/portal.ts";

const spec: MaterialSpec = {
	namespaceUid: "test-namespace",
	versionRef: "a".repeat(64),
	storage: {
		storageClassName: "fixture-storage",
		size: "1Gi",
		accessMode: "ReadWriteOnce",
		volumeMode: "Filesystem",
	},
};
const data = {
	"accounts.json": Buffer.from("sample mapping"),
	"employee-grant.json": Buffer.from("sample grant"),
	"worker-token": Buffer.from("sample worker material"),
};
const claimPath = `/api/v1/namespaces/${target.namespace}/persistentvolumeclaims/agents-anywhere-adapter-operations`;

test("prepare creates only the named objects and retries through readback", async () => {
	const { transport, writes } = clusterFixture();
	await assert.rejects(verifyMaterials(transport, spec, data), {
		message: "HCI_MATERIAL_MISSING",
	});
	assert.deepEqual(writes, []);
	const result = await prepareMaterials(transport, spec, data);
	assert.deepEqual(writes, ["secrets", "persistentvolumeclaims"]);
	assert.equal(result.secret.uid, "fixture-secret");
	assert.equal(result.pvc.uid, "fixture-pvc");
	assert.equal(result.pvc.phase, "Pending");
	assert(!JSON.stringify(result).includes("sample grant"));
	assert.deepEqual(await prepareMaterials(transport, spec, data), result);
	assert.equal(writes.length, 2);
});

test("prepare refuses the wrong cluster namespace or different existing materials", async () => {
	const { transport, writes } = clusterFixture();
	await assert.rejects(
		prepareMaterials(transport, { ...spec, namespaceUid: "other" }, data),
		{ message: "HCI_TARGET_MISMATCH" },
	);
	assert.equal(writes.length, 0);
	await prepareMaterials(transport, spec, data);
	await assert.rejects(
		prepareMaterials(transport, spec, {
			...data,
			"worker-token": Buffer.from("wrong"),
		}),
		{ message: "MATERIAL_SECRET_MISMATCH" },
	);
	assert.equal(writes.length, 2);
});

test("Kubernetes 1.16 can canonicalize the approved PVC capacity on readback", async () => {
	const { transport, writes } = clusterFixture();
	const approved = { ...spec, storage: { ...spec.storage, size: "1024Mi" } };
	const prepared = await prepareMaterials(transport, approved, data);
	assert.deepEqual(await verifyMaterials(transport, approved, data), prepared);
	assert.deepEqual(writes, ["secrets", "persistentvolumeclaims"]);
});

test("prepare and verify reuse a PVC with equivalent DecimalSI or exponent capacity", async () => {
	const { transport, writes, objects } = clusterFixture();
	const approved = { ...spec, storage: { ...spec.storage, size: "1000Mi" } };
	const prepared = await prepareMaterials(transport, approved, data);
	const claim = objects.get(claimPath);
	assert(claim);
	const { requests } = (
		claim.spec as { resources: { requests: { storage: string } } }
	).resources;

	for (const equivalent of ["1048576k", "1048576e3"]) {
		requests.storage = equivalent;
		assert.deepEqual(
			await prepareMaterials(transport, approved, data),
			prepared,
		);
		assert.deepEqual(
			await verifyMaterials(transport, approved, data),
			prepared,
		);
	}
	requests.storage = "1048575999";
	await assert.rejects(verifyMaterials(transport, approved, data), {
		message: "MATERIAL_PVC_MISMATCH",
	});
	assert.deepEqual(writes, ["secrets", "persistentvolumeclaims"]);
});

test("named PVC readback rejects changes to volume binding, data source or identity", async () => {
	for (const binding of [
		{ selector: { matchLabels: { volume: "other" } } },
		{ dataSource: { kind: "VolumeSnapshot", name: "other" } },
		{ dataSourceRef: { kind: "PersistentVolumeClaim", name: "other" } },
	]) {
		const { transport, writes, objects } = clusterFixture();
		await prepareMaterials(transport, spec, data);
		const claim = objects.get(claimPath);
		assert(claim);
		claim.spec = { ...(claim.spec as object), ...binding };
		await assert.rejects(verifyMaterials(transport, spec, data), {
			message: "MATERIAL_PVC_MISMATCH",
		});
		assert.equal(writes.length, 2);
	}

	const { transport, writes, objects } = clusterFixture();
	await prepareMaterials(transport, spec, data);
	const claim = objects.get(claimPath);
	assert(claim);
	claim.metadata = { ...(claim.metadata as object), namespace: "other" };
	await assert.rejects(prepareMaterials(transport, spec, data), {
		message: "HCI_MATERIAL_IDENTITY_MISMATCH",
	});
	assert.equal(writes.length, 2);
});

function clusterFixture() {
	const writes: string[] = [];
	const objects = new Map<string, Record<string, unknown>>();
	return {
		writes,
		objects,
		async transport(path: string, request: RequestInit) {
			if (path === "/version") return Response.json({ gitVersion: "v1.16.14" });
			const ns = `/api/v1/namespaces/${target.namespace}`;
			if (path === ns)
				return Response.json({
					kind: "Namespace",
					metadata: { name: target.namespace, uid: spec.namespaceUid },
				});
			if (path.endsWith("/storageclasses/fixture-storage")) {
				return Response.json({
					metadata: { name: "fixture-storage" },
					volumeBindingMode: "WaitForFirstConsumer",
				});
			}
			if (request.method === "GET") {
				return objects.has(path)
					? Response.json(objects.get(path))
					: Response.json(
							{ kind: "Status", reason: "NotFound" },
							{ status: 404 },
						);
			}
			const resource = path.split("/").at(-1);
			assert(resource === "secrets" || resource === "persistentvolumeclaims");
			writes.push(resource);
			const body = JSON.parse(String(request.body));
			body.metadata.uid =
				resource === "secrets" ? "fixture-secret" : "fixture-pvc";
			body.metadata.resourceVersion = "1";
			if (resource !== "secrets") {
				body.status = { phase: "Pending" };
				if (body.spec.resources.requests.storage === "1024Mi")
					body.spec.resources.requests.storage = "1Gi";
			}
			objects.set(`${path}/${body.metadata.name}`, body);
			return Response.json(body, { status: 201 });
		},
	};
}
