import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { pathToFileURL } from "node:url";

export const sides = ["a", "b"] as const;
export type Side = (typeof sides)[number];
export const hostFor = (side: Side) =>
	`aa4438-mock-${side}-ext4425.agent-infra.agoralab.co`;
export const instanceId = "aa4438-mock-20261127";
export const port = 8080;
export const manifestPath = "/.well-known/agent-infra-adapter";
export const authorizationsPath = "/v1/model-authorizations";

type Authorization = {
	subjectId: string;
	ref: string;
	displayName: string;
	version: string;
};
type Receipt = {
	time: string;
	side: Side;
	query: "manifest" | "model-authorization";
	outcome: "accepted" | "denied" | "invalid";
	receiptId: string;
	authorizationVersion?: string;
};

function exactKeys(
	value: unknown,
	keys: string[],
): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

function cleanText(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= limit &&
		!/\p{Cc}/u.test(value) &&
		value.isWellFormed()
	);
}

export function readMaterial(side: Side, value: unknown) {
	const invalid = () => new Error("RECEIVER_MATERIAL_INVALID");
	if (
		!exactKeys(value, ["side", "credential", "subjects"]) ||
		value.side !== side ||
		typeof value.credential !== "string" ||
		!/^[\x21-\x7e]{16,8192}$/u.test(value.credential) ||
		!Array.isArray(value.subjects) ||
		value.subjects.length < 1 ||
		value.subjects.length > 32
	) {
		throw invalid();
	}
	const { credential } = value;
	const subjects = new Map<string, Authorization>();
	for (const entry of value.subjects as unknown[]) {
		if (
			!exactKeys(entry, ["subjectId", "ref", "displayName", "version"]) ||
			!cleanText(entry.subjectId, 256) ||
			!cleanText(entry.ref, 256) ||
			!cleanText(entry.displayName, 128) ||
			!cleanText(entry.version, 256) ||
			Object.values(entry).some((field) =>
				String(field).includes(credential),
			) ||
			subjects.has(entry.subjectId)
		) {
			throw invalid();
		}
		subjects.set(entry.subjectId, {
			subjectId: entry.subjectId,
			ref: entry.ref,
			displayName: entry.displayName,
			version: entry.version,
		});
	}
	return { credential, subjects };
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const maxBodyBytes = 4096;
const tooLarge = Symbol("body too large");

async function readBody(request: IncomingMessage): Promise<unknown> {
	if (
		!/^application\/json(?:\s*;|$)/iu.test(
			request.headers["content-type"] ?? "",
		)
	) {
		return undefined;
	}
	let bytes = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		bytes += chunk.length;
		if (bytes > maxBodyBytes) {
			request.resume();
			return tooLarge;
		}
		chunks.push(chunk);
	}
	return JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
	);
}

export function createReceiver(
	side: Side,
	material: unknown,
	log: (receipt: Receipt) => void = (receipt) => {
		console.log(JSON.stringify(receipt));
	},
) {
	const { credential, subjects } = readMaterial(side, material);
	const expected = digest(`Bearer ${credential}`);
	return createServer(
		{ requestTimeout: 10_000, headersTimeout: 5000 },
		async (request, response) => {
			response.setHeader("cache-control", "no-store");
			if (request.method === "GET" && request.url === "/readyz") {
				response.writeHead(204).end();
				return;
			}
			const manifest = request.method === "GET" && request.url === manifestPath;
			const authorizations =
				request.method === "POST" && request.url === authorizationsPath;
			if (
				request.headers.host !== hostFor(side) ||
				!(manifest || authorizations)
			) {
				response.writeHead(404).end();
				return;
			}
			const receipt: Receipt = {
				time: new Date().toISOString(),
				side,
				query: manifest ? "manifest" : "model-authorization",
				outcome: "denied",
				receiptId: randomUUID(),
			};
			const send = (status: number, body?: object) => {
				log(receipt);
				response.setHeader("x-agent-infra-receipt-id", receipt.receiptId);
				if (body) response.setHeader("content-type", "application/json");
				response.writeHead(status).end(body ? JSON.stringify(body) : undefined);
			};
			if (
				!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))
			) {
				send(403);
				return;
			}
			if (manifest) {
				receipt.outcome = "accepted";
				send(200, {
					schemaVersion: 1,
					instanceId,
					capabilities: ["model-authorization"],
				});
				return;
			}
			const body = await readBody(request).catch(() => undefined);
			if (
				!exactKeys(body, ["schemaVersion", "subjectId"]) ||
				body.schemaVersion !== 1 ||
				!cleanText(body.subjectId, 256)
			) {
				receipt.outcome = "invalid";
				send(body === tooLarge ? 413 : 400);
				return;
			}
			const approved = subjects.get(body.subjectId);
			if (!approved) {
				send(403);
				return;
			}
			const { subjectId, ref, displayName, version } = approved;
			receipt.outcome = "accepted";
			receipt.authorizationVersion = version;
			send(200, {
				schemaVersion: 1,
				instanceId,
				subjectId,
				items: [{ ref, displayName }],
			});
		},
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const side = process.argv[2];
		if (side !== "a" && side !== "b") throw new Error("RECEIVER_SIDE_INVALID");
		const material: unknown = JSON.parse(
			readFileSync("/var/run/receiver/material.json", "utf8"),
		);
		createReceiver(side, material).listen(port, "0.0.0.0");
	} catch {
		console.error("RECEIVER_STARTUP_FAILED");
		process.exitCode = 1;
	}
}
