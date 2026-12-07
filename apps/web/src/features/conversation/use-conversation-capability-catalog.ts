import type { RuntimeNativeMetadataUnavailableReasonV1 } from "@agent-infra/contracts/runtime";
import { useMemo } from "react";
import type { CapabilityCatalog } from "./conversation-capability-menu.js";
import { useConversationNativeMetadata } from "./use-conversation-native-metadata.js";

function unavailableNotice(
	reason: RuntimeNativeMetadataUnavailableReasonV1 | undefined,
	label: string,
) {
	if (reason === "projection_unsupported")
		return `原会话的协议不支持读取${label}目录。`;
	if (reason === "session_not_loaded")
		return "原生会话尚未装载，无法读取目录。";
}

/**
 * 把命令与 Skill 两个目录读取合成 composer 用的目录状态。契约只支持按 Execution 读取
 * （CK-04），尚无 Execution 时不发请求，弹层给出明确说明而不是整块隐藏（CK-03）。
 */
export function useConversationCapabilityCatalog({
	identityKey,
	conversationId,
	executionId,
	hasExecution = executionId !== undefined,
	retryAnchor,
	executionCompleted,
	enabled,
}: {
	identityKey: string;
	conversationId: string;
	executionId: string | undefined;
	hasExecution?: boolean;
	executionCompleted?: boolean;
	retryAnchor: () => void;
	enabled: boolean;
}): CapabilityCatalog {
	const commands = useConversationNativeMetadata({
		identityKey,
		conversationId,
		executionId,
		selector: "commands",
		projectionVersion: 2,
		executionCompleted,
		enabled,
	});
	const skills = useConversationNativeMetadata({
		identityKey,
		conversationId,
		executionId,
		selector: "skills",
		enabled,
	});
	const capabilities = useMemo(
		() => [...commands.capabilities, ...skills.capabilities],
		[commands.capabilities, skills.capabilities],
	);
	const refetchCommands = commands.refetch;
	const refetchSkills = skills.refetch;
	return useMemo((): CapabilityCatalog => {
		if (!enabled) return { status: "unsupported" };
		if (executionId === undefined)
			return hasExecution
				? { status: "error", retry: retryAnchor }
				: { status: "no-execution" };
		if (commands.available && skills.available)
			return { status: "ready", capabilities };
		if (commands.isPending || skills.isPending) return { status: "loading" };
		const notices = [
			...new Set(
				[
					unavailableNotice(commands.unavailableReason, "命令"),
					unavailableNotice(skills.unavailableReason, " Skill "),
				].filter((notice) => notice !== undefined),
			),
		];
		if (commands.available || skills.available)
			return { status: "partial", capabilities, notices };
		return {
			status: "error",
			notices,
			...(commands.unavailableReason && skills.unavailableReason
				? {}
				: {
						retry: () => {
							if (!commands.unavailableReason) void refetchCommands();
							if (!skills.unavailableReason) void refetchSkills();
						},
					}),
		};
	}, [
		enabled,
		executionId,
		hasExecution,
		retryAnchor,
		commands.available,
		skills.available,
		commands.isPending,
		commands.unavailableReason,
		skills.isPending,
		skills.unavailableReason,
		capabilities,
		refetchCommands,
		refetchSkills,
	]);
}
