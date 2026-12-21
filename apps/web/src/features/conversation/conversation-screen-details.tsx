import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogClose,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { IdentifierText } from "@/components/ui/identifier-text";
import { LoadingLine } from "@/components/ui/spinner";
import { reasoningLevelLabel } from "@/lib/reasoning-level-label";
import type { ChipTone } from "@/lib/status-tone";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import type {
	ExecutionDetailProjectionV2,
	PersistedConversationEventV2,
	RuntimeOperationFailureV2,
} from "../../pilot/generated-v2/types.gen.js";
import { RecoveryButton } from "../recovery-button.js";
import {
	BrowserOperationRecordDialog,
	type BrowserRecordViewer,
	browserAuditEntries,
} from "./browser-audit-view.js";
import { browserToolLabel, isBrowserToolId } from "./browser-labels.js";
import { ConnectionInstallationPanel } from "./connection-installation-panel.js";
import {
	capabilityKindLabel,
	capabilityVersionLabel,
} from "./conversation-capability-lifecycle.js";
import {
	commandFailure,
	type ExecutionStatus,
	executionStatusLabels,
	isTerminal,
} from "./conversation-screen-state.js";
import type { ConversationTimelineEventV2 } from "./conversation-timeline.js";

type OperationEvent = Extract<
	PersistedConversationEventV2,
	{ type: "execution.operation" }
>;

export type ExecutionModelOption = Readonly<{
	optionId: string;
	modelId: string;
	displayName: string;
}>;

const statusTones: Record<ExecutionStatus, ChipTone> = {
	waiting: "blue",
	submitted: "blue",
	processing: "blue",
	completed: "green",
	failed: "red",
	cancelled: "gray",
	unknown: "amber",
};

// 穷举映射：契约新增失败分类时类型检查会要求补中文，原值不进入页面。
const failureLabels: Record<RuntimeOperationFailureV2, string> = {
	authorization_denied: "授权被拒绝",
	authorization_unavailable: "授权暂不可用",
	dependency_unavailable: "依赖服务暂不可用",
	request_rejected: "请求被拒绝",
	response_incomplete: "响应不完整",
	operation_failed: "操作失败",
	persistence_unavailable: "结果未能保存",
	interrupted: "已中断",
	recovery_unconfirmed: "恢复结果待核实",
};

const phaseLabels = {
	intent: "准备中",
	started: "已开始",
	completed: "已完成",
	failed: "失败",
	unknown: "结果待核实",
} as const;

/** 快照与 SSE 可重放同一次尝试的旧事件，按服务端序号保留最新事实。 */
function operationFacts(events: readonly ConversationTimelineEventV2[]) {
	const operations = new Map<string, OperationEvent>();
	for (const event of events) {
		if (event.type !== "execution.operation") continue;
		const key = JSON.stringify([
			event.payload.operationRef,
			event.payload.attemptRef,
		]);
		const prior = operations.get(key);
		if (!prior || prior.sequence < event.sequence) operations.set(key, event);
	}
	return [...operations.values()].sort((a, b) => a.sequence - b.sequence);
}

function modelName(
	options: readonly ExecutionModelOption[],
	match: { optionId?: string; modelId: string },
) {
	return (
		options.find((option) =>
			match.optionId
				? option.optionId === match.optionId
				: option.modelId === match.modelId,
		)?.displayName ?? match.modelId
	);
}

/** 「模型」行：显示名 · 推理档位；没有任何模型事实时明确标示未采集。 */
export function executionModelSummary(
	data: ExecutionDetailProjectionV2,
	options: readonly ExecutionModelOption[],
) {
	const fact = operationFacts(data.events).findLast(
		(event) => event.payload.kind === "model",
	);
	if (fact?.payload.kind === "model") {
		const { model } = fact.payload;
		const name = modelName(options, {
			optionId: model.modelOptionId,
			modelId: model.modelId,
		});
		return model.reasoningLevel
			? `${name} · ${reasoningLevelLabel(model.reasoningLevel)}`
			: name;
	}
	const call = data.processSummary.findLast(
		(item) => item.kind === "model_call",
	);
	if (call?.kind === "model_call") {
		const name = modelName(options, { modelId: call.modelId });
		return call.reasoningLevel
			? `${name} · ${reasoningLevelLabel(call.reasoningLevel)}`
			: name;
	}
	return "未采集";
}

