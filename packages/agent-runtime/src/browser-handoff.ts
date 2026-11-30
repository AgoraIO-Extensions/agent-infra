import { randomUUID } from "node:crypto";
import type { BrowserCapabilityAvailableV1 } from "@agent-infra/contracts/runtime";

export type BrowserHandoffReasonV1 =
	| "login"
	| "mfa"
	| "captcha"
	| "human_judgment";

export type BrowserHandoffBindingV1 = Readonly<{
	subjectId: string;
	agentId: string;
	conversationId: string;
	executionId: string;
	sessionGeneration: number;
	resourceFence: number;
	workloadRevision: number;
	imageDigest: string;
	capabilityVersion: number;
	pageRevision: number;
}>;

export type BrowserHandoffRuntimeSnapshotV1 = Readonly<{
	browserAlive: boolean;
	authorized: boolean;
	subjectId: string;
	agentId: string;
	conversationId: string;
	executionId: string;
	sessionGeneration: number;
	resourceFence: number;
	workloadRevision: number;
	imageDigest: string;
	capabilityVersion: number;
	pageRevision: number;
}>;

export type BrowserHandoffStatusV1 =
	| "requested"
	| "active"
	| "returning"
	| "completed"
	| "revoked"
	| "expired"
	| "crashed"
	| "unknown";

export type BrowserHandoffRecordV1 = Readonly<{
	handoffId: string;
	status: BrowserHandoffStatusV1;
	reason: BrowserHandoffReasonV1;
	requestedAt: string;
	expiresAt: string;
	operatorId?: string;
	terminalReason?: string;
}>;

type Capability = Pick<
	BrowserCapabilityAvailableV1,
	"capabilityVersion" | "operations" | "policy"
>;

const terminalStatuses = new Set<BrowserHandoffStatusV1>([
	"completed",
	"revoked",
	"expired",
	"crashed",
	"unknown",
]);

function assertBinding(binding: BrowserHandoffBindingV1): void {
	if (
		!binding ||
		!["subjectId", "agentId", "conversationId", "executionId"].every(
			(key) =>
				typeof binding[key as keyof BrowserHandoffBindingV1] === "string" &&
				(binding[key as keyof BrowserHandoffBindingV1] as string).length > 0,
		) ||
		![
			"sessionGeneration",
			"resourceFence",
			"workloadRevision",
			"capabilityVersion",
			"pageRevision",
		].every((key) => {
			const value = binding[key as keyof BrowserHandoffBindingV1];
			return Number.isSafeInteger(value) && (value as number) >= 1;
		}) ||
		!/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/u.test(binding.imageDigest)
	)
		throw new Error("BROWSER_HANDOFF_BINDING_INVALID");
}

function assertReason(reason: BrowserHandoffReasonV1): void {
	if (!["login", "mfa", "captcha", "human_judgment"].includes(reason))
		throw new Error("BROWSER_HANDOFF_REASON_INVALID");
}

function cloneRecord(record: BrowserHandoffRecordV1): BrowserHandoffRecordV1 {
	return { ...record };
}

