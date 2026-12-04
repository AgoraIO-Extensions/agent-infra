import {
	type ExecutionFailureCategoryV1,
	executionFailureMessageV1,
} from "./execution-failure.js";
import {
	parseWecomAnswerReferencesV1,
	rewriteWecomAnswerV1,
	type WecomAnswerReferenceParserV1,
} from "./wecom-reply-media.js";

/** 企微单条回复的字节上限。 */
export const wecomReplyMaximumBytesV1 = 20_480;
/** 原生流为相同正文的 final 留出 U+200B 的 3 个 UTF-8 字节。 */
export const wecomProgressMaximumBytesV1 = wecomReplyMaximumBytesV1 - 3;
/** #3377：已有回答超过单条回复余量时的截短提示。 */
const wecomAnswerTruncatedNotice = "（回答较长，已截断）";
/** #3077：回复有效期内回答仍未就绪时附在已有回答之后的固定超时提示。 */
export const wecomReplyTimeoutTextV1 =
	"当前回复窗口已结束，请到平台查看后续结果";
/** 映射到的会话不可用时的固定提示（#3184）。 */
export const wecomConversationUnavailableTextV1 =
	"当前会话不可用，发送 /new 开始新会话";

/** 在 UTF-8 码点边界截取不超过 `maxBytes` 的前缀。 */
export function truncateUtf8V1(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const point of text) {
		const size = Buffer.byteLength(point);
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += point.length;
	}
	return text.slice(0, end);
}

/**
 * #3377：尚未完成的回答前缀（进度帧与超时定稿）。结果文件尚未确认，回答中的 `sandbox:` 引用一律
 * 改写为文件名与“未发布”，不附末尾清单；无法解析引用时不展示回答，只保留提示。
 */
export function partialWecomAnswerV1(
	answer: string,
	parse: WecomAnswerReferenceParserV1,
): string {
	if (!answer) return "";
	try {
		return rewriteWecomAnswerV1({
			answer,
			references: parseWecomAnswerReferencesV1(answer, parse),
			files: [],
			skipped: new Map(),
			appendUnreferenced: false,
		});
	} catch {
		return "";
	}
}

/**
 * 组合不超过 `maxBytes` 的回答：回答放不下或本身没有读完时在码点边界截短并附
 * 提示；`tail` 总是完整保留在末尾。
 */
export function composeWecomBoundedTextV1(input: {
	readonly answer: string;
	readonly answerComplete: boolean;
	readonly tail?: string;
	readonly maxBytes?: number;
}): string {
	const maxBytes = input.maxBytes ?? wecomReplyMaximumBytesV1;
	const join = (answer: string) =>
		[answer, input.tail]
			.filter((part): part is string => Boolean(part?.trim()))
			.join("\n\n");
	const answer = input.answer.trim() ? input.answer : "";
	const whole = join(answer);
	if (input.answerComplete && Buffer.byteLength(whole) <= maxBytes)
		return whole;
	if (!answer) return truncateUtf8V1(whole, maxBytes);
	const room = maxBytes - Buffer.byteLength(join(wecomAnswerTruncatedNotice));
	const cut = room > 0 ? truncateUtf8V1(answer, room) : "";
	return truncateUtf8V1(
		join(cut.trim() ? `${cut}${wecomAnswerTruncatedNotice}` : ""),
		maxBytes,
	);
}

/**
 * #3377：执行失败的企微说明（工程 Spec §16.1.1、WECOM-text-deployment.md 固定文案）。会话不可用
 * 附 `/new` 指引；排队超时使用排队提示的固定文案；内部错误附追踪编号。
 */
export function wecomExecutionFailureTextV1(
	category: ExecutionFailureCategoryV1,
	traceId?: string | null,
): string {
	if (category === "conversation_unavailable")
		return `本次任务执行失败，${wecomConversationUnavailableTextV1}`;
	if (category === "queue_timeout")
		return "排队超时，等待超过时限仍未开始，本条消息未处理，请稍后重新发送";
	return `本次任务执行失败，${executionFailureMessageV1(category, traceId)}`;
}
