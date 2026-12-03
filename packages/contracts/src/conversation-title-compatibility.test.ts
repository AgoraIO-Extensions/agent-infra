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
	"allows only the Web title and optional history additions in v%s",
	{
		timeout: 30_000,
	},
	async (version, list) => {
		const current = JSON.parse(
			await readFile(
				new URL(
					`../artifacts/openapi/pilot-browser.v${version}.openapi.json`,
					import.meta.url,
				),
				"utf8",
			),
		);
		const title = "/api/v1/conversations/{conversationId}/title";
		const before = structuredClone(current);
		delete before.paths[title];
		if (version === 1) {
			const schemas = before.components.schemas;
			schemas.MessageCommandRequestV1 =
				schemas.MessageCommandRequestV1.anyOf[0];
			schemas.ScopedPlatformAuditActionV1.enum =
				schemas.ScopedPlatformAuditActionV1.enum.filter(
					(action: string) => action !== "conversation.title.renamed",
				);
		}
		before.paths[list].get.parameters = before.paths[
			list
		].get.parameters.filter(
			(parameter: { name: string }) => parameter.name !== "includeReadOnly",
		);
		const changed = structuredClone(current);
		changed.paths[list].get.parameters.find(
			(parameter: { name: string }) => parameter.name === "includeReadOnly",
		).required = true;
		const directory = await mkdtemp(
			join(tmpdir(), "conversation-title-contract-"),
		);
		const compare = async (previous: unknown, next: unknown) => {
			const first = join(directory, "before.json");
			const second = join(directory, "after.json");
			await writeFile(first, JSON.stringify(previous));
			await writeFile(second, JSON.stringify(next));
			return spawnSync(process.execPath, [
				fileURLToPath(new URL("./compatibility.mjs", import.meta.url)),
				"--previous",
				first,
				"--current",
				second,
			]).status;
		};
		try {
			expect(await compare(before, current)).toBe(0);
			expect(await compare(current, before)).toBe(1);
			expect(await compare(before, changed)).toBe(1);
			if (version === 1) {
				const withoutSession = structuredClone(current);
				delete withoutSession.paths[title].put.security;
				expect(await compare(before, withoutSession)).toBe(1);
				const withoutIdempotency = structuredClone(current);
				withoutIdempotency.paths[title].put.parameters.pop();
				expect(await compare(before, withoutIdempotency)).toBe(1);
				const optionalAttachments = structuredClone(current);
				optionalAttachments.components.schemas.MessageCommandRequestV1.anyOf[1].required =
					["schemaVersion", "text"];
				expect(await compare(before, optionalAttachments)).toBe(1);
				const movedAction = structuredClone(current);
				const auditActions =
					movedAction.components.schemas.ScopedPlatformAuditActionV1.enum;
				const renameAction = "conversation.title.renamed";
				auditActions.splice(auditActions.indexOf(renameAction), 1);
				expect(await compare(current, movedAction)).toBe(1);
				auditActions.push(renameAction);
				expect(await compare(current, movedAction)).toBe(1);
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
