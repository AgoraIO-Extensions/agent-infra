import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalWorkspaceCheckpointChainV1,
	type WorkspaceCheckpointRestoreV1,
	type WorkspaceCheckpointUploadV1,
	WorkspaceCheckpointUploadV1Schema,
} from "@agent-infra/contracts/files";
import { describe, expect, it, vi } from "vitest";
import { restoreWorkspaceCheckpointV1 } from "../../platform-worker/src/workspace-checkpoint-init.js";
import { openRuntimeWorkspaceCheckpoint } from "./workspace-checkpoint.js";
import { collectWorkspaceCheckpoint } from "./workspace-checkpoint-archive.js";
import { WorkspaceCheckpointWriter } from "./workspace-checkpoint-write.js";

describe("Pi workspace checkpoint", () => {
	it("measures recoverable file bytes including native state and excluding caches", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "checkpoint-workspace-"));
		try {
			const session = "91d8e547-c710-427e-b6cd-9b6ce8c0c190";
			const work = `pi-paseo-workspaces/${session}/workspace`;
			const files: [string, string][] = [
				["runtime/host.json", "host"],
				["runtime/pi-driver/turns", "turn"],
				["runtime/paseo/home/memory.md", "memory"],
				["runtime/paseo/state/transcript", "session"],
				["runtime/paseo/config/settings.json", "{}"],
				[`${work}/notes.txt`, "notes"],
				[`${work}/attachments/report.txt`, "attachment"],
			];
			const workspaceFiles: [string, string][] = [
				...files,
				[`${work}/node_modules/vendor`, "cache"],
				[`${work}/.next/cache/bytes`, "cache"],
				["runtime/paseo/home/credentials.json", "credential"],
			];
			for (const [path, content] of workspaceFiles) {
				await mkdir(join(workspace, path, ".."), { recursive: true });
				await writeFile(join(workspace, path), content);
			}
			const snapshot = await collectWorkspaceCheckpoint(workspace);
			expect(snapshot.workspaceBytes).toBe(38);
			expect(
				[...snapshot.entries]
					.filter(([, entry]) => entry.type === "file")
					.map(([path]) => path)
					.sort(),
			).toEqual(files.map(([path]) => path).sort());
			await truncate(join(workspace, work, "notes.txt"), 10 * 1024 ** 3);
			expect(
				(await collectWorkspaceCheckpoint(workspace)).workspaceBytes,
			).toBeGreaterThan(10 * 1024 ** 3);
		} finally {
			await rm(workspace, { recursive: true });
		}
	});
});

