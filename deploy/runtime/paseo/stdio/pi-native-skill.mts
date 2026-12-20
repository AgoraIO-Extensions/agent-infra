type NativeCommand = {
	name: string;
	source: string;
	sourceInfo?: Record<string, unknown>;
};
type NativeImage = { type: "image"; data: string; mimeType: string };
type NativePromptReceipt = { requestId?: string; agentInvoked?: boolean };
type PiSession = {
	getCommands(): Promise<NativeCommand[]>;
	getState(): Promise<{
		sessionId?: string;
		pendingMessageCount: number;
		isStreaming?: boolean;
		isCompacting?: boolean;
	}>;
	prompt(message: string, images?: NativeImage[]): Promise<NativePromptReceipt>;
};
type ApprovedSource = { name: string; entryPath: string };
export type PiSkillParameter = "format=brief" | "format=bullets";
export type PiSkillRequest = {
	readonly token: string;
	readonly nativeSessionId: string;
	readonly parameter: PiSkillParameter;
	readonly expiresAt: number;
};
type PiSkillEvent =
	| {
			type: "pi-skill-armed" | "pi-skill-unavailable" | "pi-skill-sent";
			token: string;
	  }
	| {
			type: "pi-skill-accepted";
			token: string;
			nativeSessionId: string;
			requestId: string;
	  };
type SkillPermit = {
	selection: ApprovedSource & { nativeSessionId: string; parameter: string };
	assertCurrent(): void;
	/** Consumes the original execution's one send before the native write. */
	submit(): void;
	accepted(binding: { nativeSessionId: string; requestId: string }): void;
};

const unavailable = () => new Error("RUNTIME_PASEO_PI_SKILL_UNPROVEN");
const skillCommand = /^\/skill:/i;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function selectedCommand(
	rows: NativeCommand[],
	source: ApprovedSource | undefined,
) {
	if (!source || rows.length > 128) return undefined;
	const choices = rows.filter((row) => row.name === source.name);
	const [row] = choices;
	return choices.length === 1 &&
		row?.source === "skill" &&
		row.sourceInfo?.path === source.entryPath
		? row
		: undefined;
}

/** Uses the original CLI runtime's raw catalogue and prompt calls. */
export function guardPiNativeSkills(
	native: PiSession,
	approved?: ApprovedSource,
	currentPermit: () => SkillPermit | undefined = () => undefined,
	assertSessionOpen: () => void = () => {},
) {
	const source = approved && {
		name: approved.name,
		entryPath: approved.entryPath,
	};
	const read = native.getCommands.bind(native);
	const send = native.prompt.bind(native);
	native.getCommands = async () => {
		const commands = await read();
		const selected = selectedCommand(commands, source);
		return commands.filter(
			(row) =>
				row === selected ||
				(row.source !== "skill" && !row.name.startsWith("skill:")),
		);
	};
	native.prompt = async (message, images) => {
		assertSessionOpen();
		const permit = currentPermit();
		if (!permit && !skillCommand.test(message.trimStart())) return send(message, images);
		const selection = permit?.selection;
		if (
			!permit ||
			!selection ||
			!source ||
			images?.length ||
			selection.name !== source.name ||
			selection.entryPath !== source.entryPath ||
			!identifier.test(selection.nativeSessionId) ||
			!/^format=(brief|bullets)$/.test(selection.parameter) ||
			message !== `/${source.name} ${selection.parameter}`
		)
			throw unavailable();
		permit.assertCurrent();
		if (!selectedCommand(await read(), source)) throw unavailable();
		const state = await native.getState();
		if (
			state.sessionId !== selection.nativeSessionId ||
			state.pendingMessageCount ||
			state.isStreaming ||
			state.isCompacting
		)
			throw unavailable();
		if (currentPermit() !== permit) throw unavailable();
		permit.assertCurrent();
		permit.submit();
		const receipt = await send(message);
		if (
			!receipt.requestId ||
			!identifier.test(receipt.requestId) ||
			receipt.agentInvoked === false ||
			(await native.getState()).sessionId !== selection.nativeSessionId ||
			currentPermit() !== permit
		)
			throw unavailable();
		permit.assertCurrent();
		permit.accepted({
			nativeSessionId: selection.nativeSessionId,
			requestId: receipt.requestId,
		});
		return receipt;
	};
}

/** Install the pinned built-in Pi provider with the exact native prompt boundary. */
export async function installPiCandidate(
	config: {
		agentProviderSettings: {
			pi: { command: { mode: string; argv: string[] } };
		};
		agentClients: Record<string, unknown>;
	},
	approved: ApprovedSource,
	logger: unknown,
	publish: (event: PiSkillEvent) => void,
) {
	const server = new URL(
		"./agent/providers/pi/",
		import.meta.resolve("@getpaseo/server"),
	);
	const [{ PiCliRuntime }, { PiRpcAgentClient }] = await Promise.all([
		import(new URL("cli-runtime.js", server).href),
		import(new URL("agent.js", server).href),
	]);
	const settings = config.agentProviderSettings.pi;
	const argv = settings.command.argv;
	const paths = argv.flatMap((entry, index) =>
		entry === "--skill" ? [argv[index + 1]] : [],
	);
	if (
		settings.command.mode !== "replace" ||
		!argv.includes("--no-skills") ||
		paths.length !== 1 ||
		paths[0] !== approved.entryPath ||
		!identifier.test(approved.name)
	)
		throw unavailable();
	const nativeRuntime: { startSession(input: unknown): Promise<PiSession> } =
		new PiCliRuntime({
			logger,
			runtimeSettings: settings,
			commandsRpcName: "get_commands",
			requestTimeoutMs: 60_000,
		});
	let pending:
		| { request: PiSkillRequest; permit: SkillPermit; submitted: boolean; accepted?: true }
		| undefined;
	let revoked = false;
	config.agentClients.pi = new PiRpcAgentClient({
		logger,
		runtimeSettings: settings,
		runtime: {
			async startSession(input: unknown) {
				const native = await nativeRuntime.startSession(input);
				guardPiNativeSkills(native, approved, () => pending?.permit, () => {
					if (revoked) throw unavailable();
				});
				return native;
			},
		},
	});
	return {
		arm(request: PiSkillRequest) {
			const { token, nativeSessionId, expiresAt, parameter } = request;
			if (
				pending ||
				revoked ||
				!identifier.test(token) ||
				!identifier.test(nativeSessionId) ||
				!Number.isSafeInteger(expiresAt) ||
				expiresAt <= Date.now() ||
				(parameter !== "format=brief" && parameter !== "format=bullets")
			) {
				publish({ type: "pi-skill-unavailable", token });
				return;
			}
			const assertCurrent = () => {
				if (pending?.request !== request || Date.now() >= expiresAt)
					throw unavailable();
			};
			pending = {
				request,
				submitted: false,
				permit: {
					selection: { ...approved, nativeSessionId, parameter },
					assertCurrent,
					submit() {
						assertCurrent();
						if (!pending || pending.submitted) throw unavailable();
						pending.submitted = true;
						publish({ type: "pi-skill-sent", token });
					},
					accepted(binding) {
					if (!pending?.submitted) throw unavailable();
					pending.accepted = true;
						assertCurrent();
						publish({ type: "pi-skill-accepted", token, ...binding });
					},
				},
			};
			publish({ type: "pi-skill-armed", token });
		},
		disarm(token: string) {
			if (pending?.request.token !== token) return;
			revoked = !pending.accepted;
			pending = undefined;
		},
	};
}
