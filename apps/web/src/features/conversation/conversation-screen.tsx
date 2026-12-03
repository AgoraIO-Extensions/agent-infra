import { AgentProjectionV2Schema } from "@agent-infra/contracts/pilot";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, History, Plus } from "lucide-react";
import {
	type ReactNode,
	type Ref,
	useCallback,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	Alert,
	AlertAction,
	AlertDescription,
	AlertTitle,
} from "@/components/ui/alert";
import { LoadingLine } from "@/components/ui/spinner";
import { Button, buttonVariants } from "../../components/ui/button.js";
import type { BrowserSessionProjectionV1 } from "../../pilot/generated/types.gen.js";
import { getAgentV2 } from "../../pilot/generated-v2/sdk.gen.js";
import type { AgentProjectionV2 } from "../../pilot/generated-v2/types.gen.js";
import { isAgentConfigurationOwner } from "../agent-configuration/agent-configuration.js";
import { personalRuntimeBindingQuery } from "../agent-configuration/personal-runtime-query.js";
import {
	markUserRead,
	pollWhileShown,
	queryUserReading,
	readFailed,
	userReadFailed,
} from "../background-read.js";
import {
	type CollectionReadUnavailable,
	collectionReadFailure,
} from "../collection-read-failure.js";
import { ReadFailureCard } from "../page-state-card.js";
import { RecoveryButton } from "../recovery-button.js";
import {
	ActiveConversation,
	type FirstMessageHandoff,
} from "./active-conversation.js";
import {
	BrowserContextHint,
	type ConnectionNoticeState,
	ConversationConnectionNotice,
	ConversationContextBar,
} from "./conversation-context-bar.js";
import { ConversationReadOnlyToggle } from "./conversation-history-item.js";
import {
	CreateConversationNotice,
	NewConversationComposer,
	PersonalHistory,
	useCreateConversation,
} from "./conversation-navigation.js";
import {
	ConversationReadError,
	type ConversationReadFailure,
	responseFailure,
} from "./execution-detail.js";
import { RecentConversationHistory } from "./recent-conversation-history.js";
import type { ModelSelectionValue } from "./use-conversation-model-autosave.js";

export type ConversationScreenProps = {
	agentId: string;
	conversationId?: string;
	identityKey: string;
	/** 当前登录会话：只用于决定是否显示 Owner 入口，权限仍由 Owner 配置页和服务端校验。 */
	session?: BrowserSessionProjectionV1;
	/** 「我的 Connection」受控入口，与壳层侧栏同一地址；不可用时为空（BR-04）。 */
	connectionUrl?: string;
	view?: "history" | "conversation";
	onViewChange?: (view: "history" | "conversation") => void;
	onConversationChange: (conversationId: string | undefined) => void;
	onAccessDenied?: () => void;
};

/** The React key is an additional UI boundary: drafts, selections and receipts
 * cannot cross a login/session or Agent change. Identity is never sent as input. */
export function ConversationScreen(props: ConversationScreenProps) {
	return (
		<ConversationWorkspace
			key={JSON.stringify([props.identityKey, props.agentId])}
			{...props}
		/>
	);
}

const subtitle = "Web 对话 · 已提交的任务会继续处理。";

function ConversationHeader({
	title,
	headingRef,
	actions,
}: {
	title: string;
	headingRef?: Ref<HTMLHeadingElement>;
	actions?: ReactNode;
}) {
	return (
		<header className="conversation-header">
			<div className="conversation-heading-copy">
				<p className="conversation-eyebrow">工作区 / 对话</p>
				<h1 ref={headingRef} tabIndex={-1}>
					{title}
				</h1>
				<p className="conversation-subtitle">{subtitle}</p>
			</div>
			{actions && <div className="conversation-heading-actions">{actions}</div>}
		</header>
	);
}

/**
 * Agent 读取失败可以重试：网络中断与服务失败（5xx）；无权、其余 HTTP 与响应无效不可重试。读取函数把
 * 传输层失败也写成 ConversationReadError，其他未知错误按不可重试处理，轮询随之停止。
 */
function retryableAgentRead(error: unknown) {
	return (
		error instanceof ConversationReadError &&
		(error.failure.kind === "network" || error.failure.kind === "service")
	);
}

