import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
	agentConfigurationConformanceAdmissionsV1,
	agentConfigurationConformanceRecordV1,
	agentConfigurationCustomImageRecordV1,
	agentConfigurationCustomImageUpgradeConformance,
	agentConfigurationUseCaseConformance,
} from "./agent-configuration.conformance.ts";
import {
	type AgentConfigurationActorContextV1,
	type AgentConfigurationAuthorityContextV1,
	AgentConfigurationError,
	type AgentConfigurationRecordV2,
	type AgentConfigurationUseCaseDependenciesV1,
	agentConfigurationRuntimeInputChangedV1,
	beginInitialAgentConfigurationAdmissionV1,
	createAgentConfigurationUseCaseV1,
	decodeAgentConfigurationRecordV2,
	type InitialAgentConfigurationAdmissionDependenciesV1,
	type InitialAgentConfigurationCommandV2,
	snapshotAgentConfigurationWritePlanV1,
} from "./agent-configuration.ts";
import { AgentDefaultRelayKeyErrorV1 } from "./agent-default-relay-key.ts";
import type { AgentManagementStateV1 } from "./agent-management.ts";
import {
	type FakeAgentConfigurationAdmissionsOptionsV1,
	FakeAgentConfigurationAdmissionsV1,
	type FakeAgentConfigurationTransactionOptionsV1,
	FakeAgentConfigurationTransactionV1,
} from "./fake-agent-configuration.ts";
import { pendingSecretRecordAttachmentFixtureV1 } from "./secret-record-attachment.fixture.ts";
import { WorkspaceSnapshotBindingErrorV1 } from "./workspace-snapshot.ts";

const serverInstant = new Date("2026-08-31T04:00:00.000Z");
const actor = {
	schemaVersion: 1 as const,
	actorId: "owner_01",
	rawRequestDigest: "0".repeat(64),
};
const command = {
	schemaVersion: 2 as const,
	agentId: "agent_01",
	idempotencyKey: "configuration-update-01",
	requestId: "request_01",
	traceId: "trace_01",
};

const accessState: AgentManagementStateV1 = {
	schemaVersion: 1,
	applicationId: "application_01",
	agentId: "agent_01",
	applicantId: "owner_01",
	status: "available",
	revision: 11,
	approvalRevision: 1,
	decisionReason: null,
	serviceAvailability: "ready",
	desiredState: "running",
	workloadRevision: 1,
	fence: 1,
	ownerIds: ["owner_01"],
	availability: [],
	failureCode: null,
};

const accessAuthority = {
	state: accessState,
	actorContext: {
		schemaVersion: 1 as const,
		userId: "owner_01",
		accountStatus: "active" as const,
		organizationIds: ["org_platform"],
		isAdministrator: false,
	},
	authorityContext: {
		schemaVersion: 1 as const,
		users: [
			{ userId: "owner_01", accountStatus: "active" as const },
			{ userId: "owner_02", accountStatus: "active" as const },
		],
		organizationIds: ["org_platform"],
	},
};

const initialActor: AgentConfigurationActorContextV1 = {
	schemaVersion: 1,
	actorId: "owner_01",
	rawRequestDigest: "1".repeat(64),
};

const initialAuthorityContext: AgentConfigurationAuthorityContextV1 = {
	schemaVersion: 1,
	users: [
		{ userId: "owner_01", accountStatus: "active" },
		{ userId: "owner_02", accountStatus: "active" },
	],
	organizationIds: ["org_platform"],
};

const initialCommand: InitialAgentConfigurationCommandV2 = {
	schemaVersion: 2,
	agentId: "agent_01",
	requestId: "request_01",
	traceId: "trace_01",
	coOwnerIds: ["owner_02"],
	availability: [
		{ kind: "user", userId: "owner_02" },
		{ kind: "organization", organizationId: "org_platform" },
	],
	source: { kind: "standard", templateId: "template_01" },
	modelConfiguration: {
		options: [
			{
				optionId: "model_primary",
				endpointId: "endpoint_01",
				modelId: "gpt-5",
				reasoningLevels: ["low"],
				replaceCredential: true,
			},
		],
		defaultOptionId: "model_primary",
		defaultReasoningLevel: "low",
	},
	environment: [{ name: "LOG_LEVEL", value: "info" }],
	secrets: [{ name: "BOT_TOKEN", replace: true }],
	channels: [
		{
			kind: "wecom_bot",
			enabled: true,
			bindingReference: "binding_01",
		},
	],
};

function createInitialAdmissionDependencies(): {
	dependencies: InitialAgentConfigurationAdmissionDependenciesV1;
	admissions: FakeAgentConfigurationAdmissionsV1;
} {
	const admissions = new FakeAgentConfigurationAdmissionsV1(
		agentConfigurationConformanceAdmissionsV1,
	);
	return {
		admissions,
		dependencies: {
			authorizationAdmission: {
				async authorize(input) {
					const decision = await admissions.authorize(input);
					return decision.status === "admitted"
						? { ...decision, authorityContext: initialAuthorityContext }
						: decision;
				},
			},
			imageAdmission: admissions,
			modelAdmission: admissions,
			secretAdmission: admissions,
			channelAdmission: admissions,
		},
	};
}

async function completeInitialAgentConfiguration(
	commandInput: InitialAgentConfigurationCommandV2,
	actorContext: AgentConfigurationActorContextV1,
	dependencies: InitialAgentConfigurationAdmissionDependenciesV1,
) {
	return (
		await beginInitialAgentConfigurationAdmissionV1(
			commandInput,
			actorContext,
			dependencies,
		)
	).complete();
}

interface HarnessOptions {
	record?: AgentConfigurationRecordV2;
	admissions?: Partial<FakeAgentConfigurationAdmissionsOptionsV1>;
	dependencies?: Partial<AgentConfigurationUseCaseDependenciesV1>;
	transactionState?: FakeAgentConfigurationTransactionOptionsV1;
}

function createHarness(options: HarnessOptions = {}) {
	const transaction = new FakeAgentConfigurationTransactionV1(
		options.record ?? agentConfigurationConformanceRecordV1,
		options.transactionState,
	);
	const admissions = new FakeAgentConfigurationAdmissionsV1({
		...agentConfigurationConformanceAdmissionsV1,
		...options.admissions,
	});
	const dependencies: AgentConfigurationUseCaseDependenciesV1 = {
		transaction,
		authorizationAdmission: admissions,
		imageAdmission: admissions,
		modelAdmission: admissions,
		secretAdmission: admissions,
		channelAdmission: admissions,
		...options.dependencies,
	};
	return {
		transaction,
		admissions,
		useCase: createAgentConfigurationUseCaseV1(dependencies, {
			now: () => new Date(serverInstant),
		}),
		useCaseWithDependencies: (
			overrides: Partial<AgentConfigurationUseCaseDependenciesV1>,
		) =>
			createAgentConfigurationUseCaseV1(
				{ ...dependencies, ...overrides },
				{ now: () => new Date(serverInstant) },
			),
	};
}

describe("Agent configuration conformance", () => {
	agentConfigurationUseCaseConformance(async () => {
		const harness = createHarness();
		return {
			useCase: harness.useCase,
			useCaseWithDependencies: harness.useCaseWithDependencies,
			snapshot: async () => harness.transaction.snapshot(),
			failNextCommitAsStale: () => harness.transaction.failNextCommitAsStale(),
			close: async () => undefined,
		};
	});
});

describe("Agent configuration on keyless (V3) records (#2401)", () => {
	function keylessRecord(): AgentConfigurationRecordV2 {
		const record = structuredClone(agentConfigurationConformanceRecordV1);
		const model = record.modelConfiguration;
		if (!model) throw new Error("fixture model missing");
		return {
			...record,
			schemaVersion: 3,
			modelConfiguration: {
				...model,
				options: model.options.map(
					({ credential: _credential, ...option }) => option,
				),
			},
		} as unknown as AgentConfigurationRecordV2;
	}
	function create(base: AgentConfigurationRecordV2) {
		const transaction = new FakeAgentConfigurationTransactionV1(base, {
			managementState: accessState,
			authorizationRevision: "authorization_9",
		} as never);
		const admissions = new FakeAgentConfigurationAdmissionsV1({
			...agentConfigurationConformanceAdmissionsV1,
			authorizations: [
				{
					agentId: "agent_01",
					actorId: "owner_01",
					authorizationRevision: "authorization_9",
					accessAuthority,
				},
			],
		});
		return {
			transaction,
			useCase: createAgentConfigurationUseCaseV1({
				transaction,
				authorizationAdmission: admissions,
				imageAdmission: admissions,
				modelAdmission: admissions,
				secretAdmission: admissions,
				channelAdmission: admissions,
				defaultRelayKey: {
					confirmUsage: async () => "authorized",
					current: async () => transaction.snapshot().keyVersion ?? null,
					currentIdentity: async () => ({
						userId: "owner_01",
						accountStatus: "active",
						authorizationRevision: "authorization_9",
					}),
					candidates: async (_keyValue, _configuration) =>
						base.modelConfiguration?.options.map((option) => ({
							endpointId: option.endpointId,
							modelId: option.modelId,
							reasoningLevels: [...option.reasoningLevels],
						})) ?? [],
					verify: async () => {},
					encrypt: (_binding, keyValue) => ({ ciphertext: keyValue }),
				},
			}),
		};
	}

	it("applies a non-model update to a keyless record and keeps it keyless", async () => {
		const { transaction, useCase } = create(keylessRecord());
		const result = await useCase.update(
			{
				...command,
				idempotencyKey: "keyless-environment",
				changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			},
			actor,
		);
		expect(result).toMatchObject({
			revision: 8,
			changedFields: ["environment"],
		});
		const stored = transaction.snapshot();
		expect(stored).toMatchObject({
			commitCount: 1,
			configuration: {
				schemaVersion: 3,
				revision: 8,
				environment: [{ name: "LOG_LEVEL", value: "debug" }],
			},
		});
		// 模型配置原样保留，没有出现任何凭证。
		expect(stored.configuration.modelConfiguration).toEqual(
			keylessRecord().modelConfiguration,
		);
		expect(JSON.stringify(stored.configuration)).not.toContain("credential");
		// 写入计划本身能通过 Store 使用的同一份严格校验。
		expect(() =>
			snapshotAgentConfigurationWritePlanV1(stored.lastPlan),
		).not.toThrow();
	});

	it("refuses to change the model set of a keyless record without a Key", async () => {
		const { transaction, useCase } = create(keylessRecord());
		await expect(
			useCase.update(
				{
					...command,
					idempotencyKey: "keyless-model",
					changes: {
						modelConfiguration: {
							options: [
								{
									optionId: "model_primary",
									endpointId: "endpoint_01",
									modelId: "gpt-5",
									reasoningLevels: ["low"],
									replaceCredential: true,
								},
							],
							defaultOptionId: "model_primary",
							defaultReasoningLevel: "low",
						},
					},
				},
				actor,
			),
		).rejects.toMatchObject({ code: "not_admitted" });
		expect(transaction.snapshot()).toMatchObject({
			commitCount: 0,
			configuration: { schemaVersion: 3, revision: 7 },
		});
	});

	it("still produces V2 for V2 records and never lets a V2 plan claim a Key replacement", async () => {
		const { transaction, useCase } = create(
			structuredClone(agentConfigurationConformanceRecordV1),
		);
		await useCase.update(
			{
				...command,
				idempotencyKey: "v2-environment",
				changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			},
			actor,
		);
		const plan = transaction.snapshot().lastPlan;
		if (!plan) throw new Error("Expected a V2 plan");
		expect(plan.configuration.schemaVersion).toBe(2);
		const claimed = structuredClone(plan) as unknown as {
			result: { changedFields: string[] };
			auditEvent: { changedFields: string[] };
		};
		const fields = [...claimed.result.changedFields, "defaultRelayKey"].sort();
		claimed.result.changedFields = fields;
		claimed.auditEvent.changedFields = fields;
		expect(() => snapshotAgentConfigurationWritePlanV1(claimed)).toThrow();
	});
});

