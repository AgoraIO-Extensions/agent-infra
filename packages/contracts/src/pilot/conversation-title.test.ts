import { describe, expect, it } from "vitest";
import { ConversationTitleV1Schema } from "./browser.ts";

describe("Web conversation title contract", () => {
	it("accepts 60 Unicode characters and rejects longer or empty titles", () => {
		const title = "𠮷".repeat(60);
		expect(
			ConversationTitleV1Schema.parse({ schemaVersion: 1, title }),
		).toEqual({
			schemaVersion: 1,
			title,
		});
		for (const invalid of [title + "一", "   ", "标题\0", "\ud800"]) {
			expect(
				ConversationTitleV1Schema.safeParse({
					schemaVersion: 1,
					title: invalid,
				}).success,
			).toBe(false);
		}
	});
});