/** Agent 读取失败到公共状态卡的映射：401 → 登录；403、404 等 → 无法访问；网络与 5xx → 可重试（P-01）。 */
function agentReadFailure(
	failure: ConversationReadFailure,
): Pick<CollectionReadUnavailable, "retryable" | "reason"> {
	switch (failure.kind) {
		case "authorization":
			return {
				retryable: false,
				reason: failure.status === 401 ? "authentication-required" : "denied",
			};
		case "invalid":
			return { retryable: false, reason: "invalid-response" };
		case "network":
		case "service":
			return { retryable: true };
		case "http":
			return collectionReadFailure(failure.status);
	}
}

function BackToAgentDirectory() {
	return (
		<Link to="/agents" className={buttonVariants({ variant: "outline" })}>
			返回 Agent 目录
		</Link>
	);
}

/** 设计 notice.warn：Agent 不是「可用 + 就绪」时横跨页头下方，说明历史可读、能否继续编辑草稿。 */
function AgentUnavailableNotice({
	agent,
	canManage,
	refreshing,
	refreshFailed,
	onRefresh,
}: {
	agent: AgentProjectionV2;
	canManage: boolean;
	/** 用户按下「刷新 Agent 状态」后的读取进行中（后台重读不算）。 */
	refreshing: boolean;
	/** 用户发起的刷新失败（503、网络中断等），一直显示到下一次读到 Agent。 */
	refreshFailed: boolean;
	onRefresh: () => unknown;
}) {
	const readOnly = "可以查看历史，暂时不能发送消息。";
	const notice: {
		title: string;
		description: string;
		action?: "owner" | "refresh";
	} =
		agent.managementStatus === "stopped"
			? canManage
				? {
						title: "已停止",
						description: "历史会话仍可查看，Owner 可以重启或修改运行配置。",
						action: "owner",
					}
				: { title: "已停止", description: readOnly }
			: agent.managementStatus === "disabled"
				? // 已停用的 Agent 不能由 Owner 恢复（PRD §6.3），不给 Owner 入口。
					{ title: "已停用", description: readOnly }
				: agent.serviceAvailability === "updating"
					? {
							title: "更新中",
							description: "可以查看历史，草稿仍可编辑；更新完成后才能发送。",
						}
					: agent.serviceAvailability === "starting"
						? {
								title: "启动中",
								description: "可以查看历史，草稿仍可编辑；启动完成后才能发送。",
							}
						: agent.managementStatus === "creating"
							? { title: "创建中", description: readOnly }
							: // 暂时不可用：保留手动重读入口（PRD §6.4 重试提示）。
								{
									title: "暂时不可用",
									description: readOnly,
									action: "refresh",
								};
	return (
		<Alert role="status" tone="warn" className="conversation-unavailable">
			<AlertTitle>{notice.title}</AlertTitle>
			<AlertDescription>{notice.description}</AlertDescription>
			{/* 用户发起的刷新有可见的读取中与失败说明（#3419 N14-12）；后台重读不显示。 */}
			{notice.action === "refresh" && refreshing ? (
				<AlertDescription>正在刷新 Agent 状态…</AlertDescription>
			) : notice.action === "refresh" && refreshFailed ? (
				<AlertDescription role="alert">
					暂时无法刷新 Agent 状态，请稍后重试。
				</AlertDescription>
			) : null}
			{notice.action && (
				<AlertAction>
					{notice.action === "owner" ? (
						<Link
							to="/agents/$agentId/configuration"
							params={{ agentId: agent.agentId }}
							className={buttonVariants({ variant: "outline" })}
						>
							进入 Owner 操作
						</Link>
					) : (
						// 读取中保持可聚焦（aria-disabled）并忽略重复按下；Agent 恢复可用后提示随之卸载：焦点交给
						// 页面 h1，不落到 body，仍不可用或刷新失败时焦点留在按钮上（#3269 N8-3-02、#3419 N14-12）。
						<RecoveryButton
							variant="outline"
							recoveryKey="刷新 Agent 状态"
							busy={refreshing}
							onClick={onRefresh}
						>
							刷新 Agent 状态
						</RecoveryButton>
					)}
				</AlertAction>
			)}
		</Alert>
	);
}

