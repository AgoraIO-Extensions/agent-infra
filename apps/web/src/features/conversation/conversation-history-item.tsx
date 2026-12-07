import type { WorkspaceRetentionStatusV1 } from "@agent-infra/contracts/pilot";
import { Link } from "@tanstack/react-router";
import { type MouseEvent, useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Timestamp } from "@/components/ui/timestamp";
import { conversationDisplayTitle } from "./conversation-display-title.js";

export const workspaceRetentionLabels: Record<
	WorkspaceRetentionStatusV1,
	string
> = {
	archived: "已归档",
	restoring: "恢复中",
};

export function ConversationReadOnlyToggle({
	checked,
	onChange,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	const id = useId();
	return (
		<div className="flex min-h-11 w-fit items-center gap-2 text-muted-foreground text-sm">
			<Checkbox id={id} checked={checked} onCheckedChange={onChange} />
			<Label htmlFor={id}>显示历史只读会话</Label>
		</div>
	);
}

/** 设计 .history-panel .section-head：h2「个人历史」+「只显示你的会话」+ 已加载条数 chip。 */
export function ConversationHistoryHeading({
	count,
	hasMore,
}: {
	/** 历史接口没有总数：只显示已加载条数，还有下一页时显示「N+」。未加载完成时不显示。 */
	count?: number;
	hasMore?: boolean;
}) {
	return (
		<div className="conversation-history-head">
			<div>
				<h2>个人历史</h2>
				<p className="conversation-history-hint">只显示你的会话</p>
			</div>
			{count !== undefined && (
				<Badge variant="chip" tone="gray">
					{hasMore ? `${count}+` : count}
					<span className="sr-only"> 个会话</span>
				</Badge>
			)}
		</div>
	);
}

/**
 * 设计 .history-item：标题单行省略，副文「{时间} · 当前」。可访问名称保留完整标题。
 * 站内会话页用路由 Link（跨 Agent 也不整页重新加载；会话页按 Agent 重新挂载）。
 */
export function ConversationHistoryLink({
	agentId,
	conversationId,
	title,
	updatedAt,
	current,
	unavailable,
	workspaceRetentionStatus,
	onNavigate,
}: {
	agentId: string;
	conversationId: string;
	title: string | null | undefined;
	updatedAt: string;
	current: boolean;
	unavailable?: boolean;
	workspaceRetentionStatus?: WorkspaceRetentionStatusV1;
	/** 普通左键点击时在页内切换；返回 false 时交给路由跳转。 */
	onNavigate: () => boolean;
}) {
	return (
		<Link
			to="/chat/$agentId/{-$conversationId}"
			params={{ agentId, conversationId }}
			search={{ view: undefined }}
			activeOptions={{ exact: true, includeSearch: false }}
			aria-current={current ? "page" : undefined}
			className="conversation-history-item"
			onClick={(event: MouseEvent<HTMLAnchorElement>) => {
				if (
					event.button !== 0 ||
					event.metaKey ||
					event.ctrlKey ||
					event.shiftKey ||
					event.altKey
				)
					return;
				if (onNavigate()) event.preventDefault();
			}}
		>
			<strong>{conversationDisplayTitle(title)}</strong>
			<small>
				<Timestamp value={updatedAt} />
				{current && " · 当前"}
				{unavailable && " · 会话不可用"}
				{workspaceRetentionStatus &&
					` · ${workspaceRetentionLabels[workspaceRetentionStatus]}`}
			</small>
		</Link>
	);
}
