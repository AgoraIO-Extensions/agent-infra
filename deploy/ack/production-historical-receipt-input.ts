import { createHash } from "node:crypto";
import { parseDocument } from "yaml";

const maxEnvelopeBytes = 256 * 1024;
const maxEncodedBytes = 4 * Math.ceil(maxEnvelopeBytes / 3);
const field = "connection-historical-revocation-receipt-bundle-v1";

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function decodeProductionHistoricalReceiptInput(
	encoded: string,
): Record<string, string> {
	try {
		if (encoded.length === 0 || encoded.length > maxEncodedBytes)
			throw new Error();
		const bytes = Buffer.from(encoded, "base64");
		if (bytes.length > maxEnvelopeBytes || bytes.toString("base64") !== encoded)
			throw new Error();

		const text = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(bytes);
		const envelope: unknown = JSON.parse(text);
		if (
			!isObject(envelope) ||
			Object.keys(envelope).length !== 2 ||
			!Object.hasOwn(envelope, "schemaVersion") ||
			envelope.schemaVersion !== 1 ||
			!Object.hasOwn(envelope, "files") ||
			!isObject(envelope.files)
		)
			throw new Error();

		// JSON.parse enforces JSON syntax; the second pass rejects duplicate
		// keys, including aliases written using escapes.
		if (parseDocument(text, { schema: "json", uniqueKeys: true }).errors.length)
			throw new Error();
		return Object.fromEntries(
			Object.entries(envelope.files).map(([name, value]) => {
				if (typeof value !== "string") throw new Error();
				return [name, value] as const;
			}),
		);
	} catch {
		throw new Error("DEPLOY_HISTORICAL_RECEIPT_INPUT_INVALID");
	}
}

export function readProductionHistoricalReceiptInput(
	kubectl: (args: string[], maxBuffer: number) => string,
) {
	let encoded: string;
	try {
		encoded = kubectl(
			[
				"-n",
				"agent-infra-deployer",
				"get",
				"secret",
				"production-deployer",
				"-o",
				`jsonpath={.data.${field}}`,
			],
			maxEncodedBytes,
		);
	} catch {
		throw new Error("DEPLOY_HISTORICAL_RECEIPT_INPUT_UNAVAILABLE");
	}
	if (!encoded) throw new Error("DEPLOY_HISTORICAL_RECEIPT_INPUT_MISSING");
	return {
		files: decodeProductionHistoricalReceiptInput(encoded),
		inputDigest: createHash("sha256").update(encoded, "ascii").digest("hex"),
	};
}
