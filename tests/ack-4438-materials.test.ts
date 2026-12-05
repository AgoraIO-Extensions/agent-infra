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
	const kube = (args: string[], raw?: object) => {
		if (args[1] === "namespace") return namespaceUid;
		if (args[1] === "resourcequota")
			return JSON.stringify({
				metadata: { resourceVersion: "1" },
				spec: { hard: { "count/secrets": "80" } },
				status: {
					hard: { "count/secrets": "80" },
					used: { "count/secrets": String(76 + created.size) },
				},
			});
		if (args[1] === "secret")
			return created.has(args[2] ?? "")
				? JSON.stringify(created.get(args[2] ?? ""))
				: "";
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
