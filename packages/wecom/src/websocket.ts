import { createHash, randomUUID } from "node:crypto";
import {
	composeWecomBoundedTextV1,
	truncateUtf8V1,
	type WecomMediaDownloadV1,
	type WecomMediaReferenceV1,
	type WecomMessageV1,
	type WecomScopeV1,
	type WecomSendPortV1,
	wecomBusyTextV1,
	wecomNativeStreamSafeDurationMsV1,
	wecomNativeWaitingTextV1,
	wecomProgressMaximumBytesV1,
} from "@agent-infra/platform-core";
import {
	WSAuthFailureError,
	WSClient,
	WSReconnectExhaustedError,
	type WsFrame,
} from "@wecom/aibot-node-sdk";
import {
	type ActiveCapabilityInput,
	createWecomRateWindowV1,
	readWecomActiveResultLimitsV1,
	type WecomActiveResultEvidenceReaderV1,
	wecomScopeKeyV1,
} from "./active-result.js";
import type { WecomReplyRouteV1 } from "./reply.js";

export interface WecomWebSocketConfigurationV1 {
	readonly agentId: string;
	readonly bindingReference: string;
	readonly credentialVersion: string;
	readonly botId: string;
	readonly secret: string;
}
export type WecomConnectionStatusV1 =
	| "verifying"
	| "connected"
	| "disconnected"
	| "auth_failed";
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
function text(value: unknown, maximum = 1024): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.isWellFormed() &&
		!value.includes("\0") &&
		Buffer.byteLength(value) <= maximum
	);
}
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid WeCom frame");
	return value as Record<string, unknown>;
}
/** 加密媒体的下载材料只在 Worker 内存中短暂存在（工程 Spec §14.2.3）。 */
function mediaDownload(
	value: unknown,
	expiresAt: string,
): WecomMediaDownloadV1 {
	const item = object(value);
	const url = item.url;
	const aesKey = item.aeskey;
	if (!text(url, 4096) || !text(aesKey, 256))
		throw new Error("Invalid WeCom media");
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" || parsed.username || parsed.password)
		throw new Error("Invalid WeCom media");
	return { url, aesKey, expiresAt };
}
/**
 * #3227：长连接正文与媒体。image、file、video 取下载地址与 aeskey（文件名来自下载响应）；
 * voice 只有转写文本，按普通文本受理；mixed 的文本项按顺序拼成正文，图片项作为附件。
 */
function parseContent(
	body: Record<string, unknown>,
	downloadExpiresAt: string,
): { readonly content: unknown; readonly media?: WecomMediaReferenceV1[] } {
	switch (body.msgtype) {
		case "image":
		case "file":
		case "video":
			return {
				content: "",
				media: [
					{
						kind: body.msgtype,
						name: null,
						download: mediaDownload(body[body.msgtype], downloadExpiresAt),
					},
				],
			};
		case "voice":
			return { content: object(body.voice).content };
		case "mixed": {
			const items = object(body.mixed).msg_item;
			if (!Array.isArray(items) || items.length === 0 || items.length > 64)
				throw new Error("Invalid WeCom mixed message");
			const texts: string[] = [];
			const media: WecomMediaReferenceV1[] = [];
			for (const entry of items) {
				const item = object(entry);
				if (item.msgtype === "text") {
					const value = object(item.text).content;
					if (typeof value !== "string")
						throw new Error("Invalid WeCom mixed message");
					texts.push(value);
				} else if (item.msgtype === "image")
					media.push({
						kind: "image",
						name: null,
						download: mediaDownload(item.image, downloadExpiresAt),
					});
				else throw new Error("Invalid WeCom mixed message");
			}
			if (media.length > 32) throw new Error("Invalid WeCom mixed message");
			const content = texts.join("\n").trim();
			return media.length ? { content, media } : { content };
		}
		default:
			return { content: object(body.text).content };
	}
}
/** #3229：单个媒体的读取时限；上传由 SDK 按每帧 ACK 时限与有限重试结束，不提前放弃。 */
const mediaReadTimeoutMs = 60_000;
/** #3374：每个会话键排队与处理中的帧数上限（工程 Spec §14.2.4），超出时回复繁忙。 */
const sessionPendingLimit = 8;
// Conservative inbound route budget. It is not the native-stream safety policy.
const defaultProtocolWindowMs = 540_000;
const mediaMaximumBytes = 20 * 1024 * 1024;
/** Hermes native stream baseline: at most 85 intermediate frames per reply. */
const maximumIntermediateFrames = 85;
/**
 * 长连接发送一个结果文件的输入。`read` 由 Worker 提供，读取已确认结果文件的固定版本字节，
 * 只在路由与授权核对之后调用；字节不进入日志、错误或返回值。
 */
export type WecomWebSocketMediaInputV1 = Parameters<
	NonNullable<WecomSendPortV1["sendMedia"]>
