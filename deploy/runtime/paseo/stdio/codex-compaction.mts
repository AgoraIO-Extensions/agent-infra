type RpcId = string | number;

type ProcessState = {
	identity: string;
	threads: Set<string>;
	active: Map<string, string>;
	finished: Set<string>;
	requests: Map<RpcId, { method: string; thread?: string }>;
	usable: boolean;
};

type Binding = {
	token: string;
	process: string;
	thread: string;
	turn: string;
	item: string;
};

type Event =
	| { type: "armed" | "unavailable" | "unproven"; token: string }
	| ({ type: "bound" } & Binding)
	| ({ type: "terminal"; status: "completed" | "failed" | "interrupted" } & Binding);

type Pending = {
	token: string;
	process: ProcessState;
	thread: string;
	request?: RpcId;
	turn?: string;
	item?: string;
	acknowledged?: true;
	completed?: true;
	binding?: Binding;
};

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const threadQueries = new Set(["thread/start", "thread/resume", "thread/loaded/list"]);
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
const id = (value: unknown) =>
	typeof value === "string" && identifier.test(value) ? value : undefined;
const rpc = (value: unknown): RpcId | undefined =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: id(value);

export function createCodexCompactionObserver(publish: (event: Event) => void) {
	const processes = new Set<ProcessState>();
	let pending: Pending | undefined;

	function unproven(process: ProcessState) {
		process.usable = false;
		if (pending?.process !== process) return;
		const { token } = pending;
		pending = undefined;
		publish({ type: "unproven", token });
	}

	function bind(operation: Pending) {
		const { token, process, thread, turn, item, acknowledged } = operation;
		if (operation.binding || !acknowledged || !turn || !item) return;
		operation.binding = { token, process: process.identity, thread, turn, item };
		publish({ type: "bound", ...operation.binding });
	}

	function rememberThread(process: ProcessState, thread: string) {
		if (process.threads.size === 64 && !process.threads.has(thread)) {
			unproven(process);
			return;
		}
		process.threads.add(thread);
	}

	function sent(process: ProcessState, value: unknown) {
		const frame = record(value);
		const method = frame?.method;
		const requestId = rpc(frame?.id);
		const params = record(frame?.params);
		const thread = id(params?.threadId);
		if (typeof method !== "string") return;
		if (method === "thread/compact/start") {
			if (
				requestId === undefined ||
				process.requests.has(requestId) ||
				!params || Object.keys(params).length !== 1 ||
				!pending ||
				pending.process !== process ||
				pending.request !== undefined ||
				pending.thread !== thread ||
				process.active.has(pending.thread)
			) {
				unproven(process);
				throw new Error("RUNTIME_PASEO_CODEX_COMPACTION_UNPROVEN");
			}
			pending.request = requestId;
			return;
		}
		if (method === "thread/unsubscribe" && thread) process.threads.delete(thread);
		if (requestId === undefined || (!threadQueries.has(method) && method !== "turn/start"))
			return;
		if (method === "turn/start" && pending?.process === process && pending.thread === thread) {
			unproven(process);
			throw new Error("RUNTIME_PASEO_CODEX_COMPACTION_UNPROVEN");
		}
		if (process.requests.size >= 64 || process.requests.has(requestId)) {
			unproven(process);
			return;
		}
		process.requests.set(requestId, { method, thread });
	}

	function reply(process: ProcessState, requestId: RpcId, frame: Record<string, unknown>) {
		const result = record(frame.result);
		if (pending?.process === process && pending.request === requestId) {
			if (pending.acknowledged || !result || Object.keys(result).length || frame.error !== undefined) {
				unproven(process);
				return;
			}
			pending.acknowledged = true;
			bind(pending);
			return;
		}
		const request = process.requests.get(requestId);
		process.requests.delete(requestId);
		if (!request || !result || frame.error !== undefined) return;
		if (request.method === "thread/loaded/list") {
			if (!Array.isArray(result.data) || result.data.length > 64) {
				unproven(process);
				return;
			}
			for (const candidate of result.data) {
				const thread = id(candidate);
				if (thread) rememberThread(process, thread);
			}
			return;
		}
		if (request.method === "turn/start") {
			const turn = id(record(result.turn)?.id);
			if (request.thread && turn && !process.finished.has(turn))
				process.active.set(request.thread, turn);
			return;
		}
		const thread = id(record(result.thread)?.id);
		if (thread && (request.method === "thread/start" || request.thread === thread))
			rememberThread(process, thread);
	}

	function received(process: ProcessState, value: unknown) {
		if (!process.usable) return;
		const frame = record(value);
		if (!frame) return;
		const requestId = rpc(frame.id);
		if (requestId !== undefined && frame.method === undefined) {
			reply(process, requestId, frame);
			return;
		}
		const params = record(frame.params);
		const thread = id(params?.threadId);
		if (!thread || !process.threads.has(thread)) return;
		const turn = record(params?.turn);
		const turnId = id(turn?.id);
		const operation = pending?.process === process && pending.thread === thread
			? pending
			: undefined;
		switch (frame.method) {
			case "turn/started":
				if (!turnId || turn?.status !== "inProgress") return;
				if (operation && (operation.request === undefined || operation.turn ||
					process.finished.has(turnId) || process.active.has(thread))) {
					unproven(process);
					return;
				}
				process.active.set(thread, turnId);
				if (operation) operation.turn = turnId;
				return;
			case "item/started":
			case "item/completed": {
				if (!operation?.turn || params?.turnId !== operation.turn) return;
				const item = record(params.item);
				if (item?.type !== "contextCompaction") return;
				const itemId = id(item.id);
				if (!itemId || (frame.method === "item/started" ? operation.item : operation.item !== itemId || operation.completed)) {
					unproven(process);
					return;
				}
				if (frame.method === "item/started") {
					operation.item = itemId;
					bind(operation);
				} else operation.completed = true;
				return;
			}
			case "turn/completed": {
				if (!turnId) return;
				if (process.finished.size >= 4096) {
					unproven(process);
					return;
				}
				process.finished.add(turnId);
				if (process.active.get(thread) === turnId) process.active.delete(thread);
				if (!operation || operation.turn !== turnId) return;
				const status = turn?.status;
				if (!operation.binding || (
					status !== "failed" && status !== "interrupted" &&
					(status !== "completed" || !operation.completed)
				)) {
					unproven(process);
					return;
				}
				pending = undefined;
				publish({ type: "terminal", status, ...operation.binding });
			}
		}
	}

	return {
		arm({ token, thread }: Pick<Binding, "token" | "thread">) {
			const candidates = [...processes].filter((process) => process.usable && process.threads.has(thread));
			const process = candidates[0];
			if (
				!id(token) || !id(thread) || pending || candidates.length !== 1 || !process ||
				process.active.has(thread) ||
				[...process.requests.values()].some((entry) => entry.method === "turn/start" && entry.thread === thread)
			) {
				publish({ type: "unavailable", token });
				return;
			}
			pending = { token, process, thread };
			publish({ type: "armed", token });
		},
		disarm(token: string) {
			if (pending?.token !== token) return;
			if (pending.request !== undefined) unproven(pending.process);
			else pending = undefined;
		},
		openProcess(identity: string) {
			const process: ProcessState = {
				identity, threads: new Set(), active: new Map(), finished: new Set(),
				requests: new Map(), usable: processes.size < 8,
			};
			if (process.usable) processes.add(process);
			return {
				sent: (value: unknown) => sent(process, value),
				received: (value: unknown) => received(process, value),
				close() {
					processes.delete(process);
					unproven(process);
				},
			};
		},
	};
}
