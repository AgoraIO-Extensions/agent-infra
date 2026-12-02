import type { AgentConfigurationRecord } from "./agent-configuration-types.js";
import type { PersonalRelayKeyIdentityV1 } from "./personal-relay-key.js";

export type ModelRelayRejectionCodeV1 =
	| "relay_key_rejected"
	| "relay_access_denied"
	| "relay_subject_denied"
	| "relay_codex_client_required";

export class AgentDefaultRelayKeyErrorV1 extends Error {
	constructor(
		readonly code:
			| ModelRelayRejectionCodeV1
			| "invalid_input"
			| "not_authorized"
			| "conflict"
			| "unavailable"
			/** 保存时用默认 Key 真实调用验证（ADR-0029）：模型或推理档位不兼容。 */
			| "model_unsupported",
	) {
		super("Agent default Relay Key operation failed");
	}
}

export function isModelRelayRejectionV1(
	error: unknown,
): error is AgentDefaultRelayKeyErrorV1 & {
	readonly code: ModelRelayRejectionCodeV1;
} {
	return (
		error instanceof AgentDefaultRelayKeyErrorV1 &&
		(error.code === "relay_key_rejected" ||
			error.code === "relay_access_denied" ||
			error.code === "relay_subject_denied" ||
			error.code === "relay_codex_client_required")
	);
}

export interface AgentDefaultRelayKeyBindingV1 {
	readonly purpose: "agent-default";
	readonly subjectId: string;
	readonly keyId: string;
	readonly keyVersion: number;
}
export interface AgentDefaultRelayKeyRequestV1 {
	readonly userId: string;
	readonly agentId: string;
	readonly traceId: string;
	readonly requestId: string;
}
export interface AgentDefaultRelayKeyCandidateV1 {
	readonly endpointId: string;
	readonly modelId: string;
	readonly reasoningLevels: readonly string[];
}
export interface AgentDefaultRelayKeyAuditV1
	extends AgentDefaultRelayKeyRequestV1 {
	readonly operation: "replace" | "revoke" | "candidates" | "read";
	readonly outcome: "succeeded" | "rejected" | "failed";
	readonly reason?: AgentDefaultRelayKeyErrorV1["code"];
	readonly configurationRevision?: number;
	readonly previousVersion?: number | null;
	readonly keyVersion?: number | null;
}
export interface AgentDefaultRelayKeyTransactionV1 {
	/** Locks the original Agent configuration and Owner membership, and current disable fact. */
	ownedConfiguration(
		request: AgentDefaultRelayKeyRequestV1,
	): Promise<AgentConfigurationRecord | null>;
	current(agentId: string): Promise<number | null>;
	replace(
		agentId: string,
		expectedVersion: number | null,
		encrypt: (
			binding: AgentDefaultRelayKeyBindingV1,
		) => unknown | Promise<unknown>,
	): Promise<number | null>;
	revoke(agentId: string, expectedVersion: number): Promise<boolean>;
	audit(event: AgentDefaultRelayKeyAuditV1): Promise<void>;
}
/** Existing Agent identity supplied after configuration authorization. Creation supplies only its source. */
type RelayKeyModelSource = Pick<AgentConfigurationRecord, "source"> & {
	readonly ownedAgentId?: string;
};
export interface AgentDefaultRelayKeyDependenciesV1 {
	readonly transaction: {
		execute<T>(
			work: (transaction: AgentDefaultRelayKeyTransactionV1) => Promise<T>,
		): Promise<T>;
		recordRefusal(event: AgentDefaultRelayKeyAuditV1): Promise<void>;
	};
	readonly currentIdentity: (
		traceId: string,
	) => Promise<PersonalRelayKeyIdentityV1 | null>;
	/** Confirm supplier use rights for the trusted Agent payer and this exact Key. */
	readonly confirmUsage?: (
		input: {
			readonly purpose: "agent-default";
			readonly subjectId: string;
			readonly keyValue: string;
		},
		signal: AbortSignal,
	) => Promise<"authorized" | "denied" | "unavailable">;
	/** Fresh Key visibility intersected with this exact template/image and current catalog. No cache receipt authorizes a save. */
	readonly candidates: (
		keyValue: string,
		configuration: RelayKeyModelSource,
	) => Promise<readonly AgentDefaultRelayKeyCandidateV1[]>;
	/**
	 * Save-time real request per (model, level) with this Key (ADR-0029). Resolves only
	 * when every pair is verified; throws `model_unsupported`, `invalid_input` (Key
	 * rejected) or `unavailable`. Required so that no save path can skip verification.
	 */
	readonly verify: (
		keyValue: string,
		configuration: RelayKeyModelSource,
		combos: readonly AgentDefaultRelayKeyModelComboV1[],
	) => Promise<void>;
	readonly encrypt: (
		binding: AgentDefaultRelayKeyBindingV1,
		keyValue: string,
	) => unknown | Promise<unknown>;
}

