import { describe, expect, it } from "vitest";
import {
	browserFormSubmissions,
	creationReceipt,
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
	it("keeps browser requests read only until a live form authorizes one submit", () => {
		const forms = browserFormSubmissions();
		expect(forms.consume({ method: () => "POST" } as never)).toBe(false);
	});
});
