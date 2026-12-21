import {
	ConversationDetailProjectionV2Schema,
	ConversationSseMessageV2Schema,
	NATIVE_INVOCATION_HEADER,
	WORKSPACE_CHECKPOINT_EVENTS_HEADER,
} from "@agent-infra/contracts/pilot";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import { client as defaultClient } from "../../pilot/generated-v2/client.gen.js";
import {
	getConversationV2,
	streamConversationEventsV2,
} from "../../pilot/generated-v2/sdk.gen.js";
import type { ConversationDetailProjectionV2 } from "../../pilot/generated-v2/types.gen.js";
import {
	ConversationReadError,
	type ConversationReadFailure,
	responseFailure,
} from "./execution-detail.js";

const timelineHeaders = {
	"x-platform-conversation-archive": "1",
	[WORKSPACE_CHECKPOINT_EVENTS_HEADER]: "1",
} as const;

/** Use the generated history union for both history and streamed events. */
export type ConversationTimelineEventV2 =
	ConversationDetailProjectionV2["events"][number];

export type ConversationTimelineState = {
	conversationId: string | null;
	status:
		| "idle"
		| "loading"
		| "ready"
		| "reconnecting"
		| "disconnected"
		| "unavailable"
		| "denied";
	/** Original persisted projection; render the merged timeline from events. */
	history: ConversationDetailProjectionV2 | null;
	events: readonly ConversationTimelineEventV2[];
	failure: ConversationReadFailure | null;
	hasEarlier: boolean;
	beforeCursor: string | null;
	earlierLoading: boolean;
	earlierFailure: ConversationReadFailure | null;
};

type ReadingSession = {
	conversationId: string;
	historyRequest?: AbortController;
	stream?: AbortController;
	cursor: string | null;
	seenCursors: Set<string>;
	needsHistory: boolean;
	reloadCursor?: string;
	earlierRequest?: AbortController;
	/** Automatic reconnects since the stream last proved healthy (#1606). */
	reconnectAttempts?: number;
	reconnectTimer?: ReturnType<typeof setTimeout>;
	/** 快速重连用尽或读取暂不可用后的低频重试已排队（#2151）。 */
	slowRetry?: boolean;
	/**
	 * 手动「重新连接」的结果：事件流被服务端接受，或自动重连用尽、读取失败（回到中断 / 不可用 / 拒绝），
	 * 或读取被停止时调用一次。恢复焦点据此判断本次恢复请求何时有结果（#3419 N14-11）。
	 */
	reconnectSettled?: () => void;
};

/** 页面可见性与唤醒信号；测试可注入。 */
export type ConversationTimelineEnvironment = {
	/** 页面不可见时暂停低频重试，回到可见时立即重试。 */
	visible(): boolean;
	/** 网络恢复或页面回到可见时调用 wake；返回取消订阅。 */
	subscribe(wake: () => void): () => void;
};

const browserEnvironment: ConversationTimelineEnvironment = {
	visible: () =>
		typeof document === "undefined" || document.visibilityState !== "hidden",
	subscribe(wake) {
		if (typeof window === "undefined") return () => {};
		const onVisibility = () => {
			if (document.visibilityState !== "hidden") wake();
		};
		window.addEventListener("online", wake);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("online", wake);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	},
};

/** Delays of automatic stream reconnects after a transient end (#1606). */
const defaultReconnectDelaysMs: readonly number[] = [
	500, 1_000, 2_000, 4_000, 8_000,
];
/** A stream the server accepted and kept open this long was healthy; its end
 * starts the automatic attempts afresh. */
const defaultHealthyStreamMs = 10_000;
/** 快速重连用尽后，页面可见时按此间隔继续只读重试（#2151）。 */
const defaultSlowReconnectMs = 8_000;

function transientFailure(failure: ConversationReadFailure | null | undefined) {
	return failure?.kind === "network" || failure?.kind === "service";
}