export interface AgentDefaultRelayKeyModelComboV1 {
	readonly endpointId: string;
	readonly modelId: string;
	readonly reasoningLevel: string;
}

const confirmationTimeoutMs = 2_000;

export async function confirmAgentDefaultRelayKeyUsage(
	confirm: AgentDefaultRelayKeyDependenciesV1["confirmUsage"],
	agentId: string,
	keyValue: string,
): Promise<void> {
	if (!confirm) throw new AgentDefaultRelayKeyErrorV1("unavailable");
	const deadline = performance.now() + confirmationTimeoutMs;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new AgentDefaultRelayKeyErrorV1("unavailable"));
			controller.abort();
		}, confirmationTimeoutMs);
	});
	try {
		const result = await Promise.race([
			confirm(
				{ purpose: "agent-default", subjectId: agentId, keyValue },
				controller.signal,
			),
			timeout,
		]);
		if (performance.now() >= deadline) {
			controller.abort();
			throw new AgentDefaultRelayKeyErrorV1("unavailable");
		}
		if (result === "denied")
			throw new AgentDefaultRelayKeyErrorV1("relay_subject_denied");
		if (result !== "authorized")
			throw new AgentDefaultRelayKeyErrorV1("unavailable");
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Shared save-time admission for every path that carries the default Key value
 * (application, API creation, configuration update with a new Key, Key replacement).
 * Every option's model must be visible to this Key. New pairs must use an offered
 * level; pairs already saved in `previous` keep their level (ADR-0029). Because the
 * Key value is new on all these paths, every pair is verified with a real request.
 */
export async function admitAgentDefaultRelayKeyModelsV1(input: {
	readonly ports: Pick<
		AgentDefaultRelayKeyDependenciesV1,
		"confirmUsage" | "candidates" | "verify"
	>;
	readonly keyValue: string;
	readonly configuration: Pick<
		AgentConfigurationRecord,
		"agentId" | "source" | "modelConfiguration"
	>;
	readonly previous?: AgentConfigurationRecord["modelConfiguration"];
	readonly ownedAgentId?: string;
}): Promise<void> {
	const model = input.configuration.modelConfiguration;
	if (!model) throw new AgentDefaultRelayKeyErrorV1("invalid_input");
	await confirmAgentDefaultRelayKeyUsage(
		input.ports.confirmUsage,
		input.configuration.agentId,
		input.keyValue,
	);
	const modelSource = {
		source: structuredClone(input.configuration.source),
		...(input.ownedAgentId ? { ownedAgentId: input.ownedAgentId } : {}),
	};
	const visible = await input.ports.candidates(
		input.keyValue,
		structuredClone(modelSource),
	);
	const combos: AgentDefaultRelayKeyModelComboV1[] = [];
	for (const option of model.options) {
		const candidate = visible.find(
			(item) =>
				item.endpointId === option.endpointId &&
				item.modelId === option.modelId,
		);
		if (!candidate) throw new AgentDefaultRelayKeyErrorV1("invalid_input");
		const saved = input.previous?.options.find(
			(item) =>
				item.endpointId === option.endpointId &&
				item.modelId === option.modelId,
		);
		for (const level of option.reasoningLevels) {
			if (
				!candidate.reasoningLevels.includes(level) &&
				!saved?.reasoningLevels.includes(level)
			)
				throw new AgentDefaultRelayKeyErrorV1("invalid_input");
			combos.push({
				endpointId: option.endpointId,
				modelId: option.modelId,
				reasoningLevel: level,
			});
		}
	}
	await input.ports.verify(input.keyValue, modelSource, combos);
}
const text = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= 1024 &&
	!value.includes("\0");
const version = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) > 0;
const invalid = () => {
	throw new AgentDefaultRelayKeyErrorV1("invalid_input");
};

