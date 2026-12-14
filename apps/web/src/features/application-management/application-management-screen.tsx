import { AlertCircle, LogIn, RefreshCw } from "lucide-react";
import {
	type FormEvent,
	type Ref,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Empty, EmptyDescription, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLegend } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingLine } from "@/components/ui/spinner";
import { Timestamp } from "@/components/ui/timestamp";
import { revealAndFocus } from "@/hooks/use-result-focus";
import { withObjectName } from "@/lib/accessible-name";
import type { ApplicationMetadataV1 } from "../../pilot/generated-v2/types.gen.js";
import {
	type PersonalApiCredentialScope,
	personalApiCredentialScopeLabels,
	personalApiCredentialScopes,
} from "../api-credentials/api-credentials.js";
import {
	DirectoryNameText,
	DirectoryReadAlert,
	useDirectoryNames,
} from "../directory-names.js";
import { RecoveryButton } from "../recovery-button.js";
import {
	type DeliveryIntent,
	type DeliveryMetadata,
	type DeliveryRegistration,
	readCredentialDelivery,
} from "./application-credential-delivery.js";
import { ApplicationCredentialList } from "./application-credential-list.js";
import { ApplicationCredentialResult } from "./application-credential-result.js";
import type { ApplicationManagementState } from "./application-management.js";

export type ApplicationManagementViewState =
	| ApplicationManagementState
	| { kind: "loading" | "denied" };

type ApplicationManagementScreenProps = {
	state: ApplicationManagementViewState;
	onRetry?: () => void;
	/** 应用读取 401 时的「重新登录」：经壳层确认会话，仍有效时重读（W-03，#3292 N9-3-04）。 */
	onRelogin?: () => void;
	/** 应用重读进行中：「重新加载」保持可聚焦的禁用（读取失败作为数据返回，提示在重读期间保留）。 */
	retrying?: boolean;
	onOpenApplication?: (applicationId: string) => void;
	onRegister?: (name: string) => Promise<ApplicationMetadataV1>;
	onDisable?: (applicationId: string) => Promise<ApplicationMetadataV1>;
	onIssueCredential?: (
		input: DeliveryRegistration,
	) => Promise<DeliveryMetadata>;
	isRegistering?: boolean;
	isDisabling?: boolean;
	isIssuingCredential?: boolean;
	actionError?: unknown;
	/** 页头「创建应用凭证」跳到这里时聚焦的分区标题。 */
	headingRef?: Ref<HTMLHeadingElement>;
};

const defaultScopes: PersonalApiCredentialScope[] = ["agent:read"];

function errorMessage(error: unknown, fallback: string) {
	return error instanceof Error && error.message ? error.message : fallback;
}

function unavailableMessage(
	state: Extract<ApplicationManagementViewState, { kind: "unavailable" }>,
) {
	if (state.reason === "authentication-required")
		return "登录状态已失效，请重新登录后再试。";
	if (state.reason === "denied") return "当前账号无权管理应用。";
	if (state.reason === "not-found")
		return "找不到这个应用，或当前账号不是负责人。";
	if (state.reason === "invalid-response")
		return "服务返回的应用数据无法识别，请联系管理员。";
	return state.retryable
		? "暂时无法读取应用，请稍后重试。"
		: "当前无法读取应用。";
}