/**
 * 「Connection」行（PRD §14.1：未采集与未调用分开标示，不推测）：
 * 有调用事实但没有 Connection 项为「未调用」，完全没有调用事实为「未采集」。
 */
export function executionConnectionSummary(data: ExecutionDetailProjectionV2) {
	const facts = operationFacts(data.events);
	const verified = new Set<string>();
	let unverified = 0;
	for (const event of facts) {
		const fact = event.payload;
		if (fact.kind !== "tool" || !fact.connection) continue;
		if (fact.connection.verification === "verified") {
			verified.add(fact.connection.callRef);
		} else {
			unverified++;
		}
	}
	if (verified.size) {
		const calls = `已调用 ${verified.size} 次 · 已核实`;
		return unverified
			? `${calls}，另有 ${unverified} 次尝试 · 发送待核实`
			: calls;
	}
	if (unverified) return `已记录 ${unverified} 次尝试 · 发送待核实`;
	const summaries = data.processSummary.filter(
		(item) => item.kind === "connection_call",
	);
	if (summaries.length) return `已调用 ${summaries.length} 次`;
	return facts.length ||
		data.processSummary.some((item) => item.kind === "model_call")
		? "未调用"
		: "未采集";
}

/** 总耗时只在起止时间都由服务端确认时展示；未知或不完整时不推测。 */
export function executionDurationSummary(data: ExecutionDetailProjectionV2) {
	if (!data.startedAt || !data.finishedAt) return "未知";
	const durationMs = Date.parse(data.finishedAt) - Date.parse(data.startedAt);
	if (!Number.isFinite(durationMs) || durationMs < 0) return "未采集";
	if (durationMs < 1000) return `${durationMs} ms`;
	return `${Math.round(durationMs / 1000)} 秒`;
}

/** 顶部只显示最近一条已回读工具事实，详细阶段仍在调用事实区展示。 */
export function executionToolSummary(data: ExecutionDetailProjectionV2) {
	const facts = operationFacts(data.events);
	let fact: (typeof facts)[number] | undefined;
	for (let index = facts.length - 1; index >= 0; index -= 1) {
		if (facts[index]?.payload.kind === "tool") {
			fact = facts[index];
			break;
		}
	}
	return fact?.payload.kind === "tool" ? toolName(fact.payload) : "未采集";
}

function summaryTitle(
	item: ExecutionDetailProjectionV2["processSummary"][number],
) {
	switch (item.kind) {
		case "status":
			return {
				submitted: "受理",
				processing: "执行中",
				completed: "状态核实",
				failed: "失败",
				cancelled: "已停止",
				unknown: "待核实",
			}[item.status];
		case "model_call":
			return "模型响应";
		case "connection_call":
			return "工具调用";
		default:
			return "过程摘要";
	}
}

function summaryDetail(
	item: ExecutionDetailProjectionV2["processSummary"][number],
	options: readonly ExecutionModelOption[],
) {
	switch (item.kind) {
		case "status":
			return /^Execution (submitted|processing|completed|failed|cancelled|unknown)\.$/.test(
				item.summary,
			)
				? executionStatusLabels[item.status]
				: item.summary;
		case "model_call":
			return `${modelName(options, { modelId: item.modelId })} · ${item.status === "succeeded" ? "已回读结果" : "失败"}`;
		case "connection_call":
			return `${item.accountDisplay} · ${item.status === "succeeded" ? "已回读结果" : "失败"}`;
		default:
			return item.summary;
	}
}

function ProcessSummary({
	data,
	options,
}: {
	data: ExecutionDetailProjectionV2;
	options: readonly ExecutionModelOption[];
}) {
	if (!data.processSummary.length)
		return <p className="text-muted-foreground">尚无过程摘要。</p>;
	return (
		<ul className="execution-progress-list">
			{data.processSummary.map((item, index) => (
				<li
					className="execution-progress-item"
					key={`${item.occurredAt}-${index}`}
				>
					<strong>{summaryTitle(item)}</strong>
					<span>{summaryDetail(item, options)}</span>
					<time>已记录</time>
				</li>
			))}
		</ul>
	);
}

