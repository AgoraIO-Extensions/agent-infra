import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	browserFormSubmissions,
	creationReceipt,
	verifiedFormPostBody,
} from "./browser-form-submission.ts";

describe("HTTP resource creation receipt", () => {
	it("accepts only a creation response with a strong validator for the same origin", () => {
		const origin = "https://example.test/submit";
		expect(
			creationReceipt(origin, 201, "/original/123", '"immutable"'),
		).toEqual({
			location: "https://example.test/original/123",
			etag: '"immutable"',
		});
		for (const [status, location, etag] of [
			[200, "/123", '"immutable"'],
			[201, "https://other.test/original", '"immutable"'],
			[201, "/123", 'W/"weak"'],
			[201, "/123", undefined],
		] as const)
			expect(creationReceipt(origin, status, location, etag)).toBeUndefined();
	});
	it("keeps browser requests read only until a live form authorizes one submit", async () => {
		const forms = browserFormSubmissions();
		await expect(
			forms.consume({ method: () => "POST" } as never),
		).resolves.toBeUndefined();
	});
});

it("matches the submitted multipart filename and binary bytes with their File Grant", async () => {
	const bytes = new Uint8Array([1, 0, 239, 100, 13, 10]);
	const descriptor = {
		name: "附件.bin",
		mediaType: "application/octet-stream",
		sizeBytes: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
	const form = new FormData();
	form.append("summary", "quarterly");
	const manifest = new File(["report"], "manifest.txt", { type: "text/plain" });
	const manifestGrant = {
		field: "manifest",
		descriptor: {
			name: manifest.name,
			mediaType: manifest.type,
			sizeBytes: manifest.size,
			sha256: createHash("sha256").update("report").digest("hex"),
		},
		revalidate() {},
	};
	form.append(manifestGrant.field, manifest);
	form.append(
		"sample",
		new File([bytes], descriptor.name, { type: descriptor.mediaType }),
	);
	const wire = new Response(form);
	const entity = Buffer.from(await wire.arrayBuffer());
	const type = wire.headers.get("content-type") ?? "";
	await expect(
		verifiedFormPostBody(type, entity, [
			{ field: "sample", descriptor, revalidate() {} },
			manifestGrant,
		]),
	).resolves.toEqual(entity);
	for (const expected of [
		{ ...descriptor, name: "another.bin" },
		{ ...descriptor, sha256: "a".repeat(64) },
	]) {
		await expect(
			verifiedFormPostBody(type, entity, [
				{ field: "sample", descriptor: expected, revalidate() {} },
				manifestGrant,
			]),
		).rejects.toThrow("BROWSER_UPLOAD_FILE_UNAUTHORIZED");
	}
});
