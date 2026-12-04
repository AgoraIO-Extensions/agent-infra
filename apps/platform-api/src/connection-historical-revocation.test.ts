import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CompactSign, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createConnectionHistoricalRevocationV1 } from "./connection-historical-revocation.js";

let directory: string;
beforeEach(async () => {
	directory = await mkdtemp(join(await realpath(tmpdir()), "history-jws-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

async function setup(receiptDirectory = directory) {
	const { publicKey, privateKey } = await generateKeyPair("Ed25519", {
		extractable: true,
	});
	const trust = {
		schemaVersion: 1,
		sourceContract: "connection-historical-revocation-v1",
		algorithm: "Ed25519",
		publisherId: "publisher",
		sourceEnvironment: "connection-test",
		audience: "platform-test",
		approvalRevision: "approval-1",
		directory: receiptDirectory,
		keys: [{ kid: "test-key", jwk: await exportJWK(publicKey) }],
	};
	const source = createConnectionHistoricalRevocationV1(trust);
	if (!source) throw new Error("missing test source");
	const sourceReference = `chr-${randomUUID()}`;
	const target = {
		connectionAgentId: "example-agent",
		registrationKeyHash: "ab".repeat(32),
		consumerId: "original-consumer",
		clientId: null,
		instanceId: null,
	};
	const payload = {
		schemaVersion: 1,
		sourceContract: "connection-historical-revocation-v1",
		publisherId: "publisher",
		sourceEnvironment: "connection-test",
		audience: "platform-test",
		observedAt: "2026-01-01T00:00:00.000Z",
		sourceReference,
		...target,
		clientId: "original-client",
		instanceId: "original-instance",
		registrationState: "revoked",
		clientState: "revoked",
		instanceState: "revoked",
		uniqueRegistrationBinding: true,
	};
	const header = {
		typ: "connection-historical-revocation+jws",
		alg: "Ed25519",
		kid: "test-key",
	};
	const file = join(receiptDirectory, `${sourceReference}.jws`);
	const sign = (data: string | Uint8Array, protectedHeader = header) =>
		new CompactSign(typeof data === "string" ? Buffer.from(data) : data)
			.setProtectedHeader(protectedHeader)
			.sign(privateKey);
	return {
		sourceReference,
		target,
		payload,
		header,
		file,
		sign,
		source,
		trust,
	};
}

it("loads a bounded local receipt with an approved signature and original selector", async () => {
	const { file, payload, sign, source, sourceReference, target } =
		await setup();
	await writeFile(file, await sign(JSON.stringify(payload)));
	await expect(source.read({ sourceReference, target })).resolves.toMatchObject(
		{
			...payload,
			kid: "test-key",
			approvalRevision: "approval-1",
			jwsDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
		},
	);
});

it("verifies an initialized receipt only within the separately approved trust and original selector", async () => {
	const projection = join(directory, "projection");
	const generation = "..2026_12_04_17_00_00.123456";
	const snapshot = join(projection, generation);
	const output = join(directory, "output");
	const { file, payload, sign, source, sourceReference, target, trust } =
		await setup(join(output, "history"));
	await mkdir(snapshot, { recursive: true });
	await mkdir(output);
	await symlink(generation, join(projection, "..data"));
	await symlink(
		`..data/${sourceReference}.jws`,
		join(projection, `${sourceReference}.jws`),
	);
	const compact = await sign(JSON.stringify(payload));
	await writeFile(join(snapshot, `${sourceReference}.jws`), compact);
	const entrypoint = fileURLToPath(
		new URL(
			"./connection-historical-revocation-bundle-entry.ts",
			import.meta.url,
		),
	);
	const digest = execFileSync(
		process.execPath,
		[entrypoint, "digest", snapshot],
		{
			encoding: "utf8",
		},
	).trim();
	execFileSync(process.execPath, [
		entrypoint,
		"materialize",
		projection,
		output,
		digest,
	]);

	expect(await readFile(file, "utf8")).toBe(compact);
	await expect(source.read({ sourceReference, target })).resolves.toMatchObject(
		payload,
	);
	await expect(
		source.read({
			sourceReference,
			target: { ...target, consumerId: "foreign-consumer" },
		}),
	).resolves.toBeNull();
	expect(
		createConnectionHistoricalRevocationV1({ directory: trust.directory }),
	).toBeUndefined();
	const foreign = await generateKeyPair("Ed25519", { extractable: true });
	const wrongKey = createConnectionHistoricalRevocationV1({
		...trust,
		keys: [{ kid: "test-key", jwk: await exportJWK(foreign.publicKey) }],
	});
	expect(wrongKey).toBeDefined();
	await expect(wrongKey?.read({ sourceReference, target })).resolves.toBeNull();
});

it.each([
	[0xf8, "-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
	[0xfc, "_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
] as const)(
	"verifies the fixed EP-1060 native client vector %i",
	async (firstByte, clientId) => {
		const { file, payload, sign, source, sourceReference, target } =
			await setup();
		const bytes = Buffer.alloc(32);
		bytes[0] = firstByte;
		expect(bytes.toString("base64url")).toBe(clientId);
		await writeFile(file, await sign(JSON.stringify({ ...payload, clientId })));
		await expect(
			source.read({ sourceReference, target: { ...target, clientId } }),
		).resolves.toMatchObject({ clientId });
	},
);

it("fails closed without an approved strict configuration", () => {
	expect(createConnectionHistoricalRevocationV1(undefined)).toBeUndefined();
	expect(createConnectionHistoricalRevocationV1({ directory })).toBeUndefined();
});

it.each([
	["wrong environment", { sourceEnvironment: "another-environment" }],
	["wrong audience", { audience: "another-platform" }],
	["wrong publisher", { publisherId: "another-publisher" }],
	["wrong original Agent", { connectionAgentId: "another-agent" }],
	["wrong original registration", { registrationKeyHash: "cd".repeat(32) }],
	["wrong original Consumer", { consumerId: "another-consumer" }],
	["an invalid Consumer prefix", { consumerId: "_original-consumer" }],
	["an invalid instance prefix", { instanceId: "-original-instance" }],
	["an empty client ID", { clientId: "" }],
	["an overlong client ID", { clientId: `_${"a".repeat(128)}` }],
	["an illegal client ID character", { clientId: "_client%2F" }],
	["unknown original instance", { instanceState: "unknown" }],
	["active original client", { clientState: "active" }],
	["non-revoked original registration", { registrationState: "active" }],
	["missing unique binding", { uniqueRegistrationBinding: undefined }],
	["non-unique original registration", { uniqueRegistrationBinding: false }],
	["invalid calendar date", { observedAt: "2026-02-30T00:00:00.000Z" }],
	["noncanonical time", { observedAt: "2026-01-01T00:00:00Z" }],
	["future observation", { observedAt: "9999-01-01T00:00:00.000Z" }],
	["another reference", { sourceReference: `chr-${randomUUID()}` }],
	["version downgrade", { schemaVersion: 0 }],
	["unknown field", { unknown: "extra" }],
] as const)("rejects a signed receipt with %s", async (_label, values) => {
	const { file, payload, sign, source, sourceReference, target } =
		await setup();
	await writeFile(file, await sign(JSON.stringify({ ...payload, ...values })));
	await expect(source.read({ sourceReference, target })).resolves.toBeNull();
});

it("rejects duplicate and escaped keys, unknown header keys, foreign public keys and invalid UTF-8", async () => {
	const { file, payload, header, sign, source, sourceReference, target } =
		await setup();
	const json = JSON.stringify(payload);
	const foreign = await generateKeyPair("Ed25519");
	const rejections = [
		await sign(
			json.replace(
				'"schemaVersion":1',
				'"schemaVersion":1,"schema\\u0056ersion":1',
			),
		),
		await sign(`{"__proto__":"unexpected",${json.slice(1)}`),
		await sign(json, { ...header, kid: "unapproved" }),
		await sign(
			json,
			Object.assign({}, header, { jku: "https://example.invalid/key" }),
		),
		await new CompactSign(Buffer.from(json))
			.setProtectedHeader(header)
			.sign(foreign.privateKey),
		await sign(
			Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]),
		),
		await sign(
			Buffer.concat([
				Buffer.from(json.slice(0, -1)),
				Buffer.from([0xff, 0x7d]),
			]),
		),
	];
	for (const invalid of rejections) {
		await writeFile(file, invalid);
		await expect(source.read({ sourceReference, target })).resolves.toBeNull();
	}
});

it("rejects loose serialization, escaping references and nonregular files", async () => {
	const { file, payload, sign, source, sourceReference, target } =
		await setup();
	await expect(source.read({ sourceReference, target })).resolves.toBeNull();
	const compact = await sign(JSON.stringify(payload));
	const sibling = `${file}.elsewhere`;
	await writeFile(sibling, compact);
	await symlink(sibling, file);
	await expect(source.read({ sourceReference, target })).resolves.toBeNull();
	await rm(file);
	for (const invalid of [
		JSON.stringify(payload),
		`${compact}\n`,
		`${compact}=`,
		` ${compact}`,
		"A".repeat(8193),
	]) {
		await writeFile(file, invalid);
		await expect(source.read({ sourceReference, target })).resolves.toBeNull();
	}
	for (const invalid of [
		`../${sourceReference}`,
		`/${sourceReference}`,
		`%2f${sourceReference}`,
		`https://example.invalid/${sourceReference}`,
		`${sourceReference}.jws`,
	]) {
		await expect(
			source.read({ sourceReference: invalid, target }),
		).resolves.toBeNull();
	}
});