export function ApplicationManagementScreen({
	state,
	onRetry,
	onRelogin,
	retrying = false,
	onOpenApplication,
	onRegister,
	onDisable,
	onIssueCredential,
	isRegistering = false,
	isDisabling = false,
	isIssuingCredential = false,
	actionError,
	headingRef,
}: ApplicationManagementScreenProps) {
	const headingId = useId();
	const [name, setName] = useState("");
	const [applicationId, setApplicationId] = useState("");
	const focusTitleAfterDisable = useRef(false);
	// 注册进行中「注册应用」是可聚焦的禁用（#3242 K7-02）；注册成功后表单随状态切换卸载，
	// 焦点交给新应用详情的应用名标题（D2-59），不落到 body。
	const focusTitleAfterRegister = useRef(false);
	// 「签发应用凭证」失败的 actionError 在分区顶部，表单与按钮在下方：失败提示出现后滚入视口并接过
	// 焦点；staleError 是签发前已显示的失败（#3269 N8-3-09）。
	const actionAlert = useRef<HTMLDivElement>(null);
	const pendingIssueReveal = useRef<{ staleError: unknown } | null>(null);
	useEffect(() => {
		const pending = pendingIssueReveal.current;
		if (!pending || !actionError || actionError === pending.staleError) return;
		pendingIssueReveal.current = null;
		revealAndFocus(actionAlert.current);
	}, [actionError]);
	const issueCredential: typeof onIssueCredential = onIssueCredential
		? async (input) => {
				pendingIssueReveal.current = { staleError: actionError };
				const result = await onIssueCredential(input);
				pendingIssueReveal.current = null;
				return result;
			}
		: undefined;

	async function submitRegistration(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!onRegister || !name.trim() || isRegistering) return;
		try {
			focusTitleAfterRegister.current = true;
			await onRegister(name.trim());
			setName("");
		} catch {
			focusTitleAfterRegister.current = false;
		}
	}

	return (
		// API 凭证页的一个分区：页面只有一个 h1，这里是 h2，其下的小节用 h3。
		<section aria-labelledby={headingId} className="settings-surface space-y-6">
			<div className="section-heading">
				<div>
					<h2 id={headingId} ref={headingRef} tabIndex={-1}>
						应用管理
					</h2>
					<p>
						应用责任人可以维护自己的应用和凭证元数据。应用凭证材料始终通过受控投递，不会从管理响应中返回。
					</p>
				</div>
			</div>

			{actionError ? (
				<Alert
					ref={actionAlert}
					tabIndex={-1}
					tone="danger"
					role="alert"
					icon={<AlertCircle aria-hidden="true" />}
					className="action-reveal"
				>
					<AlertDescription>
						{errorMessage(actionError, "应用操作失败，请稍后重试。")}
					</AlertDescription>
				</Alert>
			) : null}
			{onOpenApplication && state.kind !== "denied" ? (
				<form
					className="max-w-xl space-y-4 border-border border-t pt-5"
					onSubmit={(event) => {
						event.preventDefault();
						if (applicationId.trim()) onOpenApplication(applicationId.trim());
					}}
				>
					<h3 className="font-semibold text-base">打开既有应用</h3>
					<Field>
						<Label htmlFor={`${headingId}-application`}>既有应用 ID</Label>
						<Input
							id={`${headingId}-application`}
							value={applicationId}
							onChange={(event) => setApplicationId(event.target.value)}
							required
							aria-describedby={`${headingId}-application-hint`}
						/>
						<p
							id={`${headingId}-application-hint`}
							className="text-muted-foreground text-sm"
						>
							输入你负责的应用 ID，读取详情后再管理凭证。
						</p>
					</Field>
					<Button type="submit" disabled={!applicationId.trim()}>
						打开应用
					</Button>
				</form>
			) : null}

			{state.kind === "loading" ? (
				<LoadingLine className="py-8">正在读取应用…</LoadingLine>
			) : null}
			{state.kind === "denied" ? (
				<Alert tone="warn">
					<AlertDescription>当前账号无权管理应用。</AlertDescription>
				</Alert>
			) : null}
			{state.kind === "unavailable" ? (
				<Alert tone="danger" role="alert">
					<AlertDescription>{unavailableMessage(state)}</AlertDescription>
					{/* 重读期间失败提示保留、按钮可聚焦地禁用；恢复后提示与按钮卸载：本分区在页面底部，焦点
					    交给「应用管理」标题而不是页面 h1，仍失败时留在按钮上（RecoveryButton，#3269 N8-3-02）。 */}
					{state.retryable && onRetry ? (
						<AlertAction>
							{/* 与上方个人凭证列表的「重新加载」可能同时出现：名称带分区名，可见文字不变（D2-58，#3329 N10-3-01）。 */}
							<RecoveryButton
								variant="outline"
								recoveryKey={withObjectName("重新加载", "应用管理")}
								aria-label={withObjectName("重新加载", "应用管理")}
								recoveryTarget={() => document.getElementById(headingId)}
								busy={retrying}
								onClick={onRetry}
							>
								<RefreshCw aria-hidden="true" data-icon="inline-start" />
								重新加载
							</RecoveryButton>
						</AlertAction>
					) : state.reason === "authentication-required" && onRelogin ? (
						<AlertAction>
							{/* 与上方个人凭证列表的「重新登录」可能同时出现：名称带分区名（D2-58）。 */}
							<RecoveryButton
								variant="outline"
								recoveryKey={withObjectName("重新登录", "应用管理")}
								aria-label={withObjectName("重新登录", "应用管理")}
								recoveryTarget={() => document.getElementById(headingId)}
								busy={retrying}
								onClick={onRelogin}
							>
								<LogIn aria-hidden="true" data-icon="inline-start" />
								重新登录
							</RecoveryButton>
						</AlertAction>
					) : null}
				</Alert>
			) : null}
			{state.kind === "empty" ? (
				<form
					className="max-w-xl space-y-5 border-border border-t pt-5"
					onSubmit={submitRegistration}
				>
					<div>
						<h3 className="font-semibold text-base">注册一个应用</h3>
						<p className="mt-1 text-muted-foreground text-sm">
							应用负责人由当前登录会话决定，无需填写负责人。
						</p>
					</div>
					<Field>
						<Label htmlFor={`${headingId}-name`}>应用名称</Label>
						<Input
							id={`${headingId}-name`}
							value={name}
							onChange={(event) => setName(event.target.value)}
							maxLength={128}
							required
							aria-describedby={`${headingId}-name-hint`}
						/>
						<p
							id={`${headingId}-name-hint`}
							className="text-muted-foreground text-xs"
						>
							使用团队成员能识别的名称。
						</p>
					</Field>
					<Button
						type="submit"
						disabled={!onRegister || !name.trim() || isRegistering}
						focusableWhenDisabled={isRegistering}
					>
						{isRegistering ? "正在注册…" : "注册应用"}
					</Button>
				</form>
			) : null}
			{state.kind === "ready" ? (
				<ApplicationDetails
					key={JSON.stringify([
						state.application.applicationId,
						state.application.authorizationRevision,
						state.application.status,
					])}
					application={state.application}
					onDisable={
						onDisable
							? (applicationId) => {
									focusTitleAfterDisable.current = true;
									return onDisable(applicationId).catch((error: unknown) => {
										// 停用失败时不保留焦点标记，避免之后的状态变化抢焦点。
										focusTitleAfterDisable.current = false;
										throw error;
									});
								}
							: undefined
					}
					consumeTitleFocus={() => {
						const pendingFocus = focusTitleAfterDisable.current;
						focusTitleAfterDisable.current = false;
						return pendingFocus;
					}}
					consumeRegisteredFocus={() => {
						const pendingFocus = focusTitleAfterRegister.current;
						focusTitleAfterRegister.current = false;
						return pendingFocus;
					}}
					isDisabling={isDisabling}
					onIssueCredential={issueCredential}
					isIssuingCredential={isIssuingCredential}
				/>
			) : null}
		</section>
	);
}

