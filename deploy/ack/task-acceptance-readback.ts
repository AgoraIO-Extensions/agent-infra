import { workloadResourceNameV1 } from "../../apps/platform-worker/src/workload-resource-name.ts";

type Options = {
	origin: string;
	credential: string;
	ownerId: string;
	application?: { id: string; credential: string };
	signal?: AbortSignal;
	request?: typeof fetch;
};

const isTaskId = (value: unknown): value is string =>
	typeof value === "string" &&
	/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value);
const isCredential = (value: unknown): value is string =>
	typeof value === "string" && /^papi_[A-Za-z0-9_-]{43}$/u.test(value);
const maxResponseBytes = 1024 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value))
		return value as Record<string, unknown>;
}

/** Classify bounded observations from a receipt already checked against this run. */
export function acceptanceResultStage(
	receipt: unknown,
	result: { passed: boolean; subjectCount?: number; templates: Record<string, boolean> },
) {
	if (result.passed || result.subjectCount === undefined) return;
	const templates = object(object(receipt)?.templates);
	const ids = Object.keys(result.templates);
	if (!ids.some(id => typeof object(templates?.[id])?.passed === "boolean"))
		return "ACCEPT_STAGE_NO_TEMPLATE_RESULTS";
	if (result.subjectCount === 0) return "ACCEPT_STAGE_NO_SUBJECTS";
	if (ids.some(id => !result.templates[id])) return "ACCEPT_STAGE_TEMPLATE_FAILED";
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Bind Owner reads to the human credential and Task reads to the submitting principal. */
export function taskAcceptanceReadback({
	origin,
	credential,
	ownerId,
	application,
	signal,
	request = fetch,
}: Options) {
	const endpoint = typeof origin === "string" ? URL.parse(origin) : null;
	if (
		endpoint?.protocol !== "https:" ||
		endpoint.origin !== origin ||
		!isCredential(credential) ||
		!nonEmpty(ownerId) ||
		(application !== undefined &&
			(!application ||
				!isTaskId(application.id) ||
				!isCredential(application.credential) ||
				application.credential === credential))
	)
		throw new Error("TASK_ACCEPTANCE_READBACK_INPUT_INVALID");

	const submitCredential = application?.credential ?? credential;
	const principalKind = application ? "application" : "user";
	const principalId = application?.id ?? ownerId;
	const auditPrincipal = { principalKind, principalId };

	async function read(path: string, material: string) {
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
				headers: { authorization: `Bearer ${material}` },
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

	async function verifyOwner(): Promise<boolean> {
		const identity = await read("/api/v2/me/api-identity", credential);
		const principal = object(identity?.principal);
		return (
			identity?.schemaVersion === 1 &&
			nonEmpty(identity.credentialId) &&
			principal?.kind === "user" &&
			principal.id === ownerId
		);
	}

	async function ownsAgent(
		agentId: string,
		templateId?: string,
	): Promise<boolean> {
		if (!isTaskId(agentId) || !(await verifyOwner())) return false;
		const agent = await read(
			`/api/v2/agents/${encodeURIComponent(agentId)}`,
			credential,
		);
		const owners = object(agent?.configuration)?.owners;
		const source = object(agent?.source);
		return (
			agent?.schemaVersion === 2 &&
			agent.agentId === agentId &&
			(templateId === undefined ||
				(source?.kind === "standard" && source.templateId === templateId)) &&
			Array.isArray(owners) &&
			owners.some((owner: unknown) => object(owner)?.userId === ownerId)
		);
	}

	async function verifyBusinessPrincipal(agentId?: string): Promise<boolean> {
		if (agentId !== undefined && !isTaskId(agentId)) return false;
		if (agentId === undefined && !application) return verifyOwner();
		// Scoped audit validates the exact requested principal against the bearer.
		// Supplying an Agent also requires its current use grant, even on an empty page.
		const filters = new URLSearchParams({
			...auditPrincipal,
			...(agentId !== undefined ? { agentId } : {}),
			action: "task.authorization.accepted",
			limit: "1",
		});
		const page = await read(`/api/v1/audit?${filters}`, submitCredential);
		return (
			Array.isArray(page?.items) &&
			page.items.length <= 1 &&
			(page.nextCursor === null || nonEmpty(page.nextCursor))
		);
	}

	async function completedBySubject(
		agentId: string,
		conversationId: string,
		executionId: string,
	): Promise<boolean> {
		if (![agentId, conversationId, executionId].every(isTaskId)) return false;
		const task = await read(
			`/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(executionId)}`,
			submitCredential,
		);
		if (
			task?.schemaVersion !== 1 ||
			task.status !== "completed" ||
			task.conversationId !== conversationId ||
			task.executionId !== executionId
		)
			return false;

		const filters = new URLSearchParams({
			agentId,
			executionId,
			action: "task.authorization.accepted",
			result: "accepted",
			...auditPrincipal,
			limit: "2",
		});
		const page = await read(`/api/v1/audit?${filters}`, submitCredential);
		// The scoped projection binds the unique original authorization to the Execution.
		if (
			page?.nextCursor !== null ||
			!Array.isArray(page.items) ||
			page.items.length !== 1
		)
			return false;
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
			actor?.kind === principalKind &&
			actor.actorId === principalId &&
			nonEmpty(event.authorizationRecordId) &&
			originalPrincipal?.kind === principalKind &&
			originalPrincipal.id === principalId
		);
	}

	return {
		verifyOwner,
		ownsAgent,
		verifyBusinessPrincipal,
		completedBySubject,
		completedByOwner: application ? undefined : completedBySubject,
	};
}

type AgentPod = {
	metadata?: {
		name?: string;
		labels?: Record<string, string>;
		deletionTimestamp?: string;
		ownerReferences?: {
			apiVersion?: string;
			kind?: string;
			controller?: boolean;
			name?: string;
			uid?: string;
		}[];
	};
	spec?: {
		serviceAccountName?: string;
		containers?: { name: string; image?: string }[];
	};
	status?: {
		phase?: string;
		containerStatuses?: { name: string; imageID?: string; ready?: boolean }[];
	};
};

/** Observe the current Agent workload before admitting a Task on the published template. */
export function agentTemplateImageMatches(
	pods: readonly AgentPod[],
	agentId: string,
	expectedImage: string,
): boolean {
	if (
		!Array.isArray(pods) ||
		!isTaskId(agentId) ||
		typeof expectedImage !== "string" ||
		!/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(expectedImage)
	)
		return false;
	const workload = workloadResourceNameV1(agentId);
	const active = pods.filter(
		(pod: AgentPod) =>
			!pod?.metadata?.deletionTimestamp &&
			pod?.metadata?.labels?.["agent-infra.agora.io/agent"] === workload,
	);
	if (active.length !== 1) return false;
	const pod: AgentPod = active[0];
	const controllers = pod.metadata?.ownerReferences?.filter(
		(owner) => owner.controller === true,
	);
	const owner = controllers?.[0];
	const containers = pod.spec?.containers?.filter(
		(container) => container.name === "agent",
	);
	const statuses = pod.status?.containerStatuses?.filter(
		(container) => container.name === "agent",
	);
	const imageID = statuses?.[0]?.imageID?.replace(
		/^[a-z][a-z0-9+.-]*:\/\//u,
		"",
	);
	return (
		pod.metadata?.name === `${workload}-0` &&
		controllers?.length === 1 &&
		owner?.apiVersion === "apps/v1" &&
		owner.kind === "StatefulSet" &&
		owner.name === workload &&
		nonEmpty(owner.uid) &&
		pod.spec?.serviceAccountName === workload &&
		pod.status?.phase === "Running" &&
		containers?.length === 1 &&
		containers[0]?.image === expectedImage &&
		statuses?.length === 1 &&
		statuses[0]?.ready === true &&
		(imageID === expectedImage || imageID === expectedImage.split("@")[1])
	);
}
