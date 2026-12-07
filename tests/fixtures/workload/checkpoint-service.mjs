import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

const [mode, target, token, restoreOperation, heldRequest] =
	process.argv.slice(2);

if (mode === "model-proxy") {
	// Keep the provider's loopback configuration and scope the proxy to its
	// one test Service. The Service survives deletion of the Runtime Pod.
	createServer(async (request, response) => {
		try {
			if (request.headers.authorization !== `Bearer ${token}`)
				return response.writeHead(403).end();
			const controller = new AbortController();
			response.on("close", () => controller.abort());
			const upstream = await fetch(`${target}/model${request.url}`, {
				signal: controller.signal,
				method: request.method,
				headers: {
					"content-type": request.headers["content-type"] ?? "application/json",
					"content-encoding": request.headers["content-encoding"] ?? "identity",
				},
				body: request,
				duplex: "half",
			});
			response.writeHead(upstream.status, {
				"content-type": upstream.headers.get("content-type") ?? "text/plain",
			});
			if (upstream.body) {
				const stream = Readable.fromWeb(upstream.body);
				stream.on("error", () => response.destroy());
				stream.pipe(response);
			} else response.end();
		} catch {
			response.writeHead(502).end();
		}
	}).listen(3006, "127.0.0.1", () =>
		process.stdout.write("MODEL_PROXY_READY\n"),
	);
} else {
	const uploads = new Map();
	let chain = [];
	let archive;
	let interruptedArchiveConfirms = 0;
	let modelRequests = 0;
	const json = (response, code, value) =>
		response
			.writeHead(code, { "content-type": "application/json" })
			.end(JSON.stringify(value));
	const metadata = () => ({
		sequence: chain.at(-1)?.sequence ?? 0,
		chain: chain.map(({ sequence, kind, workspaceBytes, parts }) => ({
			sequence,
			kind,
			workspaceBytes,
			parts,
		})),
	});
	createServer(async (request, response) => {
		try {
			if (request.url === "/healthz") return response.end("ok");
			if (request.url === "/fixture") {
				return json(response, 200, {
					modelRequests,
					restore: metadata(),
					interruptedArchiveConfirms,
					archiveSaved: Boolean(
						archive && uploads.get(archive.operationId)?.saved,
					),
				});
			}
			if (request.url === "/fixture/archive" && request.method === "POST") {
				archive = JSON.parse(await buffer(request));
				return response.writeHead(204).end();
			}
			if (request.url?.startsWith("/model/v1/messages")) {
				request.resume();
				if (request.url.startsWith("/model/v1/messages/count_tokens"))
					return json(response, 200, { input_tokens: 10 });
				modelRequests++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				if (modelRequests === Number(heldRequest))
					return response.flushHeaders();
				const message = {
					id: `msg_checkpoint_${modelRequests}`,
					type: "message",
					role: "assistant",
					model: "claude-opus-5",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				};
				for (const event of [
					{ type: "message_start", message },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: {
							type: "text_delta",
							text: `Pi checkpoint answer ${modelRequests}`,
						},
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { output_tokens: 2 },
					},
					{ type: "message_stop" },
				])
					response.write(
						`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
					);
				return response.end();
			}
			const operation = request.headers["x-platform-checkpoint-operation"];
			if (!operation) return response.writeHead(403).end();
			const prefix =
				"/internal/v1/files/conversations/conversation/checkpoints/";
			if (!request.url?.startsWith(prefix))
				return response.writeHead(404).end();
			const path = request.url.slice(prefix.length);
			const archiving = path === "archive" || path.startsWith("archive/");
			if (archiving) {
				if (
					!archive ||
					request.headers.authorization !== `Bearer ${archive.token}` ||
					request.headers["x-platform-archive-pod-uid"] !== archive.podUid ||
					operation !== archive.operationId
				)
					return response.writeHead(404).end();
			} else if (request.headers.authorization !== `Bearer ${token}`)
				return response.writeHead(403).end();
			if (operation === restoreOperation) {
				if (path === "restore") return json(response, 200, metadata());
				const slot = /^restore\/parts\/(\d+)$/.exec(path)?.[1];
				const bytes =
					slot === undefined
						? undefined
						: chain.flatMap(({ data }) => data)[Number(slot)];
				if (bytes) return response.end(bytes);
				return response.writeHead(404).end();
			}
			const uploadPath = archiving ? "archive" : "round";
			if (path === uploadPath && request.method === "POST") {
				const existing = uploads.get(operation);
				if (existing?.saved)
					return json(response, 200, {
						outcome: "saved",
						sequence: existing.sequence,
					});
				const { kind, baseSequence, workspaceBytes, parts } = JSON.parse(
					await buffer(request),
				);
				if (
					baseSequence !== (archiving ? 0 : metadata().sequence) ||
					!["full", "delta"].includes(kind)
				)
					return response.writeHead(409).end();
				const upload = existing ?? {
					sequence: baseSequence + 1,
					kind,
					workspaceBytes,
					parts,
					data: parts.map(() => null),
				};
				uploads.set(operation, upload);
				return json(response, 200, {
					outcome: "upload",
					sequence: upload.sequence,
					received: upload.data.map(Boolean),
				});
			}
			const upload = uploads.get(operation);
			if (!upload) return response.writeHead(409).end();
			const slot = /^(?:round|archive)\/parts\/(\d+)$/.exec(path)?.[1];
			if (slot !== undefined && request.method === "PUT") {
				const bytes = await buffer(request);
				const part = upload.parts[Number(slot)];
				if (
					!part ||
					part.sizeBytes !== bytes.length ||
					part.sha256 !== createHash("sha256").update(bytes).digest("hex")
				)
					return response.writeHead(400).end();
				upload.data[Number(slot)] = bytes;
				return response.writeHead(204).end();
			}
			if (
				path === `${uploadPath}/confirm` &&
				request.method === "POST" &&
				upload.data.every(Boolean)
			) {
				if (archiving && archive.hold) {
					interruptedArchiveConfirms++;
					return response.writeHead(503).end();
				}
				if (!upload.saved) {
					chain = upload.kind === "full" ? [upload] : [...chain, upload];
					upload.saved = true;
				}
				return json(response, 200, {
					outcome: "saved",
					sequence: upload.sequence,
				});
			}
			response.writeHead(409).end();
		} catch {
			response.writeHead(500).end();
		}
	}).listen(3000, "0.0.0.0");
}
