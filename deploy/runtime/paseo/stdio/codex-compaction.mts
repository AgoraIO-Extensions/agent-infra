type RpcId = string | number;

type ProcessState = {
	identity: string;
	threads: Set<string>;
	active: Map<string, string>;
	finished: Set<string>;
	requests: Map<RpcId, { method: string; thread?: string }>;
	usable: boolean;
	blockTurns?: true;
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
	| { type: "skill-catalog"; token: string; confirmed: boolean }
	| ({ type: "skill-accepted" } & Omit<Binding, "item">)
	| ({ type: "skill-terminal"; status: TurnStatus } & Omit<Binding, "item">)
	| ({ type: "bound" } & Binding)
	| ({ type: "terminal"; status: TurnStatus } & Binding);
type SkillSource = { name: string; path: string };
type TurnStatus = "completed" | "failed" | "interrupted";

type SkillSelection = SkillSource & { parameter: string };
type PendingSkill = {
	token: string;
	process: ProcessState;
	thread: string;
	selection: SkillSelection;
	expiresAt?: number;
	catalogRequest?: RpcId;
	catalogConfirmed?: boolean;
	request?: RpcId;
	turn?: string;
};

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

export function createCodexCompactionObserver(publish: (event: Event) => void, cwd?: string, pilotSkill?: "workspace-summary" | "none") {
	const processes = new Set<ProcessState>();
	const selectedSource = (source: SkillSource) => pilotSkill === undefined
		? id(source.name) && source.path === `/opt/agent-infra-paseo-skills/${source.name}/SKILL.md`
		: pilotSkill === "workspace-summary" && source.name === pilotSkill &&
			source.path === "/opt/codex/agent-infra-skills/workspace-summary/SKILL.md";
	const validParameter = (value: string) => pilotSkill === undefined
		? /^format=(brief|bullets)$/.test(value)
		: !!value && Buffer.byteLength(JSON.stringify(value)) <= 192 && !/[\\:\p{Cc}]/u.test(value) &&
			value.split("/").every(part => part !== "" && part !== "." && part !== "..");
	let pending: Pending | undefined;
	let skill: PendingSkill | undefined;
	let catalog: { token: string; process: ProcessState; source: SkillSource; request?: RpcId } | undefined;

	function unproven(process: ProcessState) {
		process.usable = false;
		if (catalog?.process === process) {
			publish({ type: "unproven", token: catalog.token });
			catalog = undefined;
		}
		if (skill?.process === process) {
			process.blockTurns = true;
			publish({ type: "unproven", token: skill.token });
			skill = undefined;
		}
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

	function rejectSkill(process: ProcessState): never {
		if (skill) unproven(skill.process);
		process.blockTurns = true;
		unproven(process);
		throw new Error("RUNTIME_PASEO_CODEX_SKILL_UNPROVEN");
	}

	function selectedInput(input: unknown, selection: SkillSelection) {
		if (!Array.isArray(input) || input.length !== 2) return false;
		const chosen = record(input[0]);
		const task = record(input[1]);
		return chosen?.type === "skill" && Object.keys(chosen).length === 3 &&
			chosen.name === selection.name && chosen.path === selection.path &&
			task?.type === "text" && Object.keys(task).length === 3 &&
			task.text === `$${selection.name} ${selection.parameter}` &&
			Array.isArray(task.text_elements) && task.text_elements.length === 0;
	}

	function selectedCatalog(result: Record<string, unknown> | undefined, selection: SkillSource) {
		if (!Array.isArray(result?.data) || result.data.length !== 1) return false;
		const directory = record(result.data[0]);
		if (directory?.cwd !== cwd || !Array.isArray(directory?.skills) || directory.skills.length > 128 ||
			(directory.errors !== undefined && (!Array.isArray(directory.errors) || directory.errors.length !== 0)))
			return false;
		const [entry, duplicate] = directory.skills.map(record).filter((row) => row?.name === selection.name);
		return !!entry && !duplicate && entry.path === selection.path && entry.enabled === true &&
			(entry.pluginId === undefined || entry.pluginId === null);
	}

	function sent(process: ProcessState, value: unknown) {
		const frame = record(value);
		const method = frame?.method;
		const requestId = rpc(frame?.id);
		const params = record(frame?.params);
		const thread = id(params?.threadId);
		if (typeof method !== "string") return;
		if (method === "skills/list" && catalog?.process === process) {
			if (requestId !== undefined && !process.requests.has(requestId) &&
				catalog.request === undefined && Array.isArray(params?.cwds) &&
				params.cwds.length === 1 && params.cwds[0] === cwd)
				catalog.request = requestId;
			return;
		}
		if (method === "skills/list" && skill?.process === process) {
			if (requestId === undefined || process.requests.has(requestId) ||
				skill.catalogRequest !== undefined || skill.request !== undefined)
				rejectSkill(process);
			skill.catalogConfirmed = false;
			if (Array.isArray(params?.cwds) && params.cwds.length === 1 && params.cwds[0] === cwd)
				skill.catalogRequest = requestId;
			return;
		}
		if (method === "turn/start") {
			if (process.blockTurns) rejectSkill(process);
			const input = params?.input;
			if (skill) {
				if (skill.process !== process || !process.usable || skill.thread !== thread ||
					requestId === undefined || process.requests.has(requestId) || skill.request !== undefined ||
					skill.catalogRequest !== undefined || !skill.catalogConfirmed || process.active.has(skill.thread) ||
					(skill.expiresAt !== undefined && Date.now() >= skill.expiresAt) ||
					!selectedInput(input, skill.selection)) rejectSkill(process);
				skill.request = requestId;
				return;
			}
			if (Array.isArray(input) && input.some((entry) => record(entry)?.type === "skill"))
				rejectSkill(process);
		}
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
		if (catalog?.process === process && catalog.request === requestId) {
			const { token, source } = catalog;
			catalog = undefined;
			publish({ type: "skill-catalog", token, confirmed: frame.error === undefined && selectedCatalog(result, source) });
			return;
		}
		if (skill?.process === process) {
			if (skill.catalogRequest === requestId) {
				skill.catalogRequest = undefined;
				skill.catalogConfirmed = frame.error === undefined && selectedCatalog(result, skill.selection);
				return;
			}
			if (skill.request === requestId) {
				const accepted = record(result?.turn);
				const turn = id(accepted?.id);
				const active = process.active.get(skill.thread);
				if (!turn || skill.turn || accepted?.status !== "inProgress" || frame.error !== undefined ||
					process.finished.has(turn) || (active !== undefined && active !== turn)) {
					unproven(process);
					return;
				}
				process.active.set(skill.thread, turn);
				skill.turn = turn;
				publish({ type: "skill-accepted", token: skill.token, process: process.identity, thread: skill.thread, turn });
				return;
			}
		}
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
		const selectedSkill = skill?.process === process && skill.thread === thread ? skill : undefined;
		switch (frame.method) {
			case "turn/started":
				if (!turnId || turn?.status !== "inProgress") return;
				if (selectedSkill && (selectedSkill.request === undefined ||
					(selectedSkill.turn && selectedSkill.turn !== turnId) || process.finished.has(turnId))) {
					unproven(process);
					return;
				}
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
				const status = turn?.status;
				if (selectedSkill?.turn === turnId) {
					if (status !== "completed" && status !== "failed" && status !== "interrupted") {
						unproven(process);
						return;
					}
					skill = undefined;
					publish({ type: "skill-terminal", token: selectedSkill.token, process: process.identity, thread, turn: turnId, status });
					return;
				}
				if (!operation || operation.turn !== turnId) return;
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
		watch({ token, thread, source }: Pick<Binding, "token" | "thread"> & { source: SkillSource }) {
			const candidates = [...processes].filter((process) => process.usable && !process.active.has(thread) && process.threads.has(thread));
			const process = candidates[0];
			if (!id(token) || !id(thread) || !cwd || pending || skill || catalog || candidates.length !== 1 || !process ||
				!selectedSource(source)) {
				publish({ type: "unavailable", token });
				return;
			}
			catalog = { token, process, source };
			publish({ type: "armed", token });
		},
		arm({ token, thread, skill: selection, expiresAt }: Pick<Binding, "token" | "thread"> & { skill?: SkillSelection; expiresAt?: number }) {
			const candidates = [...processes].filter((process) => process.usable && process.threads.has(thread));
			const process = candidates[0];
			if (
				!id(token) || !id(thread) || pending || skill || catalog || candidates.length !== 1 || !process ||
				process.active.has(thread) ||
				[...process.requests.values()].some((entry) => entry.method === "turn/start" && entry.thread === thread) ||
				(expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) ||
				(selection !== undefined && (!cwd || !selectedSource(selection) || !validParameter(selection.parameter)))
			) {
				publish({ type: "unavailable", token });
				return;
			}
			if (selection) skill = { token, process, thread, selection: { ...selection }, expiresAt };
			else pending = { token, process, thread };
			publish({ type: "armed", token });
		},
		disarm(token: string) {
			if (catalog?.token === token) {
				catalog = undefined;
				return;
			}
			// The SDK may already be preparing an armed prompt even if nothing
			// reached the wire yet. A late text downgrade must not leave this process.
			if (skill?.token === token) unproven(skill.process);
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
				oversizedWrite() {
					if (skill || process.blockTurns) rejectSkill(process);
					unproven(process);
				},
				close() {
					processes.delete(process);
					unproven(process);
				},
			};
		},
	};
}