it("recovers committed files, reuses the original write after a lost reply, and retries after oversize cleanup", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "checkpoint-round-"));
	const recovered = await mkdtemp(join(tmpdir(), "checkpoint-recovered-"));
	try {
		const session = "91d8e547-c710-427e-b6cd-9b6ce8c0c190";
		const file = `pi-paseo-workspaces/${session}/workspace/result.txt`;
		const origin = "https://platform.example.test";
		const source = `${origin}/internal/v1/files/conversations/${session}/checkpoints`;
		const token = "synthetic-current-sandbox";
		const writes = [
			"91d8e547-c710-427e-b6cd-9b6ce8c0c191",
			"91d8e547-c710-427e-b6cd-9b6ce8c0c192",
			"91d8e547-c710-427e-b6cd-9b6ce8c0c193",
		] as const;
		const restore = "91d8e547-c710-427e-b6cd-9b6ce8c0c194";
		const operations = new Map<
			string,
			{
				sequence: number;
				body: WorkspaceCheckpointUploadV1;
				bytes?: ArrayBuffer;
				outcome?: "saved" | "over_limit";
			}
		>();
		let saves = 0;
		let loseReply = true;
		let chain: WorkspaceCheckpointRestoreV1 = { sequence: 0, chain: [] };
		const api: typeof fetch = async (url, init) => {
			const request = new Request(url, init);
			if (request.headers.get("authorization") !== `Bearer ${token}`)
				return new Response(null, { status: 404 });
			const id = request.headers.get("x-platform-checkpoint-operation") ?? "";
			if (id === restore) {
				if (request.url === source + "/restore") return Response.json(chain);
				if (request.url === source + "/restore/parts/0")
					return new Response(operations.get(writes[0])?.bytes);
				if (request.url === source + "/restore/parts/1")
					return new Response(operations.get(writes[2])?.bytes);
				return new Response(null, { status: 404 });
			}
			const sequence = writes.findIndex((operation) => operation === id) + 1;
			if (sequence === 0 || !request.url.startsWith(source + "/round"))
				return new Response(null, { status: 404 });
			const operation = operations.get(id);
			if (request.url.endsWith("/confirm")) {
				if (!operation || (!operation.outcome && !operation.bytes))
					return new Response(null, { status: 409 });
				if (!operation.outcome && operation.body.kind !== "over_limit") {
					operation.outcome = "saved";
					saves++;
					chain = {
						sequence,
						chain: [
							...chain.chain,
							{
								sequence,
								kind: operation.body.kind,
								workspaceBytes: operation.body.workspaceBytes,
								parts: operation.body.parts,
							},
						],
					};
					if (loseReply) {
						loseReply = false;
						throw new Error("synthetic transfer interruption");
					}
				}
				return Response.json({ sequence, outcome: operation.outcome });
			}
			if (
				request.url.endsWith("/parts/0") &&
				operation &&
				operation.body.kind !== "over_limit"
			) {
				operation.bytes = await request.arrayBuffer();
				expect(
					createHash("sha256")
						.update(Buffer.from(operation.bytes))
						.digest("hex"),
				).toBe(operation.body.parts[0]?.sha256);
				return new Response(null, { status: 204 });
			}
			const body = WorkspaceCheckpointUploadV1Schema.parse(
				await request.json(),
			);
			expect(body.baseSequence).toBe(chain.sequence);
			expect(operations.has(id)).toBe(false);
			if (body.kind === "over_limit") {
				operations.set(id, { sequence, body, outcome: "over_limit" });
				return Response.json({ sequence, outcome: "over_limit" });
			}
			operations.set(id, { sequence, body });
			return Response.json({ outcome: "upload", sequence, received: [false] });
		};
		await mkdir(join(workspace, file, ".."), { recursive: true });
		await writeFile(join(workspace, file), "saved turn");
		await symlink(
			"result.txt/child",
			join(workspace, file, "..", "relative-link"),
		);
		const options = {
			workspace,
			origin,
			serviceToken: token,
			sessionId: session,
			fetch: api,
		};
		let writer = new WorkspaceCheckpointWriter(options);
		await writer.initialize(0);
		const first = { operationId: writes[0], sequence: 1, baseSequence: 0 };
		await expect(writer.save("round", first)).rejects.toThrow(
			"WORKSPACE_CHECKPOINT_UNAVAILABLE",
		);
		writer = new WorkspaceCheckpointWriter(options);
		await writer.initialize(0);
		await expect(writer.save("round", first)).resolves.toEqual({
			sequence: 1,
			outcome: "saved",
		});
		expect(saves).toBe(1);

		await truncate(join(workspace, file), 10 * 1024 ** 3 + 1);
		await expect(
			writer.save("round", {
				operationId: writes[1],
				sequence: 2,
				baseSequence: 1,
			}),
		).resolves.toEqual({ sequence: 2, outcome: "over_limit" });
		expect(writer.sequence).toBe(1);
		await truncate(join(workspace, file), 0);
		await writeFile(join(workspace, file), "next saved turn");
		await expect(
			writer.save("round", {
				operationId: writes[2],
				sequence: 3,
				baseSequence: 1,
			}),
		).resolves.toEqual({ sequence: 3, outcome: "saved" });
		expect(operations.get(writes[2])?.body.kind).toBe("delta");

		const chainSha256 = createHash("sha256")
			.update(canonicalWorkspaceCheckpointChainV1(chain))
			.digest("hex");
		const restored = await restoreWorkspaceCheckpointV1({
			workspacePath: recovered,
			podUid: "replacement-pod",
			source: {
				origin,
				sessionId: session,
				token,
				operationId: restore,
				sequence: 3,
				chainSha256,
			},
			fetch: api,
		});
		expect(restored.sequence).toBe(3);
		expect(await readFile(join(recovered, file), "utf8")).toBe(
			"next saved turn",
		);
		expect(await readlink(join(recovered, file, "..", "relative-link"))).toBe(
			"result.txt/child",
		);
		await expect(
			restoreWorkspaceCheckpointV1({
				workspacePath: recovered,
				podUid: "other-pod",
				source: {
					origin,
					sessionId: "wrong-session",
					token,
					operationId: restore,
					sequence: 3,
					chainSha256,
				},
				fetch: async (url, init) =>
					String(url).startsWith(source)
						? api(url, init)
						: new Response(null, { status: 404 }),
			}),
		).rejects.toThrow("WORKSPACE_CHECKPOINT_UNAVAILABLE");
	} finally {
		await rm(workspace, { recursive: true, force: true });
		await rm(recovered, { recursive: true, force: true });
	}
});