function ConversationWorkspace(props: ConversationScreenProps) {
	const {
		agentId,
		identityKey,
		conversationId,
		session,
		onConversationChange,
		onAccessDenied,
	} = props;
	const queryClient = useQueryClient();
	const instanceId = useId();
	const queryKey = useMemo(
		() => ["conversation-screen-agent", instanceId, identityKey, agentId],
		[instanceId, identityKey, agentId],
	);
	// 失去访问后闭锁页面。Agent 读取被拒时记下失败以选择状态卡；会话、命令等其他来源记为 "access"。
	const [denial, setDenial] = useState<ConversationReadFailure | "access">();
	const denied = denial !== undefined;
	const [internalHistory, setInternalHistory] = useState(false);
	const [recentOpen, setRecentOpen] = useState(false);
	const [includeReadOnly, setIncludeReadOnly] = useState(false);
	// 新会话页的 Connection 提示状态；已有会话由 ActiveConversation 按会话保存。
	const [connectionNotice, setConnectionNotice] =
		useState<ConnectionNoticeState>("needs-auth");
	// 新会话页（无会话参数）的草稿与模型选择：保存在工作区，切换历史视图不丢失（CH-10）。
	const [newDraft, setNewDraft] = useState("");
	const [newModel, setNewModel] = useState<ModelSelectionValue>();
	const newPage = useRef({ draft: newDraft, model: newModel });
	newPage.current = { draft: newDraft, model: newModel };
	// 本次创建由新会话页发起时记录是否要发送首条消息；创建成功后连同草稿交给新会话。
	const createIntent = useRef<{ send: boolean } | undefined>(undefined);
	const [handoff, setHandoff] = useState<
		FirstMessageHandoff & { conversationId: string }
	>();
	const historyPanel = useRef<HTMLElement>(null);
	const historyToggle = useRef<HTMLButtonElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const newConversationButton = useRef<HTMLButtonElement>(null);
	const showHistory =
		props.view === undefined ? internalHistory : props.view === "history";
	const historyExpanded = showHistory || recentOpen;
	function setHistory(value: boolean) {
		setInternalHistory(value);
		props.onViewChange?.(value ? "history" : "conversation");
	}
	function selectConversation(id: string | undefined) {
		setRecentOpen(false);
		setInternalHistory(false);
		historyToggle.current?.focus();
		onConversationChange(id);
	}
	const agentQuery = useQuery({
		queryKey,
		enabled: Boolean(identityKey && agentId) && !denied,
		retry: false,
		gcTime: 0,
		placeholderData: undefined,
		queryFn: async ({ signal }) => {
			// 传输层失败（网络中断）统一写成 ConversationReadError，轮询只对已知的可重试失败继续（#3418）。
			const result = await getAgentV2({
				path: { agentId },
				signal,
				responseStyle: "fields",
				throwOnError: false,
			}).catch(() => {
				signal.throwIfAborted();
				throw new ConversationReadError({ kind: "network" });
			});
			signal.throwIfAborted();
			if (!result.data || result.response?.status !== 200)
				throw new ConversationReadError(
					responseFailure(result.error, result.response?.status),
				);
			const parsed = AgentProjectionV2Schema.safeParse(result.data);
			if (!parsed.success || parsed.data.agentId !== agentId)
				throw new ConversationReadError({ kind: "invalid" });
			return parsed.data;
		},
		// A starting or updating Agent keeps the page read-only; poll so it
		// resumes on its own once ready (same cadence as the Agent page).
		// 轮询按最近一次读到的 Agent 判断：一次可重试的失败（503、网络中断）之后继续按原节奏重读，就绪后横幅
		// 随之收起；无权、不存在与响应无效停止（#3418 N14-05）。
		refetchInterval: (query) =>
			pollWhileShown(query, retryableAgentRead, (agent) =>
				agent.managementStatus === "creating" ||
				agent.serviceAvailability === "starting" ||
				agent.serviceAvailability === "updating"
					? 2000
					: false,
			),
	});
	// 历史面板只在展开（或切换最近对话 / 全部历史）时、以及首次读到 Agent 时聚焦一次；之后 Agent 数据
	// 后台更新（回到标签页重读、「更新中」轮询转就绪）不移动焦点，输入框与历史链接上的焦点保留（#3388 N13-07）。
	const agentLoaded = agentQuery.data !== undefined;
	const ownerId =
		session &&
		agentQuery.data &&
		isAgentConfigurationOwner(agentQuery.data, session)
			? session.user.userId
			: undefined;
	const binding = useQuery(personalRuntimeBindingQuery(ownerId, agentId));
	const personalRuntime = Boolean(ownerId && binding.data?.target);
	const checkingModelSelection = Boolean(
		ownerId &&
			binding.isPending &&
			agentQuery.data?.capabilities.modelSelection,
	);
	const available =
		agentQuery.data?.managementStatus === "available" &&
		(personalRuntime || agentQuery.data.serviceAvailability === "ready");
	const canCreate = available && !checkingModelSelection;
	// 「刷新 Agent 状态」是用户发起的读取（#3419 N14-12）：读取中按钮可聚焦地禁用并显示读取中，失败显示
	// 一行说明直到下一次读到 Agent；回到标签页、轮询等后台重读不算。记录按 Agent 读取范围保存。
	const agentRefresh = useMemo(() => ({ queryKey }), [queryKey]);
	const agentRead = {
		contentAt: agentQuery.dataUpdatedAt,
		failureAt: agentQuery.errorUpdatedAt,
	};
	const refreshingAgent = queryUserReading(agentQuery, agentRefresh);
	const agentRefreshFailed =
		!refreshingAgent && userReadFailed(agentRefresh, agentRead);
	const refreshAgentState = () => {
		markUserRead(agentRefresh, agentQuery.dataUpdatedAt);
		return agentQuery.refetch();
	};
	useLayoutEffect(() => {
		if (agentLoaded && (showHistory || recentOpen))
			historyPanel.current?.focus();
	}, [agentLoaded, showHistory, recentOpen]);
	useLayoutEffect(
		() => () => {
			void queryClient.cancelQueries({ queryKey, exact: true });
			queryClient.removeQueries({ queryKey, exact: true });
		},
		[queryClient, queryKey],
	);
	const deny = useCallback(
		() => setDenial((current) => current ?? "access"),
		[],
	);
	// 命令得到 404 时用它确认：Agent 已停止/停用/更新中时 404 只是「不可用」，不是失去访问权限。
	// 读取失败或结果仍然可用时按原来的方式处理（#2570）。
	const refetchAgent = agentQuery.refetch;
	const verifyAgent = useCallback(async () => {
		const result = await refetchAgent();
		if (result.isError || !result.data) return true;
		return (
			result.data.managementStatus === "available" &&
			(personalRuntime || result.data.serviceAvailability === "ready")
		);
	}, [refetchAgent, personalRuntime]);
	const onCreated = useCallback(
		(id: string) => {
			const intent = createIntent.current;
			createIntent.current = undefined;
			if (intent) {
				const { draft, model } = newPage.current;
				setHandoff({
					conversationId: id,
					text: draft,
					send: intent.send && draft.trim() !== "",
					...(model && !personalRuntime ? { model } : {}),
				});
				setNewDraft("");
				setNewModel(undefined);
			}
			setRecentOpen(false);
			setInternalHistory(false);
			onConversationChange(id);
		},
		[onConversationChange, personalRuntime],
	);
	// 页头「新会话」一步创建会话并进入可输入的 composer（设计 new-chat）。
	const creation = useCreateConversation({
		agentId,
		identityKey,
		available,
		onCreated,
		onDenied: deny,
		verifyAgent,
	});
	/** send=true 表示由新会话页的 composer 提交：创建成功后用原草稿发送首条消息。 */
	function startCreate(send: boolean) {
		if (canCreate && creation.create())
			createIntent.current =
				conversationId === undefined ? { send } : undefined;
	}
	const deniedCallback = useRef(onAccessDenied);
	deniedCallback.current = onAccessDenied;
	useLayoutEffect(() => {
		const error = agentQuery.error;
		if (
			error instanceof ConversationReadError &&
			error.failure.kind === "authorization"
		)
			setDenial((current) => current ?? error.failure);
	}, [agentQuery.error]);
	useLayoutEffect(() => {
		if (!denied) return;
		void queryClient.cancelQueries({ queryKey, exact: true });
		queryClient.removeQueries({ queryKey, exact: true });
		deniedCallback.current?.();
	}, [denied, queryClient, queryKey]);
	const observedAgent = agentQuery.data;
	// 外接设备由供应方管理模型，平台对话不向托管 Runtime 读取模型目录或保存模型选择。
	const agent =
		(personalRuntime || checkingModelSelection) &&
		observedAgent?.capabilities.modelSelection
			? {
					...observedAgent,
					capabilities: {
						...observedAgent.capabilities,
						modelSelection: false,
					},
				}
			: observedAgent;
	// 已显示 Agent 之后，轮询或后台重读读到不可重试的失败（404 等其余 HTTP、响应无效）同样换成读取失败卡，
	// 与 /agents/:id 一致（#3387、#3433 N15-04）：TanStack Query 保留上一次的 Agent，不能据此继续显示工作区。
	// 401 / 403 由上面的闭锁接手；可重试的失败（503、网络中断）继续显示工作区。「刷新 Agent 状态」的失败
	// 只在横幅内说明（N14-12），这里不按用户发起的读取替换页面。
	const agentFailed = readFailed(agentQuery, retryableAgentRead);
	const replaced = denied || agentFailed;
	// #3267 N8-1-10：页面在使用中（已显示 Agent 工作区）转为访问失效或读取失败时，整块换成提示，原来的
	// 焦点（发送按钮、输入框）随之卸载；焦点已落到 body 时交给页面 h1，不让读屏与 Tab 从页首重来。
	const workspaceShown = useRef(false);
	const deniedHeading = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		if (!replaced) {
			if (identityKey && agent) workspaceShown.current = true;
			return;
		}
		if (!workspaceShown.current) return;
		workspaceShown.current = false;
		const focused = document.activeElement;
		if (!focused || focused === document.body || !focused.isConnected)
			deniedHeading.current?.focus();
	}, [replaced, identityKey, agent]);
	if (replaced || !identityKey || !agent)
		return (
			<section className="chat-layout">
				<ConversationHeader title="对话" headingRef={deniedHeading} />
				{typeof denial === "object" ? (
					// Agent 读取被拒（401/403）：与 Agent 详情同一套状态卡（P-01）。
					<ReadFailureCard
						failure={agentReadFailure(denial)}
						deniedDescription="Agent 不存在，或你没有访问权限。"
						unavailableDescription="暂时无法读取 Agent，请稍后重试。"
						back={<BackToAgentDirectory />}
						// 401「重新登录」确认会话仍有效：只解除这一次 Agent 读取失败的闭锁，Agent 随即
						// 由服务端重新读取与鉴权；再次失败会重新闭锁（W-03）。
						onStillValid={() =>
							setDenial((current) => (current === denial ? undefined : current))
						}
					/>
				) : denied || !identityKey ? (
					<Alert tone="danger" role="alert">
						<AlertDescription>
							当前登录或访问权限已失效，请重新登录或返回 Agent 目录。
						</AlertDescription>
						<AlertAction>
							<BackToAgentDirectory />
						</AlertAction>
					</Alert>
				) : agentQuery.isPending ? (
					<LoadingLine>正在读取 Agent…</LoadingLine>
				) : (
					<ReadFailureCard
						failure={agentReadFailure(
							agentQuery.error instanceof ConversationReadError
								? agentQuery.error.failure
								: { kind: "network" },
						)}
						deniedDescription="Agent 不存在，或你没有访问权限。"
						unavailableDescription="暂时无法读取 Agent，请稍后重试。"
						back={<BackToAgentDirectory />}
						onRetry={() => void agentQuery.refetch()}
						retrying={agentQuery.isFetching}
						retryLabel="重新读取"
					/>
				)}
			</section>
		);
	const selfManaged =
		agent.source.kind === "custom" &&
		agent.source.interactionMode === "self-managed";
	const canManage =
		session !== undefined &&
		(isAgentConfigurationOwner(agent, session) ||
			session.user.roles.includes("system_admin"));
	return (
		<section className="chat-layout">
			<ConversationHeader
				title={agent.name}
				headingRef={heading}
				actions={
					<>
						<Button
							variant="outline"
							ref={historyToggle}
							className="conversation-history-toggle"
							aria-expanded={historyExpanded}
							aria-controls={`${instanceId}-history`}
							onClick={() => {
								if (historyExpanded) {
									setRecentOpen(false);
									setHistory(false);
									historyToggle.current?.focus();
								} else {
									setRecentOpen(true);
								}
							}}
						>
							{historyExpanded ? (
								<ArrowLeft aria-hidden="true" />
							) : (
								<History aria-hidden="true" />
							)}
							{historyExpanded ? "返回对话" : "个人历史"}
						</Button>
						<Button
							ref={newConversationButton}
							variant="outline"
							disabled={!canCreate || selfManaged || creation.busy}
							// 创建进行中是可聚焦的禁用，焦点留在「新会话」上（#3242 K7-02）。
							focusableWhenDisabled={creation.busy}
							onClick={() => startCreate(false)}
						>
							<Plus aria-hidden="true" />
							新会话
						</Button>
					</>
				}
			/>
			{!available && !checkingModelSelection && (
				<AgentUnavailableNotice
					agent={agent}
					canManage={canManage}
					refreshing={refreshingAgent}
					refreshFailed={agentRefreshFailed}
					onRefresh={refreshAgentState}
				/>
			)}
			{conversationId && !selfManaged && (
				<CreateConversationNotice
					creation={creation}
					retryFocus={newConversationButton}
				/>
			)}
			<div className="conversation-columns" data-history-open={historyExpanded}>
				<div className="chat-workspace">
					{selfManaged ? (
						<p>此 Agent 使用自有交互入口，请从 Agent 详情进入。</p>
					) : conversationId ? (
						<ActiveConversation
							key={conversationId}
							{...props}
							agent={agent}
							available={available}
							checkingModelSelection={checkingModelSelection}
							onDenied={deny}
							refreshAgent={() => void agentQuery.refetch()}
							verifyAgent={verifyAgent}
							focusFallback={heading}
							firstMessage={
								handoff?.conversationId === conversationId ? handoff : undefined
							}
							onFirstMessageTaken={() => setHandoff(undefined)}
						/>
					) : (
						<div className="chat-thread space-y-5">
							<ConversationContextBar
								connection={agent.capabilities.connection}
								browser={Boolean(agent.capabilities.browser)}
							>
								{agent.capabilities.connection && (
									<ConversationConnectionNotice
										url={props.connectionUrl}
										state={connectionNotice}
										onOpen={() => setConnectionNotice("handoff")}
									/>
								)}
								{agent.capabilities.browser && <BrowserContextHint />}
							</ConversationContextBar>
							<NewConversationComposer
								agent={agent}
								available={available}
								canCreate={canCreate}
								creation={creation}
								draft={newDraft}
								onDraftChange={setNewDraft}
								model={newModel}
								onModelChange={setNewModel}
								onSubmit={() => startCreate(true)}
							/>
						</div>
					)}
				</div>
				<aside
					ref={historyPanel}
					id={`${instanceId}-history`}
					aria-label="对话历史"
					tabIndex={-1}
					className="conversation-history-panel"
				>
					<ConversationReadOnlyToggle
						checked={includeReadOnly}
						onChange={setIncludeReadOnly}
					/>
					{showHistory ? (
						<PersonalHistory
							includeReadOnly={includeReadOnly}
							agentId={agentId}
							identityKey={identityKey}
							current={conversationId}
							onSelect={selectConversation}
							onDenied={deny}
						/>
					) : (
						<RecentConversationHistory
							includeReadOnly={includeReadOnly}
							agentId={agentId}
							conversationId={conversationId}
							identityKey={identityKey}
							onSelect={selectConversation}
						/>
					)}
					<div className="history-scope-actions">
						<Button
							variant="ghost"
							onClick={() => {
								setRecentOpen(showHistory);
								setHistory(!showHistory);
							}}
						>
							{showHistory ? "最近对话" : "此 Agent 的全部历史"}
						</Button>
					</div>
				</aside>
			</div>
		</section>
	);
}