describe("Agent configuration Runtime revision classification (ADR-0028)", () => {
	it.each([
		"defaultRelayKey",
		"source",
		"environment",
		"modelConfiguration",
		"secrets",
		"actions",
		"owners",
		"skills",
	] as const)("treats %s as a Runtime input", (field) => {
		expect(agentConfigurationRuntimeInputChangedV1([field])).toBe(true);
		expect(
			agentConfigurationRuntimeInputChangedV1([
				"availability",
				"channels",
				field,
			]),
		).toBe(true);
	});

	it("treats channel bindings and availability as non-Runtime inputs", () => {
		expect(agentConfigurationRuntimeInputChangedV1(["channels"])).toBe(false);
		expect(agentConfigurationRuntimeInputChangedV1(["availability"])).toBe(
			false,
		);
		expect(
			agentConfigurationRuntimeInputChangedV1(["availability", "channels"]),
		).toBe(false);
	});

	it("binds the Workload outbox to Runtime inputs in every persisted plan", async () => {
		const harness = createHarness();
		await harness.useCase.update(
			{
				...command,
				idempotencyKey: "channel-only-plan",
				changes: {
					channels: [
						{
							kind: "wecom_bot",
							enabled: true,
							bindingReference: "binding_01",
						},
					],
				},
			},
			actor,
		);
		const channelOnly = harness.transaction.snapshot().lastPlan;
		if (!channelOnly) throw new Error("Expected a channel-only plan");
		expect(channelOnly).toMatchObject({
			baseRevision: 7,
			nextRevision: 8,
			outboxIntent: null,
		});
		// A channel-only plan may not wake reconciliation.
		expect(() =>
			snapshotAgentConfigurationWritePlanV1({
				...channelOnly,
				outboxIntent: {
					operation: "agent.configuration.revised.v1",
					payload: {
						schemaVersion: 1,
						agentId: "agent_01",
						baseRevision: 7,
						configurationRevision: 8,
						changedFields: ["channels"],
					},
					traceId: channelOnly.auditEvent.traceId,
					requestId: channelOnly.auditEvent.requestId,
					occurredAt: channelOnly.auditEvent.occurredAt,
				},
			}),
		).toThrow();
		// A Runtime input plan may not skip reconciliation.
		const fields = ["channels", "environment"] as const;
		expect(() =>
			snapshotAgentConfigurationWritePlanV1({
				...channelOnly,
				result: { ...channelOnly.result, changedFields: [...fields] },
				auditEvent: { ...channelOnly.auditEvent, changedFields: [...fields] },
			}),
		).toThrow();
	});
});

describe("Agent configuration Secret sidecar", () => {
	it("fails closed before persistence when a Secret sidecar is missing", async () => {
		const harness = createHarness();
		await expect(
			harness.useCase.update(
				{
					...command,
					changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
				},
				actor,
			),
		).rejects.toMatchObject({ code: "dependency_unavailable" });
		expect(harness.transaction.snapshot().commitCount).toBe(0);
	});

	it("passes final encrypted records beside the configuration plan", async () => {
		const harness = createHarness();
		let attachments: unknown;
		const transaction = {
			read: harness.transaction.read.bind(harness.transaction),
			async commit(
				plan: Parameters<typeof harness.transaction.commit>[0],
				nextAttachments?: unknown,
			) {
				attachments = nextAttachments;
				return await harness.transaction.commit(plan);
			},
		};
		const resolve = vi.fn().mockResolvedValue([{ encrypted: "ciphertext" }]);
		await harness.useCaseWithDependencies({ transaction }).update(
			{
				...command,
				changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
			},
			actor,
			{ resolve },
		);

		expect(resolve).toHaveBeenCalledOnce();
		expect(attachments).toMatchObject({
			expected: [
				expect.objectContaining({
					name: "BOT_TOKEN",
					configurationRevision: 8,
				}),
			],
			encryptedRecords: [{ encrypted: "ciphertext" }],
		});
	});
});

describe("Custom Agent image upgrade conformance", () => {
	agentConfigurationCustomImageUpgradeConformance(async (input) => {
		const harness = createHarness({
			record: input.record,
			admissions: {
				images: [{ selection: input.selection, source: input.source }],
			},
		});
		return {
			useCase: harness.useCase,
			useCaseWithDependencies: harness.useCaseWithDependencies,
			snapshot: async () => harness.transaction.snapshot(),
			failNextCommit: () => harness.transaction.failNextCommit(),
			failNextCommitAsStale: () => harness.transaction.failNextCommitAsStale(),
			close: async () => undefined,
		};
	});
});

it("upgrades a multi-service manifest only through the manifest command", async () => {
	const currentSource = {
		kind: "custom" as const,
		imageDigest: `sha256:${"b".repeat(64)}`,
		admissionRevision: "multi_service_policy_1",
		interactionMode: "self-managed" as const,
		identityResponsibility: "self-managed" as const,
		connectionEnabled: false as const,
		manifest: '{"schemaVersion":1,"entryServiceName":"api"}',
	};
	const selection = {
		kind: "custom" as const,
		manifest: '{"schemaVersion":1,"entryServiceName":"api-v2"}',
		interactionMode: "self-managed" as const,
		identityResponsibility: "self-managed" as const,
	};
	const source = {
		...currentSource,
		imageDigest: `sha256:${"c".repeat(64)}`,
		admissionRevision: "multi_service_policy_2",
		manifest: selection.manifest,
	};
	const harness = createHarness({
		record: { ...agentConfigurationCustomImageRecordV1, source: currentSource },
		admissions: { images: [{ selection, source }] },
	});
	await expect(
		harness.useCase.upgradeCustomManifest(
			{
				schemaVersion: 1,
				agentId: "agent_01",
				manifest: selection.manifest,
				idempotencyKey: "manifest-upgrade-01",
				requestId: "request_manifest_upgrade",
				traceId: "trace_manifest_upgrade",
			},
			actor,
		),
	).resolves.toMatchObject({ changedFields: ["source"] });
	await expect(
		harness.useCase.upgradeCustomImage(
			{
				schemaVersion: 1,
				agentId: "agent_01",
				imageReference: "registry.example/agent:v2",
				idempotencyKey: "image-downgrade-01",
				requestId: "request_image_downgrade",
				traceId: "trace_image_downgrade",
			},
			actor,
		),
	).rejects.toMatchObject({ code: "not_admitted" });
});

it("rejects a manifest source admission whose canonical content differs", async () => {
	const requested = {
		kind: "custom" as const,
		manifest: '{"schemaVersion":1,"entryServiceName":"api"}',
		interactionMode: "self-managed" as const,
		identityResponsibility: "self-managed" as const,
	};
	const admitted = {
		kind: "custom" as const,
		imageDigest: `sha256:${"c".repeat(64)}`,
		admissionRevision: "multi_service_policy_2",
		interactionMode: "self-managed" as const,
		identityResponsibility: "self-managed" as const,
		connectionEnabled: false as const,
		manifest: '{"schemaVersion":1,"entryServiceName":"other"}',
	};
	const harness = createHarness({
		record: {
			...agentConfigurationCustomImageRecordV1,
			source: {
				...admitted,
				imageDigest: `sha256:${"b".repeat(64)}`,
				admissionRevision: "multi_service_policy_1",
			},
		},
		admissions: {
			images: [
				{
					selection: requested,
					source: admitted,
					manifestBinding: {
						requestedSha256: createHash("sha256")
							.update(requested.manifest)
							.digest("hex"),
						canonicalSha256: createHash("sha256")
							.update(requested.manifest)
							.digest("hex"),
					},
				},
			],
		},
	});
	await expect(
		harness.useCase.update(
			{ ...command, changes: { source: requested } },
			actor,
		),
	).rejects.toMatchObject({ code: "not_admitted" });
});

it("snapshots custom image upgrade commands and rejects hostile accessors", async () => {
	const record: AgentConfigurationRecordV2 = {
		...agentConfigurationConformanceRecordV1,
		source: {
			kind: "custom",
			imageDigest: `sha256:${"b".repeat(64)}`,
			admissionRevision: "image_policy_custom_1",
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
			connectionEnabled: false,
		},
		modelConfiguration: null,
	};
	const selection = {
		kind: "custom" as const,
		imageReference: "registry.example/agent:v2",
		interactionMode: "self-managed" as const,
		identityResponsibility: "self-managed" as const,
	};
	const harness = createHarness({
		record,
		admissions: {
			images: [
				{
					selection,
					source: {
						...record.source,
						imageDigest: `sha256:${"c".repeat(64)}`,
						admissionRevision: "image_policy_custom_2",
					},
				},
			],
		},
	});
	const mutable = {
		schemaVersion: 1 as const,
		agentId: "agent_01",
		imageReference: selection.imageReference,
		idempotencyKey: "snapshot-custom-image-upgrade",
		requestId: "request_snapshot_upgrade",
		traceId: "trace_snapshot_upgrade",
	};
	const result = harness.useCase.upgradeCustomImage(mutable, actor);
	mutable.imageReference = "registry.example/agent:mutated";
	await expect(result).resolves.toMatchObject({ changedFields: ["source"] });

	const hostile = {
		schemaVersion: 2,
		agentId: "agent_01",
		get imageReference() {
			throw new Error("hostile accessor");
		},
		idempotencyKey: "hostile-custom-image-upgrade",
		requestId: "request_hostile_upgrade",
		traceId: "trace_hostile_upgrade",
	};
	await expect(
		harness.useCase.upgradeCustomImage(hostile as never, actor),
	).rejects.toMatchObject({ code: "invalid_command" });
	expect(harness.transaction.snapshot()).toMatchObject({ commitCount: 1 });
});

it("snapshots configuration plans without reading hostile accessors or Proxy traps", async () => {
	const harness = createHarness();
	await harness.useCase.update(
		{
			...command,
			changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
		},
		actor,
	);
	const plan = harness.transaction.snapshot().lastPlan;
	if (!plan) throw new Error("Expected configuration write plan");

	let getterReads = 0;
	const auditEvent = Object.defineProperty({ ...plan.auditEvent }, "action", {
		enumerable: true,
		get() {
			getterReads += 1;
			return "agent.configuration.revised";
		},
	});
	expect(() =>
		snapshotAgentConfigurationWritePlanV1({ ...plan, auditEvent }),
	).toThrow(AgentConfigurationError);
	expect(getterReads).toBe(0);

	let trapCalls = 0;
	expect(() =>
		snapshotAgentConfigurationWritePlanV1(
			new Proxy(plan, {
				ownKeys() {
					trapCalls += 1;
					throw new Error("sensitive trap");
				},
			}),
		),
	).toThrow(AgentConfigurationError);
	expect(trapCalls).toBe(0);
});

