import assert from "node:assert/strict";
import test from "node:test";
import {
	decodeProductionHistoricalReceiptInput,
	readProductionHistoricalReceiptInput,
} from "../deploy/ack/production-historical-receipt-input.ts";

const name = "chr-00000000-0000-4000-8000-000000000001.jws";
const files = { [name]: "e30.e30.YQ" };
const json = JSON.stringify({ schemaVersion: 1, files });
const encoded = (value) => Buffer.from(value).toString("base64");

test("decodes a V1 envelope and preserves its original file contents", () => {
	assert.deepEqual(
		decodeProductionHistoricalReceiptInput(encoded(json)),
		files,
	);
	assert.deepEqual(
		decodeProductionHistoricalReceiptInput(
			encoded(json.padEnd(256 * 1024, " ")),
		),
		files,
	);
});

test("accepts every JSON whitespace byte between envelope tokens", () => {
	for (const whitespace of [" ", "\t", "\n", "\r", " \t\n\r"]) {
		const text = `{"schemaVersion":1${whitespace},"files":${JSON.stringify(files)}}`;
		assert.deepEqual(
			decodeProductionHistoricalReceiptInput(encoded(text)),
			files,
		);
	}
});

test("reads only the fixed material field with a bounded command response", () => {
	const calls = [];
	const observed = readProductionHistoricalReceiptInput((args, limit) => {
		calls.push([args, limit]);
		return encoded(json);
	});
	assert.deepEqual(observed.files, files);
	assert.match(observed.inputDigest, /^[a-f0-9]{64}$/u);
	assert.deepEqual(calls, [
		[
			[
				"-n",
				"agent-infra-deployer",
				"get",
				"secret",
				"production-deployer",
				"-o",
				"jsonpath={.data.connection-historical-revocation-receipt-bundle-v1}",
			],
			349528,
		],
	]);
});

test("rejects missing data and redacts an unavailable source", () => {
	assert.throws(() => readProductionHistoricalReceiptInput(() => ""), {
		message: "DEPLOY_HISTORICAL_RECEIPT_INPUT_MISSING",
	});
	assert.throws(
		() =>
			readProductionHistoricalReceiptInput(() => {
				throw new Error("synthetic protected command output");
			}),
		{ message: "DEPLOY_HISTORICAL_RECEIPT_INPUT_UNAVAILABLE" },
	);
});

test("rejects malformed, oversized or ambiguous envelopes with a fixed error", () => {
	for (const invalid of [
		"",
		"*",
		`${encoded(json)}\n`,
		encoded(json).replace(/=+$/u, ""),
		encoded(json.padEnd(256 * 1024 + 1, " ")),
		encoded(Buffer.from([0xff])),
		encoded(`\uFEFF${json}`),
		encoded('{"schemaVersion":1,"files":{"key":"synthetic material"}'),
		encoded('{"schemaVersion":1,"files":[]}'),
		encoded('{"schemaVersion":1,"files":{"key":42}}'),
		encoded(JSON.stringify({ schemaVersion: 2, files })),
		encoded(JSON.stringify({ schemaVersion: 1, files, namespace: "other" })),
		encoded(JSON.stringify({ schemaVersion: 1, files, approved: true })),
		encoded('{"schemaVersion":1,"schemaVersion":1,"files":{}}'),
		encoded('{"schemaVersion":1,"files":{"same":"one","s\\u0061me":"two"}}'),
	]) {
		assert.throws(() => decodeProductionHistoricalReceiptInput(invalid), {
			message: "DEPLOY_HISTORICAL_RECEIPT_INPUT_INVALID",
		});
	}
});
