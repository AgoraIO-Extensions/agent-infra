import { nativeMetadataUnavailableMessagesV1 } from "@agent-infra/contracts/pilot";
import {
	NativeMetadataCommandsProjectionV2Schema,
	NativeMetadataProjectionV1OrV2Schema,
	type RuntimeNativeMetadataUnavailableReasonV1,
} from "@agent-infra/contracts/runtime";
import { useQuery } from "@tanstack/react-query";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import { client as defaultClient } from "../../pilot/generated-v2/client.gen.js";
import { readConversationNativeMetadataV1 } from "../../pilot/generated-v2/sdk.gen.js";
import type { NativeMetadataProjectionV1OrV2 as GeneratedNativeMetadataProjectionV1OrV2 } from "../../pilot/generated-v2/types.gen.js";
import { readFailed } from "../background-read.js";
import { collectionReadFailure } from "../collection-read-failure.js";
import type { ConversationCapabilityV1 } from "./conversation-capability-picker.js";

type NativeMetadataReadError = Error & {
	readonly retryable?: boolean;
	readonly unavailableReason?: RuntimeNativeMetadataUnavailableReasonV1;
};

export function nativeMetadataCapabilities(
	projection: GeneratedNativeMetadataProjectionV1OrV2 | undefined,
): readonly ConversationCapabilityV1[] {
	if (!projection || projection.selector === "status") return [];
	const callable = projection.capabilities.map((capability) => ({
		kind: capability.kind,
		name: capability.name,
		description: capability.description,
		source: capability.source.name,
		version: capability.source.version,
		...("schemaVersion" in capability && capability.schemaVersion === 2
			? {
					schemaVersion: 2 as const,
					effect: capability.effect,
					parameters: capability.parameters,
				}
			: {}),
		identity: capability.id,
		directoryRevision: projection.revision,
	}));
	if (!("discoveredCommands" in projection) || !projection.discoveredCommands)
		return callable;
	return [
		...callable,
		...projection.discoveredCommands.map((row) => ({
			...row,
			kind: "command" as const,
			source: projection.capabilities[0]?.source.name ?? "Paseo",
			discoveryOnly: true as const,
		})),
	];
}

export function useConversationNativeMetadata({
	identityKey,
	conversationId,
	executionId,
	selector = "skills",
	projectionVersion,
	executionCompleted,
	enabled = true,
	client = defaultClient,
}: {
	readonly identityKey: string;
	readonly conversationId: string;
	readonly executionId?: string;
	readonly selector?: "commands" | "skills";
	readonly projectionVersion?: 2;
	readonly executionCompleted?: boolean;
	readonly enabled?: boolean;
	readonly client?: Client;
}) {
	const query = useQuery({
		queryKey: [
			"conversation-native-metadata",
			identityKey,
			conversationId,
			executionId ?? null,
			selector,
			projectionVersion ?? null,
			executionCompleted ?? false,
		],
		enabled: enabled && Boolean(identityKey && conversationId && executionId),
		retry: false,
		gcTime: 0,
		queryFn: async ({ signal }) => {
			if (!executionId) return undefined;
			const read = (discovery: boolean) =>
				readConversationNativeMetadataV1({
					client,
					path: { conversationId, executionId },
					query: {
						selector,
						projectionVersion,
						...(discovery
							? { includeDiscoveredCommands: "true" as const }
							: {}),
					},
					signal,
					throwOnError: false,
				});
			let result = await read(projectionVersion === 2);
			signal.throwIfAborted();
			if (
				projectionVersion === 2 &&
				result.response?.status === 400 &&
				result.error?.code === "INVALID_REQUEST"
			) {
				result = await read(false);
				signal.throwIfAborted();
			}
			if (result.response?.status !== 200 || !result.data) {
				const status = result.response?.status;
				const message =
					status === 409 && result.error?.code === "ACTION_UNAVAILABLE"
						? result.error.message
						: undefined;
				const unavailableReason =
					message === nativeMetadataUnavailableMessagesV1.projection_unsupported
						? "projection_unsupported"
						: message === nativeMetadataUnavailableMessagesV1.session_not_loaded
							? "session_not_loaded"
							: undefined;
				throw Object.assign(new Error("Native metadata is unavailable"), {
					retryable: collectionReadFailure(status).retryable,
					unavailableReason,
				});
			}
			const parsed =
				projectionVersion === 2
					? NativeMetadataCommandsProjectionV2Schema.safeParse(result.data)
					: NativeMetadataProjectionV1OrV2Schema.safeParse(result.data);
			if (!parsed.success || parsed.data.selector !== selector)
				throw new Error("Native metadata response is invalid");
			return parsed.data;
		},
	});
	// 读到过的目录在后台重读的可重试失败时继续可用（#3387）；无权、响应无效等仍清除目录。
	const projection =
		enabled &&
		!readFailed(
			query,
			(error) => (error as NativeMetadataReadError | null)?.retryable === true,
		)
			? query.data
			: undefined;
	return {
		...query,
		isPending: enabled && query.isPending,
		isError: enabled && query.isError,
		capabilities: nativeMetadataCapabilities(projection),
		available: projection !== undefined,
		unavailableReason: (query.error as NativeMetadataReadError | null)
			?.unavailableReason,
	};
}