describe("Initial Agent configuration admission", () => {
	it("runs current authorization around every admission and returns revision one", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		const calls: string[] = [];
		const tracked: InitialAgentConfigurationAdmissionDependenciesV1 = {
			authorizationAdmission: {
				async authorize(input) {
					calls.push("authorization");
					return dependencies.authorizationAdmission.authorize(input);
				},
			},
			imageAdmission: {
				async admitImage(input) {
					calls.push("image");
					return dependencies.imageAdmission.admitImage(input);
				},
			},
			modelAdmission: {
				async admitModels(input) {
					calls.push("model");
					return dependencies.modelAdmission.admitModels(input);
				},
			},
			secretAdmission: {
				async admitSecrets(input) {
					calls.push("secret");
					return dependencies.secretAdmission.admitSecrets(input);
				},
			},
			channelAdmission: {
				async admitChannels(input) {
					calls.push("channel");
					return dependencies.channelAdmission.admitChannels(input);
				},
			},
		};

		const admission = await beginInitialAgentConfigurationAdmissionV1(
			initialCommand,
			initialActor,
			tracked,
		);
		expect(Object.keys(admission).toSorted()).toEqual([
			"actorId",
			"agentId",
			"complete",
			"schemaVersion",
		]);
		expect(admission).toMatchObject({
			schemaVersion: 1,
			agentId: "agent_01",
			actorId: "owner_01",
		});
		expect(calls).toEqual(["authorization"]);
		const completion = admission.complete();
		expect(admission.complete()).toBe(completion);
		await expect(completion).resolves.toEqual({
			schemaVersion: 1,
			authorizationRevision: "authorization_9",
			ownerIds: ["owner_01", "owner_02"],
			availability: [
				{ kind: "organization", organizationId: "org_platform" },
				{ kind: "user", userId: "owner_02" },
			],
			configuration: {
				schemaVersion: 2,
				agentId: "agent_01",
				revision: 1,
				source: agentConfigurationConformanceRecordV1.source,
				modelConfiguration: {
					catalogRevision: "catalog_4",
					options: [
						{
							optionId: "model_primary",
							endpointId: "endpoint_01",
							modelId: "gpt-5",
							reasoningLevels: ["low"],
							credential: {
								secretId: "secret_model_primary",
								version: 2,
								isSet: true,
							},
						},
					],
					defaultOptionId: "model_primary",
					defaultReasoningLevel: "low",
				},
				environment: initialCommand.environment,
				secrets: [
					{
						name: "BOT_TOKEN",
						secretId: "secret_bot_token",
						version: 3,
						isSet: true,
					},
				],
				channels: [{ kind: "wecom_bot", bindingReference: "binding_01" }],
				channelRevision: "channels_2",
			},
		});
		expect(calls).toEqual([
			"authorization",
			"image",
			"model",
			"secret",
			"channel",
			"authorization",
		]);
	});

	it("does not run mutable admissions when completion is skipped", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		const calls: string[] = [];
		await beginInitialAgentConfigurationAdmissionV1(
			initialCommand,
			initialActor,
			{
				...dependencies,
				authorizationAdmission: {
					async authorize(input) {
						calls.push("authorization");
						return dependencies.authorizationAdmission.authorize(input);
					},
				},
				imageAdmission: {
					async admitImage(input) {
						calls.push("image");
						return dependencies.imageAdmission.admitImage(input);
					},
				},
				modelAdmission: {
					async admitModels(input) {
						calls.push("model");
						return dependencies.modelAdmission.admitModels(input);
					},
				},
				secretAdmission: {
					async admitSecrets(input) {
						calls.push("secret");
						return dependencies.secretAdmission.admitSecrets(input);
					},
				},
				channelAdmission: {
					async admitChannels(input) {
						calls.push("channel");
						return dependencies.channelAdmission.admitChannels(input);
					},
				},
			},
		);
		expect(calls).toEqual(["authorization"]);
	});

	it.each([
		[
			"the actor is Platform-disabled",
			{
				...initialAuthorityContext,
				users: initialAuthorityContext.users.map((user) =>
					user.userId === "owner_01"
						? { ...user, accountStatus: "disabled" as const }
						: user,
				),
			},
		],
		[
			"a co-owner and available user are Platform-disabled",
			{
				...initialAuthorityContext,
				users: initialAuthorityContext.users.map((user) =>
					user.userId === "owner_02"
						? { ...user, accountStatus: "disabled" as const }
						: user,
				),
			},
		],
	] as const)(
		"rejects initial access when %s",
		async (_reason, authorityContext) => {
			const { dependencies } = createInitialAdmissionDependencies();
			const guarded = {
				...dependencies,
				authorizationAdmission: {
					async authorize(
						input: Parameters<
							InitialAgentConfigurationAdmissionDependenciesV1["authorizationAdmission"]["authorize"]
						>[0],
					) {
						const decision =
							await dependencies.authorizationAdmission.authorize(input);
						return decision.status === "admitted"
							? { ...decision, authorityContext }
							: decision;
					},
				},
			};
			await expect(
				completeInitialAgentConfiguration(
					initialCommand,
					initialActor,
					guarded,
				),
			).rejects.toMatchObject({ code: "not_authorized" });
		},
	);

	it("rejects canonical authority fields in raw input before any dependency", async () => {
		let authorizationCalls = 0;
		const { dependencies } = createInitialAdmissionDependencies();
		const guarded = {
			...dependencies,
			authorizationAdmission: {
				async authorize(
					input: Parameters<
						InitialAgentConfigurationAdmissionDependenciesV1["authorizationAdmission"]["authorize"]
					>[0],
				) {
					authorizationCalls += 1;
					return dependencies.authorizationAdmission.authorize(input);
				},
			},
		};
		for (const [input, context] of [
			[
				{
					...initialCommand,
					configuration: agentConfigurationConformanceRecordV1,
				},
				initialActor,
			],
			[
				{
					...initialCommand,
					source: {
						...initialCommand.source,
						imageDigest: `sha256:${"f".repeat(64)}`,
					},
				},
				initialActor,
			],
			[
				{
					...initialCommand,
					secrets: [
						{
							name: "BOT_TOKEN",
							replace: true,
							secretId: "caller-forged-secret",
						},
					],
				},
				initialActor,
			],
			[
				initialCommand,
				{ ...initialActor, authorizationRevision: "caller-forged-revision" },
			],
		] as const) {
			await expect(
				beginInitialAgentConfigurationAdmissionV1(
					input as never,
					context as never,
					guarded,
				),
			).rejects.toMatchObject({ code: "invalid_command" });
		}
		expect(authorizationCalls).toBe(0);
	});

	it("fails before configuration admission when current authorization rejects or mismatches", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		for (const authorize of [
			async () => ({
				schemaVersion: 1 as const,
				status: "rejected" as const,
				agentId: "agent_01",
				actorId: "owner_01",
			}),
			async () => ({
				schemaVersion: 1 as const,
				status: "admitted" as const,
				agentId: "cross_agent",
				actorId: "owner_01",
				authorizationRevision: "authorization_9",
				authorityContext: initialAuthorityContext,
			}),
		]) {
			let imageCalls = 0;
			await expect(
				beginInitialAgentConfigurationAdmissionV1(
					initialCommand,
					initialActor,
					{
						...dependencies,
						authorizationAdmission: { authorize },
						imageAdmission: {
							async admitImage(input) {
								imageCalls += 1;
								return dependencies.imageAdmission.admitImage(input);
							},
						},
					},
				),
			).rejects.toMatchObject({ code: "not_authorized" });
			expect(imageCalls).toBe(0);
		}
	});

	it("advances to the second authorization revision without stale access", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		let authorizationCalls = 0;
		const admission = await beginInitialAgentConfigurationAdmissionV1(
			initialCommand,
			initialActor,
			{
				...dependencies,
				authorizationAdmission: {
					async authorize() {
						authorizationCalls += 1;
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: "agent_01",
							actorId: "owner_01",
							authorizationRevision:
								authorizationCalls === 1
									? "authorization_9"
									: "authorization_10",
							authorityContext: initialAuthorityContext,
						};
					},
				},
			},
		);
		expect(authorizationCalls).toBe(1);
		const result = await admission.complete();
		expect(authorizationCalls).toBe(2);
		expect(result.authorizationRevision).toBe("authorization_10");
	});

	it("rejects second-authorization revocation and access drift after admissions", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		for (const second of [
			{
				schemaVersion: 1 as const,
				status: "rejected" as const,
				agentId: "agent_01",
				actorId: "owner_01",
			},
			{
				schemaVersion: 1 as const,
				status: "admitted" as const,
				agentId: "agent_01",
				actorId: "owner_01",
				authorizationRevision: "authorization_10",
				authorityContext: {
					...initialAuthorityContext,
					users: initialAuthorityContext.users.map((user) =>
						user.userId === "owner_02"
							? { ...user, accountStatus: "revoked" as const }
							: user,
					),
				},
			},
			{
				schemaVersion: 1 as const,
				status: "admitted" as const,
				agentId: "cross_agent",
				actorId: "owner_01",
				authorizationRevision: "authorization_10",
				authorityContext: initialAuthorityContext,
			},
		]) {
			let authorizationCalls = 0;
			const admission = await beginInitialAgentConfigurationAdmissionV1(
				initialCommand,
				initialActor,
				{
					...dependencies,
					authorizationAdmission: {
						async authorize() {
							authorizationCalls += 1;
							return authorizationCalls === 1
								? {
										schemaVersion: 1,
										status: "admitted",
										agentId: "agent_01",
										actorId: "owner_01",
										authorizationRevision: "authorization_9",
										authorityContext: initialAuthorityContext,
									}
								: second;
						},
					},
				},
			);
			expect(authorizationCalls).toBe(1);
			await expect(admission.complete()).rejects.toMatchObject({
				code: "not_authorized",
			});
			expect(authorizationCalls).toBe(2);
		}

		let malformedCalls = 0;
		const malformedAdmission = await beginInitialAgentConfigurationAdmissionV1(
			initialCommand,
			initialActor,
			{
				...dependencies,
				authorizationAdmission: {
					async authorize() {
						malformedCalls += 1;
						return malformedCalls === 1
							? {
									schemaVersion: 1,
									status: "admitted",
									agentId: "agent_01",
									actorId: "owner_01",
									authorizationRevision: "authorization_9",
									authorityContext: initialAuthorityContext,
								}
							: ({ status: "admitted", plaintext: "sensitive" } as never);
					},
				},
			},
		);
		expect(malformedCalls).toBe(1);
		await expect(malformedAdmission.complete()).rejects.toMatchObject({
			code: "dependency_unavailable",
		});
		expect(malformedCalls).toBe(2);
	});

	it("fails closed on missing authority and malformed or mismatched dependency output", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		const missingAuthority = await beginInitialAgentConfigurationAdmissionV1(
			initialCommand,
			initialActor,
			{
				...dependencies,
				authorizationAdmission: {
					async authorize() {
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: "agent_01",
							actorId: "owner_01",
							authorizationRevision: "authorization_9",
						};
					},
				},
			},
		);
		await expect(missingAuthority.complete()).rejects.toMatchObject({
			code: "dependency_unavailable",
		});

		await expect(
			completeInitialAgentConfiguration(initialCommand, initialActor, {
				...dependencies,
				imageAdmission: {
					async admitImage() {
						return { status: "admitted", plaintext: "sensitive" } as never;
					},
				},
			}),
		).rejects.toMatchObject({ code: "dependency_unavailable" });

		await expect(
			completeInitialAgentConfiguration(initialCommand, initialActor, {
				...dependencies,
				imageAdmission: {
					async admitImage(input) {
						const decision =
							await dependencies.imageAdmission.admitImage(input);
						return { ...decision, agentId: "cross_agent" };
					},
				},
			}),
		).rejects.toMatchObject({ code: "not_admitted" });
	});

	it("exports the same strict canonical decoder used by persisted reads", () => {
		const decoded = decodeAgentConfigurationRecordV2(
			agentConfigurationConformanceRecordV1,
		);
		expect(decoded).toEqual(agentConfigurationConformanceRecordV1);
		expect(decoded).not.toBe(agentConfigurationConformanceRecordV1);
		expect(() =>
			decodeAgentConfigurationRecordV2({
				...agentConfigurationConformanceRecordV1,
				plaintext: "sensitive",
			}),
		).toThrow(AgentConfigurationError);
	});

	it("stops initial admission with resource_cap_exceeded when the image port reports the cap", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		const calls: string[] = [];
		const { modelConfiguration: _model, ...customCommand } = initialCommand;
		await expect(
			completeInitialAgentConfiguration(
				{
					...customCommand,
					source: {
						kind: "custom",
						interactionMode: "self-managed",
						identityResponsibility: "self-managed",
						manifest: '{"schemaVersion":1}',
					},
					channels: [],
				},
				initialActor,
				{
					...dependencies,
					imageAdmission: {
						async admitImage(input) {
							calls.push("image");
							return {
								schemaVersion: 1,
								status: "rejected",
								agentId: input.agentId,
								requestId: input.requestId,
								reason: "multi_service_resource_cap_exceeded",
							};
						},
					},
					modelAdmission: {
						async admitModels(input) {
							calls.push("model");
							return dependencies.modelAdmission.admitModels(input);
						},
					},
					secretAdmission: {
						async admitSecrets(input) {
							calls.push("secret");
							return dependencies.secretAdmission.admitSecrets(input);
						},
					},
				},
			),
		).rejects.toEqual(
			expect.objectContaining({ code: "resource_cap_exceeded" }),
		);
		// 超限在镜像准入处终止，后续模型与 Secret 准入不会运行。
		expect(calls).toEqual(["image"]);
	});

	it("stops initial admission when the deployment has no platform identity entry (#3034)", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		const calls: string[] = [];
		const { modelConfiguration: _model, ...customCommand } = initialCommand;
		await expect(
			completeInitialAgentConfiguration(
				{
					...customCommand,
					source: {
						kind: "custom",
						imageReference: "registry.example.test/agents/custom:1.0.0",
						interactionMode: "self-managed",
						identityResponsibility: "platform-managed",
					},
					channels: [],
				},
				initialActor,
				{
					...dependencies,
					imageAdmission: {
						async admitImage(input) {
							calls.push("image");
							return {
								schemaVersion: 1,
								status: "rejected",
								agentId: input.agentId,
								requestId: input.requestId,
								reason: "platform_identity_entry_unavailable",
							};
						},
					},
					modelAdmission: {
						async admitModels(input) {
							calls.push("model");
							return dependencies.modelAdmission.admitModels(input);
						},
					},
					secretAdmission: {
						async admitSecrets(input) {
							calls.push("secret");
							return dependencies.secretAdmission.admitSecrets(input);
						},
					},
				},
			),
		).rejects.toEqual(
			expect.objectContaining({ code: "platform_identity_entry_unavailable" }),
		);
		expect(calls).toEqual(["image"]);
	});

	it("keeps an image rejection without a reason as not_admitted", async () => {
		const { dependencies } = createInitialAdmissionDependencies();
		await expect(
			completeInitialAgentConfiguration(initialCommand, initialActor, {
				...dependencies,
				imageAdmission: {
					async admitImage(input) {
						return {
							schemaVersion: 1,
							status: "rejected",
							agentId: input.agentId,
							requestId: input.requestId,
						};
					},
				},
			}),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
	});
});

