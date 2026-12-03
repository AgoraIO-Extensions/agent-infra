type Options = {
	origin: string;
	credential: string;
	ownerId: string;
	signal?: AbortSignal;
	request?: typeof fetch;
};

const isTaskId = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value);
const maxResponseBytes = 1024 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value))
		return value as Record<string, unknown>;
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Read the deployed API with the same personal credential used by Task acceptance. */
export function taskAcceptanceReadback({
	origin,
	credential,
	ownerId,
	signal,
	request = fetch,
}: Options) {
	const endpoint = typeof origin === "string" ? URL.parse(origin) : null;
	if (
		endpoint?.protocol !== "https:" ||
		endpoint.origin !== origin ||
		typeof credential !== "string" ||
		!/^papi_[A-Za-z0-9_-]{43}$/u.test(credential) ||
		!nonEmpty(ownerId)
	)
		throw new Error("TASK_ACCEPTANCE_READBACK_INPUT_INVALID");

	async function read(path: string) {
		const timeout = AbortSignal.timeout(25_000);
		const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			bounded.throwIfAborted();
			const response = await request(new URL(path, origin), {
				method: "GET",
				redirect: "error",
				cache: "no-store",
				credentials: "omit",
				signal: bounded,
				headers: { authorization: `Bearer ${credential}` },
			});
			if (response.status !== 200) {
				void response.body?.cancel().catch(() => undefined);
				return;
			}
			const reader = response.body?.getReader();
			if (!reader) return;
			const chunks: Uint8Array[] = [];
			let length = 0;
			try {
				for (;;) {
					const part = await reader.read();
					if (part.done) break;
					length += part.value.length;
					if (length > maxResponseBytes) return;
					chunks.push(part.value);
				}
			} finally {
				void reader.cancel().catch(() => undefined);
			}
			bounded.throwIfAborted();
			const text = new TextDecoder("utf-8", { fatal: true }).decode(
				Buffer.concat(chunks, length),
			);
			return object(JSON.parse(text));
		} catch {
			// A failed read must not expose credential, HTTP body, or transport diagnostics.
			return;
		}
	}

	async function ownsAgent(agentId: string): Promise<boolean> {
		if (!isTaskId(agentId)) return false;
		const identity = await read("/api/v2/me/api-identity");
		const principal = object(identity?.principal);
		if (
			identity?.schemaVersion !== 1 ||
			!nonEmpty(identity.credentialId) ||
			principal?.kind !== "user" ||
			principal.id !== ownerId
		) return false;

		const agent = await read(`/api/v2/agents/${encodeURIComponent(agentId)}`);
		const owners = object(agent?.configuration)?.owners;
		return (
			agent?.schemaVersion === 2 &&
			agent.agentId === agentId &&
			Array.isArray(owners) &&
			owners.some((owner: unknown) => object(owner)?.userId === ownerId)
		);
	}

	async function completedByOwner(
		agentId: string,
		conversationId: string,
		executionId: string,
	): Promise<boolean> {
		if (![agentId, conversationId, executionId].every(isTaskId)) return false;
		const task = await read(
			`/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(executionId)}`,
		);
		if (
			task?.schemaVersion !== 1 ||
			task.status !== "completed" ||
			task.conversationId !== conversationId ||
			task.executionId !== executionId
		) return false;

		const filters = new URLSearchParams({
			agentId,
			executionId,
			action: "task.authorization.accepted",
			result: "accepted",
			principalKind: "user",
			principalId: ownerId,
			limit: "2",
		});
		const page = await read(`/api/v1/audit?${filters}`);
		// The scoped projection binds the unique original authorization to the Execution.
		if (page?.nextCursor !== null || !Array.isArray(page.items) || page.items.length !== 1) return false;
		const event = object(page.items[0]);
		const originalPrincipal = object(event?.originalPrincipal);
		const subject = object(event?.subject);
		const actor = object(event?.actor);
		return (
			event?.schemaVersion === 1 &&
			nonEmpty(event.auditId) &&
			event.action === "task.authorization.accepted" &&
			event.result === "accepted" &&
			event.agentId === agentId &&
			event.conversationId === conversationId &&
			event.executionId === executionId &&
			subject?.kind === "execution" &&
			subject.subjectId === executionId &&
			actor?.kind === "user" &&
			actor.actorId === ownerId &&
			nonEmpty(event.authorizationRecordId) &&
			originalPrincipal?.kind === "user" &&
			originalPrincipal.id === ownerId
		);
	}

	return { ownsAgent, completedByOwner };
}
