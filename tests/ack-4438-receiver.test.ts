import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createReceiver } from "../deploy/ack/external-service-acceptance/receiver.ts";

test("original v1 endpoints bind side, host, service credential and approved subject", async (t) => {
	const secrets = {
		a: {
			side: "a",
			credential: "synthetic-receiver-key-A",
			subjects: [
				{
					subjectId: "synthetic-a",
					ref: "authorization-a",
					displayName: "A",
					version: "version-a",
				},
			],
		},
		b: {
			side: "b",
			credential: "synthetic-receiver-key-B",
			subjects: [
				{
					subjectId: "synthetic-b",
					ref: "authorization-b",
					displayName: "B",
					version: "version-b",
				},
			],
		},
	};
	const receipts: unknown[] = [];
	for (const side of ["a", "b"] as const) {
		const server = createReceiver(side, secrets[side], (receipt) =>
			receipts.push(receipt),
		);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => server.close());
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const host = `aa4438-mock-${side}-ext4425.agent-infra.agoralab.co`;
		const opposite = side === "a" ? "b" : "a";
		const call = (
			path: string,
			options: { body?: unknown; credential?: string; host?: string } = {},
		) =>
			new Promise<{
				status: number;
				body: string;
				receipt: string | undefined;
			}>((resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port: address.port,
						path,
						method: options.body === undefined ? "GET" : "POST",
						headers: {
							host: options.host ?? host,
							"content-type": "application/json",
							...(options.credential
								? { authorization: `Bearer ${options.credential}` }
								: {}),
						},
					},
					(res) => {
						let body = "";
						res.setEncoding("utf8");
						res.on("data", (chunk) => {
							body += chunk;
						});
						res.on("end", () =>
							resolve({
								status: res.statusCode ?? 0,
								body,
								receipt: res.headers["x-agent-infra-receipt-id"] as string,
							}),
						);
						res.on("error", reject);
					},
				);
				req.on("error", reject);
				req.end(
					options.body === undefined ? undefined : JSON.stringify(options.body),
				);
			});
		const manifestPath = "/.well-known/agent-infra-adapter";
		const authorizationPath = "/v1/model-authorizations";
		const credential = secrets[side].credential;
		const manifest = await call(manifestPath, { credential });
		assert.equal(manifest.status, 200);
		assert.deepEqual(JSON.parse(manifest.body), {
			schemaVersion: 1,
			instanceId: "aa4438-mock-20261127",
			capabilities: ["model-authorization"],
		});
		assert.equal((await call(manifestPath)).status, 403);
		assert.equal(
			(await call(manifestPath, { credential: secrets[opposite].credential }))
				.status,
			403,
		);
		assert.equal(
			(
				await call(manifestPath, {
					credential,
					host: host.replace(`mock-${side}`, `mock-${opposite}`),
				})
			).status,
			404,
		);
		const body = { schemaVersion: 1, subjectId: `synthetic-${side}` };
		const result = await call(authorizationPath, { credential, body });
		assert.equal(result.status, 200);
		assert.deepEqual(JSON.parse(result.body), {
			schemaVersion: 1,
			instanceId: "aa4438-mock-20261127",
			subjectId: body.subjectId,
			items: [
				{ ref: `authorization-${side}`, displayName: side.toUpperCase() },
			],
		});
		assert.equal((await call(authorizationPath, { body })).status, 403);
		assert.equal(
			(
				await call(authorizationPath, {
					credential,
					body: { ...body, subjectId: `synthetic-${opposite}` },
				})
			).status,
			403,
		);
		assert.equal(
			(
				await call(authorizationPath, {
					credential,
					body: {
						...body,
						instanceId: "relay",
						capability: "discovery",
						text: "private-message-body",
					},
				})
			).status,
			400,
		);
		assert.equal(
			(
				await call(authorizationPath, {
					credential,
					body: { ...body, subjectId: "x".repeat(4097) },
				})
			).status,
			413,
		);
		assert.equal(
			(await call("/v2/model-authorizations", { credential, body })).status,
			404,
		);
		assert.ok(result.receipt && result.receipt !== manifest.receipt);
		assert.ok(
			receipts.some((receipt) => {
				const value = receipt as Record<string, unknown>;
				return (
					value.receiptId === result.receipt &&
					value.side === side &&
					value.authorizationVersion === `version-${side}`
				);
			}),
		);
	}
	assert.doesNotMatch(
		JSON.stringify(receipts),
		/synthetic-(receiver|a|b)|private-message-body|authorization-[ab]/,
	);
});

test("receiver configuration rejects a material file for the wrong side and token echoes", () => {
	const material = {
		side: "a",
		credential: "synthetic-receiver-key-A",
		subjects: [
			{
				subjectId: "synthetic-a",
				ref: "authorization-a",
				displayName: "A",
				version: "version-a",
			},
		],
	};
	assert.throws(
		() => createReceiver("b", material),
		/RECEIVER_MATERIAL_INVALID/,
	);
	assert.throws(
		() =>
			createReceiver("a", {
				...material,
				subjects: [{ ...material.subjects[0], ref: material.credential }],
			}),
		/RECEIVER_MATERIAL_INVALID/,
	);
});

test("the receiver entry point executes when mounted as a projected ConfigMap symlink", (t) => {
	const path = mkdtempSync(join(tmpdir(), "ack-4438-receiver-"));
	const mounted = join(path, "receiver.ts");
	symlinkSync(
		fileURLToPath(
			new URL(
				"../deploy/ack/external-service-acceptance/receiver.ts",
				import.meta.url,
			),
		),
		mounted,
	);
	t.after(() => {
		unlinkSync(mounted);
		rmdirSync(path);
	});

	const result = spawnSync(process.execPath, [mounted, "wrong-side"], {
		encoding: "utf8",
	});
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "RECEIVER_STARTUP_FAILED");
});