/**
 * 工具调用事实的名称（Z-15）：浏览器工具与浏览器卡、操作记录共用 browser-labels 的映射，
 * 不外露 browser_navigate 等原始值；其他工具没有显示名，仍显示 Runtime 上报的 toolId。
 */
function toolName(fact: Extract<OperationEvent["payload"], { kind: "tool" }>) {
	return fact.browser || isBrowserToolId(fact.toolId)
		? browserToolLabel(fact.toolId)
		: fact.toolId;
}

function usageText(
	fact: Extract<OperationEvent["payload"], { kind: "model" }>,
) {
	const input = fact.usage?.inputTokens;
	const output = fact.usage?.outputTokens;
	if (input === undefined && output === undefined) return "用量未采集";
	return `输入 ${input ?? "未采集"} · 输出 ${output ?? "未采集"} Token`;
}

function OperationFacts({
	events,
	options,
}: {
	events: readonly ConversationTimelineEventV2[];
	options: readonly ExecutionModelOption[];
}) {
	const facts = operationFacts(events);
	if (!facts.length)
		return <p className="text-muted-foreground">尚无经采集的调用事实。</p>;
	return (
		<ul className="execution-detail-list">
			{facts.map((event) => {
				const fact = event.payload;
				const meta = [
					fact.durationMs === undefined
						? "耗时未采集"
						: `耗时 ${fact.durationMs} ms`,
					...(fact.kind === "model"
						? [
								fact.model.reasoningLevel
									? `推理强度 ${reasoningLevelLabel(fact.model.reasoningLevel)}`
									: "推理强度未提供",
								usageText(fact),
							]
						: []),
				];
				return (
					<li key={event.eventId}>
						<p className="break-words font-medium">
							{fact.kind === "model"
								? `模型调用 · ${modelName(options, {
										optionId: fact.model.modelOptionId,
										modelId: fact.model.modelId,
									})}`
								: `工具调用 · ${toolName(fact)}`}{" "}
							· {phaseLabels[fact.phase]}
						</p>
						<p className="execution-detail-meta">{meta.join(" · ")}</p>
						{fact.failureCode && (
							<p className="execution-detail-meta">
								失败原因：{failureLabels[fact.failureCode]}
							</p>
						)}
						{fact.kind === "tool" && fact.connection && (
							<>
								<p className="execution-detail-meta">
									Connection 调用关联：
									{fact.connection.verification === "verified" ? (
										<>
											已核实{" "}
											<IdentifierText
												value={fact.connection.callRef}
												label="调用关联"
												copyable
											/>
										</>
									) : (
										"待核实；发送与外部效果未确认"
									)}
								</p>
								<p className="execution-detail-meta">
									Connection 关联引用不授予访问权限。
								</p>
							</>
						)}
						{fact.kind === "tool" && fact.resultRef && (
							<p className="execution-detail-meta">
								结果引用：
								<IdentifierText
									value={fact.resultRef}
									label="结果引用"
									copyable
								/>
							</p>
						)}
					</li>
				);
			})}
		</ul>
	);
}

