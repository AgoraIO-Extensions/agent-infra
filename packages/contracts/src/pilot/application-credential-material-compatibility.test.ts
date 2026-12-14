import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const materialPath =
	"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}/receive";
const lookupPath =
	"/api/v2/applications/{applicationId}/credential-material-deliveries/lookup";
const applicationsPath = "/api/v2/applications";
type PilotDocument = {
	paths: Record<string, { post: { security: unknown[] } }>;
};

function clearAuthentication(document: PilotDocument, path: string) {
	const endpoint = document.paths[path];
	if (!endpoint) throw new Error(`Missing published operation: ${path}`);
	endpoint.post.security = [];
}

const cases = [
	{
		case: "removing authentication from the credential material endpoint",
		failure: "changed OpenAPI contract",
		mutate: (document: PilotDocument) => {
			clearAuthentication(document, materialPath);
		},
	},
	{
		case: "removing the credential material endpoint",
		failure: "removed published application material endpoint",
		mutate: (document: PilotDocument) => {
			delete document.paths[materialPath];
		},
	},
	{
		case: "removing authentication from the material intent lookup",
		failure: "changed OpenAPI contract",
		mutate: (document: PilotDocument) =>
			clearAuthentication(document, lookupPath),
	},
	{
		case: "removing the published material intent lookup",
		failure: "removed published application material endpoint",
		mutate: (document: PilotDocument) => {
			delete document.paths[lookupPath];
		},
	},
	{
		case: "removing authentication from application creation",
		failure: "changed OpenAPI contract",
		mutate: (document: PilotDocument) => {
			clearAuthentication(document, applicationsPath);
		},
	},
];

it.each(cases)(
	"rejects $case in the published Pilot contract",
	async ({ failure, mutate }) => {
		const document: PilotDocument = JSON.parse(
			await readFile(
				new URL(
					"../../artifacts/openapi/pilot-browser.v2.openapi.json",
					import.meta.url,
				),
				"utf8",
			),
		);
		const dir = await mkdtemp(join(tmpdir(), "material-compat-"));
		try {
			const before = join(dir, "before.json");
			const after = join(dir, "after.json");
			const changed = structuredClone(document);
			mutate(changed);
			await Promise.all([
				writeFile(before, JSON.stringify(document)),
				writeFile(after, JSON.stringify(changed)),
			]);
			const result = spawnSync(
				process.execPath,
				[
					fileURLToPath(new URL("../compatibility.mjs", import.meta.url)),
					"--previous",
					before,
					"--current",
					after,
				],
				{ encoding: "utf8", timeout: 10_000 },
			);
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Contract compatibility check failed:");
			expect(result.stderr).toContain(`fixture: ${failure}`);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	// Each CLI compares the full published contract. Leave time to clean up
	// the fixture after the bounded child process exits.
	12_000,
);
