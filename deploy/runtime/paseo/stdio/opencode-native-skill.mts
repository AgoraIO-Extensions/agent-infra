type Source = { name: string; entryPath: string };
type Permit = {
	token: string;
	nativeSessionId: string;
	parameter: "format=brief" | "format=bullets";
	expiresAt: number;
};
type Event =
	| {
			type:
				| "opencode-skill-armed"
				| "opencode-skill-unavailable"
				| "opencode-skill-sent";
			token: string;
	  }
	| {
			type: "opencode-skill-accepted";
			token: string;
			nativeSessionId: string;
			requestId: string;
	  };
type OwnedFetch = (
	request: Request,
	beforeFetch?: () => void,
) => Promise<Response>;

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const unavailable = () => new Error("RUNTIME_OPENCODE_CANDIDATE_UNAVAILABLE");
const record = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

async function readJson(
	message: Request | Response,
	limit: number,
): Promise<unknown> {
	const data = message.body?.getReader();
	if (!data) throw unavailable();
	const chunks = [];
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await data.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limit) throw unavailable();
			chunks.push(value);
		}
	} finally {
		void data.cancel().catch(() => {});
	}
	return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

export function openCodeNativeSkills(
	source: Source,
	publish: (event: Event) => void,
) {
	let pending: { permit: Permit; submitted: boolean; accepted?: true } | undefined;
	let revoked = false;
	const readDirectory = async (response: Response) => {
		if (!response.ok) throw unavailable();
		const rows = await readJson(response, 65_536);
		if (!Array.isArray(rows) || rows.length > 128) throw unavailable();
		return rows.map(record).filter((row) => row !== undefined);
	};
	const fetchDirectory = (
		origin: string,
		pathname: "/command" | "/skill",
		directory: string,
		ownedFetch: OwnedFetch,
	) => {
		const url = new URL(pathname, origin);
		url.searchParams.set("directory", directory);
		return ownedFetch(
			new Request(url, { signal: AbortSignal.timeout(5_000) }),
		).then(readDirectory);
	};
	const approvedCommand = async (
		commands: Record<string, unknown>[],
		origin: string,
		directory: string,
		ownedFetch: OwnedFetch,
	) => {
		const [command, duplicate] = commands.filter(
			(row) => row.name === source.name,
		);
		if (!command || duplicate || command.source !== "skill") return;
		const skills = (
			await fetchDirectory(origin, "/skill", directory, ownedFetch)
		).filter((row) => row.name === source.name);
		if (skills.length === 1 && skills[0]?.location === source.entryPath)
			return command;
	};
	return {
		arm(permit: Permit) {
			if (
				pending ||
				revoked ||
				!identifier.test(permit.token) ||
				!identifier.test(permit.nativeSessionId) ||
				!Number.isSafeInteger(permit.expiresAt) ||
				permit.expiresAt <= Date.now() ||
				(permit.parameter !== "format=brief" &&
					permit.parameter !== "format=bullets")
			) {
				publish({ type: "opencode-skill-unavailable", token: permit.token });
				return;
			}
			pending = { permit, submitted: false };
			publish({ type: "opencode-skill-armed", token: permit.token });
		},
		disarm(token: string) {
			if (pending?.permit.token !== token) return;
			revoked = !pending.accepted;
			pending = undefined;
		},
		async request(
			request: Request,
			directory: string | undefined,
			ownedFetch: OwnedFetch,
		) {
			const url = new URL(request.url);
			if ((pending || revoked) && request.method === "POST" &&
				/^\/session\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/(?:message|prompt_async)$/u.test(url.pathname))
				throw unavailable();
			if (request.method === "GET" && url.pathname === "/command") {
				if (!directory || url.searchParams.get("directory") !== directory)
					throw unavailable();
				const commands = await ownedFetch(request).then(readDirectory);
				const approved = await approvedCommand(
					commands,
					url.origin,
					directory,
					ownedFetch,
				);
				return Response.json(
					commands.filter((row) => row.source !== "skill" || row === approved),
				);
			}
			const session =
				/^\/session\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/command$/u.exec(
					url.pathname,
				)?.[1];
			if (request.method !== "POST" || !session) return ownedFetch(request);
			const body = record(await readJson(request.clone(), 8192));
			if (body?.command === "review" && !pending && !revoked) return ownedFetch(request);
			const current = pending;
			const messageId = body?.messageID;
			if (
				!current ||
				current.submitted ||
				!directory ||
				current.permit.nativeSessionId !== session ||
				body?.command !== source.name ||
				body.arguments !== current.permit.parameter ||
				typeof messageId !== "string" ||
				!identifier.test(messageId) ||
				Date.now() >= current.permit.expiresAt
			)
				throw unavailable();
			const commands = await fetchDirectory(
				url.origin,
				"/command",
				directory,
				ownedFetch,
			);
			if (
				!(await approvedCommand(commands, url.origin, directory, ownedFetch)) ||
				pending !== current ||
				current.submitted ||
				Date.now() >= current.permit.expiresAt ||
				request.signal.aborted
			)
				throw unavailable();
			current.submitted = true;
			const { token } = current.permit;
			const response = await ownedFetch(request, () => {
				if (
					pending !== current ||
					Date.now() >= current.permit.expiresAt ||
					request.signal.aborted
				)
					throw unavailable();
				publish({ type: "opencode-skill-sent", token });
			});
			if (!response.ok) throw unavailable();
			const info = record(
				record(await readJson(response.clone(), 1_048_576))?.info,
			);
			if (
				!info ||
				info.sessionID !== session ||
				info.parentID !== messageId ||
				pending !== current
			)
				throw unavailable();
			current.accepted = true;
			publish({
				type: "opencode-skill-accepted",
				token,
				nativeSessionId: session,
				requestId: messageId,
			});
			return response;
		},
	};
}
