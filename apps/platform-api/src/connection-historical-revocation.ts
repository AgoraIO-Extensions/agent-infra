import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { promisify } from "node:util";
import {
	ConnectionHistoricalRevocationIdentifierV1Schema,
	ConnectionHistoricalRevocationReferenceV1Schema,
	ConnectionHistoricalRevocationScopeV1Schema,
} from "@agent-infra/contracts";
import { parseSessionInstanceJsonV1 } from "@agent-infra/contracts/runtime";
import {
	type ConnectionHistoricalRevocationDeploymentV1,
	parseConnectionHistoricalRevocationReceiptV1,
} from "@agent-infra/platform-core";
import { compactVerify, importJWK } from "jose";
import { z } from "zod";

const readProcess = promisify(execFile);
const maxBytes = 8192;
const readDeadlineMs = 2000;
const identifier = ConnectionHistoricalRevocationIdentifierV1Schema;
const header = z.strictObject({
	typ: z.literal("connection-historical-revocation+jws"),
	alg: z.literal("Ed25519"),
	kid: identifier,
});
function receiptObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		Object.getPrototypeOf(value) === Object.prototype &&
		!Object.hasOwn(value, "__proto__")
	);
}
const publicJwk = z.custom(receiptObject).pipe(
	z.strictObject({
		kty: z.literal("OKP"),
		crv: z.literal("Ed25519"),
		x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	}),
);
const configuration = ConnectionHistoricalRevocationScopeV1Schema.extend({
	schemaVersion: z.literal(1),
	sourceContract: z.literal("connection-historical-revocation-v1"),
	algorithm: z.literal("Ed25519"),
	approvalRevision: identifier,
	directory: z
		.string()
		.max(4096)
		.refine(
			(path) =>
				isAbsolute(path) &&
				path !== "/" &&
				normalize(path) === path &&
				!path.endsWith("/") &&
				!path.includes("\0"),
		),
	keys: z
		.array(
			z.strictObject({
				kid: identifier,
				jwk: publicJwk,
			}),
		)
		.min(1),
});

// The child alone changes cwd. Relative I/O stays anchored to that directory
// after chdir, and the parent enforces a deadline even for stalled filesystem I/O.
const readProgram = `
const fs = require("node:fs");
const [directory, leaf, maximum] = process.argv.slice(1);
const limit = Number(maximum);
try {
	if (fs.realpathSync(directory) !== directory) throw Error();
	process.chdir(directory);
	if (process.cwd() !== directory) throw Error();
	const flags = fs.constants;
	const fd = fs.openSync(leaf, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit)) throw Error();
		const bytes = Buffer.alloc(limit + 1);
		let count = 0;
		while (count < bytes.length) {
			const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
			if (read === 0) break;
			count += read;
		}
		const after = fs.fstatSync(fd, { bigint: true });
		if (count > limit || BigInt(count) !== before.size ||
			after.size !== before.size || after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs) throw Error();
		process.stdout.write(bytes.subarray(0, count));
	} finally {
		fs.closeSync(fd);
	}
} catch {
	process.exitCode = 1;
}
`;

async function readReceiptFile(directory: string, sourceReference: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), readDeadlineMs);
	});
	try {
		const read = readProcess(
			process.execPath,
			[
				"--eval",
				readProgram,
				"--",
				directory,
				`${sourceReference}.jws`,
				String(maxBytes),
			],
			{
				encoding: "buffer",
				env: {},
				maxBuffer: maxBytes + 1,
				timeout: readDeadlineMs,
				killSignal: "SIGKILL",
			},
		).then(({ stdout }) => stdout);
		return await Promise.race([read, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

function canonicalBytes(encoded: string): Buffer {
	if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("Invalid base64url");
	const bytes = Buffer.from(encoded, "base64url");
	if (bytes.toString("base64url") !== encoded)
		throw new Error("Invalid base64url");
	return bytes;
}

function strictJson(bytes: Uint8Array): Record<string, unknown> {
	// Preserve a BOM so the JSON parser rejects it.
	const text = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true,
	}).decode(bytes);
	const value = parseSessionInstanceJsonV1(text);
	// Zod skips __proto__ even in strict objects. It is an unknown wire key here.
	if (!receiptObject(value)) throw new Error("Invalid receipt JSON object");
	return value;
}

export function createConnectionHistoricalRevocationV1(
	input: unknown,
): ConnectionHistoricalRevocationDeploymentV1 | undefined {
	const parsed = configuration.safeParse(input);
	if (!parsed.success) return undefined;
	const {
		directory,
		keys,
		approvalRevision,
		publisherId,
		sourceEnvironment,
		audience,
	} = parsed.data;
	const scope = Object.freeze({ publisherId, sourceEnvironment, audience });
	const approved = new Map(keys.map(({ kid, jwk }) => [kid, jwk]));
	try {
		if (
			approved.size !== keys.length ||
			new Set(keys.map(({ jwk }) => jwk.x)).size !== keys.length ||
			keys.some(({ jwk }) => canonicalBytes(jwk.x).length !== 32)
		)
			return undefined;
	} catch {
		return undefined;
	}
	return {
		scope,
		async read({ sourceReference, target }) {
			if (
				!ConnectionHistoricalRevocationReferenceV1Schema.safeParse(
					sourceReference,
				).success
			)
				return null;
			try {
				const stdout = await readReceiptFile(directory, sourceReference);
				if (!stdout) return null;
				if (stdout.some((byte) => byte > 127)) return null;
				const compact = stdout.toString("ascii");
				const [protectedHeader, payload, signature, ...rest] =
					compact.split(".");
				if (!protectedHeader || !payload || !signature || rest.length)
					return null;
				const { kid } = header.parse(
					strictJson(canonicalBytes(protectedHeader)),
				);
				canonicalBytes(payload);
				if (canonicalBytes(signature).length !== 64) return null;
				const jwk = approved.get(kid);
				if (!jwk) return null;
				const key = await importJWK(jwk, "Ed25519");
				const verified = await compactVerify(compact, key, {
					algorithms: ["Ed25519"],
				});

				const facts = strictJson(verified.payload);
				const provenance = {
					kid,
					approvalRevision,
					keyThumbprint: createHash("sha256")
						.update(canonicalBytes(jwk.x))
						.digest("hex"),
					jwsDigest: createHash("sha256").update(stdout).digest("hex"),
				};
				if (Object.keys(provenance).some((name) => Object.hasOwn(facts, name)))
					return null;
				const receipt = parseConnectionHistoricalRevocationReceiptV1(
					{ ...facts, ...provenance },
					sourceReference,
					target,
				);
				return receipt?.publisherId === publisherId &&
					receipt.sourceEnvironment === sourceEnvironment &&
					receipt.audience === audience
					? receipt
					: null;
			} catch {
				return null;
			}
		},
	};
}
