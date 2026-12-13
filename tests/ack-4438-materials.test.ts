import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stageMaterials } from "../deploy/ack/external-service-acceptance/materials.ts";

test("materials resumes the exact immutable side and reserves only remaining Secret capacity", (t) => {
	const namespaceUid = "12345678-1234-1234-1234-123456789abc";
	const dir = mkdtempSync(join(tmpdir(), "ack-4438-stage-"));
	const paths = ["a", "b"].map((side) => {
		const path = join(dir, side);
		writeFileSync(
			path,
			JSON.stringify({
				side,
				credential: `synthetic-side-${side}-credential`,
				subjects: [
					{ subjectId: side, ref: side, displayName: side, version: side },
				],
			}),
			{ mode: 0o600 },
		);
		return path;
	});
	t.after(() => {
		for (const path of paths) unlinkSync(path);
		rmdirSync(dir);
	});
	const original: Parameters<typeof stageMaterials>[2] = [];
	assert.ok(original);
	const created = new Map<string, object>();
	const attempts: string[] = [];
	let allowB = false;
	let tlsReady = false;
	const tlsName = "aa4438-mock-tls";
	const nextKey = "aa4438-mock-tls-next";
	const kube = (args: string[], raw?: object) => {
		if (args[1] === "namespace") return namespaceUid;
		if (args[1] === "resourcequota")
			return JSON.stringify({
				metadata: { resourceVersion: "1" },
				spec: { hard: { "count/secrets": "80" } },
				status: {
					hard: { "count/secrets": "80" },
					used: {
						"count/secrets": String(75 + created.size + (tlsReady ? 3 : 0)),
					},
				},
			});
		if (args[1] === "certificate.cert-manager.io") {
			return tlsReady
				? JSON.stringify({
						apiVersion: "cert-manager.io/v1",
						kind: "Certificate",
						metadata: {
							name: tlsName,
							namespace: "agent-infra-ext4425",
							uid: namespaceUid,
						},
						spec: { secretName: tlsName },
						status: { nextPrivateKeySecretName: nextKey },
					})
				: "";
		}
		if (args[1] === "secret") {
			if (tlsReady && args[2] === nextKey)
				return JSON.stringify({
					name: nextKey,
					namespace: "agent-infra-ext4425",
					uid: namespaceUid,
					labels: { "cert-manager.io/next-private-key": "true" },
					ownerReferences: [
						{
							apiVersion: "cert-manager.io/v1",
							kind: "Certificate",
							name: tlsName,
							uid: namespaceUid,
							controller: true,
						},
					],
				});
			if (
				tlsReady &&
				(args[2] === tlsName || args[2] === "aa4438-mock-runtime-pull")
			)
				return "secret/" + args[2];
			return created.has(args[2] ?? "")
				? JSON.stringify(created.get(args[2] ?? ""))
				: "";
		}

		const secret = raw as {
			metadata: { name: string };
			stringData: Record<string, string>;
		};
		if (args.includes("--dry-run=server")) {
			assert.ok(!created.has(secret.metadata.name));
			return secret.metadata.name;
		}
		const { name } = secret.metadata;
		attempts.push(name);
		if (name.endsWith("-b-auth") && !allowB) throw Error("write interrupted");
		const uid = name.endsWith("-a-auth")
			? namespaceUid
			: "98765432-1234-1234-1234-123456789abc";
		created.set(name, {
			...secret,
			metadata: { ...secret.metadata, uid },
			data: {
				"material.json": Buffer.from(
					secret.stringData["material.json"] ?? "",
				).toString("base64"),
			},
		});
		return uid;
	};
	assert.throws(
		() =>
			stageMaterials(namespaceUid, paths, [], kube, (record) =>
				original.push(record),
			),
		/interrupted/,
	);
	assert.equal(original.length, 1);
	allowB = true;
	assert.throws(
		() => stageMaterials(namespaceUid, paths, [], kube, () => {}),
		/OWNERSHIP_MISMATCH/,
	);
	assert.throws(
		() =>
			stageMaterials(
				namespaceUid,
				paths,
				[
					{
						...original[0],
						kind: "Secret",
						name: "aa4438-mock-a-auth",
						namespaceUid,
						uid: "98765432-1234-1234-1234-123456789abc",
					},
				],
				kube,
				() => {},
			),
		/OWNERSHIP_MISMATCH/,
	);
	// Pull, TLS, a native rotation slot and A now use 79/80, leaving only B's slot.
	tlsReady = true;
	const resumed: typeof original = [];
	stageMaterials(namespaceUid, paths, original, kube, (record) =>
		resumed.push(record),
	);
	assert.deepEqual(attempts, [
		"aa4438-mock-a-auth",
		"aa4438-mock-b-auth",
		"aa4438-mock-b-auth",
	]);
	assert.deepEqual(resumed[0], original[0]);
	assert.equal(resumed.length, 2);
});