function emptyState(): ConversationTimelineState {
	return {
		conversationId: null,
		status: "idle",
		history: null,
		events: [],
		failure: null,
		hasEarlier: false,
		beforeCursor: null,
		earlierLoading: false,
		earlierFailure: null,
	};
}

// Preserve the server's order and original V1/V2 facts; cursors are opaque and
// execution sequence numbers cannot order events from different executions.
function reduceTimelineEvents(
	current: readonly ConversationTimelineEventV2[],
	incoming: readonly ConversationTimelineEventV2[],
): readonly ConversationTimelineEventV2[] {
	const seen = new Set(current.map((event) => event.eventId));
	const added = incoming.filter((event) => {
		if (seen.has(event.eventId)) return false;
		seen.add(event.eventId);
		return true;
	});
	return added.length === 0 ? current : [...current, ...added];
}

function prependTimelineEvents(
	current: readonly ConversationTimelineEventV2[],
	incoming: readonly ConversationTimelineEventV2[],
): readonly ConversationTimelineEventV2[] {
	const seen = new Set(current.map((event) => event.eventId));
	const added = incoming.filter((event) => {
		if (seen.has(event.eventId)) return false;
		seen.add(event.eventId);
		return true;
	});
	return added.length === 0 ? current : [...added, ...current];
}

/**
 * #3068：重新读取会话详情（命令受理、回复结束或 `timeline.reload`）时，首屏窗口可能比已显示的
 * 时间线短。已加载的事件和新首屏都是连续的游标区间；两者按 eventId 有重叠时并集仍然连续，
 * 保留重叠之前已加载的更早事件，以及新首屏之后已经收到的增量，已显示的回合不会消失。
 * 没有重叠时无法确认中间没有缺口，按新首屏重建（工程 Spec §7.2）。
 */
function mergeHistoryEvents(
	current: readonly ConversationTimelineEventV2[],
	snapshot: readonly ConversationTimelineEventV2[],
): {
	readonly events: readonly ConversationTimelineEventV2[];
	readonly keptEarlier: boolean;
} {
	const rebuilt = reduceTimelineEvents([], snapshot);
	const snapshotIds = new Set(rebuilt.map((event) => event.eventId));
	const overlap = current.findIndex((event) => snapshotIds.has(event.eventId));
	if (overlap < 0) return { events: rebuilt, keptEarlier: false };
	const earlier = current.slice(0, overlap);
	const later = current
		.slice(overlap)
		.filter((event) => !snapshotIds.has(event.eventId));
	return {
		events: [...earlier, ...rebuilt, ...later],
		keptEarlier: earlier.length > 0,
	};
}

/** Keep the persisted reply and the event IDs already folded into its text together. */
function mergeStandaloneReplies(
	history: ConversationDetailProjectionV2,
	earlier: ConversationDetailProjectionV2,
	loadedEvents: readonly ConversationTimelineEventV2[],
): ConversationDetailProjectionV2 {
	if (
		history.conversation.conversationId !== earlier.conversation.conversationId
	)
		return history;
	const loadedExecutionIds = new Set(
		loadedEvents.map((event) => event.executionId),
	);
	const currentExecutionIds = new Set(
		history.messages
			.filter((message) => message.role === "assistant")
			.map((message) => message.executionId),
	);
	const replies = earlier.messages.filter(
		(message) =>
			message.role === "assistant" &&
			message.replyToMessageId === null &&
			message.executionId !== null &&
			loadedExecutionIds.has(message.executionId) &&
			!currentExecutionIds.has(message.executionId),
	);
	if (replies.length === 0) return history;
	const replyExecutionIds = new Set(replies.map((reply) => reply.executionId));
	return {
		...history,
		messages: [...history.messages, ...replies],
		events: [
			...prependTimelineEvents(
				history.events,
				earlier.events.filter((event) =>
					replyExecutionIds.has(event.executionId),
				),
			),
		],
	};
}

/** Read-only, per-page consumer. Abort on unmount or identity changes. A
 * transient stream end reconnects quickly a bounded number of times (#1606),
 * then keeps retrying slowly while the page is visible and at once on
 * `online`/visibility (#2151); manual reconnect stays available. Every retry
 * only resumes reads and never replays a command. */