export function createBrowserHandoffControllerV1(input: {
	readonly binding: BrowserHandoffBindingV1;
	readonly capability: Capability | (() => Capability);
	readonly now?: () => number;
	readonly timeoutMs?: number;
	readonly browserExpiresAt?: () => number | undefined;
	readonly currentPage?: () =>
		| { pageId: string; pageRevision: number }
		| undefined;
}) {
	assertBinding(input.binding);
	const now = input.now ?? Date.now;
	const timeoutMs = input.timeoutMs ?? 5 * 60_000;
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1_000 ||
		timeoutMs > 86_400_000
	)
		throw new Error("BROWSER_HANDOFF_TIMEOUT_INVALID");
	let record: BrowserHandoffRecordV1 | undefined;
	let originalPage: { pageId: string; pageRevision: number } | undefined;
	const changes = new EventTarget();

	function readCapability(): Capability {
		return typeof input.capability === "function"
			? input.capability()
			: input.capability;
	}

	function requireCapability(): Capability {
		const capability = readCapability();
		if (!capability.operations.includes("handoff"))
			throw new Error("BROWSER_HANDOFF_UNAVAILABLE");
		if (capability.capabilityVersion !== input.binding.capabilityVersion)
			throw new Error("BROWSER_HANDOFF_CAPABILITY_STALE");
		return capability;
	}

	function requireCurrent(snapshot: BrowserHandoffRuntimeSnapshotV1): void {
		if (!snapshot.authorized)
			throw new Error("BROWSER_HANDOFF_AUTHORIZATION_REVOKED");
		if (!snapshot.browserAlive)
			throw new Error("BROWSER_HANDOFF_BROWSER_UNAVAILABLE");
		assertCurrentBinding(snapshot);
	}

	function assertCurrentBinding(
		snapshot: BrowserHandoffRuntimeSnapshotV1,
		earliestRevision?: number,
	): void {
		if (
			snapshot.subjectId !== input.binding.subjectId ||
			snapshot.agentId !== input.binding.agentId ||
			snapshot.conversationId !== input.binding.conversationId ||
			snapshot.executionId !== input.binding.executionId
		)
			throw new Error("BROWSER_HANDOFF_IDENTITY_BINDING_STALE");
		if (
			snapshot.sessionGeneration !== input.binding.sessionGeneration ||
			snapshot.resourceFence !== input.binding.resourceFence ||
			snapshot.workloadRevision !== input.binding.workloadRevision
		)
			throw new Error("BROWSER_HANDOFF_SESSION_BINDING_STALE");
		if (snapshot.imageDigest !== input.binding.imageDigest)
			throw new Error("BROWSER_HANDOFF_IMAGE_BINDING_STALE");
		if (snapshot.capabilityVersion !== input.binding.capabilityVersion)
			throw new Error("BROWSER_HANDOFF_CAPABILITY_STALE");
		const page = input.currentPage?.();
		const latestRevision = page?.pageRevision ?? input.binding.pageRevision;
		if (
			(input.currentPage &&
				(!page || (originalPage && originalPage.pageId !== page.pageId))) ||
			!(
				snapshot.pageRevision >= (earliestRevision ?? latestRevision) &&
				snapshot.pageRevision <= latestRevision
			)
		)
			throw new Error("BROWSER_HANDOFF_PAGE_REVISION_STALE");
	}

	function expireIfNeeded(): void {
		if (
			record &&
			(record.status === "requested" || record.status === "active") &&
			now() >= Date.parse(record.expiresAt)
		) {
			record = {
				...record,
				status: "expired",
				terminalReason: "BROWSER_HANDOFF_EXPIRED",
			};
			changes.dispatchEvent(new Event("change"));
		}
	}

	function snapshot(): BrowserHandoffRecordV1 | undefined {
		expireIfNeeded();
		return record ? cloneRecord(record) : undefined;
	}

	function request(
		reason: BrowserHandoffReasonV1,
		runtime: BrowserHandoffRuntimeSnapshotV1,
	): BrowserHandoffRecordV1 {
		assertReason(reason);
		expireIfNeeded();
		if (!record || terminalStatuses.has(record.status))
			originalPage = undefined;
		requireCapability();
		requireCurrent(runtime);
		expireIfNeeded();
		if (record && !terminalStatuses.has(record.status)) {
			if (record.reason === reason) return cloneRecord(record);
			throw new Error("BROWSER_HANDOFF_ALREADY_ACTIVE");
		}
		const page = input.currentPage?.();
		originalPage = page && { ...page };
		const requestedAt = now();
		const expiresAt = Math.min(
			requestedAt + timeoutMs,
			input.browserExpiresAt?.() ?? Number.POSITIVE_INFINITY,
		);
		if (expiresAt <= requestedAt) throw new Error("BROWSER_HANDOFF_EXPIRED");
		record = {
			handoffId: `handoff-${randomUUID()}`,
			status: "requested",
			reason,
			requestedAt: new Date(requestedAt).toISOString(),
			expiresAt: new Date(expiresAt).toISOString(),
		};
		return cloneRecord(record);
	}

	function takeOver(input_: {
		readonly handoffId: string;
		readonly operatorId: string;
		readonly subjectId: string;
		readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	}): BrowserHandoffRecordV1 {
		requireCapability();
		expireIfNeeded();
		if (!record || record.handoffId !== input_.handoffId)
			throw new Error("BROWSER_HANDOFF_NOT_FOUND");
		if (record.status !== "requested")
			throw new Error("BROWSER_HANDOFF_NOT_REQUESTED");
		if (
			typeof input_.operatorId !== "string" ||
			input_.operatorId.length === 0 ||
			input_.subjectId !== input.binding.subjectId ||
			input_.operatorId !== input.binding.subjectId
		)
			throw new Error("BROWSER_HANDOFF_OPERATOR_DENIED");
		requireCurrent(input_.runtime);
		record = {
			...record,
			status: "active",
			operatorId: input_.operatorId,
		};
		return cloneRecord(record);
	}

	function assertOperator(input_: {
		readonly handoffId: string;
		readonly operatorId: string;
		readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	}): void {
		requireCapability();
		expireIfNeeded();
		if (!record || record.handoffId !== input_.handoffId)
			throw new Error("BROWSER_HANDOFF_NOT_FOUND");
		if (record.status !== "active")
			throw new Error("BROWSER_HANDOFF_NOT_ACTIVE");
		if (
			record.operatorId !== input_.operatorId ||
			input_.operatorId !== input.binding.subjectId
		)
			throw new Error("BROWSER_HANDOFF_OPERATOR_DENIED");
		requireCurrent(input_.runtime);
	}

	function waitForReturn(
		handoffId: string,
		signal: AbortSignal,
	): Promise<BrowserHandoffRecordV1> {
		return new Promise((resolve, reject) => {
			const stop = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", check);
				changes.removeEventListener("change", check);
			};
			const check = () => {
				const current = snapshot();
				if (
					signal.aborted ||
					!current ||
					current.handoffId !== handoffId ||
					terminalStatuses.has(current.status)
				) {
					stop();
					if (
						!signal.aborted &&
						current?.handoffId === handoffId &&
						current.status === "completed"
					)
						resolve(current);
					else
						reject(
							new Error(
								current?.terminalReason ?? "BROWSER_HANDOFF_INTERRUPTED",
							),
						);
				}
			};
			const timer = setTimeout(
				check,
				Math.max(1, Date.parse(record?.expiresAt ?? "") - now()),
			);
			signal.addEventListener("abort", check, { once: true });
			changes.addEventListener("change", check);
			check();
		});
	}

	function returnToAgent(input_: {
		readonly handoffId: string;
		readonly operatorId: string;
		readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	}): BrowserHandoffRecordV1 {
		requireCapability();
		expireIfNeeded();
		if (!record || record.handoffId !== input_.handoffId)
			throw new Error("BROWSER_HANDOFF_NOT_FOUND");
		if (record.status !== "active")
			throw new Error("BROWSER_HANDOFF_NOT_ACTIVE");
		if (record.operatorId !== input_.operatorId)
			throw new Error("BROWSER_HANDOFF_OPERATOR_DENIED");
		record = { ...record, status: "returning" };
		try {
			requireCurrent(input_.runtime);
			record = {
				...record,
				status: "completed",
				terminalReason: "BROWSER_HANDOFF_RETURNED",
			};
			return cloneRecord(record);
		} catch (error) {
			record = {
				...record,
				status: "unknown",
				terminalReason:
					error instanceof Error
						? error.message
						: "BROWSER_HANDOFF_RETURN_UNCONFIRMED",
			};
			throw error;
		} finally {
			changes.dispatchEvent(new Event("change"));
		}
	}

	function revoke(
		reason:
			| "BROWSER_HANDOFF_REVOKED"
			| "BROWSER_HANDOFF_AUTHORIZATION_REVOKED"
			| "BROWSER_HANDOFF_OPERATOR_CHANGED" = "BROWSER_HANDOFF_REVOKED",
	): BrowserHandoffRecordV1 | undefined {
		expireIfNeeded();
		if (!record || terminalStatuses.has(record.status)) return snapshot();
		record = { ...record, status: "revoked", terminalReason: reason };
		changes.dispatchEvent(new Event("change"));
		return cloneRecord(record);
	}

	function markBrowserCrashed(): BrowserHandoffRecordV1 | undefined {
		expireIfNeeded();
		if (!record || terminalStatuses.has(record.status)) return snapshot();
		record = {
			...record,
			status: "crashed",
			terminalReason: "BROWSER_HANDOFF_BROWSER_CRASHED",
		};
		changes.dispatchEvent(new Event("change"));
		return cloneRecord(record);
	}

	function revokeRequest(
		handoffId: string | undefined,
		runtime: BrowserHandoffRuntimeSnapshotV1,
		reason?: Parameters<typeof revoke>[0],
	): BrowserHandoffRecordV1 | undefined {
		if (!record || record.handoffId !== handoffId)
			throw new Error("BROWSER_HANDOFF_NOT_FOUND");
		// The persisted grant may still carry the revision at takeover after the owner navigates.
		assertCurrentBinding(runtime, originalPage?.pageRevision);
		return revoke(reason);
	}

	function isAgentPaused(): boolean {
		expireIfNeeded();
		return (
			record?.status === "requested" ||
			record?.status === "active" ||
			record?.status === "returning"
		);
	}

	function assertAgentAccess(): void {
		if (isAgentPaused()) throw new Error("BROWSER_HANDOFF_AGENT_PAUSED");
		if (
			record &&
			["revoked", "expired", "crashed", "unknown"].includes(record.status)
		)
			throw new Error(record.terminalReason ?? "BROWSER_HANDOFF_UNAVAILABLE");
	}

	function agentObservation():
		| { status: "available" }
		| {
				status: "paused";
				reasonCode: "BROWSER_HANDOFF_AGENT_OBSERVATION_PAUSED";
		  }
		| { status: "blocked"; reasonCode: string } {
		if (isAgentPaused())
			return {
				status: "paused",
				reasonCode: "BROWSER_HANDOFF_AGENT_OBSERVATION_PAUSED",
			};
		if (
			record &&
			["revoked", "expired", "crashed", "unknown"].includes(record.status)
		)
			return {
				status: "blocked",
				reasonCode: record.terminalReason ?? "BROWSER_HANDOFF_UNAVAILABLE",
			};
		return { status: "available" };
	}

	return {
		snapshot,
		request,
		assertOperator,
		waitForReturn,
		takeOver,
		returnToAgent,
		revoke,
		revokeRequest,
		markBrowserCrashed,
		assertBinding: (runtime: BrowserHandoffRuntimeSnapshotV1) =>
			assertCurrentBinding(runtime),
		isAgentPaused,
		assertAgentAccess,
		agentObservation,
	};
}

export type BrowserHandoffControllerV1 = ReturnType<
	typeof createBrowserHandoffControllerV1
>;
