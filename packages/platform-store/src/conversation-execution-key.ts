import { RuntimeRelayKeyBindingV1Schema } from "@agent-infra/contracts/runtime";
import {
	type ConversationExecutionAuthorityV1,
	ConversationExecutionError,
	type ConversationExecutionSourceV1,
	conversationExecutionKeySubjectV1,
	conversationExecutionUsesPersonalRelayKeyV1,
	isTaskApiChannelV1,
	PersonalApiCredentialErrorV1,
	type PersonalApiTaskAdmissionAuthorityV1,
	parseTaskAuthorizationBoundaryV1,
	resolveCurrentPersonalApiUserV1,
	type TaskApiChannelV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import postgres from "postgres";
// 审批后的 Workload 与会话路径显式接收 V3（默认 Relay Key、无模型凭证）配置。
import { decodeVersionedAgentConfigurationRecord as decodeAgentConfigurationRecord } from "./agent-configuration-record.js";
import { readCurrentTaskApplicationV1 } from "./application-task-authorization.js";
import {
	matchesPersonalApiTaskBoundary,
	requireCurrentPersonalApiTaskAdmissionV1,
} from "./personal-api-task-authorization.js";
import {
	type RelayDirectoryReader,
	relayForAdmission,
} from "./personal-relay-selection.js";
import {
	currentRelayKeyVersionInTransaction,
	type RelayKeyVersionBindingV1,
} from "./relay-key-versions.js";

export type ConfirmSavedPersonalRelayKeyV1 = (
	request: {
		readonly subjectId: string;
		readonly authorizationRevision: string;
		readonly keyId: string;
		readonly keyVersion: number;
	},
	signal: AbortSignal,
) => Promise<boolean>;

async function confirmsManualKey(
	confirm: ConfirmSavedPersonalRelayKeyV1 | undefined,
	request: Parameters<ConfirmSavedPersonalRelayKeyV1>[0],
): Promise<boolean> {
	if (!confirm) return false;
	const deadline = performance.now() + 2_000;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<false>((resolve) => {
		timer = setTimeout(() => {
			resolve(false);
			controller.abort();
		}, 2_000);
	});
	try {
		const confirmed = await Promise.race([
			confirm(request, controller.signal),
			timeout,
		]);
		if (performance.now() >= deadline) {
			controller.abort();
			return false;
		}
		return confirmed === true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/** New accept/regeneration only. Replay, supplement and recovery keep the saved binding. */
export async function currentConversationExecutionRelayKeyBindingV1(
	transaction: postgres.TransactionSql,
	input: {
		readonly authority: ConversationExecutionAuthorityV1;
		readonly modelOptionId?: string | null;
		readonly relayDirectory?: RelayDirectoryReader;
		readonly confirmSavedPersonalRelayKey?: ConfirmSavedPersonalRelayKeyV1;
		/** Metadata preparation is read-only; the final native admission rechecks the key. */
		readonly metadataOnly?: true;
		readonly userDirectory: TaskUserDirectoryV1 | undefined;
		/** Human Web/WeCom admission callers opt in; other callers retain their refusal. */
		readonly reportMissingPersonalKey?: true;
		readonly personalApiAdmissionAuthority?: PersonalApiTaskAdmissionAuthorityV1;
	},
): Promise<
	| {
			readonly executionSource: ConversationExecutionSourceV1;
			readonly relayKeyBinding: RelayKeyVersionBindingV1;
	  }
	| { readonly executionSource: null; readonly relayKeyBinding: null }
	| null
> {
	try {
		const authority = input.authority;
		// Existing Web callers without a typed Task boundary retain the legacy
		// V2 execution path.  There is no trusted principal/key binding to pin
		// in that path; treating the missing boundary as unavailable would make
		// the compatibility contract deny every legacy conversation.
		if (!authority.taskBoundary) {
			return { executionSource: null, relayKeyBinding: null };
		}
		const [isolation] = await transaction<{ transaction_isolation: string }[]>`
			show transaction_isolation
		`;
		if (isolation?.transaction_isolation !== "read committed") {
			throw new ConversationExecutionError("unavailable");
		}
		const [agent] = await transaction<
			{
				current_configuration_revision: string;
				authorization_revision: string | null;
				configuration: unknown;
				personal: boolean;
			}[]
		>`
			select agent.current_configuration_revision, agent.authorization_revision,
				configuration.configuration, platform.current_personal_runtime(agent.id) is not null as personal
			from platform.agents agent
			join platform.agent_configuration_revisions configuration
				on configuration.agent_id = agent.id
				and configuration.revision = agent.current_configuration_revision
			where agent.id = ${authority.agentId}
			for share of agent
		`;
		if (!agent) throw new ConversationExecutionError("unavailable");
		const configuration = decodeAgentConfigurationRecord(agent.configuration);
		if (
			configuration.agentId !== authority.agentId ||
			configuration.revision !== Number(agent.current_configuration_revision)
		) {
			throw new ConversationExecutionError("unavailable");
		}
		if (configuration.source.kind === "custom") {
			return { executionSource: null, relayKeyBinding: null };
		}
		const boundary = parseTaskAuthorizationBoundaryV1(authority.taskBoundary);
		if (agent.authorization_revision !== boundary.agentAuthorizationRevision) {
			return null;
		}
		if (boundary.principal.kind === "user") {
			// Protect an absent disable row too, using the existing governance lock order.
			await transaction`lock table platform.platform_user_disables in share mode`;
			const disabled = await transaction<{ user_id: string }[]>`
				select user_id from platform.platform_user_disables
				where user_id = ${authority.actorId}
			`;
			if (disabled.length !== 0) return null;
		}

		const hasCurrentApiAdmission = async (): Promise<boolean> => {
			if (!isTaskApiChannelV1(authority.channelId, boundary.principal))
				return true;
			if (
				input.personalApiAdmissionAuthority?.operation !== "agent:use" ||
				(boundary.principal.kind === "user" && !input.userDirectory)
			) {
				throw new ConversationExecutionError("unavailable");
			}
			const current = await requireCurrentPersonalApiTaskAdmissionV1(
				transaction,
				input.personalApiAdmissionAuthority,
				{
					principal: boundary.principal,
					actorId: authority.actorId,
					agentId: authority.agentId,
					channelId: authority.channelId as TaskApiChannelV1,
					operation: "agent:use",
				},
				input.userDirectory,
			);
			return matchesPersonalApiTaskBoundary(current, boundary);
		};
		if (!(await hasCurrentApiAdmission())) return null;
		const currentPrincipal = () =>
			boundary.principal.kind === "application"
				? readCurrentTaskApplicationV1(transaction, {
						applicationId: boundary.principal.id,
						agentId: boundary.agentId,
					})
				: resolveCurrentPersonalApiUserV1(
						input.userDirectory,
						authority.actorId,
					);
		const firstPrincipal = await currentPrincipal();
		if (!firstPrincipal) return null;
		const subject = conversationExecutionKeySubjectV1(
			authority,
			configuration.source.kind,
			firstPrincipal,
		);
		if (!subject) return null;
		if (agent.personal) {
			// The provider runs its own model. Preserve the authenticated employee
			// and API grant checks without looking up a platform model credential.
			if (
				boundary.principal.kind !== "user" ||
				!(await hasCurrentApiAdmission())
			)
				return null;
			return { executionSource: null, relayKeyBinding: null };
		}
		const manual = () =>
			currentRelayKeyVersionInTransaction(transaction, {
				purpose: subject.purpose,
				subjectId: subject.subjectId,
			});
		const model =
			"modelConfiguration" in configuration
				? configuration.modelConfiguration
				: null;
		const endpoint = model?.options.find(
			(option) =>
				option.optionId === (input.modelOptionId ?? model.defaultOptionId),
		)?.endpointId;
		let binding = endpoint
			? await relayForAdmission(
					transaction,
					subject.purpose,
					subject.subjectId,
					endpoint,
					input.relayDirectory,
					manual,
				)
			: await manual();
		if (binding?.purpose === "personal" && !input.metadataOnly) {
			const [record] = await transaction<{ service_id: string | null }[]>`
				select service_id from platform.relay_key_versions
				where purpose='personal' and subject_id=${binding.subjectId}
					and key_id=${binding.keyId} and key_version=${binding.keyVersion}
			`;
			if (!record) throw new ConversationExecutionError("unavailable");
			if (
				record.service_id === null &&
				!(await confirmsManualKey(input.confirmSavedPersonalRelayKey, {
					subjectId: binding.subjectId,
					authorizationRevision: firstPrincipal.authorizationRevision,
					keyId: binding.keyId,
					keyVersion: binding.keyVersion,
				}))
			)
				binding = null;
		}
		if (!binding && !input.reportMissingPersonalKey) return null;
		// Validate the exact identity conversion against the existing V4 contract.
		if (binding)
			RuntimeRelayKeyBindingV1Schema.parse({
				purpose: binding.purpose,
				subjectId: binding.subjectId,
				ciphertextRef: binding.keyId,
				version: binding.keyVersion,
			});
		// Database locks cover local authority; external identity is sampled again
		// after the Key read and must still match the original boundary.
		// API policy samples a fresh database clock after its own final identity read.
		const finalPrincipal = await currentPrincipal();
		if (!finalPrincipal) return null;
		const confirmed = conversationExecutionKeySubjectV1(
			authority,
			configuration.source.kind,
			finalPrincipal,
		);
		if (!confirmed || !(await hasCurrentApiAdmission())) return null;
		if (!binding) {
			if (
				subject.purpose === "personal" &&
				conversationExecutionUsesPersonalRelayKeyV1(
					subject.executionSource,
					boundary.channelId,
					boundary.principal,
				)
			)
				throw new ConversationExecutionError("personal_relay_key_unavailable");
			return null;
		}
		return {
			executionSource: subject.executionSource,
			relayKeyBinding: binding,
		};
	} catch (error) {
		if (
			error instanceof ConversationExecutionError &&
			error.code === "personal_relay_key_unavailable"
		)
			throw error;
		if (
			error instanceof PersonalApiCredentialErrorV1 &&
			error.code !== "unavailable" &&
			error.code !== "invalid_input"
		) {
			return null;
		}
		// Keep only the known lock classification across the transaction boundary.
		if (error instanceof postgres.PostgresError && error.code === "55P03")
			throw new ConversationExecutionError("unavailable", "55P03");
		// Do not expose identity, credential, ciphertext or SQL errors to callers.
		throw new ConversationExecutionError("unavailable");
	}
}