export function createAgentDefaultRelayKeyUseCaseV1(
	input: AgentDefaultRelayKeyDependenciesV1,
) {
	async function identity(
		request: AgentDefaultRelayKeyRequestV1,
		revision?: string,
	) {
		const current = await input.currentIdentity(request.traceId);
		if (
			!current ||
			current.userId !== request.userId ||
			current.accountStatus !== "active"
		)
			throw new AgentDefaultRelayKeyErrorV1("not_authorized");
		if (
			!text(current.authorizationRevision) ||
			(revision !== undefined && revision !== current.authorizationRevision)
		)
			throw new AgentDefaultRelayKeyErrorV1("unavailable");
		return current.authorizationRevision;
	}
	async function execute<T>(
		request: AgentDefaultRelayKeyRequestV1,
		operation: AgentDefaultRelayKeyAuditV1["operation"],
		work: (
			tx: AgentDefaultRelayKeyTransactionV1,
			configuration: AgentConfigurationRecord,
		) => Promise<{
			result: T;
			audit?: Partial<
				Pick<AgentDefaultRelayKeyAuditV1, "previousVersion" | "keyVersion">
			>;
		}>,
	): Promise<T> {
		if (
			![
				request.userId,
				request.agentId,
				request.traceId,
				request.requestId,
			].every(text)
		)
			invalid();
		const trusted = {
			userId: request.userId,
			agentId: request.agentId,
			traceId: request.traceId,
			requestId: request.requestId,
		};
		try {
			return await input.transaction.execute(async (tx) => {
				const revision = await identity(trusted);
				const configuration = await tx.ownedConfiguration(trusted);
				if (!configuration)
					throw new AgentDefaultRelayKeyErrorV1("not_authorized");
				if (
					configuration.agentId !== trusted.agentId ||
					configuration.source.kind !== "standard" ||
					!configuration.modelConfiguration
				)
					throw new AgentDefaultRelayKeyErrorV1("invalid_input");
				const result = await work(tx, configuration);
				await identity(trusted, revision);
				await tx.audit({
					...trusted,
					operation,
					outcome: "succeeded",
					configurationRevision: configuration.revision,
					...result.audit,
				});
				return result.result;
			});
		} catch (error) {
			const failure =
				error instanceof AgentDefaultRelayKeyErrorV1
					? error
					: new AgentDefaultRelayKeyErrorV1("unavailable");
			try {
				await input.transaction.recordRefusal({
					...trusted,
					operation,
					outcome: failure.code === "unavailable" ? "failed" : "rejected",
					reason: failure.code,
				});
			} catch {
				throw new AgentDefaultRelayKeyErrorV1("unavailable");
			}
			throw failure;
		}
	}
	function parse(value: unknown, replace: boolean) {
		if (!value || typeof value !== "object" || Array.isArray(value))
			return invalid();
		const command = value as Record<string, unknown>;
		const keys = replace
			? ["keyValue", "expectedVersion", "configurationRevision"]
			: ["keyValue", "configurationRevision"];
		if (
			Object.keys(command).length !== keys.length ||
			keys.some((k) => !Object.hasOwn(command, k)) ||
			!version(command.configurationRevision) ||
			typeof command.keyValue !== "string" ||
			!/^[\x21-\x7e]{16,8192}$/.test(command.keyValue) ||
			(replace &&
				command.expectedVersion !== null &&
				!version(command.expectedVersion))
		)
			return invalid();
		return {
			keyValue: command.keyValue,
			configurationRevision: command.configurationRevision,
			expectedVersion: command.expectedVersion as number | null,
		};
	}
	async function candidates(key: string, configuration: RelayKeyModelSource) {
		const result = await input.candidates(key, structuredClone(configuration));
		if (
			result.length > 32768 ||
			result.some(
				(option) =>
					!text(option.endpointId) ||
					!text(option.modelId) ||
					option.reasoningLevels.length === 0 ||
					!option.reasoningLevels.every(text),
			)
		)
			throw new AgentDefaultRelayKeyErrorV1("unavailable");
		return result.map(({ endpointId, modelId, reasoningLevels }) => ({
			endpointId,
			modelId,
			reasoningLevels: [...reasoningLevels],
		}));
	}
	const admissionPorts = {
		confirmUsage: input.confirmUsage,
		candidates,
		verify: input.verify,
	};
	return {
		current: (request: AgentDefaultRelayKeyRequestV1) =>
			execute(request, "read", async (tx, configuration) => {
				const keyVersion = await tx.current(request.agentId);
				return {
					result: {
						schemaVersion: 1 as const,
						isSet: keyVersion !== null,
						keyVersion,
						configurationRevision: configuration.revision,
					},
				};
			}),
		candidates(request: AgentDefaultRelayKeyRequestV1, value: unknown) {
			return execute(request, "candidates", async (_tx, configuration) => {
				const command = parse(value, false);
				if (configuration.revision !== command.configurationRevision)
					throw new AgentDefaultRelayKeyErrorV1("conflict");
				await confirmAgentDefaultRelayKeyUsage(
					input.confirmUsage,
					configuration.agentId,
					command.keyValue,
				);
				return {
					result: {
						schemaVersion: 1 as const,
						configurationRevision: configuration.revision,
						candidates: await candidates(command.keyValue, {
							source: configuration.source,
							ownedAgentId: configuration.agentId,
						}),
					},
				};
			});
		},
		revoke(
			request: AgentDefaultRelayKeyRequestV1,
			command: { configurationRevision: number; expectedVersion: number },
		) {
			return execute(request, "revoke", async (tx, configuration) => {
				if (
					!version(command.configurationRevision) ||
					!version(command.expectedVersion)
				)
					invalid();
				if (
					command.configurationRevision !== configuration.revision ||
					!(await tx.revoke(request.agentId, command.expectedVersion))
				)
					throw new AgentDefaultRelayKeyErrorV1("conflict");
				return {
					result: {
						schemaVersion: 1 as const,
						isSet: false as const,
						keyVersion: null,
						configurationRevision: configuration.revision,
					},
					audit: { previousVersion: command.expectedVersion, keyVersion: null },
				};
			});
		},
		replace(request: AgentDefaultRelayKeyRequestV1, value: unknown) {
			return execute(request, "replace", async (tx, configuration) => {
				const command = parse(value, true);
				if (
					configuration.revision !== command.configurationRevision ||
					(await tx.current(request.agentId)) !== command.expectedVersion
				)
					throw new AgentDefaultRelayKeyErrorV1("conflict");
				// 替换 Key：已保存的组合保留原档位，全部用新 Key 真实验证（ADR-0029）。
				await admitAgentDefaultRelayKeyModelsV1({
					ports: admissionPorts,
					keyValue: command.keyValue,
					configuration,
					ownedAgentId: configuration.agentId,
					previous: configuration.modelConfiguration,
				});
				const keyVersion = await tx.replace(
					request.agentId,
					command.expectedVersion,
					(binding) => input.encrypt(binding, command.keyValue),
				);
				if (keyVersion === null)
					throw new AgentDefaultRelayKeyErrorV1("conflict");
				return {
					result: {
						schemaVersion: 1 as const,
						isSet: true,
						keyVersion,
						configurationRevision: configuration.revision,
					},
					audit: { previousVersion: command.expectedVersion, keyVersion },
				};
			});
		},
	};
}
