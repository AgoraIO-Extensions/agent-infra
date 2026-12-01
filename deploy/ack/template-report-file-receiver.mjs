import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createFileBridgeFixture } from "../../tests/support/runtime-file-bridge-probe.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");

/** Only the hash of the newly signed test Turn is registered. */
export function createTemplateReportFileReceiver({
	scope,
	token,
	readGrantHash,
	persist,
}) {
	assert(
		/^[a-f0-9-]{36}$/.test(scope.owner) &&
			scope.issuer === `sdk-report-${scope.owner}`,
	);
	assert(
		scope.executionId &&
			scope.agentId &&
			scope.conversationId &&
			/^report-[a-f0-9-]{36}$/.test(scope.marker),
	);
	const bytes = Buffer.from(scope.marker);
	const fixture = createFileBridgeFixture({
		hostHeader: () => scope.hostHeader,
		trapOrigin: "http://127.0.0.1:1",
	});
	const active = fixture.begin({
		token,
		mode: "ok",
		conversationId: scope.conversationId,
		workspaceReference: "report.txt",
		input: {
			bytes,
			descriptor: {
				name: "report.txt",
				mediaType: "text/plain",
				sizeBytes: bytes.length,
				sha256: hash(bytes),
			},
		},
	});
	Object.defineProperty(active, "grantSha256", {
		get() {
			try {
				const value = readGrantHash();
				return /^[a-f0-9]{64}$/.test(value) ? value : "unarmed";
			} catch {
				return "unarmed";
			}
		},
	});
	let writes = Promise.resolve();
	fixture.server.prependListener("request", (request, response) => {
		response.once("finish", () => {
			const result = fixture.scenario.result;
			if (!result?.uploadedSha256 || !fixture.counts.complete) return;
			const data = {
				executionId: scope.executionId,
				fileId: result.fileId,
				sha256: result.uploadedSha256,
				...fixture.snapshot(),
			};
			writes = writes.then(() => persist(data));
			writes.catch(() => fixture.server.close());
		});
	});
	return { server: fixture.server, flushed: () => writes };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const scope = JSON.parse(await readFile("/report/scope.json", "utf8"));
	const receiver = createTemplateReportFileReceiver({
		scope,
		token: (await readFile("/report/file-token", "utf8")).trim(),
		readGrantHash: () => readFileSync("/result/grant.sha256", "utf8"),
		persist: async (value) => {
			await writeFile("/result/receipt.tmp", JSON.stringify(value), {
				mode: 0o600,
			});
			await rename("/result/receipt.tmp", "/result/receipt.json");
		},
	});
	receiver.server.listen(3000, "0.0.0.0");
}
