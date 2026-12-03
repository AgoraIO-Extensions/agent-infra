import { Send } from "lucide-react";
import {
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Button } from "../../components/ui/button.js";
import { Label } from "../../components/ui/label.js";
import { Textarea } from "../../components/ui/textarea.js";
import {
	ComposerModelControls,
	type ComposerModelControlsProps,
} from "./composer-model-controls.js";
import {
	type CapabilityComposer,
	CapabilityMenu,
	CapabilitySelection,
	CapabilityTrigger,
	capabilityComboboxProps,
	catalogAvailable,
} from "./conversation-capability-menu.js";
import {
	type CapabilityInvocationBody,
	type CapabilitySelectionV1,
	type ConversationCapabilityV1,
	capabilityQuery,
	prepareCapabilityInvocation,
} from "./conversation-capability-picker.js";
import {
	SkillControlFilePicker,
	type SkillControlFilePickerProps,
} from "./conversation-skill-control-files.js";

/** 设计 isCompactChatSettings：composer 宽 ≤440 时进入紧凑态。 */
const compactComposerWidth = 440;

function useCompactComposer(form: RefObject<HTMLFormElement | null>) {
	const [compact, setCompact] = useState(false);
	useLayoutEffect(() => {
		const element = form.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		const measure = () =>
			setCompact(element.getBoundingClientRect().width <= compactComposerWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [form]);
	return compact;
}

export type ConversationComposerProps = {
	composerId: string;
	textarea: RefObject<HTMLTextAreaElement | null>;
	draft: string;
	draftDisabled: boolean;
	/**
	 * 消息或命令提交进行中（#3242 K7-02）：输入框只读并标为 aria-disabled、发送按钮为可聚焦的禁用，
	 * 焦点不随禁用落到 body；结束后焦点已落到 body 或停在禁用的发送按钮上时回到输入框。
	 */
	draftBusy?: boolean;
	/** 普通消息与能力调用共同的发送前提（会话就绪、没有挂起命令、模型设置已保存等）。 */
	submitReady: boolean;
	hasAttachments?: boolean;
	/** 能力调用额外要求没有进行中的回复。 */
	invokeReady: boolean;
	sendLabel: string;
	capability: CapabilityComposer;
	/** 已选 Skill 的控制文件（Invocation V2）；命令不获得上传入口。 */
	skillControlFiles?: SkillControlFilePickerProps & {
		ready: boolean;
		attachmentIds: readonly string[];
	};
	model?: ComposerModelControlsProps;
	savedCommandSelection?: CapabilitySelectionV1;
	/** 不可重试的模型保存失败原因，显示在工具栏上方。 */
	modelFailure?: string;
	/** 输入框的补充说明（例如「提交结果尚未确认」），被禁用时读屏仍能读到原因。 */
	draftDescribedBy?: string;
	/** 发送按钮的补充说明（例如发送后进入排队，#3376）。 */
	sendDescribedBy?: string;
	formAttributes: Record<`data-${string}`, string>;
	onSendMessage: () => void;
	onInvokeCapability: (
		body: CapabilityInvocationBody,
		selected: ConversationCapabilityV1,
	) => void;
};

/**
 * 设计 .composer：唯一的输入框承载消息与 / 命令搜索；工具栏左侧是「命令 / Skill」、
 * 模型与思考入口，右侧是发送。停止回复在处理中的回复卡内（R4-07），附件在「会话文件」条内（CH-03）。
 */
export function ConversationComposer({
	composerId,
	textarea,
	draft,
	draftDisabled,
	draftBusy = false,
	submitReady,
	hasAttachments = false,
	invokeReady,
	sendLabel,
	capability,
	skillControlFiles,
	model,
	savedCommandSelection,
	modelFailure,
	draftDescribedBy,
	sendDescribedBy,
	formAttributes,
	onSendMessage,
	onInvokeCapability,
}: ConversationComposerProps) {
	const form = useRef<HTMLFormElement>(null);
	const sendButton = useRef<HTMLButtonElement>(null);
	const settleFocus = useRef(false);
	// 提交结束后：输入框恢复可编辑，焦点已落到 body，或停在因草稿清空而禁用的发送按钮上时回到输入框。
	// 草稿在受理结果处理后才清空、发送按钮随后才禁用，所以每次渲染都检查，直到焦点有了去处；
	// 用户已把焦点移到别处时不抢。
	useEffect(() => {
		if (draftBusy) {
			settleFocus.current = true;
			return;
		}
		if (!settleFocus.current) return;
		const input = textarea.current;
		const send = sendButton.current;
		const active = document.activeElement;
		if (!input || input.disabled) {
			settleFocus.current = false;
			return;
		}
		if (
			!active ||
			active === document.body ||
			(send !== null && active === send && send.disabled)
		) {
			settleFocus.current = false;
			input.focus();
		} else if (active !== send) settleFocus.current = false;
	});
	const composing = useRef(false);
	const compact = useCompactComposer(form);
	const { selected, catalog } = capability;
	// 选中后输入框已有焦点。等选择卡与控制文件区渲染后，再在对话列内露出输入和发送。
	useLayoutEffect(() => {
		const composer = form.current;
		if (!selected || !composer || document.activeElement !== textarea.current)
			return;
		const workspace = composer.closest<HTMLElement>(".chat-workspace");
		if (!workspace || getComputedStyle(workspace).overflowY !== "auto") return;
		const overflow =
			composer.getBoundingClientRect().bottom -
			workspace.getBoundingClientRect().bottom;
		if (overflow > 0) workspace.scrollTop += overflow;
	}, [selected, textarea]);
	const skillSelected = selected?.kind === "skill";
	// 已选控制文件必须全部上传完成才能提交；否则不得静默省略用户选择的文件。
	const controlFilesReady =
		!skillSelected || skillControlFiles?.ready !== false;
	const canSubmit = selected
		? submitReady && invokeReady && controlFilesReady
		: submitReady && (Boolean(draft.trim()) || hasAttachments);
	function submit() {
		if (!canSubmit) return;
		if (selected) {
			if (!capability.selectionValid) return;
			const prepared = prepareCapabilityInvocation(
				selected,
				draft,
				skillSelected ? (skillControlFiles?.attachmentIds ?? []) : [],
				savedCommandSelection,
			);
			if ("error" in prepared) {
				capability.setError(prepared.error);
				textarea.current?.focus();
				return;
			}
			capability.setError(undefined);
			onInvokeCapability(prepared.body, selected);
			return;
		}
		const query = capabilityQuery(
			draft,
			catalogAvailable(catalog) ? catalog.capabilities : [],
		);
		if (query !== undefined) {
			if (catalogAvailable(catalog)) {
				if (
					catalog.capabilities.some(
						(item) =>
							item.discoveryOnly &&
							item.name.toLowerCase() === query.toLowerCase(),
					)
				) {
					capability.setError("原会话已发现此命令，当前仅供查看。");
					return;
				}
				capability.setError(
					query && capability.options.length === 0
						? `当前目录没有可用的 /${query} 命令或 Skill，请检查名称或重新选择；内容没有作为普通消息发送。`
						: "请先选择目录中的命令或 Skill。",
				);
				capability.onDraftChange(draft);
				return;
			}
			if (catalog.status === "loading") {
				capability.setError("命令与 Skill 目录正在读取，请稍后再发送。");
				return;
			}
			capability.setError(
				`${
					catalog.status === "no-execution"
						? "发送第一条普通消息后才能使用命令与 Skill。"
						: catalog.status === "unsupported"
							? "当前模板尚未接入命令与 Skill。"
							: "命令与 Skill 目录读取失败，请重试目录。"
				}内容没有作为普通消息发送。`,
			);
			return;
		}
		capability.setError(undefined);
		onSendMessage();
	}
	const placeholder = selected
		? selected.kind === "skill"
			? "补充这次任务的目标与范围…"
			: selected.effect === "state_changing"
				? selected.parameters?.[0]?.hint || "输入命令参数…"
				: "这项只读命令不需要额外参数"
		: "输入消息，或 / 搜索命令与 Skill…";
	return (
		<form
			ref={form}
			className="composer-zone composer"
			data-compact={compact ? "true" : "false"}
			{...formAttributes}
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<CapabilityMenu
				capability={capability}
				anchor={form}
				textarea={textarea}
			/>
			<CapabilitySelection capability={capability} />
			{skillSelected && skillControlFiles && (
				<SkillControlFilePicker {...skillControlFiles} textarea={textarea} />
			)}
			<Label className="sr-only" htmlFor={composerId}>
				消息
			</Label>
			<Textarea
				ref={textarea}
				id={composerId}
				rows={3}
				value={draft}
				disabled={draftDisabled}
				// 提交进行中只读而不是禁用：焦点留在输入框，禁用外观不变（D2-07 的 .5）。
				readOnly={draftBusy && !draftDisabled}
				aria-disabled={(draftBusy && !draftDisabled) || undefined}
				className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
				aria-describedby={draftDescribedBy}
				placeholder={placeholder}
				{...capabilityComboboxProps(capability)}
				onFocus={(event) => {
					const input = event.currentTarget;
					const bounds = input.getBoundingClientRect();
					// Browsers may reveal only the caret when returning from execution details.
					if (bounds.top < 0 || bounds.bottom > window.innerHeight)
						input.scrollIntoView({ block: "nearest" });
				}}
				onChange={(event) => capability.onDraftChange(event.target.value)}
				onCompositionStart={() => {
					composing.current = true;
				}}
				onCompositionEnd={() => {
					composing.current = false;
				}}
				onKeyDown={(event) => {
					const imeComposing =
						event.nativeEvent.isComposing ||
						event.keyCode === 229 ||
						composing.current;
					if (capability.onKeyDown(event, imeComposing)) return;
					if (event.key === "Enter" && !event.shiftKey && !imeComposing) {
						event.preventDefault();
						submit();
					}
				}}
			/>
			{modelFailure && (
				<p className="model-preference-failure" role="status">
					{modelFailure}
				</p>
			)}
			<div className="composer-controls">
				<div className="composer-toolbar">
					{/* 活跃回复期间不再启动新的命令任务或 Skill（PRD §11.3），入口按设计禁用；
					    只禁用入口，输入框与补充指令的发送不受影响（E3-02）。 */}
					<CapabilityTrigger
						capability={capability}
						disabled={draftDisabled || draftBusy || !invokeReady}
					/>
					{model && <ComposerModelControls {...model} compact={compact} />}
				</div>
				<div className="composer-actions">
					<Button
						ref={sendButton}
						type="submit"
						size="sm"
						data-c02-send-button="send"
						disabled={!canSubmit}
						focusableWhenDisabled={draftBusy}
						aria-describedby={sendDescribedBy}
					>
						<Send aria-hidden="true" />
						<span className="composer-send-label">
							{selected ? "确认发送" : sendLabel}
						</span>
					</Button>
				</div>
			</div>
		</form>
	);
}