/** Connection 安装与本次执行不一定相关：默认收起；收起时不卸载，授权进行中的状态与轮询保留。 */
export function ConnectionInstallationSection({
	defaultOpen,
	canBegin,
	conversationId,
	executionId,
	onUnsupportedExecution,
	client,
}: {
	defaultOpen: boolean;
	canBegin: boolean;
	conversationId: string;
	executionId: string;
	onUnsupportedExecution?: (executionId: string) => void;
	client?: Client;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const panelId = useId();
	return (
		<div className="execution-detail-section">
			<Button
				type="button"
				variant="ghost"
				className="execution-detail-disclosure"
				aria-expanded={open}
				aria-controls={panelId}
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronDown aria-hidden="true" data-open={open} />
				Connection 安装
			</Button>
			<div id={panelId} hidden={!open}>
				<ConnectionInstallationPanel
					key={conversationId}
					canBegin={canBegin}
					sessionKey={conversationId}
					executionId={executionId}
					onUnsupportedExecution={onUnsupportedExecution}
					client={client}
				/>
			</div>
		</div>
	);
}

/**
 * 执行详情模态弹窗（设计 open-execution）：标题「执行详情」、dl.facts 四行汇总加起止时间、
 * PRD §14.1 要求的过程与调用事实、page-note 与唯一主按钮「关闭」。
 * 打开时聚焦弹窗本身；关闭时焦点交给 finalFocus（触发控件或页头标题）。
 */
export function ConversationExecutionDetails({
	open,
	data,
	conversationId,
	client,
	loading,
	failed,
	modelOptions,
	connectionEnabled,
	onRetry,
	onClose,
	finalFocus,
	viewer,
}: {
	open: boolean;
	data?: ExecutionDetailProjectionV2;
	conversationId: string;
	client?: Client;
	loading: boolean;
	failed: boolean;
	modelOptions: readonly ExecutionModelOption[];
	connectionEnabled: boolean;
	onRetry: () => void;
	onClose: () => void;
	finalFocus?: () => HTMLElement | null;
	/** 当前登录用户：嵌套的浏览器操作记录用它显示接管人姓名。 */
	viewer?: BrowserRecordViewer;
}) {
	const body = useRef<HTMLDivElement>(null);
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<DialogContent finalFocus={finalFocus ? () => finalFocus() : undefined}>
				<DialogHeader>
					<DialogTitle>执行详情</DialogTitle>
				</DialogHeader>
				<DialogBody ref={body}>
					{loading && <LoadingLine>正在读取执行记录…</LoadingLine>}
					{failed && (
						<Alert tone="danger" role="alert">
							<AlertDescription>执行记录暂时无法读取。</AlertDescription>
							<AlertAction>
								{/* 重读时失败提示换成读取行、按钮卸载：焦点交给执行详情弹窗，Escape 仍可关闭；
								    仍失败时回到按钮（#3269 N8-3-02）。 */}
								<RecoveryButton
									variant="outline"
									recoveryKey="重新读取详情"
									recoveryTarget={() =>
										body.current?.closest<HTMLElement>('[role="dialog"]') ??
										null
									}
									onClick={onRetry}
								>
									重新读取详情
								</RecoveryButton>
							</AlertAction>
						</Alert>
					)}
					{data && (
						<ExecutionDetailBody
							data={data}
							conversationId={conversationId}
							client={client}
							loading={loading}
							modelOptions={modelOptions}
							connectionEnabled={connectionEnabled}
							onRetry={onRetry}
							viewer={viewer}
						/>
					)}
				</DialogBody>
				<DialogFooter>
					<DialogClose render={<Button type="button" />}>关闭</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ExecutionDetailBody({
	data,
	conversationId: _conversationId,
	client: _client,
	loading,
	modelOptions,
	connectionEnabled: _connectionEnabled,
	onRetry,
	viewer,
}: {
	data: ExecutionDetailProjectionV2;
	conversationId: string;
	client?: Client;
	loading: boolean;
	modelOptions: readonly ExecutionModelOption[];
	connectionEnabled: boolean;
	onRetry: () => void;
	viewer?: BrowserRecordViewer;
}) {
	// 「核实原执行状态」读取中是可聚焦的禁用（#3242 K7-02）；核实到终态、按钮随之卸载后焦点交给
	// 执行详情弹窗本身，不落到 body，Escape 仍可关闭。
	const verifyButton = useRef<HTMLButtonElement>(null);
	const verifyDialog = useRef<HTMLElement | null>(null);
	useEffect(() => {
		const dialog = verifyDialog.current;
		if (loading || !dialog) return;
		verifyDialog.current = null;
		const active = document.activeElement;
		if (verifyButton.current || (active && active !== document.body)) return;
		if (dialog.isConnected) dialog.focus();
	}, [loading]);
	return (
		<>
			<dl className="conversation-facts">
				<dt>Execution ID</dt>
				<dd>
					<IdentifierText
						value={data.executionId}
						label="Execution ID"
						copyable
					/>
				</dd>
				{data.invocation && (
					<>
						<dt>调用类型</dt>
						<dd>
							{data.invocation.kind === "message"
								? "普通消息"
								: capabilityKindLabel(data.invocation.kind)}
						</dd>
						{data.invocation.kind !== "message" && (
							<>
								<dt>名称</dt>
								<dd>{data.invocation.name ?? "未核实"}</dd>
								<dt>来源与版本</dt>
								<dd>
									{data.invocation.source ?? "来源未核实"} ·{" "}
									{capabilityVersionLabel(
										data.invocation.kind,
										data.invocation.version,
									) ?? "版本未核实"}
								</dd>
							</>
						)}
					</>
				)}
				{data.invocation?.kind === "skill" && (
					<>
						<dt>字节校验</dt>
						<dd>
							{data.skillEvidence?.byteVerification.status === "verified"
								? "已校验"
								: "未核实 · 缺少本次校验回执"}
						</dd>
						<dt>原生接受</dt>
						<dd>
							{data.skillEvidence?.nativeAcceptance.status === "verified"
								? "已接受"
								: "未核实 · 缺少本次原生接受回执"}
						</dd>
						<dt>实际加载</dt>
						<dd>
							未核实 ·{" "}
							{data.skillLoad?.reason === "NO_TRUSTED_LOAD_RECEIPT"
								? "缺少本次注入与模型发送的可信关联"
								: "详情未返回本次加载证据"}
						</dd>
					</>
				)}
				<dt>模型</dt>
				<dd>{executionModelSummary(data, modelOptions)}</dd>
				<dt>状态</dt>
				<dd>
					<Badge
						variant="chip"
						tone={statusTones[data.status]}
						data-execution-status={data.status}
					>
						{executionStatusLabels[data.status]}
					</Badge>
				</dd>
				<dt>耗时</dt>
				<dd>{executionDurationSummary(data)}</dd>
				<dt>Connection</dt>
				<dd>{executionConnectionSummary(data)}</dd>
				<dt>工具</dt>
				<dd>{executionToolSummary(data)}</dd>
			</dl>
			{data.error && (
				<Alert tone="danger" role="alert" className="execution-detail-section">
					<AlertDescription>{commandFailure(data.error.code)}</AlertDescription>
				</Alert>
			)}
			<section className="execution-detail-section">
				<h3>过程摘要</h3>
				<ProcessSummary data={data} options={modelOptions} />
			</section>
			<section className="execution-detail-section">
				<h3>模型与工具调用事实</h3>
				<OperationFacts events={data.events} options={modelOptions} />
			</section>
			<BrowserRecordsRow data={data} viewer={viewer} />
			{!isTerminal(data.status) && (
				<Button
					ref={verifyButton}
					type="button"
					variant="outline"
					className="execution-detail-section"
					disabled={loading}
					focusableWhenDisabled
					onClick={(event) => {
						verifyDialog.current =
							event.currentTarget.closest<HTMLElement>('[role="dialog"]');
						onRetry();
					}}
				>
					核实原执行状态
				</Button>
			)}
			<p className="conversation-page-note">
				这里展示可审计的执行事实，不包含思考过程；模型提供的思考过程显示在回答上方。
			</p>
		</>
	);
}

/** 该执行有浏览器记录时，在详情里提供只读记录入口（嵌套弹窗，Esc 只关闭记录）。 */
function BrowserRecordsRow({
	data,
	viewer,
}: {
	data: ExecutionDetailProjectionV2;
	viewer?: BrowserRecordViewer;
}) {
	if (
		browserAuditEntries(data.events, data.conversationId, data.executionId)
			.length === 0
	)
		return null;
	return (
		<section className="execution-detail-section execution-detail-row">
			<h3>浏览器操作</h3>
			<BrowserOperationRecordDialog
				conversationId={data.conversationId}
				events={data.events}
				executionId={data.executionId}
				viewer={viewer}
			/>
		</section>
	);
}