type ApplicationDetailsProps = {
	application: ApplicationMetadataV1;
	onDisable?: (applicationId: string) => Promise<ApplicationMetadataV1>;
	// 停用成功后详情会按新状态重新挂载，由它把焦点放回应用名标题。
	consumeTitleFocus?: () => boolean;
	// 注册成功后新应用的详情挂载，同样把焦点放到应用名标题。
	consumeRegisteredFocus?: () => boolean;
	isDisabling: boolean;
	onIssueCredential?: ApplicationManagementScreenProps["onIssueCredential"];
	isIssuingCredential: boolean;
};

function ApplicationDetails(props: ApplicationDetailsProps) {
	const { application } = props;
	const id = useId();
	const disabled = application.status === "disabled";
	const title = useRef<HTMLHeadingElement>(null);
	const disableTrigger = useRef<HTMLButtonElement>(null);
	const { consumeRegisteredFocus, consumeTitleFocus } = props;
	useEffect(() => {
		if (disabled && consumeTitleFocus?.()) title.current?.focus();
	}, [consumeTitleFocus, disabled]);
	useEffect(() => {
		if (consumeRegisteredFocus?.()) title.current?.focus();
	}, [consumeRegisteredFocus]);
	const active = useRef(false);
	const pending = useRef(false);
	const [recipientType, setRecipientType] = useState<"user" | "application">(
		"user",
	);
	const [recipientId, setRecipientId] = useState("");
	const [credentialId, setCredentialId] = useState("");
	const [scopes, setScopes] =
		useState<PersonalApiCredentialScope[]>(defaultScopes);
	const [expiresAt, setExpiresAt] = useState("");
	const [operation, setOperation] = useState<"issue" | "rotate">("issue");
	const [credentialResult, setCredentialResult] =
		useState<DeliveryMetadata | null>(null);
	const [prepareFailure, setPrepareFailure] = useState<DeliveryRegistration>();
	const [statusRead, setStatusRead] = useState<"idle" | "busy" | "failed">(
		"idle",
	);
	const statusRequest = useRef<AbortController | undefined>(undefined);
	const [submitting, setSubmitting] = useState(false);
	const [credentialRefresh, setCredentialRefresh] = useState(0);
	// G4-26：签发或轮换成功后焦点交给「应用凭证结果」标题，不随提交按钮的禁用落到 body。
	const resultHeading = useRef<HTMLHeadingElement>(null);
	const focusResult = useRef(false);
	useEffect(() => {
		if (!credentialResult || !focusResult.current) return;
		focusResult.current = false;
		resultHeading.current?.focus();
	}, [credentialResult]);
	// 负责人与凭证接收用户合并读取一次目录，页面不显示用户 ID。
	const recipient = credentialResult?.recipient;
	const userNames = useDirectoryNames("user", [
		application.responsibleUserId,
		...(recipient?.principalType === "user" ? [recipient.principalId] : []),
	]);
	useLayoutEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
			statusRequest.current?.abort();
		};
	}, []);

	async function submitCredential(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (
			disabled ||
			pending.current ||
			credentialResult ||
			prepareFailure ||
			props.isIssuingCredential ||
			!props.onIssueCredential ||
			scopes.length === 0 ||
			!recipientId.trim()
		)
			return;
		if (operation === "rotate" && !credentialId.trim()) return;
		const request = {
			recipient: {
				principalType: recipientType,
				principalId: recipientId.trim(),
			},
			scopes,
			expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
		};
		const body: DeliveryIntent =
			operation === "issue"
				? { ...request, operation }
				: { ...request, operation, credentialId: credentialId.trim() };
		await registerIntent({
			applicationId: application.applicationId,
			body,
			idempotencyKey: crypto.randomUUID(),
		});
	}

	async function registerIntent(registration: DeliveryRegistration) {
		if (pending.current || !props.onIssueCredential) return;
		pending.current = true;
		setSubmitting(true);
		try {
			const result = await props.onIssueCredential(registration);
			if (
				active.current &&
				result.applicationId === application.applicationId
			) {
				focusResult.current = true;
				setCredentialResult(result);
				setPrepareFailure(undefined);
			}
		} catch {
			if (active.current) setPrepareFailure(registration);
		} finally {
			pending.current = false;
			if (active.current) {
				setSubmitting(false);
				setCredentialRefresh((value) => value + 1);
			}
		}
	}

	function toggleScope(scope: PersonalApiCredentialScope) {
		setScopes((current) =>
			current.includes(scope)
				? current.filter((value) => value !== scope)
				: [...current, scope],
		);
	}

	function prepareRotation() {
		if (!credentialResult) return;
		setOperation("rotate");
		setCredentialId(credentialResult.credentialId);
		setRecipientType(credentialResult.recipient.principalType);
		setRecipientId(credentialResult.recipient.principalId);
		setScopes(credentialResult.scopes);
		const expiry = credentialResult.credentialExpiresAt;
		setExpiresAt(
			expiry
				? new Date(
						new Date(expiry).getTime() -
							new Date(expiry).getTimezoneOffset() * 60_000,
					)
						.toISOString()
						.slice(0, -1)
				: "",
		);
		setCredentialResult(null);
		setStatusRead("idle");
	}

	async function readOriginalDelivery() {
		if (!credentialResult || statusRequest.current) return;
		const controller = new AbortController();
		statusRequest.current = controller;
		setStatusRead("busy");
		try {
			const { metadata: result } = await readCredentialDelivery(
				credentialResult,
				controller.signal,
				credentialResult,
			);
			if (controller.signal.aborted) return;
			setCredentialResult(result);
			setStatusRead("idle");
			setCredentialRefresh((value) => value + 1);
		} catch {
			if (!controller.signal.aborted) setStatusRead("failed");
		} finally {
			statusRequest.current = undefined;
		}
	}
	return (
		<div className="space-y-6">
			<div className="border-border border-t pt-5">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div>
						<div className="flex flex-wrap items-center gap-2">
							{/* 设计 h3 17px / 650 / 1.4，说明与「应用 ID」13px（V-22）。 */}
							<h3
								ref={title}
								tabIndex={-1}
								className="application-section-title"
							>
								{application.name}
							</h3>
							<Badge tone={disabled ? "red" : "green"}>
								{disabled ? "已停用" : "运行中"}
							</Badge>
						</div>
						<p className="mt-2 text-[13px] text-muted-foreground">
							应用 ID：
							<code className="[overflow-wrap:anywhere]">
								{application.applicationId}
							</code>
						</p>
					</div>
					{!disabled && props.onDisable ? (
						<ConfirmDialog
							disabled={props.isDisabling}
							trigger={
								// 停用进行中是可聚焦的禁用（aria-disabled）：确认后焦点回到这里、不落到 body，
								// 停用成功、详情按新状态重新挂载后再交给应用名标题（D2-59，#3292 N9-3-06）。
								<Button
									ref={disableTrigger}
									variant="outline"
									type="button"
									focusableWhenDisabled={props.isDisabling}
									aria-label={withObjectName(
										props.isDisabling ? "正在停用…" : "停用应用",
										application.name,
									)}
								>
									{/* 设计 outline「停用应用」不带图标（V-23）。 */}
									{props.isDisabling ? "正在停用…" : "停用应用"}
								</Button>
							}
							title="停用这个应用？"
							subject={{ name: application.name }}
							description="停用后平台拒绝该应用的新任务，并向进行中的任务发出取消请求；已发生的外部效果不会撤回。"
							confirmLabel="停用应用"
							// 取消、Escape 与确认后都回到触发按钮（同撤销凭证、禁用员工）；成功后的标题焦点由
							// consumeTitleFocus 在重新挂载时接手。
							finalFocus={disableTrigger}
							onConfirm={() =>
								// 失败由 actionError 就地呈现。
								void props
									.onDisable?.(application.applicationId)
									.catch(() => undefined)
							}
						/>
					) : null}
				</div>
				{/* 设计 dl.facts：标签列 150px 的两列事实行，13px（V-21）。 */}
				<dl className="review-facts application-facts">
					<dt>负责人</dt>
					<dd>
						<DirectoryNameText
							name={userNames.resolve(application.responsibleUserId)}
							status={userNames.status}
						/>
					</dd>
					<dt>创建时间</dt>
					<dd>
						<Timestamp value={application.createdAt} />
					</dd>
					<dt>更新时间</dt>
					<dd>
						<Timestamp value={application.updatedAt} />
					</dd>
				</dl>
			</div>
			<DirectoryReadAlert
				names={[userNames]}
				recoveryTarget={() => title.current}
			/>
			<ApplicationCredentialList
				key={credentialRefresh}
				applicationId={application.applicationId}
			/>
			{credentialResult ? (
				<ApplicationCredentialResult
					headingRef={resultHeading}
					names={userNames}
					onRead={() => void readOriginalDelivery()}
					readState={statusRead}
					onNewIntent={() => {
						setStatusRead("idle");
						setCredentialResult(null);
					}}
					result={credentialResult}
					onPrepareRotation={
						props.onIssueCredential && credentialResult.status === "accepted"
							? prepareRotation
							: undefined
					}
				/>
			) : null}
			{disabled ? (
				<Empty>
					<EmptyTitle>应用已停用</EmptyTitle>
					<EmptyDescription>停用后不能再签发或轮换应用凭证。</EmptyDescription>
				</Empty>
			) : prepareFailure ? (
				<Alert tone="warn" role="alert">
					<AlertDescription>
						无法核实登记结果。请先核对原登记。请求 ID{" "}
						<code>{prepareFailure.idempotencyKey}</code>。
					</AlertDescription>
					<AlertAction className="flex flex-wrap gap-2">
						<Button
							type="button"
							variant="outline"
							disabled={submitting}
							focusableWhenDisabled={submitting}
							onClick={() =>
								void registerIntent({ ...prepareFailure, lookupOnly: true })
							}
						>
							{submitting ? "正在核对原登记…" : "核对原登记"}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={submitting}
							onClick={() => setPrepareFailure(undefined)}
						>
							开始新交付意图
						</Button>
					</AlertAction>
				</Alert>
			) : !credentialResult ? (
				<form
					className="max-w-3xl space-y-5 border-border border-t pt-5"
					onSubmit={submitCredential}
				>
					<div>
						<h3 className="application-section-title">应用凭证元数据</h3>
						<p className="mt-2 text-[13px] text-muted-foreground">
							当前接口只返回元数据。接收者需要独立材料授权，并在交付期限内前往接收区。
						</p>
					</div>
					<fieldset className="space-y-3">
						<FieldLegend>操作</FieldLegend>
						<div className="flex flex-wrap gap-2">
							<Button
								type="button"
								aria-pressed={operation === "issue"}
								variant={operation === "issue" ? "secondary" : "outline"}
								onClick={() => setOperation("issue")}
							>
								签发
							</Button>
							<Button
								type="button"
								aria-pressed={operation === "rotate"}
								variant={operation === "rotate" ? "secondary" : "outline"}
								onClick={() => setOperation("rotate")}
							>
								轮换
							</Button>
						</div>
					</fieldset>
					{operation === "rotate" ? (
						<Field>
							<Label htmlFor={`${id}-credential`}>要轮换的凭证 ID</Label>
							<Input
								id={`${id}-credential`}
								value={credentialId}
								onChange={(event) => setCredentialId(event.target.value)}
								required
							/>
						</Field>
					) : null}
					<div className="grid gap-4 sm:grid-cols-2">
						<fieldset className="space-y-2">
							<FieldLegend>接收主体类型</FieldLegend>
							<div className="flex gap-2">
								<Button
									type="button"
									aria-pressed={recipientType === "user"}
									variant={recipientType === "user" ? "secondary" : "outline"}
									onClick={() => setRecipientType("user")}
								>
									用户
								</Button>
								<Button
									type="button"
									aria-pressed={recipientType === "application"}
									variant={
										recipientType === "application" ? "secondary" : "outline"
									}
									onClick={() => setRecipientType("application")}
								>
									应用
								</Button>
							</div>
						</fieldset>
						<Field>
							<Label htmlFor={`${id}-recipient`}>接收主体 ID</Label>
							<Input
								id={`${id}-recipient`}
								value={recipientId}
								onChange={(event) => setRecipientId(event.target.value)}
								required
							/>
						</Field>
					</div>
					{/* 与个人凭证签发表单同页，分组与字段名称带上对象以便区分（N-12）。 */}
					<fieldset
						className="space-y-3"
						aria-label={withObjectName("权限范围", "应用凭证")}
					>
						<FieldLegend>权限范围</FieldLegend>
						<div className="grid gap-2 sm:grid-cols-2">
							{personalApiCredentialScopes.map((scope) => {
								const checkboxId = `${id}-${scope.replace(":", "-")}`;
								return (
									<div
										key={scope}
										className="flex min-h-11 items-center gap-2 rounded-[10px] border px-3 py-2 text-sm"
									>
										{/* 签发个人凭证区也有同名权限复选框：名称为「{权限}：{应用名}」（E3-16，同 C2-19），
										    取自下方隐藏文本，以可见标签文字开头；可见文字与点击标签切换不变。 */}
										<Checkbox
											id={checkboxId}
											aria-labelledby={`${checkboxId}-name`}
											checked={scopes.includes(scope)}
											onCheckedChange={() => toggleScope(scope)}
										/>
										<Label htmlFor={checkboxId} variant="option">
											{personalApiCredentialScopeLabels[scope]}
										</Label>
										<span id={`${checkboxId}-name`} hidden>
											{withObjectName(
												personalApiCredentialScopeLabels[scope],
												application.name,
											)}
										</span>
										<code className="ml-auto text-[11px] text-muted-foreground">
											{scope}
										</code>
									</div>
								);
							})}
						</div>
						{scopes.length === 0 ? (
							<Alert tone="danger" role="alert">
								<AlertDescription>至少选择一项权限范围。</AlertDescription>
							</Alert>
						) : null}
					</fieldset>
					<Field>
						<Label htmlFor={`${id}-expiry`}>过期时间（可选）</Label>
						<Input
							id={`${id}-expiry`}
							type="datetime-local"
							aria-label={withObjectName("过期时间（可选）", "应用凭证")}
							step="0.001"
							value={expiresAt}
							onChange={(event) => setExpiresAt(event.target.value)}
						/>
					</Field>
					{/* 提交中用 aria-disabled 保持可聚焦（同 RecoveryButton），焦点不在提交期间落到 body（G4-26）；
					    表单 onSubmit 另有 pending 守卫，不会重复提交。 */}
					<Button
						type="submit"
						disabled={
							!props.onIssueCredential ||
							scopes.length === 0 ||
							!recipientId.trim() ||
							(operation === "rotate" && !credentialId.trim()) ||
							props.isIssuingCredential ||
							submitting
						}
						focusableWhenDisabled={props.isIssuingCredential || submitting}
					>
						{props.isIssuingCredential || submitting
							? "正在提交…"
							: operation === "issue"
								? "登记签发意图"
								: "登记轮换意图"}
					</Button>
				</form>
			) : null}
		</div>
	);
}