describe("Agent configuration policy", () => {
	it.each([
		["not_found", "not_authorized"],
		["forbidden", "not_authorized"],
		["unavailable", "persistence_failed"],
	] as const)(
		"maps snapshot binding %s without exposing resource visibility",
		async (code, expectedCode) => {
			const transaction = new FakeAgentConfigurationTransactionV1(
				agentConfigurationConformanceRecordV1,
			);
			const harness = createHarness({
				dependencies: {
					transaction: {
						read: transaction.read.bind(transaction),
						async commit() {
							if (code === "unavailable")
								throw new Error("database unavailable");
							throw new WorkspaceSnapshotBindingErrorV1(code);
						},
					},
				},
			});
			await expect(
				harness.useCase.update(
					{
						...command,
						changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
					},
					actor,
				),
			).rejects.toEqual(
				expect.objectContaining({
					name: "AgentConfigurationError",
					code: expectedCode,
				}),
			);
		},
	);

	it("fails closed before policy on malformed persisted configuration and transaction envelopes", async () => {
		for (const read of [
			async () => ({
				outcome: "ready" as const,
				record: {
					schemaVersion: 1 as const,
					authorizationRevision: "authorization_9",
					configuration: {
						...agentConfigurationConformanceRecordV1,
						secrets: [
							{
								name: "BOT_TOKEN",
								secretId: "secret_bot",
								version: 1,
								isSet: true as const,
								value: "plaintext",
							},
						],
					},
				},
			}),
			async () => ({
				outcome: "ready" as const,
				record: {
					schemaVersion: 1 as const,
					authorizationRevision: "",
					configuration: agentConfigurationConformanceRecordV1,
				},
			}),
			async () =>
				new Proxy(
					{},
					{
						getOwnPropertyDescriptor() {
							throw new Error("proxy trap");
						},
					},
				) as never,
			async () =>
				Object.defineProperty({}, "outcome", {
					enumerable: true,
					get() {
						throw new Error("getter escaped");
					},
				}) as never,
		]) {
			let committed = false;
			const harness = createHarness({
				dependencies: {
					transaction: {
						read: read as never,
						async commit() {
							committed = true;
							return { outcome: "committed", result: {} } as never;
						},
					},
				},
			});
			await expect(
				harness.useCase.update(
					{
						...command,
						changes: {
							environment: [{ name: "LOG_LEVEL", value: "debug" }],
						},
					},
					actor,
				),
			).rejects.toEqual(
				expect.objectContaining({
					name: "AgentConfigurationError",
					code: "persistence_failed",
				}),
			);
			expect(committed).toBe(false);
		}
	});

	it("snapshots every Adapter decision before reading its discriminant", async () => {
		const malformedEnvelope = () =>
			Object.defineProperty({}, "status", {
				enumerable: true,
				get() {
					throw new Error("adapter getter escaped");
				},
			}) as never;
		const modelConfiguration = {
			options: [
				{
					optionId: "model_primary",
					endpointId: "endpoint_01",
					modelId: "gpt-5",
					reasoningLevels: ["low"],
					replaceCredential: false,
				},
			],
			defaultOptionId: "model_primary",
			defaultReasoningLevel: "low",
		};
		for (const [dependencies, changes] of [
			[
				{
					authorizationAdmission: {
						authorize: async () => malformedEnvelope(),
					},
				},
				{ environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			],
			[
				{ imageAdmission: { admitImage: async () => malformedEnvelope() } },
				{ source: { kind: "standard", templateId: "template_01" } },
			],
			[
				{ modelAdmission: { admitModels: async () => malformedEnvelope() } },
				{ modelConfiguration },
			],
			[
				{ secretAdmission: { admitSecrets: async () => malformedEnvelope() } },
				{ secrets: [{ name: "BOT_TOKEN", replace: true }] },
			],
			[
				{
					channelAdmission: { admitChannels: async () => malformedEnvelope() },
				},
				{
					channels: [
						{
							kind: "wecom_bot",
							enabled: true,
							bindingReference: "binding_01",
						},
					],
				},
			],
		] as const) {
			const harness = createHarness({ dependencies: dependencies as never });
			await expect(
				harness.useCase.update({ ...command, changes } as never, actor),
			).rejects.toEqual(
				expect.objectContaining({
					name: "AgentConfigurationError",
					code: "dependency_unavailable",
				}),
			);
			expect(harness.transaction.snapshot().commitCount).toBe(0);
		}

		const transaction = new FakeAgentConfigurationTransactionV1(
			agentConfigurationConformanceRecordV1,
		);
		const commitHarness = createHarness({
			dependencies: {
				transaction: {
					read: transaction.read.bind(transaction),
					async commit() {
						return Object.defineProperty({}, "outcome", {
							enumerable: true,
							get() {
								throw new Error("commit getter escaped");
							},
						}) as never;
					},
				},
			},
		});
		await expect(
			commitHarness.useCase.update(
				{
					...command,
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "persistence_failed" }));
		expect(transaction.snapshot().commitCount).toBe(0);
	});

	it("binds write-only Secret identity through the trusted raw-request digest", async () => {
		const transaction = new FakeAgentConfigurationTransactionV1(
			agentConfigurationConformanceRecordV1,
		);
		const createWithSecretVersion = (version: number) => {
			const admissions = new FakeAgentConfigurationAdmissionsV1({
				...agentConfigurationConformanceAdmissionsV1,
				secretReplacements: [
					{
						requestId: "request_01",
						name: "BOT_TOKEN",
						secretId: `secret_bot_v${version}`,
						version,
					},
				],
			});
			return createAgentConfigurationUseCaseV1({
				transaction,
				authorizationAdmission: admissions,
				imageAdmission: admissions,
				modelAdmission: admissions,
				secretAdmission: admissions,
				channelAdmission: admissions,
			});
		};
		const firstUseCase = createWithSecretVersion(3);
		const secondUseCase = createWithSecretVersion(4);
		const secretCommand = {
			...command,
			idempotencyKey: "secret-replacement-01",
			changes: { secrets: [{ name: "BOT_TOKEN", replace: true as const }] },
		};
		const firstActor = {
			...actor,
			rawRequestDigest: "c".repeat(64),
		};
		const first = await firstUseCase.update(
			secretCommand,
			firstActor as never,
			pendingSecretRecordAttachmentFixtureV1(),
		);
		await expect(
			firstUseCase.update(secretCommand, firstActor as never),
		).resolves.toEqual(first);
		await expect(
			secondUseCase.update(secretCommand, {
				...actor,
				rawRequestDigest: "d".repeat(64),
			} as never),
		).rejects.toEqual(
			expect.objectContaining({ code: "idempotency_conflict" }),
		);
		const snapshot = transaction.snapshot();
		expect(snapshot).toMatchObject({
			commitCount: 1,
			idempotencyCount: 1,
			configuration: {
				secrets: [
					{
						name: "BOT_TOKEN",
						secretId: "secret_bot_v3",
						version: 3,
					},
				],
			},
		});
		expect(JSON.stringify(snapshot.lastPlan)).not.toContain("c".repeat(64));
		expect(JSON.stringify(snapshot.lastPlan)).not.toContain("d".repeat(64));
	});

	it("re-authorizes identical replays before returning persisted idempotency", async () => {
		const transaction = new FakeAgentConfigurationTransactionV1(
			agentConfigurationConformanceRecordV1,
		);
		const admissions = new FakeAgentConfigurationAdmissionsV1(
			agentConfigurationConformanceAdmissionsV1,
		);
		let readCalls = 0;
		const createUseCase = (
			authorizationAdmission: AgentConfigurationUseCaseDependenciesV1["authorizationAdmission"],
		) =>
			createAgentConfigurationUseCaseV1({
				transaction: {
					async read(input) {
						readCalls += 1;
						return transaction.read(input);
					},
					commit: transaction.commit.bind(transaction),
				},
				authorizationAdmission,
				imageAdmission: admissions,
				modelAdmission: admissions,
				secretAdmission: admissions,
				channelAdmission: admissions,
			});
		const replayCommand = {
			...command,
			idempotencyKey: "authorization-before-replay",
			changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
		};
		await createUseCase(admissions).update(replayCommand, actor);
		const committed = transaction.snapshot();
		readCalls = 0;

		let revokedCalls = 0;
		await expect(
			createUseCase({
				async authorize(input) {
					revokedCalls += 1;
					return {
						schemaVersion: 1,
						status: "rejected",
						agentId: input.agentId,
						actorId: input.actorId,
					};
				},
			}).update(replayCommand, actor),
		).rejects.toEqual(expect.objectContaining({ code: "not_authorized" }));
		expect(revokedCalls).toBe(1);
		expect(readCalls).toBe(0);
		expect(transaction.snapshot()).toEqual(committed);

		let unavailableCalls = 0;
		await expect(
			createUseCase({
				async authorize() {
					unavailableCalls += 1;
					throw new Error("authorization unavailable");
				},
			}).update(replayCommand, actor),
		).rejects.toEqual(
			expect.objectContaining({ code: "dependency_unavailable" }),
		);
		expect(unavailableCalls).toBe(1);
		expect(readCalls).toBe(0);
		expect(transaction.snapshot()).toEqual(committed);
	});

	it("binds current authorization after the persisted read and rejects commit-time drift", async () => {
		const transaction = new FakeAgentConfigurationTransactionV1(
			agentConfigurationConformanceRecordV1,
		);
		const admissions = new FakeAgentConfigurationAdmissionsV1({
			...agentConfigurationConformanceAdmissionsV1,
			authorizations: [
				{
					agentId: "agent_01",
					actorId: "owner_01",
					authorizationRevision: "authorization_10",
				},
			],
		});
		const order: string[] = [];
		const useCase = createAgentConfigurationUseCaseV1({
			transaction: {
				async read(input) {
					order.push("read");
					return transaction.read(input);
				},
				async commit(plan) {
					order.push("commit");
					transaction.setAuthorizationRevision("authorization_11");
					return transaction.commit(plan);
				},
			},
			authorizationAdmission: {
				async authorize(input) {
					order.push("authorize");
					return admissions.authorize(input);
				},
			},
			imageAdmission: admissions,
			modelAdmission: admissions,
			secretAdmission: admissions,
			channelAdmission: admissions,
		});
		await expect(
			useCase.update(
				{
					...command,
					idempotencyKey: "authorization-commit-drift",
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "stale_revision" }));
		expect(order).toEqual(["authorize", "read", "authorize", "commit"]);
		expect(transaction.snapshot()).toMatchObject({
			authorizationRevision: "authorization_11",
			configuration: { revision: 7 },
			commitCount: 0,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
			lastPlan: null,
		});
	});

	it("fails closed when commit or commit-time replay lies about the persisted result", async () => {
		for (const outcome of ["committed", "replayed"] as const) {
			const transaction = new FakeAgentConfigurationTransactionV1(
				agentConfigurationConformanceRecordV1,
			);
			const admissions = new FakeAgentConfigurationAdmissionsV1(
				agentConfigurationConformanceAdmissionsV1,
			);
			const lyingTransaction: AgentConfigurationUseCaseDependenciesV1["transaction"] =
				{
					read: transaction.read.bind(transaction),
					async commit(plan) {
						await transaction.commit(plan);
						return {
							outcome,
							result: {
								...plan.result,
								...(outcome === "committed"
									? { revision: plan.result.revision + 1 }
									: { changedFields: ["actions" as const] }),
							},
						};
					},
				};
			const dependencies = {
				transaction: lyingTransaction,
				authorizationAdmission: admissions,
				imageAdmission: admissions,
				modelAdmission: admissions,
				secretAdmission: admissions,
				channelAdmission: admissions,
			};
			const resultCommand = {
				...command,
				idempotencyKey: `lying-${outcome}-result`,
				changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			};
			await expect(
				createAgentConfigurationUseCaseV1(dependencies).update(
					resultCommand,
					actor,
				),
			).rejects.toEqual(
				expect.objectContaining({ code: "persistence_failed" }),
			);
			const committed = transaction.snapshot();
			expect(committed).toMatchObject({
				commitCount: 1,
				idempotencyCount: 1,
				outboxCount: 1,
				auditCount: 1,
				configuration: { revision: 8 },
				lastPlan: {
					result: {
						revision: 8,
						changedFields: ["environment"],
					},
				},
			});

			await expect(
				createAgentConfigurationUseCaseV1({
					...dependencies,
					transaction,
				}).update(resultCommand, actor),
			).resolves.toEqual(committed.lastPlan?.result);
			expect(transaction.snapshot()).toEqual(committed);
		}
	});

	it("rejects a 129th aggregate Secret without any effects", async () => {
		const existingSecrets = Array.from({ length: 128 }, (_, index) => ({
			name: `CUSTOM_SECRET_${String(index).padStart(3, "0")}`,
			secretId: `secret_custom_${index}`,
			version: 1,
			isSet: true as const,
		}));
		const harness = createHarness({
			record: {
				...agentConfigurationConformanceRecordV1,
				source: {
					kind: "custom",
					imageDigest: agentConfigurationConformanceRecordV1.source.imageDigest,
					admissionRevision: "image_policy_7",
					interactionMode: "platform-adapter",
					connectionEnabled: true,
				},
				modelConfiguration: null,
				secrets: existingSecrets,
			},
			admissions: {
				secretReplacements: [
					{
						requestId: "request_01",
						name: "CUSTOM_SECRET_128",
						secretId: "secret_custom_128",
						version: 1,
					},
				],
			},
		});
		await expect(
			harness.useCase.update(
				{
					...command,
					idempotencyKey: "secret-aggregate-overflow",
					changes: {
						secrets: [{ name: "CUSTOM_SECRET_128", replace: true }],
					},
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
		expect(harness.transaction.snapshot()).toMatchObject({
			configuration: { revision: 7, secrets: existingSecrets },
			commitCount: 0,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
			managementState: null,
			authorizationRevision: "authorization_9",
			lastPlan: null,
		});
	});

	it("Fake commits configuration, access, authorization, audit, and outbox with one CAS", async () => {
		const createAtomic = (
			admittedAuthorizationRevision = "authorization_9",
		) => {
			const transaction = new FakeAgentConfigurationTransactionV1(
				agentConfigurationConformanceRecordV1,
				{
					managementState: accessState,
					authorizationRevision: "authorization_9",
				} as never,
			);
			const admissions = new FakeAgentConfigurationAdmissionsV1({
				...agentConfigurationConformanceAdmissionsV1,
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "owner_01",
						authorizationRevision: admittedAuthorizationRevision,
						accessAuthority,
					},
				],
			});
			return {
				transaction,
				useCase: createAgentConfigurationUseCaseV1({
					transaction,
					authorizationAdmission: admissions,
					imageAdmission: admissions,
					modelAdmission: admissions,
					secretAdmission: admissions,
					channelAdmission: admissions,
				}),
			};
		};
		const accepted = createAtomic();
		await accepted.useCase.update(
			{
				...command,
				idempotencyKey: "atomic-access-01",
				changes: {
					environment: [{ name: "LOG_LEVEL", value: "debug" }],
					coOwnerIds: ["owner_02"],
					availability: [
						{ kind: "organization", organizationId: "org_platform" },
					],
				},
			},
			actor,
		);
		expect(accepted.transaction.snapshot()).toMatchObject({
			commitCount: 1,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
			authorizationRevision: "authorization_9",
			configuration: { revision: 8 },
			managementState: {
				revision: 12,
				ownerIds: ["owner_01", "owner_02"],
				availability: [
					{ kind: "organization", organizationId: "org_platform" },
				],
			},
		});

		const staleAccess = createAtomic();
		staleAccess.transaction.advanceAccessRevision();
		await expect(
			staleAccess.useCase.update(
				{
					...command,
					idempotencyKey: "atomic-access-stale-01",
					changes: { coOwnerIds: ["owner_02"] },
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "stale_revision" }));
		expect(staleAccess.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
			configuration: { revision: 7 },
			managementState: { revision: 12, ownerIds: ["owner_01"] },
		});

		const advancedAuthorization = createAtomic("authorization_10");
		await expect(
			advancedAuthorization.useCase.update(
				{
					...command,
					idempotencyKey: "atomic-authorization-advance-01",
					changes: {
						environment: [{ name: "LOG_LEVEL", value: "debug" }],
					},
				},
				actor,
			),
		).resolves.toMatchObject({ revision: 8 });
		expect(advancedAuthorization.transaction.snapshot()).toMatchObject({
			commitCount: 1,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
			authorizationRevision: "authorization_10",
			configuration: { revision: 8 },
			lastPlan: {
				expectedAuthorizationRevision: "authorization_9",
				nextAuthorizationRevision: "authorization_10",
			},
		});
	});

	it("keeps runtime configuration for availability-only changes", async () => {
		const harness = createHarness({
			admissions: {
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "owner_01",
						authorizationRevision: "authorization_9",
						accessAuthority,
					},
				],
			},
			transactionState: {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			},
		});
		await expect(
			harness.useCase.update(
				{
					...command,
					changes: { availability: [{ kind: "user", userId: "owner_02" }] },
				},
				actor,
			),
		).resolves.toMatchObject({ revision: 7, changedFields: ["availability"] });
		expect(harness.transaction.snapshot()).toMatchObject({
			configuration: agentConfigurationConformanceRecordV1,
			managementState: {
				revision: 12,
				ownerIds: ["owner_01"],
				availability: [{ kind: "user", userId: "owner_02" }],
			},
			commitCount: 1,
			outboxCount: 0,
			auditCount: 1,
			lastPlan: {
				nextRevision: 7,
				outboxIntent: null,
				auditEvent: { action: "agent.access.updated" },
			},
		});
	});

	it("revises runtime configuration for Owner and availability while retaining the access audit", async () => {
		const authorizations = [
			{
				agentId: "agent_01",
				actorId: "owner_01",
				authorizationRevision: "authorization_9",
				accessAuthority,
			},
		] as never;
		const harness = createHarness({
			admissions: { authorizations },
			transactionState: {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			},
		});
		const accessCommand = {
			...command,
			changes: {
				coOwnerIds: ["owner_02", "owner_01"],
				availability: [
					{ kind: "organization" as const, organizationId: "org_platform" },
				],
			},
		};
		const accessResult = await harness.useCase.update(accessCommand, actor);
		expect(accessResult).toMatchObject({
			revision: 8,
			changedFields: ["availability", "owners"],
		});
		await expect(harness.useCase.update(accessCommand, actor)).resolves.toEqual(
			accessResult,
		);
		const snapshot = harness.transaction.snapshot();
		expect(snapshot).toMatchObject({
			configuration: { ...agentConfigurationConformanceRecordV1, revision: 8 },
			managementState: { revision: 12 },
			commitCount: 1,
			idempotencyCount: 1,
			auditCount: 1,
			outboxCount: 1,
		});
		expect(snapshot.lastPlan).toMatchObject({
			baseRevision: 7,
			nextRevision: 8,
			accessUpdate: {
				schemaVersion: 1,
				fragmentType: "agent_access",
				agentId: "agent_01",
				expectedRevision: 11,
				ownerIds: ["owner_01", "owner_02"],
				availability: [
					{ kind: "organization", organizationId: "org_platform" },
				],
			},
			auditEvent: { action: "agent.access.updated" },
			outboxIntent: { operation: "agent.configuration.revised.v1" },
		});
		expect(snapshot.lastPlan?.accessUpdate).not.toHaveProperty("auditEvent");

		const combined = createHarness({
			admissions: { authorizations },
			transactionState: {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			},
		});
		const combinedCommand = {
			...command,
			idempotencyKey: "configuration-access-combined-01",
			changes: {
				coOwnerIds: ["owner_02"],
				environment: [{ name: "LOG_LEVEL", value: "debug" }],
			},
		};
		const combinedResult = await combined.useCase.update(
			combinedCommand,
			actor,
		);
		await expect(
			combined.useCase.update(combinedCommand, actor),
		).resolves.toEqual(combinedResult);
		expect(combined.transaction.snapshot()).toMatchObject({
			configuration: { revision: 8 },
			commitCount: 1,
			outboxCount: 1,
			lastPlan: {
				accessUpdate: { ownerIds: ["owner_01", "owner_02"] },
				auditEvent: {
					action: "agent.configuration.revised",
					changedFields: ["environment", "owners"],
				},
				idempotency: { key: "configuration-access-combined-01" },
			},
		});

		const rejected = createHarness({
			admissions: { authorizations },
			transactionState: {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			},
		});
		await expect(
			rejected.useCase.update(
				{
					...command,
					changes: { coOwnerIds: ["owner_01"] },
					authorityContext: accessAuthority.authorityContext,
					expectedRevision: 11,
				} as never,
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "invalid_command" }));
		expect(rejected.transaction.snapshot().commitCount).toBe(0);

		const partial = createHarness({
			transactionState: {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			},
			admissions: {
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "owner_01",
						authorizationRevision: "authorization_9",
						accessAuthority: {
							...accessAuthority,
							authorityContext: {
								...accessAuthority.authorityContext,
								users: [
									...accessAuthority.authorityContext.users,
									{
										userId: "owner_revoked",
										accountStatus: "revoked",
									},
								],
							},
						},
					},
				] as never,
			},
		});
		await expect(
			partial.useCase.update(
				{
					...command,
					idempotencyKey: "configuration-access-partial-01",
					changes: {
						coOwnerIds: ["owner_revoked"],
						environment: [{ name: "LOG_LEVEL", value: "debug" }],
					},
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
		expect(partial.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			idempotencyCount: 0,
			lastPlan: null,
		});
	});

	it.each([true, false])(
		"keeps model admission for a mixed access/model change (admitted=%s)",
		async (admitted) => {
			const harness = createHarness({
				transactionState: { managementState: accessState },
				admissions: {
					authorizations: [
						{
							agentId: "agent_01",
							actorId: "owner_01",
							authorizationRevision: "authorization_9",
							accessAuthority,
						},
					],
					models: admitted
						? agentConfigurationConformanceAdmissionsV1.models
						: [],
				},
			});
			const update = harness.useCase.update(
				{
					...command,
					changes: {
						coOwnerIds: ["owner_02"],
						modelConfiguration: {
							options: [
								{
									optionId: "model_primary",
									endpointId: "endpoint_01",
									modelId: "gpt-5",
									reasoningLevels: ["low", "medium"],
									replaceCredential: false,
								},
							],
							defaultOptionId: "model_primary",
							defaultReasoningLevel: "medium",
						},
					},
				},
				actor,
			);
			if (admitted) {
				await expect(update).resolves.toMatchObject({
					revision: 8,
					changedFields: ["modelConfiguration", "owners"],
				});
				expect(harness.transaction.snapshot()).toMatchObject({
					outboxCount: 1,
					auditCount: 1,
					commitCount: 1,
					managementState: { revision: 12, ownerIds: ["owner_01", "owner_02"] },
					configuration: {
						revision: 8,
						modelConfiguration: { defaultReasoningLevel: "medium" },
					},
				});
			} else {
				await expect(update).rejects.toMatchObject({ code: "not_admitted" });
				expect(harness.transaction.snapshot()).toMatchObject({
					outboxCount: 0,
					auditCount: 0,
					commitCount: 0,
					idempotencyCount: 0,
					managementState: accessState,
					configuration: agentConfigurationConformanceRecordV1,
				});
			}
		},
	);

	it("derives Owner replacement from the trusted access authority", async () => {
		const rescueState = {
			...accessState,
			ownerIds: ["owner_revoked"],
		};
		const rescueAuthority = {
			state: rescueState,
			actorContext: {
				schemaVersion: 1 as const,
				userId: "admin_01",
				accountStatus: "active" as const,
				organizationIds: ["org_platform"],
				isAdministrator: true,
			},
			authorityContext: {
				schemaVersion: 1 as const,
				users: [
					{ userId: "owner_revoked", accountStatus: "revoked" as const },
					{ userId: "owner_02", accountStatus: "active" as const },
					{ userId: "admin_01", accountStatus: "active" as const },
				],
				organizationIds: ["org_platform"],
			},
		};
		const harness = createHarness({
			admissions: {
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "admin_01",
						authorizationRevision: "authorization_9",
						accessAuthority: rescueAuthority,
					},
				] as never,
			},
			transactionState: {
				managementState: rescueState,
				authorizationRevision: "authorization_9",
			},
		});

		await harness.useCase.update(
			{
				...command,
				idempotencyKey: "configuration-owner-rescue",
				changes: { coOwnerIds: ["owner_02"] },
			},
			{
				schemaVersion: 1,
				actorId: "admin_01",
				rawRequestDigest: "1".repeat(64),
			},
		);

		expect(harness.transaction.snapshot().managementState).toMatchObject({
			ownerIds: ["owner_02"],
		});
	});

	it("rejects malformed, removed, and unapproved model choices", async () => {
		const model = {
			options: [
				{
					optionId: "model_primary",
					endpointId: "endpoint_01",
					modelId: "gpt-5",
					reasoningLevels: ["low"],
					replaceCredential: false,
				},
			],
			defaultOptionId: "model_primary",
			defaultReasoningLevel: "low",
		};
		for (const [configuration, code] of [
			[
				{ ...model, options: [...model.options, model.options[0]] },
				"invalid_command",
			],
			[{ ...model, defaultOptionId: "removed" }, "invalid_command"],
			[{ ...model, defaultReasoningLevel: "unsupported" }, "invalid_command"],
			[
				{
					...model,
					options: [{ ...model.options[0], modelId: "unapproved" }],
				},
				"not_admitted",
			],
			[
				{
					...model,
					options: [{ ...model.options[0], baseUrl: "https://caller.example" }],
				},
				"invalid_command",
			],
		] as const) {
			const harness = createHarness();
			await expect(
				harness.useCase.update(
					{
						...command,
						changes: { modelConfiguration: configuration },
					} as never,
					actor,
				),
			).rejects.toEqual(expect.objectContaining({ code }));
			expect(harness.transaction.snapshot().commitCount).toBe(0);
		}
		const fallback = createHarness({
			dependencies: {
				modelAdmission: {
					async admitModels(input) {
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							configuration: {
								catalogRevision: "catalog_4",
								options: [
									{
										optionId: input.requested.options[0]?.optionId ?? "",
										endpointId: input.requested.options[0]?.endpointId ?? "",
										modelId: "silent-fallback",
										reasoningLevels:
											input.requested.options[0]?.reasoningLevels ?? [],
										credential: {
											secretId: "secret_model_primary",
											version: 2,
											isSet: true,
										},
									},
								],
								defaultOptionId: "model_primary",
								defaultReasoningLevel: "low",
							},
						};
					},
				},
			},
		});
		await expect(
			fallback.useCase.update(
				{ ...command, changes: { modelConfiguration: model } },
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
		expect(fallback.transaction.snapshot().commitCount).toBe(0);
	});

	it("requires current credential identity unless replacement is explicit", async () => {
		const modelAdmission = (
			credentialFor: (optionId: string) => {
				secretId: string;
				version: number;
				isSet: true;
			},
		) => ({
			async admitModels(
				input: Parameters<
					AgentConfigurationUseCaseDependenciesV1["modelAdmission"]["admitModels"]
				>[0],
			) {
				return {
					schemaVersion: 1 as const,
					status: "admitted" as const,
					agentId: input.agentId,
					requestId: input.requestId,
					configuration: {
						catalogRevision: "catalog_4",
						options: input.requested.options.map((option) => ({
							optionId: option.optionId,
							endpointId: option.endpointId,
							modelId: option.modelId,
							reasoningLevels: option.reasoningLevels,
							credential: credentialFor(option.optionId),
						})),
						defaultOptionId: input.requested.defaultOptionId,
						defaultReasoningLevel: input.requested.defaultReasoningLevel,
					},
				};
			},
		});
		const currentCredential = {
			secretId: "secret_model_primary",
			version: 1,
			isSet: true as const,
		};
		const substitutedCredential = {
			secretId: "secret_model_substituted",
			version: 2,
			isSet: true as const,
		};
		const primary = {
			optionId: "model_primary",
			endpointId: "endpoint_01",
			modelId: "gpt-5",
			reasoningLevels: ["low"],
		};

		const substituted = createHarness({
			dependencies: {
				modelAdmission: modelAdmission(() => substitutedCredential),
			},
		});
		await expect(
			substituted.useCase.update(
				{
					...command,
					idempotencyKey: "model-credential-substitution",
					changes: {
						modelConfiguration: {
							options: [{ ...primary, replaceCredential: false }],
							defaultOptionId: primary.optionId,
							defaultReasoningLevel: "low",
						},
					},
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
		expect(substituted.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
			configuration: { revision: 7 },
		});

		const injected = createHarness({
			dependencies: {
				modelAdmission: modelAdmission((optionId) =>
					optionId === primary.optionId
						? currentCredential
						: substitutedCredential,
				),
			},
		});
		await expect(
			injected.useCase.update(
				{
					...command,
					idempotencyKey: "model-credential-injection",
					changes: {
						modelConfiguration: {
							options: [
								{ ...primary, replaceCredential: false },
								{
									...primary,
									optionId: "model_new",
									replaceCredential: false,
								},
							],
							defaultOptionId: primary.optionId,
							defaultReasoningLevel: "low",
						},
					},
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));
		expect(injected.transaction.snapshot().commitCount).toBe(0);

		const replaced = createHarness({
			dependencies: {
				modelAdmission: modelAdmission(() => substitutedCredential),
			},
		});
		await expect(
			replaced.useCase.update(
				{
					...command,
					idempotencyKey: "model-credential-replacement",
					changes: {
						modelConfiguration: {
							options: [{ ...primary, replaceCredential: true }],
							defaultOptionId: primary.optionId,
							defaultReasoningLevel: "low",
						},
					},
				},
				actor,
				pendingSecretRecordAttachmentFixtureV1(),
			),
		).resolves.toMatchObject({ changedFields: ["modelConfiguration"] });
		expect(replaced.transaction.snapshot()).toMatchObject({
			commitCount: 1,
			configuration: {
				modelConfiguration: {
					options: [{ credential: substitutedCredential }],
				},
			},
		});
	});

	it("enforces standard-template keys and permits custom non-reserved K/V", async () => {
		for (const [changes, code] of [
			[
				{ environment: [{ name: "AGENT_INFRA_TOKEN", value: "x" }] },
				"invalid_command",
			],
			[{ environment: [{ name: "UNDECLARED", value: "x" }] }, "not_admitted"],
			[{ secrets: [{ name: "MODEL_API_KEY", replace: true }] }, "not_admitted"],
			[
				{ secrets: [{ name: "BOT_TOKEN", replace: true, value: "plaintext" }] },
				"invalid_command",
			],
		] as const) {
			const harness = createHarness();
			await expect(
				harness.useCase.update({ ...command, changes } as never, actor),
			).rejects.toEqual(expect.objectContaining({ code }));
			expect(harness.transaction.snapshot().commitCount).toBe(0);
		}

		const customRecord: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: agentConfigurationConformanceRecordV1.source.imageDigest,
				admissionRevision: "image_policy_7",
				interactionMode: "platform-adapter",
				connectionEnabled: true,
			},
			modelConfiguration: null,
		};
		const harness = createHarness({
			record: customRecord,
			admissions: {
				secretReplacements: [
					{
						requestId: "request_01",
						name: "CUSTOM_TOKEN",
						secretId: "secret_custom",
						version: 1,
					},
				],
			},
		});
		await expect(
			harness.useCase.update(
				{
					...command,
					changes: {
						environment: [{ name: "CUSTOM_MODE", value: "enabled" }],
						secrets: [{ name: "CUSTOM_TOKEN", replace: true }],
					},
				},
				actor,
				pendingSecretRecordAttachmentFixtureV1(),
			),
		).resolves.toMatchObject({
			changedFields: ["environment", "secrets"],
		});
	});

	it("pins admitted images and rejects caller-supplied digest selectors", async () => {
		const current: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: agentConfigurationConformanceRecordV1.source.imageDigest,
				admissionRevision: "image_policy_7",
				interactionMode: "platform-adapter",
				connectionEnabled: true,
			},
			modelConfiguration: null,
		};
		const admittedDigest = `sha256:${"b".repeat(64)}`;
		const selection = {
			kind: "custom" as const,
			imageReference: "registry.example/agent:v2",
			interactionMode: "platform-adapter" as const,
		};
		const harness = createHarness({
			record: current,
			admissions: {
				images: [
					{
						selection,
						source: {
							kind: "custom",
							imageDigest: admittedDigest,
							admissionRevision: "image_policy_8",
							interactionMode: "platform-adapter",
							connectionEnabled: true,
						},
					},
				],
			},
		});
		await expect(
			harness.useCase.update(
				{ ...command, changes: { source: selection } },
				actor,
			),
		).resolves.toMatchObject({ changedFields: ["source"] });
		expect(
			harness.transaction.snapshot().configuration.source.imageDigest,
		).toBe(admittedDigest);

		const rejected = createHarness({ record: current });
		await expect(
			rejected.useCase.update(
				{
					...command,
					changes: {
						source: { ...selection, imageDigest: admittedDigest },
					},
				} as never,
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "invalid_command" }));
	});

	it("rejects an over-cap multi-service source update before any write", async () => {
		const record: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: `sha256:${"b".repeat(64)}`,
				admissionRevision: "multi_service_policy_1",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				connectionEnabled: false,
			},
			modelConfiguration: null,
		};
		const harness = createHarness({ record });
		const requested: unknown[] = [];
		const useCase = harness.useCaseWithDependencies({
			imageAdmission: {
				async admitImage(input) {
					requested.push(input.requested);
					return {
						schemaVersion: 1,
						status: "rejected",
						agentId: input.agentId,
						requestId: input.requestId,
						reason: "multi_service_resource_cap_exceeded",
					};
				},
			},
		});
		const source = {
			kind: "custom" as const,
			interactionMode: "self-managed" as const,
			identityResponsibility: "self-managed" as const,
			manifest: '{"schemaVersion":1}',
		};
		await expect(
			useCase.update({ ...command, changes: { source } }, actor),
		).rejects.toEqual(
			expect.objectContaining({ code: "resource_cap_exceeded" }),
		);
		expect(requested).toEqual([source]);
		expect(harness.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			configuration: { source: record.source },
		});
	});

	it("rejects a platform identity entry source update before any write when the deployment lacks it (#3034)", async () => {
		const record: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: `sha256:${"b".repeat(64)}`,
				admissionRevision: "image_policy_1",
				interactionMode: "self-managed",
				identityResponsibility: "platform-managed",
				connectionEnabled: false,
			},
			modelConfiguration: null,
		};
		const harness = createHarness({ record });
		const useCase = harness.useCaseWithDependencies({
			imageAdmission: {
				async admitImage(input) {
					return {
						schemaVersion: 1,
						status: "rejected",
						agentId: input.agentId,
						requestId: input.requestId,
						reason: "platform_identity_entry_unavailable",
					};
				},
			},
		});
		const source = {
			kind: "custom" as const,
			imageReference: "registry.example.test/agents/custom:2.0.0",
			interactionMode: "self-managed" as const,
			identityResponsibility: "platform-managed" as const,
		};
		await expect(
			useCase.update({ ...command, changes: { source } }, actor),
		).rejects.toEqual(
			expect.objectContaining({ code: "platform_identity_entry_unavailable" }),
		);
		expect(harness.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			configuration: { source: record.source },
		});
	});

	it("fails closed for unauthorized callers, self-managed channels, and plaintext admissions", async () => {
		const unauthorized = createHarness({ admissions: { authorizations: [] } });
		await expect(
			unauthorized.useCase.update(
				{
					...command,
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_authorized" }));

		const selfManagedRecord: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: agentConfigurationConformanceRecordV1.source.imageDigest,
				admissionRevision: "image_policy_7",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				connectionEnabled: false,
			},
			modelConfiguration: null,
		};
		const channel = createHarness({ record: selfManagedRecord });
		await expect(
			channel.useCase.update(
				{
					...command,
					changes: {
						channels: [
							{
								kind: "wecom_bot",
								enabled: true,
								bindingReference: "binding_01",
							},
						],
					},
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "not_admitted" }));

		const plaintext = createHarness({
			dependencies: {
				secretAdmission: {
					async admitSecrets(input) {
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							secrets: [
								{
									name: "BOT_TOKEN",
									secretId: "secret_bot",
									version: 2,
									isSet: true,
									value: "plaintext",
								},
							],
						} as never;
					},
				},
			},
		});
		await expect(
			plaintext.useCase.update(
				{
					...command,
					changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
				},
				actor,
			),
		).rejects.toEqual(
			expect.objectContaining({ code: "dependency_unavailable" }),
		);

		for (const harness of [unauthorized, channel, plaintext]) {
			expect(harness.transaction.snapshot().commitCount).toBe(0);
		}
	});

	it("returns stable domain errors without causes", () => {
		const error = new AgentConfigurationError("not_admitted");
		expect(error).toMatchObject({
			name: "AgentConfigurationError",
			code: "not_admitted",
			message: "Agent configuration not admitted",
		});
		expect(error).not.toHaveProperty("cause");
	});

	it("keeps canonical command and plan ordering independent of localeCompare", async () => {
		const scenario = () => {
			const storedSource = agentConfigurationConformanceRecordV1.source;
			if (storedSource.kind !== "standard") {
				throw new Error("Standard conformance source is required");
			}
			const firstOption = {
				optionId: "!model-a",
				endpointId: "endpoint-a",
				modelId: "model-a",
				reasoningLevels: ["high", "low"],
				credential: {
					secretId: "secret_model_a",
					version: 1,
					isSet: true as const,
				},
			};
			const secondOption = {
				optionId: "模型-z",
				endpointId: "endpoint-z",
				modelId: "model-z",
				reasoningLevels: ["low", "high"],
				credential: {
					secretId: "secret_model_z",
					version: 1,
					isSet: true as const,
				},
			};
			const record: AgentConfigurationRecordV2 = {
				...agentConfigurationConformanceRecordV1,
				source: {
					...storedSource,
					allowedEnvironmentKeys: ["Z_KEY", "A_KEY"],
					allowedSecretKeys: [
						"Z_SECRET",
						"A_SECRET",
						"NEW_Z_SECRET",
						"NEW_A_SECRET",
					],
					platformManagedKeys: [],
				},
				modelConfiguration: {
					catalogRevision: "catalog_3",
					options: [secondOption, firstOption],
					defaultOptionId: firstOption.optionId,
					defaultReasoningLevel: "low",
				},
				environment: [
					{ name: "Z_KEY", value: "old-z" },
					{ name: "A_KEY", value: "old-a" },
				],
				secrets: [
					{
						name: "Z_SECRET",
						secretId: "secret-z",
						version: 1,
						isSet: true,
					},
					{
						name: "A_SECRET",
						secretId: "secret-a",
						version: 1,
						isSet: true,
					},
				],
				channels: [
					{ kind: "wecom_app", bindingReference: "binding-old-app" },
					{ kind: "wecom_bot", bindingReference: "binding-old-bot" },
				],
			};
			const admissions = new FakeAgentConfigurationAdmissionsV1({
				...agentConfigurationConformanceAdmissionsV1,
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "owner_01",
						authorizationRevision: "authorization_9",
						accessAuthority,
					},
				],
				models: [
					{
						endpointId: firstOption.endpointId,
						modelId: firstOption.modelId,
						reasoningLevels: ["low", "high"],
						catalogRevision: "catalog_4",
					},
					{
						endpointId: secondOption.endpointId,
						modelId: secondOption.modelId,
						reasoningLevels: ["high", "low"],
						catalogRevision: "catalog_4",
					},
				],
				secretReplacements: [
					{
						requestId: "request_01",
						name: "NEW_Z_SECRET",
						secretId: "secret-new-z",
						version: 1,
					},
					{
						requestId: "request_01",
						name: "NEW_A_SECRET",
						secretId: "secret-new-a",
						version: 1,
					},
				],
				channelBindings: [
					{ kind: "wecom_app", bindingReference: "binding-new-app" },
					{ kind: "wecom_bot", bindingReference: "binding-new-bot" },
				],
			});
			const transaction = new FakeAgentConfigurationTransactionV1(record, {
				managementState: accessState,
				authorizationRevision: "authorization_9",
			});
			const useCase = createAgentConfigurationUseCaseV1(
				{
					transaction,
					authorizationAdmission: admissions,
					imageAdmission: admissions,
					modelAdmission: admissions,
					secretAdmission: admissions,
					channelAdmission: admissions,
				},
				{ now: () => new Date(serverInstant) },
			);
			return {
				transaction,
				useCase,
				command: {
					...command,
					idempotencyKey: "locale-independent-canonicalization",
					changes: {
						coOwnerIds: ["owner_02", "owner_01"],
						availability: [
							{ kind: "user" as const, userId: "owner_02" },
							{ kind: "organization" as const, organizationId: "org_platform" },
						],
						modelConfiguration: {
							options: [secondOption, firstOption].map((option) => ({
								optionId: option.optionId,
								endpointId: option.endpointId,
								modelId: option.modelId,
								reasoningLevels: [...option.reasoningLevels].reverse(),
								replaceCredential: false,
							})),
							defaultOptionId: firstOption.optionId,
							defaultReasoningLevel: "high",
						},
						environment: [
							{ name: "Z_KEY", value: "new-z" },
							{ name: "A_KEY", value: "new-a" },
						],
						secrets: [
							{ name: "NEW_Z_SECRET", replace: true as const },
							{ name: "NEW_A_SECRET", replace: true as const },
						],
						channels: [
							{
								kind: "wecom_app" as const,
								enabled: true as const,
								bindingReference: "binding-new-app",
							},
							{
								kind: "wecom_bot" as const,
								enabled: true as const,
								bindingReference: "binding-new-bot",
							},
						],
					},
				},
			};
		};

		const baseline = scenario();
		const baselineResult = await baseline.useCase.update(
			baseline.command,
			actor,
			pendingSecretRecordAttachmentFixtureV1(),
		);
		const baselinePlan = baseline.transaction.snapshot().lastPlan;
		const patched = scenario();
		const descriptor = Object.getOwnPropertyDescriptor(
			String.prototype,
			"localeCompare",
		);
		let patchedResult: typeof baselineResult;
		try {
			String.prototype.localeCompare = () => {
				throw new Error("localeCompare must not be used");
			};
			patchedResult = await patched.useCase.update(
				patched.command,
				actor,
				pendingSecretRecordAttachmentFixtureV1(),
			);
		} finally {
			if (descriptor) {
				Object.defineProperty(String.prototype, "localeCompare", descriptor);
			}
		}
		expect(patchedResult).toEqual(baselineResult);
		expect(patched.transaction.snapshot().lastPlan).toEqual(baselinePlan);
	});

	it("rejects retired Action fields before authorization or persistence", async () => {
		for (const actions of [
			[],
			[{ providerId: "github", actionId: "issues.read", actionVersion: "v3" }],
		]) {
			const harness = createHarness();
			await expect(
				harness.useCase.update(
					{ ...command, changes: { actions } } as never,
					actor,
				),
			).rejects.toMatchObject({ code: "invalid_command" });
			expect(harness.transaction.snapshot()).toMatchObject({
				commitCount: 0,
				idempotencyCount: 0,
				outboxCount: 0,
				auditCount: 0,
			});
		}
	});

	it("isolates nested Adapter inputs and the transaction plan from mutation", async () => {
		const expectNoEffects = (
			transaction: FakeAgentConfigurationTransactionV1,
		) => {
			expect(transaction.snapshot()).toMatchObject({
				commitCount: 0,
				idempotencyCount: 0,
				outboxCount: 0,
				auditCount: 0,
				lastPlan: null,
			});
		};

		const imageCommand = {
			...command,
			idempotencyKey: "mutating-image-adapter",
			changes: {
				source: {
					kind: "custom" as const,
					imageReference: "registry.example/original:v1",
					interactionMode: "self-managed" as const,
					identityResponsibility: "self-managed" as const,
				},
			},
		};
		const imageRecord: AgentConfigurationRecordV2 = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom",
				imageDigest: agentConfigurationConformanceRecordV1.source.imageDigest,
				admissionRevision: "image_policy_1",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				connectionEnabled: false,
			},
			modelConfiguration: null,
		};
		const image = createHarness({
			record: imageRecord,
			dependencies: {
				imageAdmission: {
					async admitImage(input) {
						const retainedRequested = input.requested as {
							identityResponsibility: "self-managed" | "platform-managed";
						};
						await Promise.resolve();
						retainedRequested.identityResponsibility = "platform-managed";
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							source: {
								kind: "custom",
								imageDigest: `sha256:${"b".repeat(64)}`,
								admissionRevision: "image_policy_2",
								interactionMode: "self-managed",
								identityResponsibility: "platform-managed",
								connectionEnabled: false,
							},
						};
					},
				},
			},
		});
		await expect(image.useCase.update(imageCommand, actor)).rejects.toEqual(
			expect.objectContaining({ code: "not_admitted" }),
		);
		expect(imageCommand.changes.source.identityResponsibility).toBe(
			"self-managed",
		);
		expectNoEffects(image.transaction);

		const substitutedCredential = {
			secretId: "secret_model_mutated",
			version: 2,
			isSet: true as const,
		};
		const modelCommand = {
			...command,
			idempotencyKey: "mutating-model-adapter",
			changes: {
				modelConfiguration: {
					options: [
						{
							optionId: "model_primary",
							endpointId: "endpoint_01",
							modelId: "gpt-5",
							reasoningLevels: ["low"],
							replaceCredential: false,
						},
					],
					defaultOptionId: "model_primary",
					defaultReasoningLevel: "low",
				},
			},
		};
		const model = createHarness({
			dependencies: {
				modelAdmission: {
					async admitModels(input) {
						(
							input.requested.options[0] as { replaceCredential: boolean }
						).replaceCredential = true;
						(
							input.current?.options[0] as {
								credential: typeof substitutedCredential;
							}
						).credential = substitutedCredential;
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							configuration: {
								catalogRevision: "catalog_4",
								options: [
									{
										optionId: "model_primary",
										endpointId: "endpoint_01",
										modelId: "gpt-5",
										reasoningLevels: ["low"],
										credential: substitutedCredential,
									},
								],
								defaultOptionId: "model_primary",
								defaultReasoningLevel: "low",
							},
						};
					},
				},
			},
		});
		await expect(model.useCase.update(modelCommand, actor)).rejects.toEqual(
			expect.objectContaining({ code: "not_admitted" }),
		);
		expect(
			modelCommand.changes.modelConfiguration.options[0]?.replaceCredential,
		).toBe(false);
		expectNoEffects(model.transaction);

		const secretCommand = {
			...command,
			idempotencyKey: "mutating-secret-adapter",
			changes: { secrets: [{ name: "BOT_TOKEN", replace: true as const }] },
		};
		const secret = createHarness({
			record: {
				...agentConfigurationConformanceRecordV1,
				source: {
					...agentConfigurationConformanceRecordV1.source,
					allowedSecretKeys: ["BOT_TOKEN", "OTHER_TOKEN", "MODEL_API_KEY"],
				},
				secrets: [
					{
						name: "BOT_TOKEN",
						secretId: "secret_bot_old",
						version: 1,
						isSet: true,
					},
				],
			} as AgentConfigurationRecordV2,
			dependencies: {
				secretAdmission: {
					async admitSecrets(input) {
						(input.requested[0] as { name: string }).name = "OTHER_TOKEN";
						(input.current[0] as { name: string }).name = "OTHER_TOKEN";
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							secrets: [
								{
									name: "OTHER_TOKEN",
									secretId: "secret_other",
									version: 2,
									isSet: true,
								},
							],
						};
					},
				},
			},
		});
		await expect(secret.useCase.update(secretCommand, actor)).rejects.toEqual(
			expect.objectContaining({ code: "not_admitted" }),
		);
		expect(secretCommand.changes.secrets[0]?.name).toBe("BOT_TOKEN");
		expectNoEffects(secret.transaction);

		const channelCommand = {
			...command,
			idempotencyKey: "mutating-channel-adapter",
			changes: {
				channels: [
					{
						kind: "wecom_bot" as const,
						enabled: true as const,
						bindingReference: "binding-new",
					},
				],
			},
		};
		const channel = createHarness({
			record: {
				...agentConfigurationConformanceRecordV1,
				channels: [{ kind: "wecom_bot", bindingReference: "binding-old" }],
			},
			dependencies: {
				channelAdmission: {
					async admitChannels(input) {
						(
							input.requested[0] as { bindingReference: string }
						).bindingReference = "binding-mutated";
						(
							input.current[0] as { bindingReference: string }
						).bindingReference = "binding-current-mutated";
						return {
							schemaVersion: 1,
							status: "admitted",
							agentId: input.agentId,
							requestId: input.requestId,
							channelRevision: "channels_mutated",
							channels: [
								{ kind: "wecom_bot", bindingReference: "binding-mutated" },
							],
						};
					},
				},
			},
		});
		await expect(channel.useCase.update(channelCommand, actor)).rejects.toEqual(
			expect.objectContaining({ code: "not_admitted" }),
		);
		expect(channelCommand.changes.channels[0]?.bindingReference).toBe(
			"binding-new",
		);
		expectNoEffects(channel.transaction);

		const transaction = new FakeAgentConfigurationTransactionV1(
			agentConfigurationConformanceRecordV1,
		);
		const transactionMutation = createHarness({
			dependencies: {
				transaction: {
					read: transaction.read.bind(transaction),
					async commit(plan) {
						(plan.result as { revision: number }).revision += 1;
						return { outcome: "committed", result: plan.result };
					},
				},
			},
		});
		await expect(
			transactionMutation.useCase.update(
				{
					...command,
					idempotencyKey: "mutating-transaction-adapter",
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				actor,
			),
		).rejects.toEqual(expect.objectContaining({ code: "persistence_failed" }));
		expectNoEffects(transaction);
	});
});