>[0] & {
	readonly read: (signal: AbortSignal) => Promise<Uint8Array>;
};
/** 长连接回复端口：文本 stream 与 #3229 的媒体被动回复。 */
export interface WecomWebSocketSenderV1 {
	resolveActiveCapability: NonNullable<
		WecomSendPortV1["resolveActiveCapability"]
	>;
	send: WecomSendPortV1["send"];
	/** #3377：覆盖式更新同一条回复（进度帧、排队提示），见 {@link WecomSendPortV1.update}。 */
	update: NonNullable<WecomSendPortV1["update"]>;
	planMedia: NonNullable<WecomSendPortV1["planMedia"]>;
	sendMedia(
		input: WecomWebSocketMediaInputV1,
	): Promise<"sent" | "failed" | "unknown">;
}
function providerExpired(error: unknown) {
	return (
		!!error &&
		typeof error === "object" &&
		"errcode" in error &&
		(error.errcode === 846604 || error.errcode === 846608)
	);
}
function providerRejected(error: unknown) {
	return (
		!!error &&
		typeof error === "object" &&
		"errcode" in error &&
		typeof error.errcode === "number" &&
		error.errcode !== 0 &&
		error.errcode !== 6000
	);
}
async function withinDeadline<T>(
	work: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	let abort: (() => void) | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				abort = () => reject(new Error("WeCom media deadline"));
				if (signal.aborted) abort();
				else signal.addEventListener("abort", abort, { once: true });
			}),
		]);
	} finally {
		if (abort) signal.removeEventListener("abort", abort);
		// 超时后仍在进行的工作只会被丢弃，不能产生未处理的拒绝。
		work.catch(() => {});
	}
}
/** Transport only. The caller owns durable connection fencing and the shared Core ingress. */
export function createWecomWebSocketV1(options: {
	readonly configuration: WecomWebSocketConfigurationV1;
	readonly readActiveResultEvidence?: WecomActiveResultEvidenceReaderV1;
	/** Trusted deployment input, never a browser-supplied URL. */
	readonly endpoint?: string;
	/** Verified shorter provider reply window from the authenticated receipt. */
	readonly protocolWindowMs?: number;
	readonly isCurrent: () => Promise<boolean>;
	readonly isLocallyCurrent?: () => boolean;
	readonly receive: (message: WecomMessageV1) => Promise<void>;
	readonly protectReply: (route: WecomReplyRouteV1) => Promise<string>;
	readonly revealReply: (handle: string) => Promise<WecomReplyRouteV1>;
	readonly observe: (status: WecomConnectionStatusV1) => void;
	readonly observeIngress?: (
		outcome: "invalid" | "overloaded" | "unavailable",
	) => void;
	readonly now?: () => Date;
}) {
	const config = { ...options.configuration };
	if (Object.values(config).some((value) => !text(value)))
		throw new Error("Invalid WeCom connection configuration");
	const now = options.now ?? (() => new Date());
	const protocolWindowMs = options.protocolWindowMs ?? defaultProtocolWindowMs;
	if (
		!Number.isSafeInteger(protocolWindowMs) ||
		protocolWindowMs <= 0 ||
		protocolWindowMs > defaultProtocolWindowMs
	)
		throw new Error("Invalid WeCom protocol window");
	const client = new WSClient({
		botId: config.botId,
		secret: config.secret,
		...(options.endpoint ? { wsUrl: options.endpoint } : {}),
		logger: quietLogger,
		maxAuthFailureAttempts: 0,
		maxReconnectAttempts: 5,
		maxReplyQueueSize: 1,
		wsOptions: {
			maxPayload: 128 * 1024,
			handshakeTimeout: 5000,
			finishRequest(request, socket) {
				// ws emits upgrade before open; fence here because the SDK sends auth before its connected event.
				socket.on("upgrade", () => {
					if (closed || options.isLocallyCurrent?.() === false) close();
				});
				if (closed || options.isLocallyCurrent?.() === false) request.destroy();
				else request.end();
			},
		},
	});
	let resolveAuthentication: (value: boolean) => void = () => {};
	const authentication = new Promise<boolean>((resolve) => {
		resolveAuthentication = resolve;
	});
	let closed = false;
	let terminalReason:
		| "ownership_lost"
		| "auth_failed"
		| "retry_exhausted"
		| "stopped"
		| "timeout"
		| null = null;
	let started = false;
	let authenticated = false;
	let connectionId = randomUUID();
	let authTimer: ReturnType<typeof setTimeout> | undefined;
	let pending = 0;
	const ownershipTimer = setInterval(() => {
		if (options.isLocallyCurrent?.() === false) close("ownership_lost");
	}, 500);
	ownershipTimer.unref();
	const sending = new Set<string>();
	// #3229：企微频率限制。本连接持有者内存中按滑动窗口计数：每个会话的回复合计 30 条/分钟、
	// 1000 条/小时，每个机器人上传 30 次/分钟、1000 次/小时。规划媒体时占用额度。
	const uploads = createWecomRateWindowV1();
	const conversations = new Map<
		string,
		ReturnType<typeof createWecomRateWindowV1>
	>();
	function conversationWindow(scope: WecomScopeV1) {
		const key = JSON.stringify([scope.conversationType, scope.peerId]);
		const instant = now().getTime();
		for (const [other, window] of conversations)
			if (window.idle(instant)) conversations.delete(other);
		let window = conversations.get(key);
		if (!window) {
			window = createWecomRateWindowV1();
			conversations.set(key, window);
		}
		return window;
	}
	// 规划时为每个请求占用的额度；同一回复重新规划或文本没有受理时归还，避免重复扣除。
	const reservations = new Map<
		string,
		{
			readonly instant: number;
			readonly count: number;
			readonly scope: WecomScopeV1;
		}
	>();
	function releaseReservation(input: {
		replyHandle: string;
		scope: WecomScopeV1;
	}) {
		const reserved = reservations.get(input.replyHandle);
		if (
			!reserved ||
			wecomScopeKeyV1(reserved.scope) !== wecomScopeKeyV1(input.scope)
		)
			return;
		reservations.delete(input.replyHandle);
		const conversation = conversationWindow(reserved.scope);
		for (let index = 0; index < reserved.count; index++) {
			uploads.release(reserved.instant);
			conversation.release(reserved.instant);
		}
	}
	// 终帧有界等待原生流在途的 ACK。终帧开始后禁止继续提交中间帧。
	const acknowledging = new Map<string, Promise<unknown>>();
	const replied = new Map<string, number>();
	function markReplied(requestId: string, expiresAt: number) {
		for (const [id, expiry] of replied)
			if (expiry <= now().getTime()) replied.delete(id);
		if (replied.has(requestId) || replied.size >= 256) return false;
		replied.set(requestId, expiresAt);
		return true;
	}
	/**
	 * #3377：每个 stream 只有一个发送者（工程 Spec §14.2.4，参照 Magic 的流式驱动）。控制提示、
	 * 进度帧与排队提示都经它覆盖式发送最新全量内容：上一帧收到 ACK 之后才发下一帧，相邻两帧至少
	 * 间隔 1 秒，等待期间的新内容只保留最新的一帧。最终回复开始后不再发送。
	 */
	type StreamFrame = {
		readonly text: string;
		/** 实际发送前复核当前回执的投递资格。 */
		readonly prepare?: () => Promise<boolean>;
		/** 固定控制提示可保留独立额度。 */
		readonly countsAgainstBudget?: boolean;
		readonly requiresNativeWaiting?: true;
		readonly onWaitingUnaccepted?: () => void;
		readonly settle?: (outcome: "sent" | "failed" | "unknown") => void;
	};
	const streams = new Map<
		string,
		{
			latest: StreamFrame | null;
			running: boolean;
			sentAt: number;
			intermediateFrames: number;
			lastAcceptedText: string | null;
			lastAcceptedAnswer: string;
			nativeWaitingAccepted: boolean;
			acknowledgementUnknown: boolean;
			expiresAt: number;
			readonly protocolExpiresAt: number;
			readonly scope: WecomScopeV1;
			readonly ws: NonNullable<WecomReplyRouteV1["websocket"]>;
		}
	>();
	const frameIntervalMs = 1_000;
	/** 会话频率额度偏紧时放慢进度更新，额度只够终态回复时不发进度帧（§14.2.3 的额度规划）。 */
	const slowFrameIntervalMs = 5_000;
	function streamUsable(
		ws: NonNullable<WecomReplyRouteV1["websocket"]>,
		expiresAt: number,
	) {
		return (
			authenticated &&
			!closed &&
			ws.connectionId === connectionId &&
			expiresAt > now().getTime() &&
			options.isLocallyCurrent?.() !== false &&
			!replied.has(ws.requestId) &&
			!sending.has(ws.requestId) &&
			!streams.get(ws.requestId)?.acknowledgementUnknown
		);
	}
	function matchesOriginalStream(
		ws: NonNullable<WecomReplyRouteV1["websocket"]>,
		scope: WecomScopeV1,
	): boolean {
		const stream = streams.get(ws.requestId);
		return (
			!stream ||
			(stream.ws.connectionId === ws.connectionId &&
				stream.ws.streamId === ws.streamId &&
				wecomScopeKeyV1(stream.scope) === wecomScopeKeyV1(scope))
		);
	}
	function streamFor(
		route: WecomReplyRouteV1,
		ws: NonNullable<WecomReplyRouteV1["websocket"]>,
	) {
		for (const [id, entry] of streams)
			if (entry.protocolExpiresAt <= now().getTime() && !entry.running)
				streams.delete(id);
		if (!matchesOriginalStream(ws, route.scope)) return undefined;
		let stream = streams.get(ws.requestId);
		if (!stream) {
			// Never discard a live route's frame budget or ambiguous ACK fence.
			if (streams.size >= 256) return undefined;
			stream = {
				latest: null,
				running: false,
				sentAt: 0,
				intermediateFrames: 0,
				lastAcceptedText: null,
				lastAcceptedAnswer: "",
				nativeWaitingAccepted: false,
				acknowledgementUnknown: false,
				expiresAt: Date.parse(route.expiresAt),
				protocolExpiresAt: Date.parse(route.expiresAt),
				scope: route.scope,
				ws,
			};
			streams.set(ws.requestId, stream);
		}
		return stream;
	}
	function enqueueFrame(
		route: WecomReplyRouteV1,
		ws: NonNullable<WecomReplyRouteV1["websocket"]>,
		frame: StreamFrame,
	): boolean {
		if (!streamUsable(ws, Date.parse(route.expiresAt))) return false;
		const stream = streamFor(route, ws);
		if (!stream) return false;
		stream.latest?.settle?.("failed");
		stream.latest = frame;
		if (!stream.running) {
			stream.running = true;
			void drainFrames(stream);
		}
		return true;
	}
	async function drainFrames(
		stream: NonNullable<ReturnType<typeof streams.get>>,
	) {
		try {
			await sendFrames(stream);
		} catch {
			// 进度帧尽力而为：意外错误只丢弃尚未发送的帧，不影响最终回复。
			stream.latest?.settle?.("failed");
			stream.latest = null;
		}
	}
	function frameCountsAgainstBudget(frame: StreamFrame): boolean {
		return frame.countsAgainstBudget !== false;
	}
	/**
	 * 发送循环。没有待发的帧时退出，`finally` 在同一轮同步复位 `running`，中间没有 await；
	 * 之后新到的帧一定会重新启动发送循环，不会滞留。
	 */
	async function sendFrames(
		stream: NonNullable<ReturnType<typeof streams.get>>,
	) {
		const requestId = stream.ws.requestId;
		const drop = () => {
			stream.latest?.settle?.("failed");
			stream.latest = null;
		};
		try {
			for (;;) {
				if (!stream.latest) return;
				if (
					frameCountsAgainstBudget(stream.latest) &&
					stream.intermediateFrames >= maximumIntermediateFrames
				) {
					// Keep the final reply available, but stop producing more intermediate
					// effects once the bounded native-stream budget is exhausted.
					stream.latest.settle?.("failed");
					stream.latest = null;
					return;
				}
				const room = conversationWindow(stream.scope).available(
					now().getTime(),
				);
				if (room <= 1) {
					drop();
					return;
				}
				const interval = room < 10 ? slowFrameIntervalMs : frameIntervalMs;
				const wait = stream.sentAt + interval - now().getTime();
				if (wait > 0)
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, wait);
						timer.unref();
					});
				const frame = stream.latest;
				stream.latest = null;
				if (!frame) return;
				if (!streamUsable(stream.ws, stream.expiresAt)) {
					frame.settle?.("failed");
					drop();
					return;
				}
				// 保留同正文 final 的零宽字符预算；可见进度未变时无需预留持久帧序号。
				const content = truncateUtf8V1(frame.text, wecomProgressMaximumBytesV1);
				if (
					(frame.requiresNativeWaiting && !stream.nativeWaitingAccepted) ||
					(frame.onWaitingUnaccepted && stream.nativeWaitingAccepted)
				)
					continue;
				if (
					!frame.settle &&
					frame.prepare &&
					content === stream.lastAcceptedText
				)
					continue;
				let ready = !frame.prepare;
				if (frame.prepare)
					try {
						ready = await frame.prepare();
					} catch {
						ready = false;
					}
				// 复核期间路由或租约可能到期，也可能已开始 final。
				if (!streamUsable(stream.ws, stream.expiresAt)) {
					frame.settle?.("failed");
					drop();
					return;
				}
				if (!ready) {
					frame.settle?.("failed");
					continue;
				}
				stream.expiresAt = Math.min(
					stream.expiresAt,
					now().getTime() + wecomNativeStreamSafeDurationMsV1,
				);
				let pending: ReturnType<typeof client.replyStream>;
				try {
					pending = client.replyStream(
						{ headers: { req_id: requestId } },
						stream.ws.streamId,
						content,
						false,
					);
				} catch {
					frame.settle?.("failed");
					frame.onWaitingUnaccepted?.();
					continue;
				}
				acknowledging.set(requestId, pending);
				stream.sentAt = now().getTime();
				try {
					const ack = await pending;
					if (ack.errcode !== 0) {
						frame.settle?.("unknown");
						stream.acknowledgementUnknown = true;
						drop();
						return;
					}
					frame.settle?.("sent");
					stream.lastAcceptedText = content;
					if (frame.requiresNativeWaiting) stream.lastAcceptedAnswer = content;
					if (content === wecomNativeWaitingTextV1)
						stream.nativeWaitingAccepted = true;
					if (frameCountsAgainstBudget(frame)) {
						stream.intermediateFrames++;
					}
				} catch (error) {
					frame.settle?.(providerRejected(error) ? "failed" : "unknown");
					if (!providerRejected(error)) {
						// The SDK correlates ACKs by req_id only. After an unknown ACK,
						// a later frame could be falsely confirmed by this frame's late ACK.
						stream.acknowledgementUnknown = true;
						drop();
						return;
					}
					frame.onWaitingUnaccepted?.();
					if (frameCountsAgainstBudget(frame)) {
						stream.intermediateFrames++;
					}
				} finally {
					if (acknowledging.get(requestId) === pending)
						acknowledging.delete(requestId);
				}
			}
		} finally {
			stream.running = false;
		}
	}
	async function settleAcknowledgement(requestId: string) {
		const pending = acknowledging.get(requestId);
		if (!pending) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				pending.catch(() => {}),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, 5_000);
					timer.unref();
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	const transportReady = () => authenticated && !closed;
	/** 揭开回复路由并核对原绑定与会话。被动 stream 和媒体使用各自的截止。 */
	async function currentRoute(
		input: { readonly scope: WecomScopeV1; readonly replyHandle: string },
		content?: string,
		mode: "stream" | "media" | "active" = "stream",
	) {
		const route = await options.revealReply(input.replyHandle);
		const ws = route.websocket;
		if (
			!authenticated ||
			closed ||
			!ws ||
			(mode !== "active" && ws.connectionId !== connectionId) ||
			!text(ws.requestId) ||
			!text(ws.streamId) ||
			route.bindingReference !== config.bindingReference ||
			route.credentialVersion !== config.credentialVersion ||
			route.scope.agentId !== config.agentId ||
			route.scope.kind !== "wecom_bot" ||
			wecomScopeKeyV1(route.scope) !== wecomScopeKeyV1(input.scope) ||
			!Number.isFinite(Date.parse(route.expiresAt)) ||
			(mode !== "active" &&
				Math.min(
					Date.parse(route.expiresAt),
					(mode === "stream"
						? streams.get(ws.requestId)?.expiresAt
						: undefined) ?? Number.POSITIVE_INFINITY,
				) <= now().getTime()) ||
			(content !== undefined && !text(content, 20480))
		)
			return null;
		return { route, ws };
	}
	async function activeLimits(input: ActiveCapabilityInput) {
		const resolved = await currentRoute(input, undefined, "active");
		if (!resolved || !(await current())) return null;
		return readWecomActiveResultLimitsV1(
			options.readActiveResultEvidence,
			{
				scope: resolved.route.scope,
				credentialVersion: config.credentialVersion,
				protocol: "@wecom/aibot-node-sdk@1.0.7",
				channelRevision: input.channelRevision,
				kind: input.kind,
			},
			now,
		);
	}
	function observe(status: WecomConnectionStatusV1) {
		try {
			options.observe(status);
		} catch {
			/* Metrics cannot change transport behavior. */
		}
	}
	function close(reason: NonNullable<typeof terminalReason> = "stopped") {
		if (closed) return;
		closed = true;
		terminalReason = reason;
		resolveAuthentication(false);
		clearInterval(ownershipTimer);
		authenticated = false;
		clearTimeout(authTimer);
		client.disconnect();
		observe("disconnected");
	}
	async function current(retryOnLookupFailure = false) {
		try {
			if (
				!closed &&
				options.isLocallyCurrent?.() !== false &&
				(await options.isCurrent()) &&
				!closed &&
				options.isLocallyCurrent?.() !== false
			)
				return true;
		} catch (error) {
			if (
				retryOnLookupFailure &&
				!closed &&
				options.isLocallyCurrent?.() !== false
			)
				throw error;
		}
		close("ownership_lost");
		return false;
	}
	function verifying() {
		if (closed || options.isLocallyCurrent?.() === false) {
			close();
			return;
		}
		authenticated = false;
		connectionId = randomUUID();
		clearTimeout(authTimer);
		observe("verifying");
		authTimer = setTimeout(() => close("timeout"), 15_000);
		authTimer.unref();
	}
	client.on("connected", verifying);
	client.on("authenticated", () => {
		clearTimeout(authTimer);
		if (closed || options.isLocallyCurrent?.() === false) {
			close();
			return;
		}
		authenticated = true;
		resolveAuthentication(true);
		observe("connected");
	});
	client.on("disconnected", () => {
		authenticated = false;
		clearTimeout(authTimer);
		observe("disconnected");
	});
	client.on("reconnecting", () => {
		authenticated = false;
		observe("disconnected");
		if (options.isLocallyCurrent?.() === false) close("ownership_lost");
		else void current();
	});
	client.on("error", (error) => {
		// Initial SDK auth errors include provider data; only its typed terminal errors determine status.
		if (error instanceof WSAuthFailureError) {
			close("auth_failed");
			observe("auth_failed");
		} else if (error instanceof WSReconnectExhaustedError)
			close("retry_exhausted");
	});
	function observeIngress(outcome: "invalid" | "overloaded" | "unavailable") {
		try {
			options.observeIngress?.(outcome);
		} catch {
			/* Fixed-label observation only. */
		}
	}
	// #3374：每个会话键排队与处理中的帧；只在当前连接持有者的内存中。
	const sessions = new Map<string, { tail: Promise<void>; size: number }>();
	/**
	 * #3374：会话键由已认证连接的机器人与帧中的会话类型、单聊或群聊标识、发送者标识组成，在身份
	 * 映射前即可确定，不使用显示名（工程 Spec §14.2.4）。无法确定时返回 null。
	 */
	function sessionKeyOf(frame: WsFrame): string | null {
		try {
			const body = object(frame.body);
			const senderId = object(body.from).userid;
			const peerId = body.chattype === "single" ? senderId : body.chatid;
			if (
				(body.chattype !== "single" && body.chattype !== "group") ||
				!text(senderId) ||
				!text(peerId)
			)
				return null;
			return JSON.stringify([config.botId, body.chattype, peerId, senderId]);
		} catch {
			return null;
		}
	}
	/**
	 * #3374：超出待处理上限的帧不进入受理，在它自己的 stream 上直接回复固定繁忙说明。只核对连接
	 * 归属与帧结构，不含业务内容；发送失败只记观测，不重试。
	 */
	async function replyBusy(frame: WsFrame, generation: string) {
		try {
			const headers = object(frame.headers);
			const body = object(frame.body);
			if (
				frame.cmd !== "aibot_msg_callback" ||
				!text(headers.req_id) ||
				body.aibotid !== config.botId ||
				!text(body.msgid)
			)
				return;
			if (!(await current()) || !authenticated || generation !== connectionId)
				return;
			await client.replyStream(
				{ headers: { req_id: headers.req_id } },
				createHash("sha256").update(body.msgid).digest("hex"),
				wecomBusyTextV1,
				true,
			);
		} catch {
			observeIngress("unavailable");
		}
	}

	/**
	 * `receivedAt` 是长连接收到该帧的时刻（#3374）：同一会话键的帧可能在串行槽位外等待，
	 * 回复有效期与下载地址有效期仍从收到时起算，不因排队而延长。
	 */
	async function receive(
		frame: WsFrame,
		generation: string,
		receivedAt: number,
	) {
		try {
			if (
				!authenticated ||
				closed ||
				frame.cmd !== "aibot_msg_callback" ||
				Buffer.byteLength(JSON.stringify(frame)) > 128 * 1024
			)
				return observeIngress("invalid");
			const body = object(frame.body);
			const headers = object(frame.headers);
			if (
				!text(headers.req_id) ||
				body.aibotid !== config.botId ||
				!["text", "image", "file", "voice", "video", "mixed"].includes(
					body.msgtype as string,
				) ||
				!text(body.msgid) ||
				(body.chattype !== "single" && body.chattype !== "group")
			)
				return observeIngress("invalid");
			const senderId = object(body.from).userid;
			// create_time is optional in the official protocol. Without it, use the authenticated receipt lifetime.
			if (
				body.create_time !== undefined &&
				(typeof body.create_time !== "number" ||
					!Number.isSafeInteger(body.create_time) ||
					Math.abs(receivedAt / 1000 - body.create_time) > 300)
			)
				return observeIngress("invalid");
			const { content, media } = parseContent(
				body,
				// #3227：官方下载地址 5 分钟内有效，从消息产生与收到中较早的一个起算。
				new Date(
					Math.min(
						typeof body.create_time === "number"
							? body.create_time * 1000
							: receivedAt,
						receivedAt,
					) + 300_000,
				).toISOString(),
			);
			const peerId = body.chattype === "single" ? senderId : body.chatid;
			if (
				!text(senderId) ||
				!text(peerId) ||
				(media === undefined
					? !text(content, 32768)
					: content !== "" && !text(content, 32768))
			)
				return observeIngress("invalid");
			if (!(await current()) || !authenticated || generation !== connectionId)
				return observeIngress("invalid");
			const scope: WecomScopeV1 = {
				agentId: config.agentId,
				bindingReference: config.bindingReference,
				kind: "wecom_bot" as const,
				senderId,
				peerId,
				conversationType: body.chattype,
				threadId: null,
			};
			const expiresAt = new Date(receivedAt + protocolWindowMs).toISOString();
			const replyHandle = await options.protectReply({
				bindingReference: config.bindingReference,
				credentialVersion: config.credentialVersion,
				expiresAt,
				scope,
				websocket: {
					connectionId: generation,
					requestId: headers.req_id,
					streamId: createHash("sha256").update(body.msgid).digest("hex"),
				},
			});
			if (
				!(await current()) ||
				!authenticated ||
				generation !== connectionId ||
				now().getTime() >= Date.parse(expiresAt)
			)
				return observeIngress("invalid");
			await options.receive({
				...scope,
				providerId: config.botId,
				eventId: body.msgid,
				text: content as string,
				...(body.msgtype !== "text" && !media
					? { nativeNonText: true as const }
					: {}),
				...(media ? { media } : {}),
				replyHandle,
				replyExpiresAt: expiresAt,
			});
		} catch {
			observeIngress("unavailable");
		}
	}
	const receiveMessageFrame = (frame: WsFrame) => {
		if (closed || !authenticated) return;
		const generation = connectionId;
		const receivedAt = now().getTime();
		const key = sessionKeyOf(frame);
		const session = key === null ? undefined : sessions.get(key);
		// #3374：超出全连接或该会话键的待处理上限时明确回复繁忙，不静默丢弃。
		if (pending >= 64 || (session?.size ?? 0) >= sessionPendingLimit) {
			observeIngress("overloaded");
			void replyBusy(frame, generation);
			return;
		}
		pending++;
		if (key === null) {
			// 无法确定会话键的帧不会通过校验，直接按原路径记为无效。
			void receive(frame, generation, receivedAt).finally(() => {
				pending--;
			});
			return;
		}
		// #3374：同一会话键按收到的顺序逐条完成去重、身份映射、媒体下载与受理后才处理下一帧；
		// 不同会话键并行（工程 Spec §14.2.4）。串行只在当前连接持有者内保证，跨持有者由受理事务的
		// 租约与隔离令牌校验拒绝迟到帧。
		const entry = session ?? { tail: Promise.resolve(), size: 0 };
		if (!session) sessions.set(key, entry);
		entry.size++;
		entry.tail = entry.tail
			.then(() => receive(frame, generation, receivedAt))
			.finally(() => {
				pending--;
				entry.size--;
				if (entry.size === 0 && sessions.get(key) === entry)
					sessions.delete(key);
			});
	};
	client.on("message.text", receiveMessageFrame);
	for (const kind of ["image", "file", "voice", "video", "mixed"] as const)
		client.on(`message.${kind}`, receiveMessageFrame);
	async function sendText(
		input: Parameters<WecomSendPortV1["send"]>[0],
	): ReturnType<WecomSendPortV1["send"]> {
		const content = input.text;
		const managed = input.streamExpiresAt !== undefined;
		const transportUnavailable = managed ? "retry_unsubmitted" : "failed";
		let route: WecomReplyRouteV1;
		let ws: NonNullable<WecomReplyRouteV1["websocket"]>;
		try {
			const resolved = await currentRoute(input, content, "active");
			if (!resolved)
				return authenticated && !closed ? "failed" : transportUnavailable;
			if (sending.has(resolved.ws.requestId)) return "failed";
			if (!(await current(managed || Boolean(input.authorizeNativeFrame))))
				return managed
					? terminalReason === "ownership_lost"
						? "expired_unaccepted"
						: transportUnavailable
					: input.authorizeNativeFrame
						? "cancelled"
						: "failed";
			({ route, ws } = resolved);
		} catch {
			return managed || input.authorizeNativeFrame
				? "revalidation_unavailable"
				: transportUnavailable;
		}
		if (!authenticated || closed) return transportUnavailable;
		if (ws.connectionId !== connectionId)
			return managed ? "expired_unaccepted" : "failed";
		if (!matchesOriginalStream(ws, route.scope)) return "failed";
		const protocolDeadline = Date.parse(route.expiresAt);
		const deadline = () =>
			Math.min(
				protocolDeadline,
				streams.get(ws.requestId)?.expiresAt ?? Number.POSITIVE_INFINITY,
				input.streamExpiresAt === undefined
					? Number.POSITIVE_INFINITY
					: Date.parse(input.streamExpiresAt),
			);
		if (replied.has(ws.requestId)) return "failed";
		if (deadline() <= now().getTime()) return "expired_unaccepted";
		if (!markReplied(ws.requestId, protocolDeadline)) return "failed";
		sending.add(ws.requestId);
		try {
			// 标记之后不会再开始新的中间帧；已经在途的先等它结束。
			await settleAcknowledgement(ws.requestId);
			const stream = input.authorizeNativeFrame
				? streamFor(route, ws)
				: streams.get(ws.requestId);
			if (stream?.acknowledgementUnknown || acknowledging.has(ws.requestId)) {
				if (stream) stream.acknowledgementUnknown = true;
				return managed || input.authorizeNativeFrame
					? "stream_ack_unknown"
					: "failed";
			}
			const routeCurrent = () =>
				authenticated &&
				!closed &&
				ws.connectionId === connectionId &&
				options.isLocallyCurrent?.() !== false;
			const retryUnsubmitted = (
				status: "retry_unsubmitted" | "revalidation_unavailable",
			) => {
				replied.delete(ws.requestId);
				return status;
			};
			const frameTransportFailure = () => {
				if (deadline() <= now().getTime()) return "expired_unaccepted";
				if (!managed) return undefined;
				if (options.isLocallyCurrent?.() === false) close("ownership_lost");
				if (
					ws.connectionId !== connectionId ||
					terminalReason === "ownership_lost"
				)
					return "expired_unaccepted";
				if (!transportReady()) return retryUnsubmitted("retry_unsubmitted");
			};
			const authorizeFrame = async (frame: "waiting" | "final") => {
				try {
					const retryLookup = managed || Boolean(input.authorizeNativeFrame);
					if (!(await current(retryLookup))) return "denied";
					const authorization = input.authorizeNativeFrame
						? await input.authorizeNativeFrame(frame)
						: input.revalidate
							? await input.revalidate()
							: true;
					const decision =
						typeof authorization === "boolean"
							? authorization
								? "allowed"
								: "denied"
							: authorization;
					// Managed authorization checks both the receipt and its lease. Only a
					// non-allowed decision needs another lease lookup to classify a handoff.
					if (
						managed &&
						decision !== "allowed" &&
						!(await current(retryLookup))
					)
						return "denied";
					return routeCurrent() ? decision : "denied";
				} catch {
					return (managed || input.authorizeNativeFrame) && routeCurrent()
						? "unavailable"
						: "denied";
				}
			};
			if (
				input.authorizeNativeFrame &&
				!input.closeEmptyStream &&
				!stream?.nativeWaitingAccepted
			) {
				if (!stream) return retryUnsubmitted("retry_unsubmitted");
				if (stream.intermediateFrames >= maximumIntermediateFrames)
					return "failed";
				const waiting = await authorizeFrame("waiting");
				const waitingFailure = frameTransportFailure();
				if (waitingFailure) return waitingFailure;
				if (waiting === "unavailable")
					return retryUnsubmitted("revalidation_unavailable");
				if (waiting === "denied" || !routeCurrent()) return "cancelled";
				stream.expiresAt = Math.min(
					stream.expiresAt,
					now().getTime() + wecomNativeStreamSafeDurationMsV1,
				);
				let seed: ReturnType<typeof client.replyStream>;
				try {
					seed = client.replyStream(
						{ headers: { req_id: ws.requestId } },
						ws.streamId,
						wecomNativeWaitingTextV1,
						false,
					);
				} catch {
					return retryUnsubmitted("retry_unsubmitted");
				}
				try {
					stream.sentAt = now().getTime();
					stream.intermediateFrames++;
					const seedAck = await seed;
					if (seedAck.errcode !== 0) {
						stream.acknowledgementUnknown = true;
						return "stream_ack_unknown";
					}
					stream.nativeWaitingAccepted = true;
					stream.lastAcceptedText = wecomNativeWaitingTextV1;
				} catch (error) {
					if (providerExpired(error)) return "expired_unaccepted";
					if (providerRejected(error))
						return retryUnsubmitted("retry_unsubmitted");
					stream.acknowledgementUnknown = true;
					return "stream_ack_unknown";
				}
			}
			const final = await authorizeFrame("final");
			const finalFailure = frameTransportFailure();
			if (finalFailure) return finalFailure;
			if (final === "unavailable")
				return retryUnsubmitted("revalidation_unavailable");
			if (final === "denied" || !routeCurrent())
				return input.authorizeNativeFrame ? "cancelled" : "failed";
			if (input.closeEmptyStream && !stream?.lastAcceptedText)
				return "not_sent";
			if (input.reserveNativeControl) {
				const decision = await input
					.reserveNativeControl()
					.catch(() => "stale");
				if (!routeCurrent() || deadline() <= now().getTime()) return "not_sent";
				if (decision === "pending")
					return retryUnsubmitted("retry_unsubmitted");
				if (decision !== "send") return "not_sent";
			}
			conversationWindow(route.scope).take(now().getTime());
			let submitted: ReturnType<typeof client.replyStream>;
			try {
				const last = stream?.lastAcceptedText;
				const finalText = input.appendToAcceptedStream
					? composeWecomBoundedTextV1({
							answer: stream?.lastAcceptedAnswer ?? "",
							answerComplete: true,
							tail: content,
						})
					: content;
				submitted = client.replyStream(
					{ headers: { req_id: ws.requestId } },
					ws.streamId,
					last === finalText &&
						Buffer.byteLength(finalText) <= wecomProgressMaximumBytesV1
						? `${finalText}\u200b`
						: finalText,
					true,
				);
			} catch (error) {
				if (input.reserveNativeControl) return "not_sent";
				throw error;
			}
			const ack = await submitted;
			return ack.errcode === 0 ? "sent" : "unknown";
		} catch (error) {
			if (providerExpired(error)) return "expired_unaccepted";
			return providerRejected(error) ? "failed" : "unknown";
		} finally {
			sending.delete(ws.requestId);
		}
	}
	async function sendActiveText(
		input: Parameters<WecomSendPortV1["send"]>[0],
		channelRevision: string,
	): ReturnType<WecomSendPortV1["send"]> {
		const generation = connectionId;
		const available = () =>
			transportReady() &&
			generation === connectionId &&
			options.isLocallyCurrent?.() !== false;
		const interrupted = () =>
			terminalReason === "auth_failed" ? "failed" : "retry_unsubmitted";
		if (!available()) return interrupted();
		try {
			const limits = await activeLimits({
				...input,
				channelRevision,
				kind: "text",
			});
			if (!available()) return interrupted();
			if (
				!limits ||
				!text(input.text, Math.min(20480, limits.maxBytes)) ||
				!input.revalidate
			)
				return "failed";
			if (!(await current()) || !available()) return interrupted();
			const authorization = await input.revalidate();
			if (authorization === "unavailable") return "revalidation_unavailable";
			if (!authorization) {
				await current();
				return available() ? "failed" : interrupted();
			}
			if (!available()) return interrupted();
			const window = conversationWindow(input.scope);
			if (
				!window.available(now().getTime(), limits.perMinute, limits.perHour) ||
				!window.available(now().getTime())
			)
				return "failed";
			window.take(now().getTime());
		} catch {
			return "revalidation_unavailable";
		}
		try {
			const ack = await client.sendMessage(input.scope.peerId, {
				msgtype: "markdown",
				markdown: { content: input.text },
			});
			return ack.errcode === 0 ? "sent" : "unknown";
		} catch (error) {
			return providerRejected(error) ? "failed" : "unknown";
		}
	}
	const sender: WecomWebSocketSenderV1 = {
		async resolveActiveCapability(input) {
			if (!transportReady()) return "unavailable";
			try {
				const limits = await activeLimits(input);
				return transportReady() ? Boolean(limits) : "unavailable";
			} catch {
				return "unavailable";
			}
		},
		update: (input) => update(input),
		async send(input) {
			const status =
				input.activeChannelRevision === undefined
					? await sendText(input)
					: await sendActiveText(input, input.activeChannelRevision);
			// 文本未明确受理时，Core 不会发送该回执的媒体。
			if (status !== "sent") releaseReservation(input);
			return status;
		},
		/**
		 * #3229：发送文本前规划媒体。回复路由不属于当前连接时按不支持处理；按会话与机器人的剩余
		 * 频率额度依次占用，文本本身占会话的一条。同一回复重新规划时先归还上一次的占用。
		 */
		async planMedia(input) {
			try {
				const active = input.activeChannelRevision !== undefined;
				const resolved = await currentRoute(
					input,
					undefined,
					active ? "active" : "stream",
				);
				if (!resolved || !(await current())) return null;
				releaseReservation(input);
				const textLimits =
					input.activeChannelRevision === undefined
						? null
						: await activeLimits({
								...input,
								channelRevision: input.activeChannelRevision,
								kind: "text",
							});
				if (active && !textLimits) return null;
				const instant = now().getTime();
				const conversation = conversationWindow(resolved.route.scope);
				let room = Math.min(
					uploads.available(instant),
					conversation.available(instant) - 1,
				);
				let count = 0;
				const plans: (
					| "send"
					| "rate_limited"
					| "exceeds_limit"
					| "unsupported_type"
				)[] = [];
				for (const file of input.files) {
					if (textLimits && input.activeChannelRevision !== undefined) {
						const limits = await activeLimits({
							...input,
							channelRevision: input.activeChannelRevision,
							kind: file.kind,
						});
						if (!limits) {
							plans.push("unsupported_type");
							continue;
						}
						if (file.sizeBytes > limits.maxBytes) {
							plans.push("exceeds_limit");
							continue;
						}
						if (
							conversation.available(
								instant,
								Math.min(textLimits.perMinute, limits.perMinute),
								Math.min(textLimits.perHour, limits.perHour),
							) <= 1
						) {
							plans.push("rate_limited");
							continue;
						}
					}
					if (room <= 0) {
						plans.push("rate_limited");
						continue;
					}
					room--;
					count++;
					uploads.take(instant);
					conversation.take(instant);
					plans.push("send");
				}
				if (count) {
					reservations.set(input.replyHandle, {
						instant,
						count,
						scope: resolved.route.scope,
					});
					// 只保留最近的占用记录；更早的回复已经结束或会随时间窗口自然过期。
					if (reservations.size > 256) {
						const oldest = reservations.keys().next().value;
						if (oldest !== undefined) reservations.delete(oldest);
					}
				}
				return plans;
			} catch {
				return null;
			}
		},
		/**
		 * #3229：文本 stream 结束后被动回复一个结果文件：核对路由与当前授权，读取固定版本，分片上传
		 * 临时素材，再次核对后 `replyMedia`。上传没有用户可见的效果，失败一律为 failed；回复被企微
		 * 拒绝为 failed，ACK 丢失或断连为 unknown，不重发。`media_id` 与字节只在本次调用内使用。
		 * 上传由 SDK 按每帧 ACK 时限与有限重试结束；这里等待它真正结束，调用方的并发上限才有效。
		 */
		async sendMedia(input) {
			const file = input.file;
			const active = input.activeChannelRevision !== undefined;
			if (
				!["image", "video", "file"].includes(file.kind) ||
				!text(file.name, 1024) ||
				!Number.isSafeInteger(file.sizeBytes) ||
				file.sizeBytes < 5 ||
				file.sizeBytes > mediaMaximumBytes
			)
				return "failed";
			let route: WecomReplyRouteV1;
			let ws: NonNullable<WecomReplyRouteV1["websocket"]>;
			try {
				const resolved = await currentRoute(
					input,
					undefined,
					active ? "active" : "media",
				);
				if (
					!resolved ||
					sending.has(resolved.ws.requestId) ||
					!(await current())
				)
					return "failed";
				({ route, ws } = resolved);
			} catch {
				return "failed";
			}
			if (
				!authenticated ||
				(!active && ws.connectionId !== connectionId) ||
				closed
			)
				return "failed";
			sending.add(ws.requestId);
			reservations.delete(input.replyHandle);
			const usable = async () => {
				try {
					if (input.activeChannelRevision !== undefined) {
						const limits = await activeLimits({
							...input,
							channelRevision: input.activeChannelRevision,
							kind: file.kind,
						});
						if (!limits || file.sizeBytes > limits.maxBytes) return false;
					}
					return (
						(await current()) &&
						(await input.revalidate()) &&
						authenticated &&
						!closed &&
						(active ||
							(ws.connectionId === connectionId &&
								Date.parse(route.expiresAt) > now().getTime()))
					);
				} catch {
					return false;
				}
			};
			try {
				if (!(await usable())) return "failed";
				let mediaId: string;
				try {
					const deadline = AbortSignal.timeout(mediaReadTimeoutMs);
					const read = await withinDeadline(input.read(deadline), deadline);
					if (read.byteLength !== file.sizeBytes) return "failed";
					// 读取可能耗时：上传前再核对一次授权、连接与回复有效期，撤权后文件不离开平台。
					if (!(await usable())) return "failed";
					const uploaded = await client.uploadMedia(
						Buffer.from(read.buffer, read.byteOffset, read.byteLength),
						{ type: file.kind, filename: file.name },
					);
					if (!text(uploaded?.media_id, 1024)) return "failed";
					mediaId = uploaded.media_id;
				} catch {
					return "failed";
				}
				// 上传可能耗时：被动回复前再核对一次授权、连接与回复有效期。
				if (!(await usable())) return "failed";
				try {
					const ack = active
						? await client.sendMediaMessage(
								route.scope.peerId,
								file.kind,
								mediaId,
							)
						: await client.replyMedia(
								{ headers: { req_id: ws.requestId } },
								file.kind,
								mediaId,
							);
					return ack.errcode === 0 ? "sent" : "unknown";
				} catch (error) {
					return providerRejected(error) ? "failed" : "unknown";
				}
			} finally {
				sending.delete(ws.requestId);
			}
		},
	};
	/**
	 * 发送单条控制提示。终态和普通正文仍由该 stream 的单一发送者处理。
	 */
	async function sendNotice(
		input: {
			readonly scope: WecomScopeV1;
			readonly replyHandle: string;
			readonly text: string;
			readonly prepare?: () => Promise<boolean>;
		},
		first: boolean,
	): Promise<"sent" | "failed" | "unknown"> {
		let resolved: Awaited<ReturnType<typeof currentRoute>>;
		try {
			resolved = await currentRoute(input, input.text);
			if (!resolved || !(await current())) return "failed";
		} catch {
			return "failed";
		}
		const { route, ws } = resolved;
		if (first && (streams.has(ws.requestId) || acknowledging.has(ws.requestId)))
			return "failed";
		return new Promise((resolve) => {
			if (
				!enqueueFrame(route, ws, {
					text: input.text,
					countsAgainstBudget: false,
					prepare: input.prepare,
					settle: resolve,
				})
			)
				resolve("failed");
		});
	}
	/**
	 * #3377：覆盖式更新同一条回复（`finish=false`）：交给该 stream 的单一发送者，按 ACK 往返与每秒
	 * 一帧节流并合并为最新全量。`prepare` 在每帧实际发送前调用（复核授权、持久化帧序号）。路由不属于
	 * 当前连接、绑定或会话，内容不合规，或最终回复已开始时返回 failed。
	 */
	async function update(
		input: Parameters<NonNullable<WecomSendPortV1["update"]>>[0],
	): Promise<"queued" | "failed"> {
		let resolved: Awaited<ReturnType<typeof currentRoute>>;
		try {
			resolved = await currentRoute(input, input.text);
			if (!resolved) return "failed";
		} catch {
			return "failed";
		}
		return enqueueFrame(resolved.route, resolved.ws, {
			text: input.text,
			prepare: input.prepare,
			requiresNativeWaiting: input.requiresNativeWaiting,
			onWaitingUnaccepted: input.onWaitingUnaccepted,
		})
			? "queued"
			: "failed";
	}
	return {
		acknowledge: (input: Parameters<typeof sendNotice>[0]) =>
			sendNotice(input, true),
		updateNotice: (input: Parameters<typeof sendNotice>[0]) =>
			sendNotice(input, false),
		async connect() {
			if (started || closed) return;
			started = true;
			if (await current()) {
				verifying();
				client.connect();
			}
		},
		sender,
		authentication,
		get terminalReason() {
			return terminalReason;
		},
		close,
	};
}