export function createConversationTimeline({
	client = defaultClient,
	reconnectDelaysMs = defaultReconnectDelaysMs,
	healthyStreamMs = defaultHealthyStreamMs,
	slowReconnectMs = defaultSlowReconnectMs,
	environment = browserEnvironment,
}: {
	client?: Client;
	reconnectDelaysMs?: readonly number[];
	healthyStreamMs?: number;
	slowReconnectMs?: number;
	environment?: ConversationTimelineEnvironment;
} = {}) {
	let state = emptyState();
	let current: ReadingSession | undefined;
	let unsubscribeWake: (() => void) | undefined;
	const listeners = new Set<() => void>();

	function publish(next: ConversationTimelineState) {
		state = next;
		for (const listener of listeners) listener();
	}

	/** 本次手动重连有了结果：结束 reconnect() 返回的 Promise。 */
	function settleReconnect(session: ReadingSession | undefined) {
		const settled = session?.reconnectSettled;
		if (!session || !settled) return;
		session.reconnectSettled = undefined;
		settled();
	}

	function cancelReconnect(session: ReadingSession | undefined) {
		if (!session) return;
		session.slowRetry = false;
		if (!session.reconnectTimer) return;
		clearTimeout(session.reconnectTimer);
		session.reconnectTimer = undefined;
	}

	function retryRead(session: ReadingSession) {
		if (current !== session) return;
		if (session.needsHistory) void readHistory(session);
		else void readStream(session);
	}

	/** 低频只读重试；页面不可见时等待唤醒，不在后台持续请求。 */
	function scheduleSlowRetry(session: ReadingSession) {
		if (current !== session) return;
		cancelReconnect(session);
		session.slowRetry = true;
		session.reconnectTimer = setTimeout(() => {
			session.reconnectTimer = undefined;
			if (current !== session || !session.slowRetry) return;
			if (!environment.visible()) return;
			session.slowRetry = false;
			retryRead(session);
		}, slowReconnectMs);
	}

	/** 网络恢复或页面回到可见：立即执行已排队的低频重试。 */
	function wake() {
		const session = current;
		if (!session?.slowRetry) return;
		cancelReconnect(session);
		retryRead(session);
	}

	/** Schedules the next automatic stream read; false once the delays are spent. */
	function scheduleReconnect(session: ReadingSession) {
		const attempt = session.reconnectAttempts ?? 0;
		const delay = reconnectDelaysMs[attempt];
		if (delay === undefined) return false;
		session.reconnectAttempts = attempt + 1;
		publish({ ...state, status: "reconnecting", failure: null });
		session.reconnectTimer = setTimeout(() => {
			session.reconnectTimer = undefined;
			if (current === session) void readStream(session);
		}, delay);
		return true;
	}

	function stop() {
		const previous = current;
		current = undefined;
		unsubscribeWake?.();
		unsubscribeWake = undefined;
		cancelReconnect(previous);
		previous?.historyRequest?.abort();
		previous?.stream?.abort();
		previous?.earlierRequest?.abort();
		settleReconnect(previous);
	}

	function fail(session: ReadingSession, failure: ConversationReadFailure) {
		if (current !== session) return;
		settleReconnect(session);
		if (
			failure.kind === "authorization" ||
			failure.kind === "http" ||
			failure.kind === "invalid"
		) {
			stop();
			if (failure.kind === "http") {
				current = {
					conversationId: session.conversationId,
					cursor: null,
					seenCursors: new Set(),
					needsHistory: true,
				};
				unsubscribeWake = environment.subscribe(wake);
			}
			publish({
				...emptyState(),
				conversationId: session.conversationId,
				status: failure.kind === "authorization" ? "denied" : "unavailable",
				failure,
			});
			return;
		}
		publish({ ...state, status: "unavailable", failure });
		if (transientFailure(failure)) scheduleSlowRetry(session);
	}

	async function readHistory(session: ReadingSession, restartStream = true) {
		if (current !== session) return;
		if (restartStream) {
			cancelReconnect(session);
			session.stream?.abort();
		}
		session.historyRequest?.abort();
		session.earlierRequest?.abort();
		session.earlierRequest = undefined;
		const request = new AbortController();
		session.historyRequest = request;
		session.needsHistory = true;
		publish({
			...state,
			status: "loading",
			failure: null,
			earlierLoading: false,
			earlierFailure: null,
		});
		let result: Awaited<ReturnType<typeof getConversationV2>>;
		try {
			result = await getConversationV2({
				client,
				headers: { ...timelineHeaders, [NATIVE_INVOCATION_HEADER]: "1" },
				path: { conversationId: session.conversationId },
				signal: request.signal,
				responseStyle: "fields",
				throwOnError: false,
			});
		} catch (error) {
			if (current !== session || request.signal.aborted) return;
			fail(
				session,
				error instanceof ConversationReadError
					? error.failure
					: { kind: "network" },
			);
			return;
		}
		if (current !== session || request.signal.aborted) return;
		if (!result.data || result.response?.status !== 200) {
			fail(session, responseFailure(result.error, result.response?.status));
			return;
		}
		const parsed = ConversationDetailProjectionV2Schema.safeParse(result.data);
		if (
			!parsed.success ||
			parsed.data.conversation.conversationId !== session.conversationId ||
			parsed.data.events.some(
				(event) => event.conversationId !== session.conversationId,
			)
		) {
			fail(session, { kind: "invalid" });
			return;
		}
		const history = parsed.data;
		const beforeCursor = history.eventWindow?.beforeCursor ?? null;
		// 同一会话的重读与已加载事件合并；首次打开时 state 已是空时间线。
		const merged = mergeHistoryEvents(
			state.conversationId === session.conversationId ? state.events : [],
			history.events,
		);
		if (restartStream) {
			session.cursor =
				history.conversation.lastConversationCursor ??
				history.events.at(-1)?.conversationCursor ??
				session.reloadCursor ??
				null;
			session.seenCursors = new Set(
				session.cursor === null ? [] : [session.cursor],
			);
		}
		session.needsHistory = false;
		session.reconnectAttempts = 0;
		publish({
			...state,
			status: "ready",
			history:
				merged.keptEarlier && state.history
					? mergeStandaloneReplies(history, state.history, merged.events)
					: history,
			events: merged.events,
			failure: null,
			// 保留了更早事件时，「加载更早内容」仍从其中最早的一页继续。
			...(merged.keptEarlier
				? {}
				: {
						hasEarlier:
							history.eventWindow?.hasEarlier === true && beforeCursor !== null,
						beforeCursor,
					}),
			earlierLoading: false,
			earlierFailure: null,
		});
		if (restartStream) void readStream(session);
	}

	async function loadEarlier(session: ReadingSession) {
		if (
			current !== session ||
			state.earlierLoading ||
			!state.hasEarlier ||
			!state.beforeCursor
		)
			return;
		const request = new AbortController();
		session.earlierRequest?.abort();
		session.earlierRequest = request;
		const beforeCursor = state.beforeCursor;
		publish({ ...state, earlierLoading: true, earlierFailure: null });
		let result: Awaited<ReturnType<typeof getConversationV2>>;
		try {
			result = await getConversationV2({
				client,
				headers: { ...timelineHeaders, [NATIVE_INVOCATION_HEADER]: "1" },
				path: { conversationId: session.conversationId },
				query: { beforeCursor },
				signal: request.signal,
				responseStyle: "fields",
				throwOnError: false,
			});
		} catch (error) {
			if (current !== session || request.signal.aborted) return;
			session.earlierRequest = undefined;
			const failure =
				error instanceof ConversationReadError
					? error.failure
					: ({ kind: "network" } as const);
			if (failure.kind === "authorization" || failure.kind === "invalid") {
				fail(session, failure);
				return;
			}
			publish({
				...state,
				earlierLoading: false,
				earlierFailure: failure,
			});
			return;
		}
		if (current !== session || request.signal.aborted) return;
		session.earlierRequest = undefined;
		if (!result.data || result.response?.status !== 200) {
			const failure = responseFailure(result.error, result.response?.status);
			if (failure.kind === "authorization" || failure.kind === "invalid") {
				fail(session, failure);
				return;
			}
			publish({
				...state,
				earlierLoading: false,
				earlierFailure: failure,
			});
			return;
		}
		const parsed = ConversationDetailProjectionV2Schema.safeParse(result.data);
		if (
			!parsed.success ||
			parsed.data.conversation.conversationId !== session.conversationId ||
			parsed.data.events.some(
				(event) => event.conversationId !== session.conversationId,
			)
		) {
			fail(session, { kind: "invalid" });
			return;
		}
		const eventWindow = parsed.data.eventWindow;
		const nextBeforeCursor = eventWindow?.beforeCursor ?? null;
		const events = prependTimelineEvents(state.events, parsed.data.events);
		publish({
			...state,
			history: state.history
				? mergeStandaloneReplies(state.history, parsed.data, events)
				: null,
			events,
			hasEarlier: eventWindow?.hasEarlier === true && nextBeforeCursor !== null,
			beforeCursor: nextBeforeCursor,
			earlierLoading: false,
			earlierFailure: null,
		});
	}

	async function readStream(session: ReadingSession) {
		if (current !== session) return;
		cancelReconnect(session);
		session.stream?.abort();
		const request = new AbortController();
		session.stream = request;
		// Set once the server accepts the stream; a request that is slow to fail
		// never counts as a healthy stream (#1606).
		const opened: { at?: number } = {};
		const active = () => current === session && !request.signal.aborted;
		let streamFailure: ConversationReadFailure | undefined;
		try {
			const { stream } = await streamConversationEventsV2({
				client,
				headers: timelineHeaders,
				path: { conversationId: session.conversationId },
				query: session.cursor === null ? undefined : { cursor: session.cursor },
				signal: request.signal,
				// The generated parser retries internally and drops HTTP status.
				// One attempt lets this consumer enforce terminal authorization and
				// reconnect with only the last successfully consumed cursor.
				sseMaxRetryAttempts: 1,
				fetch: async (input, init) => {
					const fetcher = client.getConfig().fetch ?? globalThis.fetch;
					const streamRequest = new Request(input, init);
					// A shared client's previous replay header must not compete with
					// this conversation's explicit cursor selector.
					streamRequest.headers.delete("Last-Event-ID");
					const response = await fetcher(streamRequest);
					if (!response.ok) {
						let error: unknown;
						try {
							error = await response.json();
						} catch {
							error = undefined;
						}
						throw new ConversationReadError(
							responseFailure(error, response.status),
						);
					}
					if (!response.body)
						throw new ConversationReadError({ kind: "invalid" });
					opened.at = performance.now();
					// The server accepted the reconnect after re-authorizing it.
					if (
						active() &&
						(state.status === "reconnecting" ||
							state.status === "disconnected" ||
							(state.status === "unavailable" &&
								transientFailure(state.failure)))
					)
						publish({ ...state, status: "ready", failure: null });
					// 事件流被接受：手动重连成功。
					if (active()) settleReconnect(session);
					return response;
				},
				onSseError: (error) => {
					streamFailure =
						error instanceof ConversationReadError
							? error.failure
							: { kind: "network" };
				},
			});
			for await (const input of stream) {
				if (!active()) return;
				const parsed = ConversationSseMessageV2Schema.safeParse(input);
				if (!parsed.success)
					throw new ConversationReadError({ kind: "invalid" });
				const message = parsed.data;
				if (message.kind === "control") {
					if (message.type === "execution.archive") {
						if (message.conversationId !== session.conversationId)
							throw new ConversationReadError({ kind: "invalid" });
						await readHistory(session, false);
						continue;
					}
					if (message.type === "authorization.revoked") {
						fail(session, { kind: "authorization" });
						return;
					}
					if (message.type === "timeline.reload") {
						session.reloadCursor = message.resumeCursor;
						request.abort();
						await readHistory(session);
						return;
					}
					continue;
				}
				if (message.conversationId !== session.conversationId) {
					throw new ConversationReadError({ kind: "invalid" });
				}
				const cursor = message.conversationCursor;
				const events = reduceTimelineEvents(state.events, [message]);
				if (events === state.events) continue;
				if (!cursor || session.seenCursors.has(cursor))
					throw new ConversationReadError({ kind: "invalid" });
				session.seenCursors.add(cursor);
				session.cursor = cursor;
				// A delivered event proves the stream healthy again.
				session.reconnectAttempts = 0;
				publish({ ...state, status: "ready", events, failure: null });
			}
			if (!active()) return;
			if (streamEnded(session, opened.at, streamFailure)) return;
			if (streamFailure) fail(session, streamFailure);
			else {
				publish({ ...state, status: "disconnected" });
				settleReconnect(session);
				scheduleSlowRetry(session);
			}
		} catch (error) {
			if (active()) {
				const failure =
					error instanceof ConversationReadError
						? error.failure
						: ({ kind: "network" } as const);
				if (!streamEnded(session, opened.at, failure)) fail(session, failure);
			}
		} finally {
			request.abort();
		}
	}

	/**
	 * A stream closed by the server without revocation, a network drop or a
	 * temporarily unavailable service reconnects from the last consumed cursor.
	 * Authorization, HTTP and invalid-data failures never do.
	 */
	function streamEnded(
		session: ReadingSession,
		acceptedAt: number | undefined,
		failure: ConversationReadFailure | undefined,
	) {
		if (failure && failure.kind !== "network" && failure.kind !== "service")
			return false;
		if (
			acceptedAt !== undefined &&
			performance.now() - acceptedAt >= healthyStreamMs
		)
			session.reconnectAttempts = 0;
		return scheduleReconnect(session);
	}

	return {
		getSnapshot: () => state,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		async open(conversationId: string) {
			stop();
			const session: ReadingSession = {
				conversationId,
				cursor: null,
				seenCursors: new Set(),
				needsHistory: true,
			};
			current = session;
			unsubscribeWake = environment.subscribe(wake);
			publish({ ...emptyState(), conversationId, status: "loading" });
			await readHistory(session);
		},
		async refresh() {
			const session = current;
			if (session) await readHistory(session);
		},
		/**
		 * 手动重新连接。返回的 Promise 等到本次重连有了结果才结束：事件流被接受，或自动重连用尽、读取
		 * 失败（中断提示重新出现），或读取被停止（#3419 N14-11）；不是在重新发起读取后立即结束。
		 */
		reconnect() {
			const session = current;
			if (!session) return Promise.resolve();
			cancelReconnect(session);
			session.reconnectAttempts = 0;
			// 上一次手动重连还没有结果：它随这一次一起结束。
			const previous = session.reconnectSettled;
			const settled = new Promise<void>((resolve) => {
				session.reconnectSettled = () => {
					previous?.();
					resolve();
				};
			});
			if (session.needsHistory) void readHistory(session);
			else {
				publish({ ...state, status: "ready", failure: null });
				void readStream(session);
			}
			return settled;
		},
		async loadEarlier() {
			const session = current;
			if (session) await loadEarlier(session);
		},
		disconnect() {
			const session = current;
			if (!session) return;
			cancelReconnect(session);
			session.historyRequest?.abort();
			session.stream?.abort();
			session.earlierRequest?.abort();
			publish({
				...state,
				status: "disconnected",
				failure: { kind: "network" },
				earlierLoading: false,
			});
			settleReconnect(session);
		},
		rejectRead(failure: ConversationReadFailure) {
			if (current) fail(current, failure);
		},
		abort() {
			stop();
			publish(emptyState());
		},
	};
}
