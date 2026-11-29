import { OpaqueIdV1Schema } from "@agent-infra/contracts";
import {
	type BrowserHandoffPageDispatchV1,
	BrowserHandoffPageInputV1Schema,
	BrowserHandoffPageResponseV1Schema,
} from "@agent-infra/contracts/runtime";
import { createNativeMetadataJsonTransport } from "@agent-infra/native-metadata-transport";
import type { Hono } from "hono";
import { HttpProtocolError, parseJson, requestMetadata } from "./common.js";
import type { ConversationAuthorization } from "./conversation-routes.js";
import { type IdentityAdapter, resolveIdentity } from "./identity.js";

export function createBrowserHandoffPageClient(input: {
	readonly baseUrl: string;
	readonly serviceToken: string;
	readonly fetch?: typeof fetch;
}) {
	const post = createNativeMetadataJsonTransport({
		...input,
		peer: "Platform Worker",
		path: "internal/platform-worker/v1/browser-handoff-page",
		maximumResponseBytes: 2_010_000,
		strictJson: false,
	});
	return async (request: BrowserHandoffPageDispatchV1, signal: AbortSignal) => {
		const response = await post(JSON.stringify(request), {
			signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
		});
		if (response.status !== 200) return undefined;
		return BrowserHandoffPageResponseV1Schema.parse(response.value);
	};
}

export function registerBrowserHandoffPageRoute(
	app: Hono,
	deps: {
		identity: IdentityAdapter;
		authorization: ConversationAuthorization;
		page: ReturnType<typeof createBrowserHandoffPageClient>;
	},
) {
	app.post(
		"/api/v1/conversations/:conversationId/executions/:executionId/browser/handoffs/:handoffId/page",
		async (context) => {
			const raw = context.req.raw;
			const { requestId, traceId } = requestMetadata(raw);
			context.header("Cache-Control", "no-store");
			const { conversationId, executionId, handoffId } = context.req.param();
			if (
				![conversationId, executionId, handoffId].every(
					(id) => OpaqueIdV1Schema.safeParse(id).success,
				)
			)
				throw new HttpProtocolError("INVALID_REQUEST", traceId);
			const authorize = async () => {
				const identity = await resolveIdentity(deps.identity, raw, traceId);
				const result = await deps.authorization.authorize(identity, {
					schemaVersion: 1,
					operation: "conversation.read",
					conversationId,
				});
				if (
					result.outcome !== "allowed" ||
					result.authority.channelId !== "web" ||
					result.authority.actorId !== identity.userId
				)
					throw new HttpProtocolError("RESOURCE_UNAVAILABLE", traceId);
				return result.authority;
			};
			const authority = await authorize();
			const { value: command } = await parseJson(
				raw,
				BrowserHandoffPageInputV1Schema,
				traceId,
			);
			const result = await deps
				.page(
					{
						actorId: authority.actorId,
						agentId: authority.agentId,
						conversationId,
						executionId,
						handoffId,
						requestId,
						traceId,
						command,
					},
					raw.signal,
				)
				.catch(() => undefined);
			if (
				!result ||
				result.record.handoffId !== handoffId ||
				(result.record.status === "active" &&
					result.record.operatorId !== authority.actorId) ||
				(!!result.view && result.record.status !== "active")
			)
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", traceId);
			const current = await authorize();
			if (
				current.actorId !== authority.actorId ||
				current.agentId !== authority.agentId ||
				current.authorizationRevision !== authority.authorizationRevision
			)
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", traceId);
			return context.json(result);
		},
	);
}
