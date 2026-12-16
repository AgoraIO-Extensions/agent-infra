import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readSdkSessionWriteApprovalsV1 } from "./sdk-session-write-approvals.js";

it("requires the immutable approval mount when the deployment declares its digest", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sdk-session-approvals-"));
	try {
		const file = join(dir, "sdk-session-write-approvals.json");
		const bytes = Buffer.from(
			JSON.stringify({ schemaVersion: 1, approvals: [] }),
		);
		const digest = createHash("sha256").update(bytes).digest("hex");
		await expect(readSdkSessionWriteApprovalsV1(file)).resolves.toBeUndefined();
		await expect(readSdkSessionWriteApprovalsV1(file, digest)).rejects.toThrow(
			"SDK_SESSION_WRITE_APPROVALS_INVALID",
		);
		await writeFile(file, bytes);
		await expect(
			readSdkSessionWriteApprovalsV1(file, "0".repeat(64)),
		).rejects.toThrow("SDK_SESSION_WRITE_APPROVALS_INVALID");
		await expect(readSdkSessionWriteApprovalsV1(file)).rejects.toThrow(
			"SDK_SESSION_WRITE_APPROVALS_INVALID",
		);
		await expect(readSdkSessionWriteApprovalsV1(file, digest)).resolves.toEqual(
			[],
		);
		for (const malformed of [
			"{ synthetic-invalid-secret",
			"null",
			'{"schemaVersion":1,"approvals":[null]}',
		]) {
			await writeFile(file, malformed);
			const sha = createHash("sha256").update(malformed).digest("hex");
			await expect(
				readSdkSessionWriteApprovalsV1(file, sha, "compatibility"),
			).rejects.toMatchObject({
				message: "SDK_SESSION_WRITE_APPROVALS_INVALID",
			});
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
