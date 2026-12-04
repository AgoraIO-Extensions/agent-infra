import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { restoreWorkspaceCheckpointV1 } from "./workspace-checkpoint-init.js";

const workspace =
	"pi-paseo-workspaces/00000000-0000-4000-8000-000000000001/workspace";
const sha256 = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

async function archive(
	root: string,
	manifest: object,
	files: Record<string, string>,
) {
	await mkdir(root);
	await writeFile(
		join(root, "manifest.json"),
		JSON.stringify({ schemaVersion: 1, ...manifest }),
	);
	for (const [name, contents] of Object.entries(files)) {
		const target = join(root, "files", name);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, contents);
	}
	return execFileSync("tar", [
		"--format=ustar",
		"-czf",
		"-",
		"-C",
		root,
		"manifest.json",
		"files",
	]);
}

it("restores the confirmed full and delta chain before publishing evidence for this Pod", async () => {
	const root = await mkdtemp(join(tmpdir(), "workspace-checkpoint-init-"));
	try {
		const full = await archive(
			join(root, "full"),
			{
				kind: "full",
				sequence: 2,
				baseSequence: 0,
				deletePaths: [],
			},
			{ [`${workspace}/new.txt`]: "stale", [`${workspace}/old.txt`]: "old" },
		);
		const delta = await archive(
			join(root, "delta"),
			{
				kind: "delta",
				sequence: 4,
				baseSequence: 2,
				deletePaths: [`${workspace}/old.txt`],
			},
			{ [`${workspace}/new.txt`]: "restored" },
		);
		const parts = [full.subarray(0, 16), full.subarray(16), delta] as const;
		const descriptors = parts.map((bytes) => ({
			sizeBytes: bytes.length,
			sha256: sha256(bytes),
		}));
		const chain = [
			{
				sequence: 2,
				kind: "full",
				workspaceBytes: 8,
				parts: descriptors.slice(0, 2),
			},
			{
				sequence: 4,
				kind: "delta",
				workspaceBytes: 8,
				parts: descriptors.slice(2),
			},
		];
		const chainSha256 = sha256(
			Buffer.from(
				JSON.stringify([
					4,
					[
						[
							2,
							"full",
							8,
							[
								[parts[0].length, sha256(parts[0])],
								[parts[1].length, sha256(parts[1])],
							],
						],
						[4, "delta", 8, [[delta.length, sha256(delta)]]],
					],
				]),
			),
		);
		const seen: string[] = [];
		const result = await restoreWorkspaceCheckpointV1({
			workspacePath: join(root, "workspace"),
			podUid: "pod-a",
			source: {
				origin: "https://platform.test",
				sessionId: "session-1",
				token: "test-file-exchange-token",
				operationId: "00000000-0000-4000-8000-000000000002",
				sequence: 4,
				chainSha256,
			},
			fetch: async (value, options) => {
				const path = new URL(String(value)).pathname;
				const headers = new Headers(options?.headers);
				expect(headers.get("authorization")).toBe(
					"Bearer test-file-exchange-token",
				);
				expect(headers.get("x-platform-checkpoint-operation")).toBe(
					"00000000-0000-4000-8000-000000000002",
				);
				seen.push(path);
				const part = path.match(/\/parts\/(\d+)$/);
				return part
					? new Response(parts[Number(part[1])])
					: Response.json({ sequence: 4, chain });
			},
		});
		expect(seen).toEqual([
			"/internal/v1/files/conversations/session-1/checkpoints/restore",
			"/internal/v1/files/conversations/session-1/checkpoints/restore/parts/0",
			"/internal/v1/files/conversations/session-1/checkpoints/restore/parts/1",
			"/internal/v1/files/conversations/session-1/checkpoints/restore/parts/2",
		]);
		expect(
			await readFile(join(root, "workspace", workspace, "new.txt"), "utf8"),
		).toBe("restored");
		await expect(
			readFile(join(root, "workspace", workspace, "old.txt")),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(result).toEqual({
			schemaVersion: 1,
			podUid: "pod-a",
			sequence: 4,
			chainSha256,
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it.each([
	{ failure: "missing", code: "WORKSPACE_CHECKPOINT_UNAVAILABLE" },
	{ failure: "digest", code: "WORKSPACE_CHECKPOINT_DIGEST_MISMATCH" },
])(
	"publishes no tree or receipt when a checkpoint part has a $failure failure",
	async ({ failure, code }) => {
		const root = await mkdtemp(join(tmpdir(), "workspace-checkpoint-init-"));
		try {
			const bytes = await archive(
				join(root, "full"),
				{
					kind: "full",
					sequence: 2,
					baseSequence: 0,
					deletePaths: [],
				},
				{ [`${workspace}/private.txt`]: "synthetic file" },
			);
			const sha = "a".repeat(64);
			const metadata = {
				sequence: 2,
				chain: [
					{
						sequence: 2,
						kind: "full",
						workspaceBytes: 14,
						parts: [{ sizeBytes: bytes.length, sha256: sha }],
					},
				],
			};
			await expect(
				restoreWorkspaceCheckpointV1({
					workspacePath: join(root, "workspace"),
					podUid: "pod-a",
					source: {
						origin: "https://platform.test",
						sessionId: "session-1",
						token: "test-token",
						operationId: "00000000-0000-4000-8000-000000000002",
						sequence: 2,
						chainSha256: sha256(
							Buffer.from(
								JSON.stringify([2, [[2, "full", 14, [[bytes.length, sha]]]]]),
							),
						),
					},
					fetch: async (url) =>
						new URL(String(url)).pathname.endsWith("/parts/0")
							? failure === "missing"
								? new Response(null, { status: 404 })
								: new Response(bytes)
							: Response.json(metadata),
				}),
			).rejects.toThrow(code);
			await expect(
				readFile(join(root, "workspace", workspace, "private.txt")),
			).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