it.each(["restore", "resume"] as const)(
	"enforces the original signed checkpoint control (%s)",
	async (mode) => {
		const workspace = await mkdtemp(join(tmpdir(), "checkpoint-control-"));
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const scope = {
			agentId: "pi-agent",
			sessionId: "checkpoint-session",
			sandboxId: "checkpoint-sandbox",
			podUid: "replacement-pod",
			sessionGeneration: 1,
			resourceFence: 2,
		};
		try {
			const evidencePath = join(workspace, "restore.json");
			await writeFile(
				evidencePath,
				JSON.stringify({ schemaVersion: 1, podUid: scope.podUid, sequence: 0 }),
			);
			const fetcher = vi.fn<typeof fetch>();
			const open = () =>
				openRuntimeWorkspaceCheckpoint({
					scope,
					evidencePath,
					dataDirectory: join(workspace, "runtime"),
					fileExchange: {
						origin: "https://platform.example.test",
						serviceToken: "synthetic-file-token",
					},
					serviceToken: "synthetic-runtime-token",
					issuer: "worker",
					keyId: "key",
					publicKey,
					quiesce: async () => {},
					fetch: fetcher,
				});
			const checkpoint = await open();
			const request = {
				...scope,
				schemaVersion: 1,
				requestId: "signed-request",
				expectedPhase: "prepare",
				action: "read_restore",
				intentId: "91d8e547-c710-427e-b6cd-9b6ce8c0c195",
				itemId: "prepare-outbox",
				leaseOwner: "current-worker",
				deliveryFence: 1,
			};
			const withGrant = (action: typeof request) => {
				const issuedAt = Date.now();
				const encode = (value: unknown) =>
					Buffer.from(JSON.stringify(value)).toString("base64url");
				const payload = `${encode({ alg: "EdDSA", kid: "key" })}.${encode({
					issuer: "worker",
					audience: "session_workspace_checkpoint_control",
					issuedAt,
					expiresAt: issuedAt + 8000,
					request: action,
				})}`;
				return {
					...action,
					grant: `${payload}.${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`,
				};
			};
			if (mode === "resume") {
				const instant = Date.now();
				const statePath = join(workspace, ".runtime-checkpoint/control.json");
				fetcher.mockResolvedValueOnce(Response.json({ outcome: "execute" }));
				const frozen = await checkpoint.handle(
					withGrant({
						...request,
						action: "freeze",
						expectedPhase: "freezing",
					}),
				);
				if (frozen.action !== "freeze") throw new Error("Expected freeze");
				const resume = {
					...request,
					action: "resume",
					expectedPhase: "resuming",
					proofId: frozen.result.proofId,
				};
				const signed = withGrant(resume);
				fetcher.mockResolvedValueOnce(Response.json({ outcome: "execute" }));
				const clock = vi.spyOn(Date, "now").mockImplementation(() => {
					const registered =
						existsSync(statePath) &&
						JSON.parse(readFileSync(statePath, "utf8")).control?.phase ===
							"resume";
					return registered ? instant + 9000 : instant;
				});
				try {
					await expect(checkpoint.handle(signed)).rejects.toMatchObject({
						code: "WORKSPACE_CHECKPOINT_UNAUTHORIZED",
					});
				} finally {
					clock.mockRestore();
				}
				const restarted = await open();
				fetcher.mockResolvedValueOnce(Response.json({ outcome: "verify" }));
				await expect(restarted.handle(withGrant(resume))).rejects.toMatchObject(
					{ code: "WORKSPACE_CHECKPOINT_UNAUTHORIZED" },
				);
				await expect(restarted.guard(async () => {})).rejects.toMatchObject({
					code: "WORKSPACE_CHECKPOINT_PENDING",
				});
				fetcher.mockResolvedValueOnce(Response.json({ outcome: "execute" }));
				await expect(
					restarted.handle(
						withGrant({
							...resume,
							requestId: "successor-resume",
							deliveryFence: 2,
						}),
					),
				).resolves.toMatchObject({
					result: { outcome: "resumed", proofId: frozen.result.proofId },
				});
				return;
			}
			const result = await checkpoint.handle(withGrant(request));
			expect(result).toEqual({
				...request,
				result: { schemaVersion: 1, podUid: scope.podUid, sequence: 0 },
			});
			await expect(
				checkpoint.handle(
					withGrant({ ...request, sessionId: "other-session" }),
				),
			).rejects.toMatchObject({
				code: "WORKSPACE_CHECKPOINT_UNAUTHORIZED",
				message: "Workspace checkpoint is unavailable",
			});
			await expect(
				checkpoint.handle({ ...withGrant(request), resourceFence: 1 }),
			).rejects.toMatchObject({ code: "WORKSPACE_CHECKPOINT_UNAUTHORIZED" });
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	},
);

it.each([
	"matching confirmation",
	"another execution",
	"expired intent",
	"symlink intent",
	"over-limit outcome",
	"failed save",
] as const)(
	"enforces the p1 Pi settlement barrier for %s",
	async (scenario) => {
		const workspace = await mkdtemp(join(tmpdir(), "checkpoint-ack-settle-"));
		const { publicKey } = generateKeyPairSync("ed25519");
		const podUid = "91d8e547-c710-427e-b6cd-9b6ce8c0c193";
		const sessionId = "91d8e547-c710-427e-b6cd-9b6ce8c0c194";
		const scope = {
			agentId: "pi-agent",
			sessionId,
			sandboxId: "91d8e547-c710-427e-b6cd-9b6ce8c0c195",
			podUid,
			sessionGeneration: 1,
			resourceFence: 2,
		};
		const operationId = "91d8e547-c710-427e-b6cd-9b6ce8c0c196";
		const executionId = "execution-original";
		const directory = join(workspace, "runtime-private");
		const intentPath = join(directory, "intent.json");
		const proofPath = join(directory, "confirmed.json");
		const evidencePath = join(workspace, "restore.json");
		try {
			await mkdir(directory, { mode: 0o700 });
			await writeFile(
				evidencePath,
				JSON.stringify({ schemaVersion: 1, podUid, sequence: 0 }),
			);
			let answerConfirmation: (response: Response) => void = () => {};
			const confirmed = new Promise<Response>((resolve) => {
				answerConfirmation = resolve;
			});
			const fetcher = vi.fn<typeof fetch>().mockReturnValue(confirmed);
			const options = {
				scope,
				dataDirectory: join(workspace, "runtime"),
				evidencePath,
				fileExchange: {
					origin: "https://platform.example.test",
					serviceToken: "synthetic-file-token",
				},
				serviceToken: "synthetic-runtime-token",
				issuer: "worker",
				keyId: "key",
				publicKey,
				quiesce: async () => {},
				fetch: fetcher,
				podLossAcceptanceDirectory: directory,
			};
			const { workspaceCheckpoint } =
				await openRuntimeWorkspaceCheckpoint(options);
			await workspaceCheckpoint.prepare(
				{
					conversationId: sessionId,
					agentId: scope.agentId,
					sessionGeneration: 1,
					executionId,
				},
				{ operationId, sequence: 1, baseSequence: 0 },
			);
			const intent = {
				...scope,
				executionId:
					scenario === "another execution"
						? "different-execution"
						: executionId,
				sequence: 1,
				expiresAt: Date.now() + (scenario === "expired intent" ? -1 : 1500),
			};
			const writePath =
				scenario === "symlink intent"
					? join(workspace, "foreign-intent")
					: intentPath;
			await writeFile(writePath, JSON.stringify(intent), { mode: 0o600 });
			if (scenario === "symlink intent") await symlink(writePath, intentPath);
			let terminalReported = false;
			const terminal = workspaceCheckpoint
				.settle(executionId, 1, async () => {})
				.then(() => {
					terminalReported = true;
				});
			try {
				await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
				expect(existsSync(proofPath)).toBe(false);
				if (scenario === "failed save") {
					answerConfirmation(new Response(null, { status: 503 }));
					await expect(terminal).rejects.toMatchObject({
						code: "WORKSPACE_CHECKPOINT_PENDING",
					});
					expect(existsSync(proofPath)).toBe(false);
					return;
				}
				answerConfirmation(
					Response.json({
						outcome: scenario === "over-limit outcome" ? "over_limit" : "saved",
						sequence: 1,
					}),
				);
				if (scenario !== "matching confirmation") {
					await terminal;
					expect(existsSync(proofPath)).toBe(false);
					return;
				}
				await vi.waitFor(() => expect(existsSync(proofPath)).toBe(true));
				expect(JSON.parse(await readFile(proofPath, "utf8"))).toMatchObject({
					...scope,
					executionId,
					sequence: 1,
				});
				expect(terminalReported).toBe(false);
			} finally {
				answerConfirmation(Response.json({ outcome: "saved", sequence: 1 }));
				await terminal.catch(() => {});
			}
			expect(terminalReported).toBe(true);
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	},
);
