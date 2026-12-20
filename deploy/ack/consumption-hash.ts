import { createHash } from "node:crypto";

// JSON's normal toJSON handling preserves Date values. Array order is evidence.
export function planHash(value: unknown) {
	const bytes = JSON.stringify(value, (_key, entry: unknown) => {
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			return Object.fromEntries(Object.entries(entry).sort(([left], [right]) =>
				left < right ? -1 : left > right ? 1 : 0));
		}
		return entry;
	});
	return createHash("sha256").update(bytes).digest("hex");
}
