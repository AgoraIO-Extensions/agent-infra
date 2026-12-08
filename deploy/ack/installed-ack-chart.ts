import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MaintenanceError } from "./isolated-maintenance-target.ts";

const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// Use stored template/file bytes and typed defaults. The original release may contain an overlay.
export function restoreInstalledChart(chart: unknown, directory: string, invalidCode: string) {
	const invalid = () => new MaintenanceError(invalidCode);
	const decode = (data: unknown) => {
		if (typeof data !== "string") throw invalid();
		const bytes = Buffer.from(data, "base64");
		if (bytes.toString("base64") !== data) throw invalid();
		return bytes;
	};
	if (!object(chart) || !object(chart.metadata) ||
		chart.metadata.name !== "agent-infra-ack" || chart.metadata.apiVersion !== "v2" ||
		typeof chart.metadata.version !== "string" || !chart.metadata.version ||
		(chart.metadata.dependencies !== undefined && (!Array.isArray(chart.metadata.dependencies) || chart.metadata.dependencies.length > 0)) ||
		chart.dependencies !== undefined || chart.lock != null ||
		!object(chart.values) || !Array.isArray(chart.templates) || !chart.templates.length || !Array.isArray(chart.files))
		throw invalid();

	const schema = decode(chart.schema);
	try {
		if (!object(JSON.parse(schema.toString("utf8")))) throw invalid();
	} catch {
		throw invalid();
	}
	const files = new Map<string, string | Buffer>([
		["Chart.yaml", JSON.stringify(chart.metadata)],
		["values.yaml", JSON.stringify(chart.values)],
		["values.schema.json", schema],
	]);
	const names = new Set<string>();
	for (const [entries, pattern] of [
		[chart.templates, /^templates\/(?:tests\/)?[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u],
		[chart.files, /^files\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u],
	] as const) {
		for (const entry of entries) {
			if (!object(entry) || typeof entry.name !== "string" || !pattern.test(entry.name) || names.has(entry.name.toLowerCase()))
				throw invalid();
			names.add(entry.name.toLowerCase());
			files.set(entry.name, decode(entry.data));
		}
	}
	mkdirSync(directory, { mode: 0o700 });
	for (const [name, bytes] of files) {
		const path = join(directory, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
	}
}
