import { describe, expect, it, vi } from "vitest";
import type { AgentConfigurationRecordV2 } from "./agent-configuration.js";
import type { AgentManagementStateV1 } from "./agent-management.js";
import type { ConversationDispatchClaimV1 } from "./conversation-dispatch.js";
import type {
	CurrentTaskApplicationV1,
	CurrentTaskUserV1,
	TaskAuthorizationBoundaryV1,
} from "./task-authorization.js";
import {
	createTaskRuntimeAuthorizationUseCaseV1,
	isPlatformConversationChannelCurrentV1,
	type LegacyTaskControlRecoveryV1,
	type TaskRuntimeAuthorizationContextV1,
	type TaskRuntimeAuthorizationRecordV1,
	type TaskRuntimeRecoveryStateV1,
} from "./task-runtime-authorization.js";
import type { WorkloadReconciliationStateV1 } from "./workload-reconciliation.js";

function harness() {
	const claim: ConversationDispatchClaimV1 = {
		schemaVersion: 1,
		itemId: "item",
		leaseOwner: "instance",
		operation: "conversation.turn.submit.v1",
		requestId: "request",
		traceId: "trace",
		agentId: "agent",
		actorId: "user",
		channelId: "web",
		conversationId: "conversation",
		executionId: "execution",
		turnId: "turn",
		messageId: "message",
		stopRequestId: null,
		sessionGeneration: 1,
		deliveryFence: 2,
		executionDeliveryFence: 2,
		authorizationRevision: "agent-7",
		modelConfigurationRevision: 1,
		modelOptionId: "option",
		reasoningLevel: "high",
		hostSessionRef: "host",
		runtimeCursor: null,
		input: { text: "original accepted input", attachments: [] },
		executionStatus: "processing",
		stopPending: false,
	};
	const agent: AgentManagementStateV1 = {
		schemaVersion: 1,
		applicationId: "application",
		agentId: "agent",
		applicantId: "owner",
		status: "available",
		revision: 1,
		approvalRevision: 1,
		decisionReason: null,
		serviceAvailability: "ready",
		desiredState: "running",
		workloadRevision: 1,
		fence: 1,
		ownerIds: ["owner"],
		availability: [{ kind: "organization", organizationId: "team" }],
		failureCode: null,
	};
	const boundary: TaskAuthorizationBoundaryV1 = {
		schemaVersion: 1,
		principal: { kind: "user", id: "user" },
		agentId: "agent",
		channelId: "web",
		identityRevision: "identity-7",
		agentAuthorizationRevision: "agent-7",
		accessSources: [{ kind: "organization", organizationId: "team" }],
	};
	const state: TaskRuntimeRecoveryStateV1 = {
		hostSessionRef: "host",
		runtimeCursor: null,
		originalOperationDigest: "a".repeat(43),
		executionStatus: "processing",
		stopPending: false,
	};
	let user: CurrentTaskUserV1 | null = {
		schemaVersion: 1,
		userId: "user",
		accountStatus: "active",
		organizationIds: ["team"],
		authorizationRevision: "identity-8",
	};
	const configuration = {
		schemaVersion: 2,
		agentId: "agent",
		revision: 1,
		source: { kind: "standard" },
	} as AgentConfigurationRecordV2;
	const workload: WorkloadReconciliationStateV1 = {
		schemaVersion: 1,
		agentId: "agent",
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 3,
		fence: 1,
		phase: "ready",
		candidate: { configuration, deployment: {} },
		verified: { configuration, deployment: {} },
		verifiedRevision: 3,
		identity: { uid: "pod", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	let record: TaskRuntimeAuthorizationRecordV1 | null = {
		authorizationRecordId: "original-authorization",
		executionId: "execution",
		boundary,
		revokedAt: null,
		agent,
		configurationRevision: 1,
		workload,
	};

	const ports = {
		workerId: "instance",
		readRuntimeState: vi.fn(async () => state),
		readAuthorization: vi.fn(async () => record),
		resolveCurrentUser: vi.fn(async () => user),
		recordControl: vi.fn(async (input: { reason: string }) => ({
			controlRecordId: `control-${input.reason}`,
		})),
		readLegacyRecovery: vi.fn(
			async (): Promise<LegacyTaskControlRecoveryV1 | null> => null,
		),
	};
	const context: TaskRuntimeAuthorizationContextV1 = {
		kind: "business",
		claim,
		principal: boundary.principal,
		authorizationRecordId: "original-authorization",
	};
	return {
		claim,
		state,
		context,
		ports,
		boundary,
		user,
		record,
		workload,
		agent,
		useCase: createTaskRuntimeAuthorizationUseCaseV1(ports),
		setUser(value: CurrentTaskUserV1 | null) {
			user = value;
		},
		setRecord(value: typeof record) {
			record = value;
		},
	};
}
const signal = () => new AbortController().signal;

describe("task Runtime authorization Core use case", () => {
	it("uses current user and channel authority for an external Runtime without a hosted workload", async () => {
		const h = harness();
		const claim = { ...h.claim, principal: h.boundary.principal };
		h.setRecord({ ...h.record, workload: null });
		expect(await h.useCase.authorizePersonalRuntime(claim, signal())).toBe(
			"allowed",
		);
		const check = createTaskRuntimeAuthorizationUseCaseV1({
			...h.ports,
			channelAuthorizationCurrent: async () => false,
		});
		expect(await check.authorizePersonalRuntime(claim, signal())).toBe(
			"denied",
		);
		h.setUser(null);
		expect(
			await h.useCase.authorizePersonalRuntime(
				{ ...claim, executionStatus: "unknown" },
				signal(),
			),
		).toBe("denied");
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it("refuses new sends after the pinned managed instance is replaced but allows original reads", async () => {
		const h = harness();
		h.ports.resolveCurrentUser.mockImplementation(async () => {
			h.setRecord({ ...h.record, staleManagedRegistration: true });
			return h.user;
		});
		for (const command of [
			"turn.submit",
			"turn.supplement",
			"native-capability.invoke",
		] as const) {
			await expect(
				h.useCase.current(h.context, h.state, command, signal()),
			).rejects.toMatchObject({ code: "RUNTIME_ROUTE_STALE" });
		}
		for (const command of [
			"session.status",
			"events.persist",
			"events.ack",
		] as const) {
			await expect(
				h.useCase.current(h.context, h.state, command, signal()),
			).resolves.toMatchObject({
				authority: { authorizationRecordId: h.context.authorizationRecordId },
			});
		}
	});
	it("intersects current organization membership with the original task without copying a new role", async () => {
		const h = harness();
		expect(
			(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
				.authority.purpose,
		).toBe("business");
		h.setUser({ ...h.user, organizationIds: ["new-team"] });
		h.setRecord({
			...h.record,
			agent: {
				...h.agent,
				ownerIds: ["user"],
				availability: [{ kind: "organization", organizationId: "new-team" }],
			},
		});
		const result = await h.useCase.current(
			h.context,
			h.state,
			"turn.submit",
			signal(),
		);
		expect(result.authority).toMatchObject({
			purpose: "control",
			reason: "authorization_revoked",
			controlRecordId: "control-authorization_revoked",
		});
		expect(h.boundary.accessSources).toEqual([
			{ kind: "organization", organizationId: "team" },
		]);
	});
	it.each(["completed", "unknown"] as const)(
		"revalidates the original user before a browser receipt read after %s",
		async (status) => {
			const h = harness();
			const claim = {
				...h.claim,
				operation: "conversation.browser.handoff.v1" as const,
				browserHandoff: {
					schemaVersion: 1 as const,
					command: "confirm_side_effect" as const,
					confirmationId: "original",
				},
				executionStatus: status,
			};
			const state = { ...h.state, executionStatus: status };
			h.ports.readRuntimeState.mockResolvedValue(state);
			const authorization = await h.useCase.authorizeClaim(claim, signal());
			expect(authorization.outcome).toBe("allowed");
			if (authorization.outcome !== "allowed")
				throw new Error("missing original authority");
			await expect(
				h.useCase.current(
					authorization.context,
					state,
					"browser.side_effect",
					signal(),
				),
			).resolves.toMatchObject({
				authority: { purpose: "control", reason: "recovery" },
			});
			h.setUser({ ...h.user, organizationIds: ["unrelated"] });
			await expect(h.useCase.authorizeClaim(claim, signal())).resolves.toEqual({
				outcome: "denied",
			});
			h.setUser(h.user);
			h.setRecord({ ...h.record, revokedAt: new Date(1) });
			await expect(h.useCase.authorizeClaim(claim, signal())).resolves.toEqual({
				outcome: "denied",
			});
		},
	);
	it("uses already persisted revocation without requiring a current directory response", async () => {
		const h = harness();
		h.setRecord({ ...h.record, revokedAt: new Date(1) });
		h.ports.resolveCurrentUser.mockRejectedValue(
			new Error("directory unavailable"),
		);
		const result = await h.useCase.current(
			h.context,
			h.state,
			"events.persist",
			signal(),
		);
		expect(result.authority).toMatchObject({
			purpose: "control",
			reason: "authorization_revoked",
		});
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
	});
	it("rechecks the stored boundary after the directory await before allowing business work", async () => {
		const h = harness();
		h.ports.resolveCurrentUser.mockImplementation(async () => {
			h.setRecord({ ...h.record, revokedAt: new Date(1) });
			return h.user;
		});
		const result = await h.useCase.current(
			h.context,
			h.state,
			"turn.submit",
			signal(),
		);
		expect(result.authority).toMatchObject({
			purpose: "control",
			reason: "authorization_revoked",
		});
		expect(h.ports.readAuthorization).toHaveBeenCalledTimes(2);
	});
	it("keeps dependency failure unavailable without inventing revocation", async () => {
		const h = harness();
		h.ports.resolveCurrentUser.mockRejectedValue(
			new Error("directory unavailable"),
		);
		expect(await h.useCase.authorizeClaim(h.claim, signal())).toEqual({
			outcome: "unavailable",
		});
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it("allows control-only recovery of proven history and rejects its business use", async () => {
		const h = harness();
		h.setRecord(null);
		h.ports.resolveCurrentUser.mockRejectedValue(
			new Error("directory unavailable"),
		);
		h.ports.readLegacyRecovery.mockResolvedValue({
			...h.claim,
			migrationRecordId: "migration",
			originalPrincipal: h.context.principal,
			hostSessionRef: "host",
			originalOperationDigest: h.state.originalOperationDigest,
			deliveryFence: h.claim.executionDeliveryFence,
			configurationRevision: 1,
			workload: h.workload,
		});
		const decision = await h.useCase.authorizeClaim(h.claim, signal());
		expect(decision.outcome).toBe("allowed");
		if (decision.outcome !== "allowed")
			throw new Error("Expected original control authority");
		expect(decision.context.kind).toBe("legacy-control");
		await expect(
			h.useCase.current(decision.context, h.state, "turn.submit", signal()),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it.each(["actorId", "agentId", "channelId"] as const)(
		"rejects another task %s before resolving its directory",
		async (key) => {
			const h = harness();
			expect(
				await h.useCase.authorizeClaim(
					{ ...h.claim, [key]: "other" },
					signal(),
				),
			).toEqual({ outcome: "denied" });
			expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
			expect(h.ports.recordControl).not.toHaveBeenCalled();
		},
	);
	it("rejects a business record with a different authorization revision", async () => {
		const h = harness();
		h.setRecord({
			...h.record,
			boundary: { ...h.boundary, agentAuthorizationRevision: "agent-8" },
		});
		expect(await h.useCase.authorizeClaim(h.claim, signal())).toEqual({
			outcome: "denied",
		});
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
	});
});

describe("terminal task event recovery authority", () => {
	it.each([
		"healthy",
		"revoked",
		"directory-unavailable",
		"expired-publication",
	])(
		"permits only original queries and ACK for %s terminal history",
		async (condition) => {
			const h = harness();
			Object.assign(h.state, { executionStatus: "completed" });
			if (condition === "expired-publication") {
				if (!h.record) throw new Error("Missing record");
				h.setRecord({
					...h.record,
					boundary: {
						...h.boundary,
						directorySnapshotBinding: {
							schemaVersion: 1,
							source: "employees",
							revision: "old",
							fetchedAt: Date.now() - 2000,
							validUntil: Date.now() - 1000,
						},
					},
				});
			}
			if (condition === "revoked") {
				if (!h.record) throw new Error("Missing record");
				h.setRecord({ ...h.record, revokedAt: new Date(1) });
			}
			if (condition === "directory-unavailable")
				h.ports.resolveCurrentUser.mockRejectedValue(
					new Error("directory unavailable"),
				);
			const decision = await h.useCase.authorizeClaim(
				{ ...h.claim, executionStatus: "completed" },
				signal(),
			);
			expect(decision.outcome).toBe("allowed");
			if (decision.outcome !== "allowed")
				throw new Error("Expected original recovery");
			for (const command of [
				"session.status",
				"events.persist",
				"events.ack",
			] as const)
				expect(
					(
						await h.useCase.current(
							decision.context,
							h.state,
							command,
							signal(),
						)
					).authority,
				).toMatchObject({ purpose: "control", reason: "recovery" });
			for (const command of ["turn.submit", "execution.renew"] as const)
				await expect(
					h.useCase.current(decision.context, h.state, command, signal()),
				).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
			expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
		},
	);
});

describe("terminal event recovery reuses the Host-latched control record (#2152)", () => {
	it.each(["stop", "authorization_revoked"] as const)(
		"continues the drain with the %s control record",
		async (latched) => {
			const h = harness();
			Object.assign(h.state, {
				executionStatus: "cancelled",
				stopPending: false,
				latchedControlReason: latched,
			});
			const decision = await h.useCase.authorizeClaim(
				{ ...h.claim, executionStatus: "cancelled" },
				signal(),
			);
			if (decision.outcome !== "allowed")
				throw new Error("Expected terminal event recovery");
			for (const command of [
				"session.status",
				"events.persist",
				"events.ack",
			] as const)
				expect(
					(
						await h.useCase.current(
							decision.context,
							h.state,
							command,
							signal(),
						)
					).authority,
				).toEqual({
					purpose: "control",
					controlRecordId: `control-${latched}`,
					reason: latched,
				});
			// 闩锁之后仍不能恢复业务调用。
			for (const command of ["turn.submit", "execution.renew"] as const)
				await expect(
					h.useCase.current(decision.context, h.state, command, signal()),
				).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
			expect(h.ports.recordControl).not.toHaveBeenCalledWith(
				expect.objectContaining({ reason: "recovery" }),
				expect.anything(),
			);
		},
	);
});

describe("explicit historical metadata recovery authority", () => {
	it("archives a stopped, revoked terminal task without its old user or business permissions", async () => {
		const h = harness();
		const marker = {
			id: "history-pass",
			requestedAt: 1_800_000_000_000,
			originalStatus: "failed" as const,
		};
		const claim = {
			...h.claim,
			executionStatus: "failed" as const,
			runtimeCursor: "terminal",
			stopPending: true,
			metadataRecovery: marker,
		};
		Object.assign(h.state, {
			executionStatus: "failed",
			runtimeCursor: "terminal",
			stopPending: true,
			metadataRecovery: marker,
		});
		h.setUser(null);
		Object.assign(h.record, { revokedAt: new Date() });
		Object.assign(h.agent, { desiredState: "stopped" });
		const decision = await h.useCase.authorizeClaim(claim, signal());
		expect(decision.outcome).toBe("allowed");
		if (decision.outcome !== "allowed")
			throw new Error("metadata claim denied");
		for (const command of [
			"session.status",
			"events.persist",
			"events.ack",
		] as const) {
			expect(
				(await h.useCase.current(decision.context, h.state, command, signal()))
					.authority,
			).toMatchObject({ purpose: "control", reason: "recovery" });
		}
		for (const command of [
			"turn.submit",
			"turn.supplement",
			"turn.stop",
			"execution.renew",
			"generation.cancel",
		] as const) {
			await expect(
				h.useCase.current(decision.context, h.state, command, signal()),
			).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		}
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
		Object.assign(h.state, { metadataRecovery: { ...marker, id: "new-pass" } });
		await expect(
			h.useCase.readRuntimeState(decision.context, signal()),
		).rejects.toMatchObject({ code: "RUNTIME_FENCE_STALE" });
	});
});

it("channel revocation persists shared system control instead of dropping a running task", async () => {
	const h = harness();
	const channelAuthorizationCurrent = vi.fn(async () => false);
	const useCase = createTaskRuntimeAuthorizationUseCaseV1({
		...h.ports,
		channelAuthorizationCurrent,
	});
	const result = await useCase.current(
		h.context,
		h.state,
		"execution.renew",
		signal(),
	);
	expect(result.authority).toMatchObject({
		purpose: "control",
		reason: "authorization_revoked",
	});
	expect(h.ports.recordControl).toHaveBeenCalledWith(
		expect.objectContaining({
			executionId: h.claim.executionId,
			reason: "authorization_revoked",
		}),
		expect.any(AbortSignal),
	);
});

it.each([
	["standard", 1, "business"],
	["standard", null, "unavailable"],
	["standard", 2, "unavailable"],
	["custom", null, "business"],
	["custom", 1, "unavailable"],
	["unknown", null, "unavailable"],
] as const)(
	"requires %s task model revision %s",
	async (kind, revision, expected) => {
		const h = harness();
		Object.assign(h.workload.candidate.configuration, { source: { kind } });
		Object.assign(h.claim, { modelConfigurationRevision: revision });
		if (expected === "business")
			expect(
				(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
					.authority.purpose,
			).toBe("business");
		else
			await expect(
				h.useCase.current(h.context, h.state, "turn.submit", signal()),
			).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	},
);

it.each([1, 2, null])(
	"checks frozen legacy Skill model revision %s on renewal",
	async (revision) => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.native-capability.invoke.v1",
			modelConfigurationRevision: revision,
		});
		if (revision === 2)
			await expect(
				h.useCase.current(h.context, h.state, "execution.renew", signal()),
			).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
		else
			expect(
				(
					await h.useCase.current(
						h.context,
						h.state,
						"execution.renew",
						signal(),
					)
				).authority.purpose,
			).toBe("business");
	},
);

it("keeps original custom execution controls during an unverified platform adapter upgrade", async () => {
	const h = harness();
	Object.assign(h.claim, { modelConfigurationRevision: null });
	const configuration = {
		...h.workload.candidate.configuration,
		source: {
			kind: "custom",
			interactionMode: "platform-adapter",
			imageDigest: "previous",
		},
	} as AgentConfigurationRecordV2;
	const workload = {
		...h.workload,
		phase: "observing" as const,
		sourceConfigurationRevision: 2,
		candidate: {
			...h.workload.candidate,
			configuration: {
				...configuration,
				revision: 2,
				source: { ...configuration.source, imageDigest: "candidate" },
			},
		},
		verified: { ...h.workload.candidate, configuration },
		capabilities: { supplementaryInstruction: true },
	};
	if (!h.record) throw Error();
	h.setRecord({ ...h.record, configurationRevision: 2, workload });
	const useCase = createTaskRuntimeAuthorizationUseCaseV1({
		...h.ports,
		channelAuthorizationCurrent: async (record) =>
			isPlatformConversationChannelCurrentV1(record),
	});
	for (const command of [
		"turn.stop",
		"session.status",
		"events.persist",
	] as const) {
		const result = await useCase.current(h.context, h.state, command, signal());
		expect(result.authority).toMatchObject({
			purpose: "control",
			reason: command === "turn.stop" ? "stop" : "recovery",
		});
	}
	await expect(
		useCase.current(h.context, h.state, "turn.submit", signal()),
	).rejects.toMatchObject({ code: "RUNTIME_WORKLOAD_UNAVAILABLE" });
	expect(
		h.ports.recordControl.mock.calls.every(
			([call]) => call.reason !== "authorization_revoked",
		),
	).toBe(true);
});

function applicationHarness() {
	const h = harness();
	if (!h.record) throw new Error("Expected original authorization record");
	const claim = { ...h.claim, actorId: "user", channelId: "api" };
	const boundary: TaskAuthorizationBoundaryV1 = {
		...h.boundary,
		principal: { kind: "application", id: "user" },
		channelId: "api",
		identityRevision: "application-1",
		accessSources: [{ kind: "api-use", useGrantRevision: "use-1" }],
	};
	Object.assign(h.agent, {
		availability: [
			...h.agent.availability,
			{ kind: "application", applicationId: "user" },
		],
	});
	const record = { ...h.record, boundary };
	h.setRecord(record);
	let application: CurrentTaskApplicationV1 | null = {
		schemaVersion: 1,
		applicationId: "user",
		status: "active",
		authorizationRevision: "application-1",
		useGrant: {
			grantType: "use",
			principal: boundary.principal,
			agentId: "agent",
			authorizationRevision: "use-1",
			revoked: false,
		},
	};
	const ports = {
		...h.ports,
		resolveCurrentApplication: vi.fn(async () => application),
	};
	const context: TaskRuntimeAuthorizationContextV1 = {
		...h.context,
		claim,
		principal: boundary.principal,
	};
	return {
		...h,
		claim,
		boundary,
		record,
		context,
		application,
		ports,
		basePorts: h.ports,
		useCase: createTaskRuntimeAuthorizationUseCaseV1(ports),
		setApplication(value: CurrentTaskApplicationV1 | null) {
			application = value;
		},
	};
}

describe("application Task current consumer", () => {
	it("uses the application authority without resolving its same-ID user or any credential", async () => {
		const h = applicationHarness();
		h.setUser(null); // No user identity can authorize this application.
		expect(
			(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
				.authority.purpose,
		).toBe("business");
		expect(h.ports.resolveCurrentApplication).toHaveBeenCalledWith(
			"user",
			"agent",
			expect.any(AbortSignal),
		);
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it("fails unavailable with no application supplier and never falls back to Owner/user", async () => {
		const h = applicationHarness();
		const useCase = createTaskRuntimeAuthorizationUseCaseV1(h.basePorts);
		expect(await useCase.authorizeClaim(h.claim, signal())).toEqual({
			outcome: "unavailable",
		});
		expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it.each(["missing", "disabled", "revoked", "regranted"] as const)(
		"routes %s through original durable system control",
		async (change) => {
			const h = applicationHarness();
			if (!h.application?.useGrant)
				throw new Error("Expected original use grant");
			h.setApplication(
				change === "missing"
					? null
					: {
							...h.application,
							...(change === "disabled" ? { status: "disabled" as const } : {}),
							useGrant: {
								...h.application.useGrant,
								...(change === "revoked" ? { revoked: true } : {}),
								...(change === "regranted"
									? { authorizationRevision: "new-use" }
									: {}),
							},
						},
			);
			expect(
				(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
					.authority,
			).toMatchObject({ purpose: "control", reason: "authorization_revoked" });
			expect(h.ports.recordControl).toHaveBeenCalledWith(
				expect.objectContaining({
					executionId: "execution",
					authorizationRecordId: "original-authorization",
					reason: "authorization_revoked",
				}),
				expect.any(AbortSignal),
			);
		},
	);
	it("rechecks permanent Task revocation after the current authority wait", async () => {
		const h = applicationHarness();
		h.ports.resolveCurrentApplication.mockImplementationOnce(async () => {
			h.setRecord({ ...h.record, revokedAt: new Date(1) });
			return h.application;
		});
		expect(
			(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
				.authority,
		).toMatchObject({ purpose: "control", reason: "authorization_revoked" });
	});
	it("does not resurrect already revoked Tasks when current grants look active", async () => {
		const h = applicationHarness();
		h.setRecord({ ...h.record, revokedAt: new Date(1) });
		expect(
			(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
				.authority.purpose,
		).toBe("control");
		expect(h.ports.resolveCurrentApplication).not.toHaveBeenCalled();
	});
	it("rejects a same-ID change from application to user during the authority wait", async () => {
		const h = applicationHarness();
		h.ports.resolveCurrentApplication.mockImplementationOnce(async () => {
			h.setRecord({
				...h.record,
				boundary: {
					...h.record.boundary,
					principal: { kind: "user", id: "user" },
				},
			});
			return h.application;
		});
		await expect(
			h.useCase.current(h.context, h.state, "turn.submit", signal()),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_BINDING_INVALID" });
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
	it("reports malformed or failed current authority as unavailable, never as confirmed cancellation", async () => {
		for (const mode of ["malformed", "failed"] as const) {
			const h = applicationHarness();
			if (mode === "malformed")
				h.ports.resolveCurrentApplication.mockResolvedValue({
					...h.application,
					status: "unknown",
				} as never);
			else
				h.ports.resolveCurrentApplication.mockRejectedValue(
					new Error("dependency unavailable"),
				);
			expect(await h.useCase.authorizeClaim(h.claim, signal())).toEqual({
				outcome: "unavailable",
			});
			expect(h.ports.recordControl).not.toHaveBeenCalled();
		}
	});
	it("keeps personal API use bound to the explicit grant after admission, not Web Owner", async () => {
		const h = harness();
		if (!h.record) throw new Error("Expected original record");
		const boundary: TaskAuthorizationBoundaryV1 = {
			...h.boundary,
			channelId: "api",
			accessSources: [{ kind: "api-use", useGrantRevision: "use-1" }],
		};
		h.setRecord({ ...h.record, boundary });
		const context = { ...h.context, claim: { ...h.claim, channelId: "api" } };
		const grant = {
			grantType: "use" as const,
			principal: boundary.principal,
			agentId: "agent",
			authorizationRevision: "use-1",
			revoked: false,
		};
		const ports = {
			...h.ports,
			resolveCurrentApiUseGrant: vi.fn(async () => grant),
		};
		const useCase = createTaskRuntimeAuthorizationUseCaseV1(ports);
		expect(
			(await useCase.current(context, h.state, "turn.submit", signal()))
				.authority.purpose,
		).toBe("business");
		ports.resolveCurrentApiUseGrant.mockResolvedValue({
			...grant,
			revoked: true,
		});
		expect(
			(await useCase.current(context, h.state, "turn.submit", signal()))
				.authority,
		).toMatchObject({ purpose: "control", reason: "authorization_revoked" });
	});
});

describe("#4273 human API runtime authority", () => {
	it.each(["availability", "grant", "both"] as const)(
		"converts confirmed %s loss to original control authority",
		async (removed) => {
			const h = harness();
			const grant = {
				principal: { kind: "user" as const, id: "user" },
				agentId: "agent",
				grantType: "use" as const,
				authorizationRevision: "use-1",
				revoked: false,
			};
			const boundary = {
				...h.boundary,
				channelId: "api",
				accessSources: [
					{ kind: "api-use" as const, useGrantRevision: "use-1" },
				],
			};
			const claim = { ...h.claim, channelId: "api" };
			h.setRecord({ ...h.record, boundary });
			const context = { ...h.context, claim };
			const resolver = vi.fn(async () => grant);
			const useCase = createTaskRuntimeAuthorizationUseCaseV1({
				...h.ports,
				resolveCurrentApiUseGrant: resolver,
			});
			expect(
				(await useCase.current(context, h.state, "turn.submit", signal()))
					.authority.purpose,
			).toBe("business");
			if (removed !== "grant")
				h.setRecord({
					...h.record,
					boundary,
					agent: { ...h.agent, availability: [] },
				});
			if (removed !== "availability")
				resolver.mockResolvedValue({ ...grant, revoked: true });
			for (const command of ["turn.submit", "execution.renew"] as const) {
				expect(
					(await useCase.current(context, h.state, command, signal()))
						.authority,
				).toMatchObject({
					purpose: "control",
					reason: "authorization_revoked",
				});
			}
			expect(h.ports.recordControl).toHaveBeenCalledWith(
				expect.objectContaining({
					executionId: "execution",
					authorizationRecordId: "original-authorization",
					reason: "authorization_revoked",
				}),
				expect.any(AbortSignal),
			);
		},
	);
	it("does not persist revocation when current directory or grant cannot be confirmed", async () => {
		const h = harness();
		const boundary = {
			...h.boundary,
			channelId: "api",
			accessSources: [{ kind: "api-use" as const, useGrantRevision: "use-1" }],
		};
		h.setRecord({ ...h.record, boundary });
		const useCase = createTaskRuntimeAuthorizationUseCaseV1({
			...h.ports,
			resolveCurrentApiUseGrant: async () => {
				throw new Error("controlled unavailable");
			},
		});
		await expect(
			useCase.current(
				{ ...h.context, claim: { ...h.claim, channelId: "api" } },
				h.state,
				"turn.submit",
				signal(),
			),
		).rejects.toThrow();
		expect(h.ports.recordControl).not.toHaveBeenCalled();
	});
});

it("#4283 replaces application business authority with original revocation control on scope loss", async () => {
	const h = applicationHarness();
	expect(
		(await h.useCase.current(h.context, h.state, "turn.submit", signal()))
			.authority.purpose,
	).toBe("business");
	h.setRecord({
		...h.record,
		agent: {
			...h.record.agent,
			availability: [{ kind: "user", userId: "user" }],
		},
	});
	expect(
		(await h.useCase.current(h.context, h.state, "execution.renew", signal()))
			.authority,
	).toMatchObject({ purpose: "control", reason: "authorization_revoked" });
	expect(h.ports.resolveCurrentUser).not.toHaveBeenCalled();
});