describe("Agent configuration replaces the model set together with the default Key (#2421)", () => {
	const record = (() => {
		const base = structuredClone(agentConfigurationConformanceRecordV1);
		const model = base.modelConfiguration;
		if (!model) throw new Error("fixture model missing");
		return {
			...base,
			schemaVersion: 3,
			modelConfiguration: {
				...model,
				options: model.options.map(
					({ credential: _credential, ...option }) => option,
				),
			},
		} as unknown as AgentConfigurationRecordV2;
	})();
	const plaintextKey = "SYNTHETIC_REPLACEMENT_KEY_0001";
	const requested = {
		options: [
			{
				optionId: "model_primary",
				endpointId: "endpoint_01",
				modelId: "gpt-5",
				reasoningLevels: ["low"],
			},
			{
				optionId: "model_second",
				endpointId: "endpoint_01",
				modelId: "gpt-5-mini",
				reasoningLevels: ["low"],
			},
		],
		defaultOptionId: "model_second",
		defaultReasoningLevel: "low",
	};
	function create(
		options: {
			visible?: readonly string[];
			keyVersion?: number | null;
			identityRevision?: string;
			unsupported?: boolean;
		} = {},
	) {
		const transaction = new FakeAgentConfigurationTransactionV1(record, {
			managementState: accessState,
			authorizationRevision: "authorization_9",
			keyVersion: options.keyVersion === undefined ? 1 : options.keyVersion,
		});
		const admissions = new FakeAgentConfigurationAdmissionsV1({
			...agentConfigurationConformanceAdmissionsV1,
			authorizations: [
				{
					agentId: "agent_01",
					actorId: "owner_01",
					authorizationRevision: "authorization_9",
					accessAuthority,
				},
			],
		});
		const encrypted: unknown[] = [];
		const verified: unknown[] = [];
		const useCase = createAgentConfigurationUseCaseV1({
			transaction,
			authorizationAdmission: admissions,
			imageAdmission: admissions,
			modelAdmission: admissions,
			secretAdmission: admissions,
			channelAdmission: admissions,
			keylessModelAdmission: {
				// 部署的目录准入：原样接受 Owner 选择，并补上目录修订。
				admitModels: async ({ requested: selection }) =>
					({ catalogRevision: "catalog_3", ...selection }) as never,
			},
			defaultRelayKey: {
				confirmUsage: async () => "authorized",
				current: async () => transaction.snapshot().keyVersion ?? null,
				currentIdentity: async () => ({
					userId: "owner_01",
					accountStatus: "active",
					authorizationRevision: options.identityRevision ?? "authorization_9",
				}),
				candidates: async () =>
					(options.visible ?? ["gpt-5", "gpt-5-mini"]).map((modelId) => ({
						endpointId: "endpoint_01",
						modelId,
						reasoningLevels: ["low"],
					})),
				// 保存时的真实验证请求（ADR-0029）：记录收到的组合，按选项给出结果。
				verify: async (_keyValue, _configuration, combos) => {
					verified.push(...combos);
					if (options.unsupported)
						throw new AgentDefaultRelayKeyErrorV1("model_unsupported");
				},
				encrypt: (binding, keyValue) => {
					encrypted.push({ binding, keyValue });
					return { ciphertext: "opaque" };
				},
			},
		});
		return { transaction, useCase, encrypted, verified };
	}
	const keyedCommand = (overrides: Record<string, unknown> = {}) => ({
		...command,
		schemaVersion: 3 as const,
		idempotencyKey: "keyed-update",
		defaultRelayKey: plaintextKey,
		expectedConfigurationRevision: 7,
		expectedKeyVersion: 1,
		changes: { modelConfiguration: requested },
		...overrides,
	});

	it("advances the revision, the model set and the Key version together", async () => {
		const { transaction, useCase, encrypted, verified } = create();
		const result = await useCase.update(keyedCommand() as never, actor);
		expect(result).toMatchObject({ revision: 8 });
		// 新 Key 对每个模型与档位组合都做了一次真实验证（ADR-0029）。
		expect(verified).toEqual([
			{ endpointId: "endpoint_01", modelId: "gpt-5", reasoningLevel: "low" },
			{
				endpointId: "endpoint_01",
				modelId: "gpt-5-mini",
				reasoningLevel: "low",
			},
		]);
		expect(result.changedFields).toEqual(
			expect.arrayContaining(["modelConfiguration", "defaultRelayKey"]),
		);
		const stored = transaction.snapshot();
		expect(stored).toMatchObject({
			commitCount: 1,
			keyVersion: 2,
			configuration: {
				schemaVersion: 3,
				revision: 8,
				modelConfiguration: { defaultOptionId: "model_second" },
			},
		});
		expect(JSON.stringify(stored.configuration)).not.toContain("credential");
		// Key 明文只交给加密端口，不进入配置、写入计划或审计。
		expect(encrypted).toHaveLength(1);
		expect(JSON.stringify(stored.lastPlan)).not.toContain(plaintextKey);
		expect(JSON.stringify(stored.configuration)).not.toContain(plaintextKey);
	});

	it("saves changed models with the existing Key only once (#2941)", async () => {
		const identityRevision = "current-owner-revision";
		const savedActor = { ...actor, identityRevision };
		const { transaction, useCase, encrypted } = create({ identityRevision });
		const savedCommand = {
			...command,
			schemaVersion: 4 as const,
			idempotencyKey: "saved-model-update",
			expectedConfigurationRevision: 7,
			expectedKeyVersion: 1,
			changes: { modelConfiguration: requested },
		};
		const result = await useCase.update(savedCommand, savedActor);
		expect(result.changedFields).toEqual(["modelConfiguration"]);
		const stored = transaction.snapshot();
		expect(stored).toMatchObject({
			commitCount: 1,
			keyVersion: 1,
			authorizationRevision: "authorization_9",
			configuration: {
				revision: 8,
				modelConfiguration: { defaultOptionId: "model_second" },
			},
		});
		expect(encrypted).toHaveLength(0);
		const plan = snapshotAgentConfigurationWritePlanV1(stored.lastPlan);
		expect(plan).toEqual(stored.lastPlan);
		const duplicate = {
			...plan,
			result: {
				...plan.result,
				changedFields: [...plan.result.changedFields, "modelConfiguration"],
			},
		};
		expect(() => snapshotAgentConfigurationWritePlanV1(duplicate)).toThrow();
		await expect(useCase.update(savedCommand, savedActor)).resolves.toEqual(
			result,
		);
		expect(transaction.snapshot().commitCount).toBe(1);
	});

	it("tells a stale Key version apart from a stale configuration revision and writes nothing", async () => {
		const staleKey = create();
		await expect(
			staleKey.useCase.update(
				keyedCommand({ expectedKeyVersion: 5 }) as never,
				actor,
			),
		).rejects.toMatchObject({ code: "key_version_conflict" });
		expect(staleKey.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			keyVersion: 1,
			configuration: { revision: 7 },
		});
		expect(staleKey.encrypted).toHaveLength(0);

		const staleRevision = create();
		await expect(
			staleRevision.useCase.update(
				keyedCommand({ expectedConfigurationRevision: 6 }) as never,
				actor,
			),
		).rejects.toMatchObject({ code: "stale_revision" });
		expect(staleRevision.transaction.snapshot()).toMatchObject({
			commitCount: 0,
			keyVersion: 1,
		});
	});

	it.each([
		["a model the Key cannot see", { visible: ["gpt-5"] }, "not_admitted"],
		[
			"a model or level that fails verification with the new Key",
			{ unsupported: true },
			"model_profile_unsupported",
		],
		[
			"an identity revision that changed during validation",
			{ identityRevision: "authorization_10" },
			"stale_revision",
		],
	] as const)(
		"refuses %s without touching the Key",
		async (_label, options, code) => {
			const { transaction, useCase, encrypted } = create(options);
			await expect(
				useCase.update(keyedCommand() as never, actor),
			).rejects.toMatchObject({ code });
			expect(transaction.snapshot()).toMatchObject({
				commitCount: 0,
				keyVersion: 1,
			});
			expect(encrypted).toHaveLength(0);
		},
	);

	it("refuses a keyed update from someone who is not an Owner before the Key is encrypted", async () => {
		const { transaction, useCase, encrypted } = create();
		await expect(
			useCase.update(keyedCommand() as never, {
				...actor,
				actorId: "intruder_01",
			}),
		).rejects.toMatchObject({ code: "not_authorized" });
		expect(transaction.snapshot()).toMatchObject({
			commitCount: 0,
			keyVersion: 1,
		});
		expect(encrypted).toHaveLength(0);
	});

	it("replays the same idempotent request without encrypting the Key again", async () => {
		const { transaction, useCase, encrypted } = create();
		const first = await useCase.update(keyedCommand() as never, actor);
		const replay = await useCase.update(keyedCommand() as never, actor);
		expect(replay).toEqual(first);
		expect(encrypted).toHaveLength(1);
		expect(transaction.snapshot()).toMatchObject({
			commitCount: 1,
			keyVersion: 2,
		});
	});
});
