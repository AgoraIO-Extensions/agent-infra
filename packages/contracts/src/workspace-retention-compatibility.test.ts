import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([
	[1, "/api/v1/agents/{agentId}/conversations"],
	[2, "/api/v2/me/conversations/recent"],
])(
	"accepts the optional workspace retention projection in v%s only",
	{ timeout: 30_000 },
	async (version, path) => {
		const current = JSON.parse(
			await readFile(
				new URL(
					`../artifacts/openapi/pilot-browser.v${version}.openapi.json`,
					import.meta.url,
				),
				"utf8",
			),
		);
		const before = structuredClone(current);
		const operation = before.paths[path].get;
		operation.parameters = operation.parameters.filter(
			(parameter: { name: string }) =>
				parameter.name !== "x-platform-workspace-retention",
		);
		const list =
			operation.responses["200"].content["application/json"].schema.properties
				.items;
		if (version === 1)
			list.items = { $ref: "#/components/schemas/ConversationProjectionV1" };
		else delete list.items.properties.workspaceRetentionStatus;
		const directory = await mkdtemp(
			join(tmpdir(), "workspace-retention-contract-"),
		);
		const compare = async (from: unknown, to: unknown) => {
			const previous = join(directory, "before.json");
			const next = join(directory, "after.json");
			await writeFile(previous, JSON.stringify(from));
			await writeFile(next, JSON.stringify(to));
			return spawnSync(process.execPath, [
				fileURLToPath(new URL("./compatibility.mjs", import.meta.url)),
				"--previous",
				previous,
				"--current",
				next,
			]).status;
		};
		try {
			expect(await compare(before, current)).toBe(0);
			expect(await compare(current, before)).toBe(1);
			const changed = structuredClone(current);
			const get = changed.paths[path].get;
			get.responses["200"].content[
				"application/json"
			].schema.properties.items.items.required.push("workspaceRetentionStatus");
			expect(await compare(before, changed)).toBe(1);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
